import {
  type Account,
  type AccountSummary,
  type BrokerEvent,
  type Candle,
  type Fill,
  type Instrument,
  type Order,
  type OrderKind,
  type OrderRequest,
  type Position,
  type Quote,
  type Trade,
  type TradeFlag,
  barPath,
  dayOrderExpiry,
  isMarketOpen,
  nextForexRollover,
  nextFunding,
  zonedParts,
  nextStockRollover,
  rolloverDays,
  commodityRolloverDays,
  fixedQuoteUsd,
  psxFeePkr,
  psxPriceBand,
  uid,
} from '@trader/shared';

export interface BrokerOptions {
  instrument: (symbol: string) => Instrument;
  /** external USD conversion fallback: USD value of 1 unit of `ccy` */
  usdRate?: (ccy: string) => number | undefined;
  rng?: () => number;
  /** wall clock (live accounts). Replay accounts use quote time. */
  now?: () => number;
  idGen?: (prefix: string) => string;
  /** latest live order book (price levels) for a symbol, if a real depth feed is streaming */
  book?: (symbol: string) => { bids: { price: number; qty: number }[]; asks: { price: number; qty: number }[]; time: number } | undefined;
  /**
   * Historical financing: the rate that applied at settlement time `t` (backtests). Overrides the
   * instrument's fundingRate / swapLong / swapShort for that one event.
   */
  financing?: (inst: Instrument, t: number) => { fundingRate?: number; swapLong?: number; swapShort?: number } | undefined;
  /** average daily volume (in instrument units) and daily volatility (fraction), known before time `t` */
  liquidity?: (symbol: string, t: number) => { adv: number; dailyVol: number } | undefined;
}

const IMPACT_MARKETS = new Set(['stock', 'crypto']);

export interface BrokerState {
  account: Account;
  orders: Order[];
  positions: Position[];
  openTrades: Trade[];
  lastClosed?: { closedAt: number; pnl: number; notional: number };
  nextRollover: Record<string, number>;
  time: number;
  discipline?: Discipline;
}

/** Counters behind the trading rules (persisted with the broker state). */
export interface Discipline {
  day: number; // UTC day number
  dayStartEquity: number;
  tradesToday: number;
  lossStreak: number;
  lastLossAt: number;
}

const USD_LIKE = new Set(['USD', 'USDT', 'USDC', 'FDUSD', 'BUSD']);
const EPS = 1e-12;

export class OrderError extends Error {}

export class Broker {
  account: Account;
  orders = new Map<string, Order>();
  positions = new Map<string, Position>();
  trades = new Map<string, Trade>(); // open trades by id
  quotes = new Map<string, Quote>();
  lastClosed?: BrokerState['lastClosed'];
  nextRollover: Record<string, number> = {};
  private expiries = new Map<string, number>();
  private time = 0;
  private listeners: ((e: BrokerEvent) => void)[] = [];
  private marginCalled = false;
  private opts: Required<Pick<BrokerOptions, 'instrument' | 'rng' | 'idGen'>> & BrokerOptions;
  /** open trade notional snapshot (for revenge-size detection) */
  private tradeNotional = new Map<string, number>();
  discipline: Discipline = { day: -1, dayStartEquity: 0, tradesToday: 0, lossStreak: 0, lastLossAt: 0 };

  constructor(state: Partial<BrokerState> & { account: Account }, opts: BrokerOptions) {
    this.opts = { rng: Math.random, idGen: (p) => uid(p), ...opts };
    this.account = state.account;
    for (const o of state.orders ?? []) this.orders.set(o.id, o);
    for (const p of state.positions ?? []) this.positions.set(p.symbol, p);
    for (const t of state.openTrades ?? []) this.trades.set(t.id, t);
    this.lastClosed = state.lastClosed;
    this.nextRollover = state.nextRollover ?? {};
    this.time = state.time ?? 0;
    if (state.discipline) this.discipline = { ...state.discipline };
    for (const o of this.orders.values()) if (o.tif === 'DAY') this.expiries.set(o.id, dayOrderExpiry(this.inst(o.symbol).session, o.createdAt));
  }

  on(fn: (e: BrokerEvent) => void) {
    this.listeners.push(fn);
    return () => (this.listeners = this.listeners.filter((l) => l !== fn));
  }
  private emit(e: BrokerEvent) {
    for (const l of this.listeners) l(e);
  }
  private notice(level: 'info' | 'warn' | 'error', message: string) {
    this.emit({ type: 'notice', level, message });
  }

  private inst(symbol: string) {
    return this.opts.instrument(symbol);
  }

  now(): number {
    if (this.account.mode === 'live' && this.opts.now) return this.opts.now();
    return this.time;
  }

  // ---------------------------------------------------------------- pricing

  /** USD value of one unit of the instrument's quote currency. */
  usdPerQuote(inst: Instrument): number {
    return this.ccyToUsd(inst.quote, inst);
  }

  private ccyToUsd(ccy: string, self?: Instrument): number {
    if (USD_LIKE.has(ccy)) return 1;
    const fixed = fixedQuoteUsd(ccy);
    if (fixed !== undefined) return fixed;
    const direct = this.quotes.get(`${ccy}USD`) ?? this.quotes.get(`${ccy}USDT`);
    if (direct) return mid(direct);
    const inverse = this.quotes.get(`USD${ccy}`);
    if (inverse) return 1 / mid(inverse);
    const ext = this.opts.usdRate?.(ccy);
    if (ext) return ext;
    if (self && self.base === 'USD' && self.quote === ccy) {
      const q = this.quotes.get(self.symbol);
      if (q) return 1 / mid(q);
    }
    return 1;
  }

  notionalUsd(inst: Instrument, qty: number, price: number): number {
    return Math.abs(qty) * price * this.usdPerQuote(inst);
  }

  markPrice(pos: Position): number {
    const q = this.quotes.get(pos.symbol);
    if (!q) return pos.avgPrice;
    return pos.qty > 0 ? q.bid : q.ask;
  }

  unrealized(pos: Position): number {
    const inst = this.inst(pos.symbol);
    return (this.markPrice(pos) - pos.avgPrice) * pos.qty * this.usdPerQuote(inst);
  }

  positionMargin(pos: Position): number {
    const inst = this.inst(pos.symbol);
    return this.notionalUsd(inst, pos.qty, this.markPrice(pos)) / pos.leverage;
  }

  summary(): AccountSummary {
    let upnl = 0;
    let used = 0;
    for (const p of this.positions.values()) {
      upnl += this.unrealized(p);
      used += this.positionMargin(p);
    }
    const equity = this.account.balance + upnl;
    return {
      id: this.account.id,
      name: this.account.name,
      mode: this.account.mode,
      balance: this.account.balance,
      equity,
      unrealizedPnl: upnl,
      usedMargin: used,
      freeMargin: equity - used,
      marginLevel: used > 0 ? equity / used : null,
      startingBalance: this.account.startingBalance,
    };
  }

  private maxLeverage(inst: Instrument) {
    return Math.max(1, Math.min(inst.maxLeverage, this.account.settings.maxLeverage[inst.market] ?? inst.maxLeverage));
  }

  // ---------------------------------------------------------------- orders

  placeOrder(req: OrderRequest): Order {
    const inst = this.inst(req.symbol);
    const t = this.now();
    const qty = roundQty(req.qty, inst.qtyStep);
    if (!(qty > 0)) throw new OrderError('Quantity must be greater than 0');
    if (qty + EPS < inst.minQty) throw new OrderError(`Minimum quantity is ${inst.minQty}`);
    if ((req.type === 'limit' || req.type === 'stop_limit') && !(req.price! > 0)) throw new OrderError('Limit price required');
    if ((req.type === 'stop' || req.type === 'stop_limit') && !(req.stopPrice! > 0)) throw new OrderError('Stop price required');
    if (req.type === 'trailing_stop' && !(req.trailAmount! > 0) && !(req.trailPercent! > 0)) throw new OrderError('Trail amount or percent required');

    const pos = this.positions.get(inst.symbol);
    if (inst.session === 'psx') this.checkPsx(inst, req, qty, pos);
    if (req.reduceOnly) {
      if (!pos || Math.sign(pos.qty) === (req.side === 'buy' ? 1 : -1)) throw new OrderError('Reduce-only order needs an opposite open position');
    }
    let leverage = req.leverage ?? this.account.settings.defaultLeverage[inst.market] ?? 1;
    if (pos && !req.reduceOnly) leverage = pos.leverage;
    leverage = Math.min(Math.max(1, leverage), this.maxLeverage(inst));

    // bracket sanity
    const q = this.quotes.get(inst.symbol);
    const ref = req.type === 'market' ? (q ? (req.side === 'buy' ? q.ask : q.bid) : undefined) : req.type === 'limit' ? req.price : req.stopPrice ?? req.price;
    if (ref !== undefined) {
      const long = req.side === 'buy';
      if (req.stopLoss !== undefined && (long ? req.stopLoss >= ref : req.stopLoss <= ref)) throw new OrderError(`Stop loss must be ${long ? 'below' : 'above'} the entry price`);
      if (req.takeProfit !== undefined && (long ? req.takeProfit <= ref : req.takeProfit >= ref)) throw new OrderError(`Take profit must be ${long ? 'above' : 'below'} the entry price`);
      // up-front margin check for exposure-increasing orders
      if (!req.reduceOnly) {
        const inc = this.increasingQty(inst.symbol, req.side, qty);
        if (inc > 0) {
          const need = this.notionalUsd(inst, inc, ref) / leverage;
          const free = this.summary().freeMargin;
          if (need > free + 1e-6) throw new OrderError(`Insufficient margin: need ${need.toFixed(2)} USD, free ${free.toFixed(2)} USD`);
        }
      }
    }

    if (!req.reduceOnly && req.kind !== 'close' && req.kind !== 'liquidation' && this.increasingQty(inst.symbol, req.side, qty) > 0) {
      this.checkRules(inst, req, qty, ref, t);
      const imp = this.account.settings.impact;
      const liq = imp?.enabled && IMPACT_MARKETS.has(inst.market) ? this.opts.liquidity?.(inst.symbol, t) : undefined;
      if (liq && liq.adv > 0 && qty > imp!.maxParticipation * liq.adv) {
        throw new OrderError(`${qty} is ${((qty / liq.adv) * 100).toFixed(1)}% of ${inst.display}'s average daily volume (${Math.round(liq.adv)}); orders above ${(imp!.maxParticipation * 100).toFixed(0)}% cannot be filled at a sane price. Split it (TWAP/VWAP) or trade smaller.`);
      }
    }

    const order: Order = {
      ...req,
      qty,
      id: this.opts.idGen('o_'),
      accountId: this.account.id,
      tif: req.tif ?? 'GTC',
      status: 'open',
      kind: req.kind ?? 'entry',
      filledQty: 0,
      createdAt: t,
      updatedAt: t,
      leverage,
    };
    if (order.type === 'limit' && q) {
      order.marketable = order.side === 'buy' ? q.ask <= order.price! : q.bid >= order.price!;
    }
    if (order.type === 'trailing_stop' && q) order.trailRef = order.side === 'sell' ? q.bid : q.ask;
    if (order.tif === 'DAY') this.expiries.set(order.id, dayOrderExpiry(inst.session, t));

    if ((order.tif === 'IOC' || order.tif === 'FOK') && order.type === 'limit' && !order.marketable) {
      order.status = 'cancelled';
      order.rejectReason = `${order.tif}: not immediately fillable`;
      this.emit({ type: 'order', order });
      return order;
    }

    this.orders.set(order.id, order);
    this.emit({ type: 'order', order });

    if (order.type === 'market' && this.account.mode === 'live' && !isMarketOpen(inst.session, t)) {
      this.notice('info', `${inst.display}: market is closed — your market order will execute at the next open.`);
      return order;
    }
    if (q) this.processOrder(order, q);
    return order;
  }

  /** day rollover for the rules (UTC days; replay accounts use replay time) */
  private rollDay(t: number) {
    const day = Math.floor(t / 86400);
    if (day !== this.discipline.day) {
      this.discipline.day = day;
      this.discipline.dayStartEquity = this.summary().equity;
      this.discipline.tradesToday = 0;
    }
  }

  private checkRules(inst: Instrument, req: OrderRequest, qty: number, ref: number | undefined, t: number) {
    const r = this.account.settings.rules;
    if (!r?.enabled) return;
    this.rollDay(t);
    const d = this.discipline;
    const eq = this.summary().equity;
    const fail = (m: string) => {
      throw new OrderError(`Rule: ${m}`);
    };
    if (r.maxDailyLossPct > 0 && d.dayStartEquity > 0) {
      const dd = 1 - eq / d.dayStartEquity;
      if (dd >= r.maxDailyLossPct) fail(`daily loss limit hit (${(dd * 100).toFixed(1)}% today, limit ${(r.maxDailyLossPct * 100).toFixed(1)}%). No new trades until tomorrow (UTC).`);
    }
    if (r.maxTradesPerDay > 0 && d.tradesToday >= r.maxTradesPerDay) fail(`${d.tradesToday} trades today — your limit is ${r.maxTradesPerDay}.`);
    if (r.cooldownAfterLosses > 0 && d.lossStreak >= r.cooldownAfterLosses) {
      const until = d.lastLossAt + r.cooldownMinutes * 60;
      if (t < until) fail(`${d.lossStreak} losses in a row — cooling off for ${Math.ceil((until - t) / 60)} more minute(s).`);
    }
    if (r.requireStop && req.stopLoss === undefined && req.kind !== 'sl' && req.kind !== 'tp') fail('every new position needs a stop loss.');
    if (r.maxRiskPct > 0 && req.stopLoss !== undefined && ref !== undefined && eq > 0) {
      const risk = (Math.abs(ref - req.stopLoss) * qty * this.usdPerQuote(inst)) / eq;
      if (risk > r.maxRiskPct + 1e-9) fail(`this trade risks ${(risk * 100).toFixed(2)}% of equity at the stop — your limit is ${(r.maxRiskPct * 100).toFixed(2)}%.`);
    }
  }

  /**
   * PSX ready-market rules that a retail account actually faces:
   *  - no blank (naked) short selling (Regulations 10.15); a covered short needs an NCCPL securities
   *    borrow, which this account does not have — so a sell may only reduce a long
   *  - limit and stop prices must sit inside the daily band (±10% of the previous close or Re 1)
   */
  private checkPsx(inst: Instrument, req: OrderRequest, qty: number, pos: Position | undefined) {
    if (req.side === 'sell') {
      const long = pos && pos.qty > 0 ? pos.qty : 0;
      const resting = [...this.orders.values()].filter((o) => o.symbol === inst.symbol && o.side === 'sell' && !o.reduceOnly).reduce((a, o) => a + o.qty - o.filledQty, 0);
      if (!req.reduceOnly && qty + resting > long + EPS) {
        throw new OrderError(`PSX does not allow blank short selling: you can sell at most the ${long} shares you hold${resting ? ` (${resting} already on sell orders)` : ''}.`);
      }
    }
    const prev = this.quotes.get(inst.symbol)?.prevClose;
    if (prev && prev > 0) {
      const band = psxPriceBand(prev);
      for (const [label, p] of [['Limit', req.price], ['Stop', req.stopPrice], ['Stop loss', req.stopLoss], ['Take profit', req.takeProfit]] as const) {
        if (p !== undefined && (p < band.lo - 1e-9 || p > band.hi + 1e-9)) {
          throw new OrderError(`${label} ${p} is outside today's PSX price band ${band.lo}–${band.hi} (±10% of the previous close ${prev}). It cannot trade today.`);
        }
      }
    }
  }

  cancelOrder(id: string, reason?: string): Order {
    const o = this.orders.get(id);
    if (!o) throw new OrderError('Order not found or no longer active');
    o.status = 'cancelled';
    o.updatedAt = this.now();
    if (reason) o.rejectReason = reason;
    this.orders.delete(id);
    this.expiries.delete(id);
    this.emit({ type: 'order', order: o });
    return o;
  }

  modifyOrder(id: string, patch: { price?: number; stopPrice?: number; qty?: number; trailAmount?: number; trailPercent?: number }): Order {
    const o = this.orders.get(id);
    if (!o) throw new OrderError('Order not found or no longer active');
    const inst = this.inst(o.symbol);
    if (o.kind === 'sl' && patch.stopPrice !== undefined && o.stopPrice !== undefined) {
      const pos = this.positions.get(o.symbol);
      const tr = pos ? this.trades.get(pos.tradeId) : undefined;
      if (pos && tr) {
        const away = pos.qty > 0 ? patch.stopPrice < o.stopPrice : patch.stopPrice > o.stopPrice;
        if (away) addFlag(tr, 'stop_moved_away');
        tr.currentStop = patch.stopPrice;
        this.emit({ type: 'trade', trade: tr });
      }
    }
    if (o.kind === 'tp' && patch.price !== undefined) {
      const pos = this.positions.get(o.symbol);
      const tr = pos ? this.trades.get(pos.tradeId) : undefined;
      if (tr) {
        tr.takeProfit = patch.price;
        this.emit({ type: 'trade', trade: tr });
      }
    }
    if (patch.price !== undefined) o.price = patch.price;
    if (patch.stopPrice !== undefined) o.stopPrice = patch.stopPrice;
    if (patch.trailAmount !== undefined) o.trailAmount = patch.trailAmount;
    if (patch.trailPercent !== undefined) o.trailPercent = patch.trailPercent;
    if (patch.qty !== undefined) {
      const q = roundQty(patch.qty, inst.qtyStep);
      if (!(q > 0)) throw new OrderError('Quantity must be greater than 0');
      o.qty = q;
    }
    o.updatedAt = this.now();
    this.emit({ type: 'order', order: o });
    const q = this.quotes.get(o.symbol);
    if (q) this.processOrder(o, q);
    return o;
  }

  closePosition(symbol: string, qty?: number): Order {
    const pos = this.positions.get(symbol);
    if (!pos) throw new OrderError('No open position');
    const closeQty = Math.min(qty ?? Math.abs(pos.qty), Math.abs(pos.qty));
    return this.placeOrder({ symbol, side: pos.qty > 0 ? 'sell' : 'buy', type: 'market', qty: closeQty, reduceOnly: true, kind: 'close' });
  }

  closeAll() {
    for (const p of [...this.positions.values()]) this.closePosition(p.symbol);
  }

  /** Create / move / remove the position's stop loss and take profit (OCO pair). */
  setPositionStops(symbol: string, stops: { sl?: number | null; tp?: number | null }) {
    const pos = this.positions.get(symbol);
    if (!pos) throw new OrderError('No open position');
    const long = pos.qty > 0;
    const side = long ? 'sell' : 'buy';
    const q = this.quotes.get(symbol);
    const mark = q ? (long ? q.bid : q.ask) : pos.avgPrice;
    const existing = [...this.orders.values()].filter((o) => o.symbol === symbol && o.reduceOnly);
    const slOrder = existing.find((o) => o.kind === 'sl');
    const tpOrder = existing.find((o) => o.kind === 'tp');
    const group = slOrder?.ocoGroup ?? tpOrder?.ocoGroup ?? this.opts.idGen('g_');
    const tr = this.trades.get(pos.tradeId);

    if (stops.sl !== undefined) {
      if (stops.sl === null) {
        if (slOrder) this.cancelOrder(slOrder.id, 'Stop loss removed');
      } else {
        if (long ? stops.sl >= mark : stops.sl <= mark) throw new OrderError(`Stop loss must be ${long ? 'below' : 'above'} the current price`);
        if (slOrder) this.modifyOrder(slOrder.id, { stopPrice: stops.sl, qty: Math.abs(pos.qty) });
        else {
          this.placeOrder({ symbol, side, type: 'stop', stopPrice: stops.sl, qty: Math.abs(pos.qty), reduceOnly: true, kind: 'sl', ocoGroup: group });
          if (tr) this.recordStop(tr, pos, stops.sl);
        }
      }
    }
    if (stops.tp !== undefined) {
      if (stops.tp === null) {
        if (tpOrder) this.cancelOrder(tpOrder.id, 'Take profit removed');
      } else {
        if (long ? stops.tp <= mark : stops.tp >= mark) throw new OrderError(`Take profit must be ${long ? 'above' : 'below'} the current price`);
        if (tpOrder) this.modifyOrder(tpOrder.id, { price: stops.tp, qty: Math.abs(pos.qty) });
        else this.placeOrder({ symbol, side, type: 'limit', price: stops.tp, qty: Math.abs(pos.qty), reduceOnly: true, kind: 'tp', ocoGroup: group });
        if (tr) {
          tr.takeProfit = stops.tp;
          this.emit({ type: 'trade', trade: tr });
        }
      }
    }
  }

  private recordStop(tr: Trade, pos: Position, stop: number) {
    tr.currentStop = stop;
    if (tr.initialStop === undefined) {
      tr.initialStop = stop;
      const inst = this.inst(pos.symbol);
      tr.initialRisk = Math.abs(tr.entryPrice - stop) * Math.abs(pos.qty) * this.usdPerQuote(inst);
      if (this.now() - tr.openedAt > 60) addFlag(tr, 'stop_added_late');
      if (tr.equityAtOpen > 0 && tr.initialRisk / tr.equityAtOpen > 0.02) addFlag(tr, 'risk_over_2pct');
    }
    this.emit({ type: 'trade', trade: tr });
  }

  // ---------------------------------------------------------------- market data

  onQuote(q: Quote) {
    this.quotes.set(q.symbol, q);
    if (q.time > this.time) this.time = q.time;
    const t = this.account.mode === 'live' && this.opts.now ? this.opts.now() : q.time;

    this.applyRollovers(t);
    if (this.account.settings.rules?.enabled) this.rollDay(t);

    for (const [id, exp] of this.expiries) {
      if (t >= exp) {
        const o = this.orders.get(id);
        this.expiries.delete(id);
        if (o) {
          o.status = 'expired';
          o.updatedAt = t;
          this.orders.delete(id);
          this.emit({ type: 'order', order: o });
        }
      }
    }

    const active = [...this.orders.values()].filter((o) => o.symbol === q.symbol).sort((a, b) => a.createdAt - b.createdAt);
    for (const o of active) {
      if (this.orders.has(o.id)) this.processOrder(o, q);
    }

    // excursions
    const pos = this.positions.get(q.symbol);
    if (pos) {
      const tr = this.trades.get(pos.tradeId);
      if (tr) {
        const u = this.unrealized(pos);
        if (u < tr.mae) tr.mae = u;
        if (u > tr.mfe) tr.mfe = u;
      }
    }
    this.checkMargin();
  }

  /** Replay: feed one bar as a deterministic intrabar tick path. */
  onBar(symbol: string, bar: Candle, tfSec: number, spread?: number) {
    const inst = this.inst(symbol);
    const sp = spread ?? inst.defaultSpread;
    for (const step of barPath(bar)) {
      const bid = step.price - sp / 2;
      const ask = step.price + sp / 2;
      this.onQuote({ symbol, bid, ask, last: step.price, time: bar.time + step.frac * tfSec, kind: step.kind, synthSpread: true });
    }
  }

  // ---------------------------------------------------------------- matching

  private processOrder(o: Order, q: Quote) {
    if (!this.orders.has(o.id)) return;
    const inst = this.inst(o.symbol);
    const buy = o.side === 'buy';
    const px = buy ? q.ask : q.bid;
    const kind = q.kind ?? 'live';

    switch (o.type) {
      case 'market':
        return this.fill(o, this.withSlippage(inst, q, o, px), 'taker');
      case 'limit': {
        const lim = o.price!;
        const touched = buy ? q.ask <= lim : q.bid >= lim;
        if (!touched) return;
        // simulated path: with 'through', the bar must trade beyond the limit (queue position)
        if (kind === 'path' && !o.marketable && this.account.settings.limitFill === 'through' && (buy ? !(q.last < lim) : !(q.last > lim))) return;
        const price = o.marketable || kind === 'open' ? (buy ? Math.min(lim, q.ask) : Math.max(lim, q.bid)) : lim;
        return this.fill(o, price, o.marketable ? 'taker' : 'maker');
      }
      case 'stop':
      case 'stop_limit': {
        if (!o.triggered) {
          const sp = o.stopPrice!;
          const hit = buy ? q.ask >= sp : q.bid <= sp;
          if (!hit) return;
          o.triggered = true;
          o.updatedAt = q.time;
          if (o.type === 'stop') {
            const base = kind === 'path' ? sp : px; // path ticks are interpolated; gaps & live ticks fill at market
            return this.fill(o, this.withSlippage(inst, q, o, base), 'taker');
          }
          this.emit({ type: 'order', order: o });
        }
        // triggered stop-limit behaves as limit
        const lim = o.price!;
        const ok = buy ? q.ask <= lim : q.bid >= lim;
        if (ok) return this.fill(o, buy ? Math.min(lim, q.ask) : Math.max(lim, q.bid), 'taker');
        return;
      }
      case 'trailing_stop': {
        const trail = (ref: number) => o.trailAmount ?? ref * (o.trailPercent! / 100);
        if (!buy) {
          o.trailRef = Math.max(o.trailRef ?? q.bid, q.bid);
          o.stopPrice = o.trailRef - trail(o.trailRef);
          if (q.bid <= o.stopPrice) {
            const base = kind === 'path' ? o.stopPrice : q.bid;
            return this.fill(o, this.withSlippage(inst, q, o, base), 'taker');
          }
        } else {
          o.trailRef = Math.min(o.trailRef ?? q.ask, q.ask);
          o.stopPrice = o.trailRef + trail(o.trailRef);
          if (q.ask >= o.stopPrice) {
            const base = kind === 'path' ? o.stopPrice : q.ask;
            return this.fill(o, this.withSlippage(inst, q, o, base), 'taker');
          }
        }
        return;
      }
    }
  }

  /**
   * Execution price for a taker fill. No randomness:
   *  - live quote + real depth feed (crypto): walk the actual order book for the order size (size-weighted price)
   *  - otherwise: the real quoted bid/ask (or the bar-path price in replay)
   *  - 'off': the raw price; 'harsh': the real price plus one full spread (an explicit stress test, opt-in)
   */
  private withSlippage(inst: Instrument, q: Quote, o: Order, price: number): number {
    const mode = this.account.settings.slippage;
    let px = price;
    const live = (q.kind ?? 'live') === 'live';
    const book = live ? this.opts.book?.(inst.symbol) : undefined;
    const fresh = book && Math.abs(Date.now() - book.time) < 5000;
    const imp = this.account.settings.impact;
    if (!(book && fresh) && imp?.enabled && IMPACT_MARKETS.has(inst.market)) {
      const liq = this.opts.liquidity?.(inst.symbol, q.time);
      const left = o.qty - o.filledQty;
      if (liq && liq.adv > 0 && liq.dailyVol > 0 && left > 0) {
        const frac = Math.min(0.5, imp.y * liq.dailyVol * Math.sqrt(left / liq.adv));
        // below 0.1 bp it is noise, not impact
        if (frac >= 1e-5) px = o.side === 'buy' ? px * (1 + frac) : px * (1 - frac);
      }
    }
    if (mode === 'off') {
      // ideal fills: no spread walk, no harsh penalty — but size still moves a thin market
      const f0 = 10 ** inst.pricePrecision;
      return px === price ? price : o.side === 'buy' ? Math.ceil(px * f0 - 1e-9) / f0 : Math.floor(px * f0 + 1e-9) / f0;
    }
    if (book && fresh) {
      const levels = o.side === 'buy' ? book.asks : book.bids;
      let left = o.qty - o.filledQty;
      let cost = 0;
      let got = 0;
      for (const l of levels) {
        if (left <= 0) break;
        const take = Math.min(left, l.qty);
        cost += take * l.price;
        got += take;
        left -= take;
      }
      // deeper than the visible book: remaining size at the worst visible level (never better than the quote)
      if (left > 0 && levels.length) {
        cost += left * levels[levels.length - 1].price;
        got += left;
      }
      if (got > 0) {
        const vwap = cost / got;
        px = o.side === 'buy' ? Math.max(price, vwap) : Math.min(price, vwap);
      }
    }
    if (mode === 'harsh') {
      const spread = Math.max(q.ask - q.bid, 0) || inst.defaultSpread;
      px = o.side === 'buy' ? px + spread : px - spread;
    }
    const f = 10 ** inst.pricePrecision;
    return o.side === 'buy' ? Math.ceil(px * f - 1e-9) / f : Math.floor(px * f + 1e-9) / f;
  }

  private increasingQty(symbol: string, side: 'buy' | 'sell', qty: number): number {
    const pos = this.positions.get(symbol);
    const signed = side === 'buy' ? qty : -qty;
    if (!pos || pos.qty === 0 || Math.sign(pos.qty) === Math.sign(signed)) return qty;
    return Math.max(0, qty - Math.abs(pos.qty));
  }

  fee(inst: Instrument, side: 'buy' | 'sell', qty: number, price: number, liquidity: 'maker' | 'taker'): number {
    const notional = this.notionalUsd(inst, qty, price);
    if (inst.session === 'psx') return psxFeePkr(qty, price) * this.usdPerQuote(inst);
    if (inst.market === 'crypto') return notional * (liquidity === 'maker' ? inst.makerFee : inst.takerFee);
    if (inst.market === 'stock') {
      let f = Math.max(inst.minCommission ?? 0, (inst.commissionPerShare ?? 0) * qty);
      if (this.account.settings.secFees && side === 'sell') f += notional * 0.0000278 + Math.min(qty * 0.000166, 8.3);
      return f;
    }
    return notional * inst.takerFee;
  }

  private fill(o: Order, price: number, liquidity: 'maker' | 'taker') {
    const inst = this.inst(o.symbol);
    const t = this.account.mode === 'live' && this.opts.now ? this.opts.now() : this.time;
    let pos = this.positions.get(o.symbol);
    let qty = o.qty - o.filledQty;

    if (o.reduceOnly) {
      if (!pos || Math.sign(pos.qty) === (o.side === 'buy' ? 1 : -1)) {
        this.cancelOrder(o.id, 'Position already closed');
        return;
      }
      qty = Math.min(qty, Math.abs(pos.qty));
    }

    const leverage = pos ? pos.leverage : o.leverage ?? 1;
    const inc = o.reduceOnly ? 0 : this.increasingQty(o.symbol, o.side, qty);
    const fee = this.fee(inst, o.side, qty, price, liquidity);
    if (inc > 0) {
      const need = this.notionalUsd(inst, inc, price) / leverage + fee;
      const free = this.summary().freeMargin;
      if (need > free + 1e-6) {
        o.status = 'rejected';
        o.rejectReason = `Insufficient margin at fill: need ${need.toFixed(2)} USD, free ${free.toFixed(2)} USD`;
        o.updatedAt = t;
        this.orders.delete(o.id);
        this.emit({ type: 'order', order: o });
        this.notice('error', `${inst.display}: order rejected — insufficient margin.`);
        return;
      }
    }

    const signed = o.side === 'buy' ? qty : -qty;
    const usd = this.usdPerQuote(inst);
    let realized = 0;
    let tradeId = '';
    const closeFees: { trade: Trade; fee: number }[] = [];

    if (!pos || pos.qty === 0) {
      pos = this.openPosition(inst, signed, price, leverage, t);
      tradeId = pos.tradeId;
      this.addFee(pos, fee);
    } else if (Math.sign(pos.qty) === Math.sign(signed)) {
      const tr = this.trades.get(pos.tradeId)!;
      const adverse = pos.qty > 0 ? price < pos.avgPrice : price > pos.avgPrice;
      if (adverse) addFlag(tr, 'averaged_down');
      const newQty = pos.qty + signed;
      pos.avgPrice = (Math.abs(pos.qty) * pos.avgPrice + qty * price) / Math.abs(newQty);
      pos.qty = roundQty(newQty, inst.qtyStep, true);
      tr.entryPrice = pos.avgPrice;
      tr.qty = Math.max(tr.qty, Math.abs(pos.qty));
      tr.openQty = Math.abs(pos.qty);
      tradeId = tr.id;
      this.addFee(pos, fee);
      if (tr.initialStop !== undefined) {
        tr.initialRisk = Math.abs(tr.entryPrice - tr.initialStop) * Math.abs(pos.qty) * usd;
      }
      this.emit({ type: 'trade', trade: tr });
    } else {
      const closeQty = Math.min(qty, Math.abs(pos.qty));
      const remaining = qty - closeQty;
      const tr = this.trades.get(pos.tradeId)!;
      tradeId = tr.id;
      realized = (price - pos.avgPrice) * closeQty * Math.sign(pos.qty) * usd;
      this.account.balance += realized;
      pos.realizedPnl += realized;
      tr.grossPnl += realized;
      tr.pnl += realized;
      const prevExitQty = tr.qty - tr.openQty;
      tr.exitPrice = prevExitQty > 0 && tr.exitPrice !== undefined ? (tr.exitPrice * prevExitQty + price * closeQty) / (prevExitQty + closeQty) : price;
      const closeFee = fee * (closeQty / qty);
      closeFees.push({ trade: tr, fee: closeFee });
      pos.qty = roundQty(pos.qty + Math.sign(signed) * closeQty, inst.qtyStep, true);
      tr.openQty = Math.abs(pos.qty);
      this.emit({ type: 'balance', balance: this.account.balance, reason: 'realized', amount: realized, symbol: o.symbol });
      this.addFee(pos, closeFee);
      if (Math.abs(pos.qty) < EPS) {
        this.closeTrade(pos, tr, t, o.kind);
        pos = undefined;
        if (remaining > EPS) {
          // flip into a new position
          const np = this.openPosition(inst, Math.sign(signed) * remaining, price, o.leverage ?? leverage, t);
          this.addFee(np, fee - closeFee);
        }
      } else {
        this.emit({ type: 'trade', trade: tr });
        // keep protective orders sized to the remaining position
        for (const r of this.orders.values()) {
          if (r.symbol === o.symbol && r.reduceOnly && r.id !== o.id && r.qty > Math.abs(pos.qty)) {
            r.qty = Math.abs(pos.qty);
            this.emit({ type: 'order', order: r });
          }
        }
      }
    }
    void closeFees;

    o.filledQty += qty;
    o.avgFillPrice = price;
    o.status = 'filled';
    o.updatedAt = t;
    this.orders.delete(o.id);
    this.expiries.delete(o.id);

    const fill: Fill = {
      id: this.opts.idGen('f_'),
      accountId: this.account.id,
      orderId: o.id,
      symbol: o.symbol,
      side: o.side,
      qty,
      price,
      fee,
      time: t,
      liquidity,
      realizedPnl: realized,
      kind: o.kind,
      tradeId,
    };
    this.emit({ type: 'fill', fill });
    this.emit({ type: 'order', order: o });
    const cur = this.positions.get(o.symbol) ?? null;
    this.emit({ type: 'position', position: cur, symbol: o.symbol });

    // OCO: cancel siblings
    if (o.ocoGroup) {
      for (const s of [...this.orders.values()]) if (s.ocoGroup === o.ocoGroup && s.id !== o.id) this.cancelOrder(s.id, 'OCO sibling filled');
    }
    // bracket children
    if (o.kind === 'entry' && (o.stopLoss !== undefined || o.takeProfit !== undefined)) {
      const p = this.positions.get(o.symbol);
      if (p) {
        try {
          this.setPositionStops(o.symbol, { sl: o.stopLoss, tp: o.takeProfit });
        } catch (e) {
          this.notice('warn', `Bracket not attached: ${(e as Error).message}`);
        }
      }
    }
  }

  private openPosition(inst: Instrument, signedQty: number, price: number, leverage: number, t: number): Position {
    const equity = this.summary().equity;
    const notional = this.notionalUsd(inst, signedQty, price);
    const trade: Trade = {
      id: this.opts.idGen('t_'),
      accountId: this.account.id,
      symbol: inst.symbol,
      market: inst.market,
      mode: this.account.mode,
      side: signedQty > 0 ? 'long' : 'short',
      status: 'open',
      openedAt: t,
      entryPrice: price,
      qty: Math.abs(signedQty),
      openQty: Math.abs(signedQty),
      pnl: 0,
      grossPnl: 0,
      fees: 0,
      swap: 0,
      leverage,
      equityAtOpen: equity,
      mae: 0,
      mfe: 0,
      flags: [],
    };
    // effective leverage (exposure / equity), not the margin setting, is what hurts
    if (equity > 0 && notional / equity > 10) addFlag(trade, 'high_leverage');
    const lc = this.lastClosed;
    if (lc && lc.pnl < 0 && t - lc.closedAt < 1800 && notional > lc.notional * 1.5) addFlag(trade, 'revenge_size');
    this.tradeNotional.set(trade.id, notional);
    this.rollDay(t);
    this.discipline.tradesToday++;
    const pos: Position = {
      symbol: inst.symbol,
      qty: roundQty(signedQty, inst.qtyStep, true),
      avgPrice: price,
      leverage,
      openedAt: t,
      tradeId: trade.id,
      realizedPnl: 0,
      fees: 0,
      swap: 0,
    };
    this.positions.set(inst.symbol, pos);
    this.trades.set(trade.id, trade);
    this.scheduleRollover(inst, pos, t);
    this.emit({ type: 'trade_opened', trade });
    return pos;
  }

  private addFee(pos: Position, fee: number) {
    if (fee <= 0) return;
    this.account.balance -= fee;
    pos.fees += fee;
    const tr = this.trades.get(pos.tradeId);
    if (tr) {
      tr.fees += fee;
      tr.pnl -= fee;
    }
    this.emit({ type: 'balance', balance: this.account.balance, reason: 'fee', amount: -fee, symbol: pos.symbol });
  }

  private closeTrade(pos: Position, tr: Trade, t: number, kind: OrderKind | 'reset' | 'replay_end') {
    tr.status = 'closed';
    tr.closedAt = t;
    tr.openQty = 0;
    if (tr.initialStop === undefined) addFlag(tr, 'no_stop');
    if (tr.initialRisk && tr.initialRisk > 0) tr.rMultiple = tr.pnl / tr.initialRisk;
    tr.exitReason =
      kind === 'sl' ? 'sl' : kind === 'tp' ? 'tp' : kind === 'liquidation' ? 'liquidation' : kind === 'close' ? 'manual' : kind === 'reset' ? 'reset' : kind === 'replay_end' ? 'replay_end' : 'order';
    if (kind === 'liquidation') addFlag(tr, 'liquidated');
    this.positions.delete(pos.symbol);
    this.trades.delete(tr.id);
    delete this.nextRollover[pos.symbol];
    this.lastClosed = { closedAt: t, pnl: tr.pnl, notional: this.tradeNotional.get(tr.id) ?? 0 };
    if (kind !== 'reset' && kind !== 'replay_end') {
      if (tr.pnl < 0) {
        this.discipline.lossStreak++;
        this.discipline.lastLossAt = t;
      } else if (tr.pnl > 0) this.discipline.lossStreak = 0;
    }
    this.tradeNotional.delete(tr.id);
    // cancel leftover protective orders
    for (const o of [...this.orders.values()]) if (o.symbol === pos.symbol && o.reduceOnly) this.cancelOrder(o.id, 'Position closed');
    this.emit({ type: 'trade_closed', trade: tr });
  }

  // ---------------------------------------------------------------- financing

  private scheduleRollover(inst: Instrument, pos: Position, t: number) {
    const model = inst.financing ?? 'none';
    if (model === 'none') {
      delete this.nextRollover[pos.symbol];
      return;
    }
    if (model === 'funding') {
      // spot crypto (no leverage) has no funding; perps and CFD-style metals/energy always do
      if (inst.market === 'crypto' && pos.leverage <= 1 && !inst.perp) return;
      this.nextRollover[pos.symbol] = this.nextFundingAfter(inst, t);
    } else if (model === 'swap') this.nextRollover[pos.symbol] = nextForexRollover(t);
    else this.nextRollover[pos.symbol] = nextStockRollover(t);
  }

  private nextFundingAfter(inst: Instrument, t: number): number {
    const iv = inst.fundingIntervalSec ?? 28800;
    const anchor = inst.nextFundingTime;
    if (anchor === undefined) return nextFunding(t);
    if (anchor > t) return anchor - Math.floor((anchor - t - 1) / iv) * iv;
    return anchor + (Math.floor((t - anchor) / iv) + 1) * iv;
  }

  private applyRollovers(t: number) {
    if (!this.account.settings.swaps) return;
    for (const pos of this.positions.values()) {
      const inst = this.inst(pos.symbol);
      let next: number | undefined = this.nextRollover[pos.symbol];
      if (next === undefined) {
        // live financing may arrive after the position opened
        this.scheduleRollover(inst, pos, t);
        continue;
      }
      let guard = 0;
      while (next !== undefined && t >= next && guard++ < 1000) {
        const notional = this.notionalUsd(inst, pos.qty, this.markPrice(pos));
        let amount = 0;
        let label = '';
        const model = inst.financing ?? 'none';
        if (model === 'none') {
          next = undefined;
        } else if (model === 'swap') {
          const wd = zonedParts(next, 'America/New_York').weekday;
          const days = inst.swapDays ? inst.swapDays[wd] ?? 0 : inst.market === 'commodity' ? commodityRolloverDays(next) : rolloverDays(next);
          const h = this.opts.financing?.(inst, next);
          amount = notional * ((pos.qty > 0 ? h?.swapLong ?? inst.swapLong : h?.swapShort ?? inst.swapShort) / 365) * days;
          label = 'swap';
          next = nextForexRollover(next);
        } else if (model === 'funding') {
          amount = -Math.sign(pos.qty) * notional * (this.opts.financing?.(inst, next)?.fundingRate ?? inst.fundingRate ?? 0);
          label = 'funding';
          next = this.nextFundingAfter(inst, next);
        } else {
          // stock margin: interest on the borrowed portion only (Alpaca accrues on a 360-day year)
          const hm = this.opts.financing?.(inst, next);
          if (pos.qty > 0) amount = notional * (1 - 1 / pos.leverage) * ((hm?.swapLong ?? inst.swapLong) / 360);
          else amount = notional * (inst.swapShort / 360);
          label = pos.qty > 0 ? 'margin interest' : 'borrow fee';
          next = nextStockRollover(next);
        }
        if (amount !== 0) {
          this.account.balance += amount;
          pos.swap += amount;
          const tr = this.trades.get(pos.tradeId);
          if (tr) {
            tr.swap += amount;
            tr.pnl += amount;
          }
          this.emit({ type: 'balance', balance: this.account.balance, reason: label, amount, symbol: pos.symbol });
        }
      }
      if (next === undefined) delete this.nextRollover[pos.symbol];
      else this.nextRollover[pos.symbol] = next;
    }
  }

  // ---------------------------------------------------------------- risk

  private checkMargin() {
    const s = this.summary();
    if (s.marginLevel === null) {
      this.marginCalled = false;
      return;
    }
    const { marginCallLevel, stopOutLevel } = this.account.settings;
    if (s.marginLevel < marginCallLevel && !this.marginCalled) {
      this.marginCalled = true;
      this.emit({ type: 'margin_call', marginLevel: s.marginLevel });
    } else if (s.marginLevel >= marginCallLevel) this.marginCalled = false;

    let guard = 0;
    let level: number | null = s.marginLevel;
    while (level !== null && level < stopOutLevel && this.positions.size > 0 && guard++ < 50) {
      // close the worst position first, like real brokers
      const worst = [...this.positions.values()].sort((a, b) => this.unrealized(a) - this.unrealized(b))[0];
      const q = this.quotes.get(worst.symbol);
      if (!q) break;
      this.emit({ type: 'liquidation', symbol: worst.symbol, marginLevel: level });
      const o: Order = {
        id: this.opts.idGen('o_'),
        accountId: this.account.id,
        symbol: worst.symbol,
        side: worst.qty > 0 ? 'sell' : 'buy',
        type: 'market',
        qty: Math.abs(worst.qty),
        tif: 'GTC',
        status: 'open',
        kind: 'liquidation',
        reduceOnly: true,
        filledQty: 0,
        createdAt: this.time,
        updatedAt: this.time,
      };
      this.orders.set(o.id, o);
      this.fill(o, worst.qty > 0 ? q.bid : q.ask, 'taker');
      this.notice('error', `Stop-out: ${worst.symbol} position liquidated at margin level ${(level * 100).toFixed(0)}%.`);
      level = this.summary().marginLevel;
    }
  }

  // ---------------------------------------------------------------- lifecycle

  /** Close everything at the current mark (no slippage/fees) – used by reset and replay end. */
  flatten(reason: 'reset' | 'replay_end') {
    for (const o of [...this.orders.values()]) this.cancelOrder(o.id, reason === 'reset' ? 'Account reset' : 'Replay ended');
    for (const pos of [...this.positions.values()]) {
      const tr = this.trades.get(pos.tradeId);
      const inst = this.inst(pos.symbol);
      const price = this.markPrice(pos);
      const pnl = (price - pos.avgPrice) * pos.qty * this.usdPerQuote(inst);
      this.account.balance += pnl;
      if (tr) {
        tr.grossPnl += pnl;
        tr.pnl += pnl;
        tr.exitPrice = price;
        this.closeTrade(pos, tr, this.now(), reason);
      } else this.positions.delete(pos.symbol);
      this.emit({ type: 'position', position: null, symbol: pos.symbol });
    }
  }

  reset(balance?: number) {
    this.flatten('reset');
    this.account.balance = balance ?? this.account.startingBalance;
    if (balance) this.account.startingBalance = balance;
    this.lastClosed = undefined;
    this.discipline = { day: -1, dayStartEquity: 0, tradesToday: 0, lossStreak: 0, lastLossAt: 0 };
    this.emit({ type: 'balance', balance: this.account.balance, reason: 'reset', amount: 0 });
  }

  serialize(): BrokerState {
    return {
      account: this.account,
      orders: [...this.orders.values()],
      positions: [...this.positions.values()],
      openTrades: [...this.trades.values()],
      lastClosed: this.lastClosed,
      nextRollover: this.nextRollover,
      time: this.time,
      discipline: this.discipline,
    };
  }

  setTime(t: number) {
    this.time = t;
  }
}

function mid(q: Quote) {
  return (q.bid + q.ask) / 2;
}

function addFlag(t: Trade, f: TradeFlag) {
  if (!t.flags.includes(f)) t.flags.push(f);
}

export function roundQty(q: number, step: number, signed = false): number {
  const decimals = Math.max(0, Math.ceil(-Math.log10(step) - 1e-9));
  const sign = Math.sign(q);
  const a = Math.abs(q);
  const r = Math.round(a / step) * step;
  const v = Number(r.toFixed(Math.min(decimals, 12)));
  return signed ? sign * v : v;
}
