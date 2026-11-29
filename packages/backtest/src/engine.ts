/**
 * Event-driven backtester on top of the real paper broker.
 *
 * The same Broker that runs the live paper account fills every order here, so a backtest pays the same
 * spread, slippage, commissions, SEC fees, swaps/funding, margin calls and stop-outs. There is no second,
 * friendlier cost model to drift away from reality.
 *
 * Timing (no lookahead):
 *   1. bar i closes → strategy.onBar(i) sees bars 0..i only and queues actions
 *   2. bar i+1 opens → queued actions execute against the open price (gaps included)
 *   3. bar i+1 is walked intrabar → resting entries, stops and targets fill on that path
 *   4. bar i+1 closes → equity is marked, onBar(i+1) …
 */
import { Broker, DEFAULT_SETTINGS, OrderError, sizeForRisk } from '@trader/engine';
import { type Dividend, replaySpread, statsVsHold } from '@trader/shared';
import { barReturn, COST_SENSITIVITY_NOTE, ExecutionCostSensitivity } from './cost-sensitivity.ts';
import { seriesView } from './series.ts';
import {
  type Account,
  type Candle,
  type Instrument,
  type OrderRequest,
  type Quote,
  type Series,
  type TickTape,
  atr as atrSeries,
  barPath,
  bollinger,
  bootstrapMeanCI,
  ema as emaSeries,
  macd as macdSeries,
  maxDrawdownPct,
  moments,
  monteCarloTrades,
  nextFunding,
  probabilisticSharpe,
  resolveInstrument,
  rsi as rsiSeries,
  sharpe,
  sma as smaSeries,
  sortino,
  stdev as stdevSeries,
  stochastic,
  levelDepthFromTape,
  tapeIndex,
  tfSeconds,
  ulcerIndex,
  vwap as vwapSeries,
} from '@trader/shared';
import type {
  BacktestConfig,
  BacktestMetrics,
  BacktestResult,
  BacktestTrade,
  BarContext,
  EntryRequest,
  EquityPoint,
  Indicators,
  Params,
  PositionView,
  Strategy,
  AssetView,
} from './types.ts';

export interface RunOptions {
  symbol: string;
  tf: string;
  /** instrument override (e.g. with live financing applied); default the catalog instrument */
  inst?: Instrument;
  params?: Partial<Params>;
  /** Additional symbols, with timestamps representing bar opens at `tf`. */
  assets?: Record<string, Candle[]>;
  pythonTimeoutMs?: number;
  config?: BacktestConfig;
  /** conversion series (e.g. USDJPY daily) so non-USD quotes convert at the rate of the day, not 1:1 */
  fx?: Record<string, Candle[]>;
  /** historical financing at settlement time t (from @trader/data historicalFinancing); default: catalog rate */
  financing?: { at: (t: number) => { fundingRate?: number; fundingBeforeFirst?: boolean; swapLong?: number; swapShort?: number } | undefined; source: string; note?: string };
  /** called once per custom indicator the strategy uses (the lookahead audit checks them for repainting) */
  onCustom?: (name: string, compute: (candles: readonly Candle[]) => (number | null)[]) => void;
  /** cash dividends (per share, quote currency) with ex-dates: credited on the ex-date for total return */
  dividends?: Dividend[];
}

const IMPACT = new Set(['stock', 'crypto']);

/**
 * Causal liquidity: average daily volume and daily volatility from the 20 complete UTC days *before*
 * the day of `t` — never the current day's volume, which a real trader could not know yet.
 */
export function liquidityModel(candles: readonly Candle[], days = 20): (t: number) => { adv: number; dailyVol: number } | undefined {
  const dayVol: number[] = [];
  const dayClose: number[] = [];
  const dayIdx: number[] = [];
  for (const c of candles) {
    const d = Math.floor(c.time / 86400);
    if (dayIdx[dayIdx.length - 1] !== d) {
      dayIdx.push(d);
      dayVol.push(0);
      dayClose.push(c.close);
    }
    dayVol[dayVol.length - 1] += c.volume || 0;
    dayClose[dayClose.length - 1] = c.close;
  }
  const memo = new Map<number, { adv: number; dailyVol: number } | undefined>();
  return (t) => {
    const d = Math.floor(t / 86400);
    if (memo.has(d)) return memo.get(d);
    // index of the first day >= d
    let lo = 0;
    let hi = dayIdx.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (dayIdx[mid] < d) lo = mid + 1;
      else hi = mid;
    }
    const end = lo; // days [end-days, end) are complete and in the past
    const start = Math.max(0, end - days);
    let out: { adv: number; dailyVol: number } | undefined;
    if (end - start >= 5) {
      let v = 0;
      for (let k = start; k < end; k++) v += dayVol[k];
      const rets: number[] = [];
      for (let k = Math.max(1, start); k < end; k++) if (dayClose[k - 1] > 0) rets.push(Math.log(dayClose[k] / dayClose[k - 1]));
      const m = rets.reduce((a, b) => a + b, 0) / Math.max(1, rets.length);
      const sd = rets.length > 1 ? Math.sqrt(rets.reduce((a, r) => a + (r - m) ** 2, 0) / (rets.length - 1)) : 0;
      const adv = v / (end - start);
      out = adv > 0 && sd > 0 ? { adv, dailyVol: sd } : undefined;
    }
    memo.set(d, out);
    return out;
  };
}

export function defaultParams(s: Strategy<any>): Params {
  const p: Params = {};
  for (const [k, spec] of Object.entries(s.params)) p[k] = spec.default;
  return p;
}

export function warmupBars(s: Strategy<any>, p: Params): number {
  if (s.warmup) return Math.max(1, Math.ceil(s.warmup(p)));
  const ints = Object.values(p).filter((v): v is number => typeof v === 'number' && Number.isInteger(v) && v > 1);
  return (ints.length ? Math.max(...ints) : 1) + 1;
}

type Action = () => void;

export function runBacktest(candles: Candle[], strategy: Strategy<any>, opts: RunOptions): BacktestResult {
  const lifecycle = strategy as Strategy<any> & { beginRun?: (opts: RunOptions) => void; endRun?: () => void };
  lifecycle.beginRun?.(opts);
  try { return runBacktestInner(candles, strategy, opts); }
  finally { lifecycle.endRun?.(); }
}

function runBacktestInner(candles: Candle[], strategy: Strategy<any>, opts: RunOptions): BacktestResult {
  const cfg = {
    balance: opts.config?.balance ?? 10000,
    risk: opts.config?.risk ?? 0.01,
    leverage: opts.config?.leverage ?? 0,
    slippage: opts.config?.slippage ?? 'realistic',
    costMultiplier: opts.config?.costMultiplier ?? 1,
    rebalance: opts.config?.rebalance ?? 'none',
    limitFill: opts.config?.limitFill ?? 'through',
    fill: opts.config?.fill ?? 'next_open',
    financing: opts.config?.financing ?? true,
    tradeFrom: opts.config?.tradeFrom ?? 0,
    closeAtEnd: opts.config?.closeAtEnd ?? true,
    fast: opts.config?.fast ?? false,
    impact: opts.config?.impact ?? true,
    dividends: opts.config?.dividends ?? true,
  };
  const params: Params = { ...defaultParams(strategy), ...(opts.params as Params) };
  let inst: Instrument = opts.inst ?? resolveInstrument(opts.symbol);
  if (cfg.rebalance !== 'none' && (!inst.perp || (cfg.rebalance !== 'daily' && cfg.rebalance !== 'weekly'))) throw new Error('daily and weekly exposure rebalancing require a perpetual instrument');
  if (!cfg.financing) inst = { ...inst, financing: 'none' };
  const depth = opts.config?.publicBooks?.[inst.symbol];
  const spreadAt = (price: number) => replaySpread(price, inst.defaultSpread, opts.config?.spread, depth);
  const tfSec = tfSeconds(opts.tf);
  const n = candles.length;
  const warnings: string[] = [];
  if (n < 2) throw new Error(`not enough bars to backtest (${n})`);

  const leverage = cfg.leverage > 0 ? cfg.leverage : DEFAULT_SETTINGS.defaultLeverage[inst.market];
  const account: Account = {
    id: 'backtest',
    name: 'Backtest',
    mode: 'replay',
    startingBalance: cfg.balance,
    balance: cfg.balance,
    createdAt: candles[0].time,
    settings: {
      ...DEFAULT_SETTINGS,
      slippage: cfg.slippage,
      limitFill: cfg.limitFill,
      swaps: cfg.financing,
      impact: { ...DEFAULT_SETTINGS.impact!, enabled: cfg.impact },
      calibration: opts.config?.calibration,
      queue: opts.config?.ticks && opts.config.queueFactor !== false ? { factor: Math.max(0, opts.config?.queueFactor ?? 1) } : undefined,
      defaultLeverage: { ...DEFAULT_SETTINGS.defaultLeverage, [inst.market]: leverage },
      maxLeverage: { ...DEFAULT_SETTINGS.maxLeverage, [inst.market]: Math.max(leverage, DEFAULT_SETTINGS.maxLeverage[inst.market]) },
    },
  };
  let seq = 0;
  const liquidity = liquidityModel(candles);
  const broker = new Broker(
    { account },
    {
      costMultiplier: 1,
      replayBooks: opts.config?.publicBooks,
      instrument: () => inst,
      rng: () => 0.5,
      idGen: (p) => `${p}${++seq}`,
      financing: opts.financing ? (_i, t) => opts.financing!.at(t) : undefined,
      liquidity: (_s, t) => liquidity(t),
    },
  );
  const usdPerQuote = () => broker.usdPerQuote(inst);
  const executionCosts = new ExecutionCostSensitivity(cfg.costMultiplier);

  // ---- bookkeeping
  let bar = 0; // bar currently being walked / just closed
  const orderTag = new Map<string, string | undefined>();
  type EntrySizing = { mode: 'stopRisk' | 'notional' | 'explicitQty'; fraction?: number };
  const entrySizing = new Map<string, EntrySizing>();
  const filledEntries = { stopRisk: 0, notional: 0, explicitQty: 0 };
  const sizingRanges = { stopRisk: null as [number, number] | null, notional: null as [number, number] | null };
  const recordSizing = (sizing: EntrySizing) => {
    filledEntries[sizing.mode]++;
    if (sizing.mode === 'explicitQty' || sizing.fraction === undefined) return;
    const range = sizingRanges[sizing.mode];
    sizingRanges[sizing.mode] = range ? [Math.min(range[0], sizing.fraction), Math.max(range[1], sizing.fraction)] : [sizing.fraction, sizing.fraction];
  };
  const tradeMeta = new Map<string, { tag?: string; entryBar: number }>();
  const closed: BacktestTrade[] = [];
  const entryExpiry = new Map<string, number>();
  let rejected = 0;
  let exposureTarget: { tradeId: string; ratio: number; entryBar: number } | undefined;
  let maxExposureToTarget: number | null = null;
  let rebalanceOrders = 0;
  let missedRebalances = 0;
  let fundingNetUsd = 0;
  let peakAbsoluteCumulativeFundingUsd = 0;
  broker.on((e) => {
    if (e.type === 'fill') executionCosts.record(e.fill, usdPerQuote(), broker.positions.get(e.fill.symbol));
    if (inst.perp && e.type === 'balance' && e.reason === 'funding') {
      fundingNetUsd += e.amount;
      peakAbsoluteCumulativeFundingUsd = Math.max(peakAbsoluteCumulativeFundingUsd, Math.abs(fundingNetUsd));
    }
    if (inst.perp && e.type === 'fill' && e.fill.kind === 'entry') {
      const p = broker.positions.get(inst.symbol);
      if (p && exposureTarget?.tradeId !== p.tradeId) {
        const equity = broker.summary().equity;
        if (equity > 0) exposureTarget = { tradeId: p.tradeId, entryBar: bar, ratio: broker.notionalUsd(inst, p.qty, e.fill.mid ?? e.fill.price) / equity };
      }
    }
    if (e.type === 'fill' && e.fill.kind === 'entry') {
      const sizing = entrySizing.get(e.fill.orderId);
      if (sizing) {
        recordSizing(sizing);
        entrySizing.delete(e.fill.orderId);
      }
    }
    if (e.type === 'fill' && e.fill.kind === 'entry' && orderTag.has(e.fill.orderId) && !tradeMeta.has(e.fill.tradeId)) {
      tradeMeta.set(e.fill.tradeId, { tag: orderTag.get(e.fill.orderId), entryBar: bar });
    } else if (e.type === 'trade_closed') {
      const meta = tradeMeta.get(e.trade.id);
      const t = e.trade;
      closed.push({ ...t, exitReason: t.exitReason === 'manual' ? 'signal' : t.exitReason, tag: meta?.tag, entryBar: meta?.entryBar ?? bar, exitBar: bar, ret: t.equityAtOpen > 0 ? t.pnl / t.equityAtOpen : 0 });
    } else if (e.type === 'order' && e.order.status === 'rejected') rejected++;
  });

  // ---- data accessors
  const { ind, idx } = seriesView(candles, () => bar, opts.onCustom);
  const assetViews = new Map<string, AssetView>();
  for (const [symbol, cs] of Object.entries(opts.assets ?? {})) {
    for (let i = 1; i < cs.length; i++) if (cs[i].time <= cs[i - 1].time) throw new Error(`${symbol}: asset timestamps must be strictly increasing`);
    // Binary search the latest asset bar whose close is no later than the main close.
    const barOf = () => {
      const cutoff = candles[bar].time + tfSec;
      let lo = 0, hi = cs.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (cs[mid].time + tfSec <= cutoff) lo = mid + 1; else hi = mid; }
      return lo - 1;
    };
    const get = (back = 0) => {
      if (!Number.isInteger(back) || back < 0) throw new Error('lookahead: back must be a non-negative integer');
      const k = barOf() - back;
      if (k < 0) throw new Error(`${symbol}: no closed bar ${back} back yet`);
      return cs[k];
    };
    const sv = seriesView(cs, barOf);
    // Unlike the main series, an asset has a different clock; custom functions receive
    // only its closed prefix so they cannot inspect later asset bars.
    sv.ind.custom = (_name, compute, back = 0) => {
      if (!Number.isInteger(back) || back < 0) throw new Error('lookahead: back must be a non-negative integer');
      const end = barOf() + 1;
      return end - back > 0 ? compute(cs.slice(0, end).map(c => ({ ...c })))[end - back - 1] ?? null : null;
    };
    assetViews.set(symbol, {
      get bars() { return barOf() + 1; },
      open: b => get(b).open, high: b => get(b).high, low: b => get(b).low,
      close: b => get(b).close, volume: b => get(b).volume,
      candle: b => ({ ...get(b) }),
      highest: (n, b = 0) => { if (!Number.isInteger(b) || b < 0) throw new Error('lookahead: back must be a non-negative integer'); return Math.max(...Array.from({ length: Math.min(n, Math.max(0, barOf() - b + 1)) }, (_, j) => get(b + j).high)); },
      lowest: (n, b = 0) => { if (!Number.isInteger(b) || b < 0) throw new Error('lookahead: back must be a non-negative integer'); return Math.min(...Array.from({ length: Math.min(n, Math.max(0, barOf() - b + 1)) }, (_, j) => get(b + j).low)); },
      ind: sv.ind,
    });
  }

  // ---- orders
  let queue: Action[] = [];
  const state: Record<string, unknown> = {};
  const plots: Record<string, (number | null)[]> = {};
  const canEnter = () => (cfg.fill === 'next_open' ? bar + 1 >= cfg.tradeFrom : bar >= cfg.tradeFrom);
  const run = (a: Action) => (cfg.fill === 'close' ? a() : queue.push(a));
  const guard = (a: Action) => () => {
    try {
      a();
    } catch (e) {
      if (!(e instanceof OrderError)) throw e;
      rejected++;
      if (warnings.length < 20) warnings.push(`bar ${bar}: ${e.message}`);
    }
  };

  const sizeFor = (req: EntryRequest, side: 'buy' | 'sell', ref: number): number => {
    if (req.qty !== undefined) return req.qty;
    const eq = broker.summary().equity;
    let qty: number;
    if (req.stop !== undefined) qty = sizeForRisk(inst, ref, req.stop, eq * (req.risk ?? cfg.risk), usdPerQuote());
    else qty = (eq * (req.notional ?? 1)) / (ref * usdPerQuote());
    // never ask for more than the margin allows (leave room for the fee)
    const maxQty = (broker.summary().freeMargin * leverage * 0.995) / (ref * usdPerQuote());
    qty = Math.min(qty, maxQty);
    if (depth && (!req.type || req.type === 'market')) qty = broker.affordableReplayMarketQty(inst.symbol, side, qty, leverage);
    const step = inst.qtyStep;
    qty = Math.floor(qty / step + 1e-9) * step;
    return Number(qty.toFixed(12));
  };

  const signals: { bar: number; action: string }[] = [];
  const enter = (side: 'buy' | 'sell', req: EntryRequest = {}) => {
    if (!canEnter()) return;
    signals.push({ bar, action: `${side}:${req.type ?? 'market'}:${req.price ?? ''}:${req.stop ?? ''}:${req.target ?? ''}` });
    const signalBar = bar;
    run(
      guard(() => {
        const pos = broker.positions.get(inst.symbol);
        if (pos && Math.sign(pos.qty) === (side === 'buy' ? 1 : -1)) return; // already in that direction
        if (pos) broker.closePosition(inst.symbol); // reverse
        const q = broker.quotes.get(inst.symbol)!;
        const type = req.type ?? 'market';
        const ref = type === 'market' ? (side === 'buy' ? q.ask : q.bid) : req.price!;
        if (type !== 'market' && !(req.price! > 0)) throw new OrderError(`${type} entry needs a price`);
        if (req.stop !== undefined && (side === 'buy' ? req.stop >= ref : req.stop <= ref)) {
          throw new OrderError(`stop ${req.stop} is on the wrong side of entry ${ref} (price gapped through it)`);
        }
        const qty = sizeFor(req, side, ref);
        if (!(qty >= inst.minQty)) throw new OrderError(`position size rounds to 0 (risk too small for ${inst.display} at this price)`);
        const order: OrderRequest = {
          symbol: inst.symbol,
          side,
          type: type === 'stop' ? 'stop' : type,
          qty,
          price: type === 'limit' ? req.price : undefined,
          stopPrice: type === 'stop' ? req.price : undefined,
          stopLoss: req.stop,
          takeProfit: req.target,
          kind: 'entry',
        };
        const sizing: EntrySizing = req.qty !== undefined ? { mode: 'explicitQty' }
          : req.stop !== undefined ? { mode: 'stopRisk', fraction: req.risk ?? cfg.risk }
          : { mode: 'notional', fraction: req.notional ?? 1 };
        const o = broker.placeOrder(order);
        if (o.filledQty > 0) recordSizing(sizing);
        else if (o.status === 'open') entrySizing.set(o.id, sizing);
        orderTag.set(o.id, req.tag);
        if (o.status === 'filled' && !tradeMeta.has(broker.positions.get(inst.symbol)?.tradeId ?? '')) {
          const tid = broker.positions.get(inst.symbol)?.tradeId;
          if (tid) tradeMeta.set(tid, { tag: req.tag, entryBar: bar });
        }
        if (o.status === 'open' && req.expireBars) entryExpiry.set(o.id, signalBar + req.expireBars);
      }),
    );
  };

  const positionView = (): PositionView | null => {
    const p = broker.positions.get(inst.symbol);
    if (!p) return null;
    const t = broker.trades.get(p.tradeId);
    const meta = tradeMeta.get(p.tradeId);
    return {
      side: p.qty > 0 ? 'long' : 'short',
      qty: Math.abs(p.qty),
      entry: p.avgPrice,
      bars: bar - (meta?.entryBar ?? bar),
      unrealized: broker.unrealized(p),
      stop: t?.currentStop,
      target: t?.takeProfit,
    };
  };
  const pendingEntries = () => [...broker.orders.values()].filter((o) => o.kind === 'entry').length;

  const ctx: BarContext = {
    get i() {
      return bar;
    },
    get time() {
      return candles[bar].time;
    },
    params,
    inst,
    open: (b) => candles[idx(b)].open,
    high: (b) => candles[idx(b)].high,
    low: (b) => candles[idx(b)].low,
    close: (b) => candles[idx(b)].close,
    volume: (b) => candles[idx(b)].volume,
    candle: (b) => candles[idx(b)],
    highest: (len, b = 0) => {
      if (!Number.isInteger(b) || b < 0) throw new Error('lookahead: back must be a non-negative integer');
      let h = -Infinity;
      for (let j = Math.max(0, bar - b - len + 1); j <= bar - b; j++) h = Math.max(h, candles[j].high);
      return h;
    },
    lowest: (len, b = 0) => {
      if (!Number.isInteger(b) || b < 0) throw new Error('lookahead: back must be a non-negative integer');
      let l = Infinity;
      for (let j = Math.max(0, bar - b - len + 1); j <= bar - b; j++) l = Math.min(l, candles[j].low);
      return l;
    },
    ind,
    asset: (symbol) => {
      const view = assetViews.get(symbol);
      if (!view) throw new Error(`asset ${symbol} was not supplied`);
      return view;
    },
    get position() {
      return positionView();
    },
    get equity() {
      return broker.summary().equity;
    },
    get balance() {
      return broker.account.balance;
    },
    get pendingEntries() {
      return pendingEntries();
    },
    buy: (r) => enter('buy', r),
    sell: (r) => enter('sell', r),
    exit: () => (
      signals.push({ bar, action: 'exit' }),
      run(
        guard(() => {
          if (broker.positions.has(inst.symbol)) broker.closePosition(inst.symbol);
        }),
      )
    ),
    setStops: (s) =>
      guard(() => {
        if (!broker.positions.has(inst.symbol)) return;
        broker.setPositionStops(inst.symbol, { sl: s.stop, tp: s.target });
      })(),
    cancelEntries: () =>
      run(() => {
        for (const o of [...broker.orders.values()]) if (o.kind === 'entry') broker.cancelOrder(o.id, 'strategy cancelled');
      }),
    state,
    plot: (name, v) => {
      (plots[name] ??= new Array(n).fill(null))[bar] = v;
    },
  };

  // ---- intrabar paths
  const magnifier = opts.config?.magnifier?.length ? opts.config.magnifier : undefined;
  let mPtr = 0;
  type Step = { price: number; time: number; kind: 'open' | 'path'; qty?: number; aggressor?: 'buy' | 'sell' };
  const tape: TickTape | undefined = opts.config?.ticks?.length ? opts.config.ticks : undefined;
  let tickBars = 0;
  let tickMismatch = 0;
  let queueDepth: number | undefined;
  let prevRange: [number, number] | null = null;
  const tickPath = (c: Candle): Step[] | null => {
    if (!tape) return null;
    const a = tapeIndex(tape, c.time);
    const b = tapeIndex(tape, c.time + tfSec);
    // depth for this bar comes from the previous bar's prints only (causal)
    queueDepth = prevRange ? levelDepthFromTape(tape, prevRange[0], prevRange[1]) ?? queueDepth : queueDepth;
    prevRange = b > a ? [a, b] : prevRange;
    if (b <= a) return null;
    tickBars++;
    let hi = -Infinity;
    let lo = Infinity;
    const out: Step[] = [{ price: c.open, time: c.time, kind: 'open' }];
    for (let k = a; k < b; k++) {
      const p = tape.price[k];
      if (p > hi) hi = p;
      if (p < lo) lo = p;
      out.push({ price: p, time: tape.time[k], kind: 'path', qty: tape.qty[k], aggressor: tape.buy[k] ? 'buy' : 'sell' });
    }
    const tol = (inst.tickSize || 1e-9) * 1.5;
    if (Math.abs(hi - c.high) > tol || Math.abs(lo - c.low) > tol || Math.abs(tape.price[a] - c.open) > tol) tickMismatch++;
    return out;
  };
  const pathOf = (c: Candle): Step[] => {
    const tp = tickPath(c);
    if (tp) return tp;
    if (magnifier) {
      while (mPtr < magnifier.length && magnifier[mPtr].time < c.time) mPtr++;
      const subs: Candle[] = [];
      let k = mPtr;
      while (k < magnifier.length && magnifier[k].time < c.time + tfSec) subs.push(magnifier[k++]);
      if (subs.length) {
        const out: { price: number; time: number; kind: 'open' | 'path' }[] = [];
        for (const s of subs) {
          const subSec = (k < magnifier.length ? Math.min(magnifier[k].time, c.time + tfSec) : c.time + tfSec) - s.time;
          for (const st of barPath(s)) out.push({ price: st.price, time: s.time + st.frac * Math.max(1, Math.min(subSec, tfSec)), kind: st.kind });
        }
        out[0] = { price: c.open, time: c.time, kind: 'open' }; // the bar's own open is authoritative
        return out;
      }
    }
    return barPath(c).map((st) => ({ price: st.price, time: c.time + st.frac * tfSec, kind: st.kind }));
  };
  const tick = (price: number, time: number, kind: 'open' | 'path', st?: Step) => {
    const spread = spreadAt(price);
    const qt: Quote = { symbol: inst.symbol, bid: price - spread / 2, ask: price + spread / 2, last: price, time, kind, synthSpread: true };
    if (st?.qty !== undefined) {
      qt.tradeQty = st.qty;
      qt.aggressor = st.aggressor;
      qt.levelDepth = queueDepth;
    }
    broker.onQuote(qt);
  };

  // ---- main loop
  const warm = Math.min(warmupBars(strategy, params), n - 1);
  const equity: EquityPoint[] = [];
  const startBar = Math.max(0, Math.min(cfg.tradeFrom, n - 1));
  // the benchmark buys at the open of the first traded bar, the same price a signal from the warm-up fills at, so the
  // two curves start from the same balance at the same moment (a close-based base made the strategy start ahead)
  const holdBase = candles[startBar].open;
  // dividends: credited to the position held into the ex-date, and reinvested in the buy-and-hold benchmark
  const divs = opts.config?.dividends === false ? [] : [...(opts.dividends ?? [])].sort((a, b) => a.exTime - b.exTime);
  let divPtr = 0;
  while (divPtr < divs.length && divs[divPtr].exTime <= candles[0].time) divPtr++;
  let holdFactor = 1;
  let holdFundingFactor = 1;
  let holdWipedOut = false;
  let holdNextFunding: number | undefined;
  let missingHoldFunding = 0;
  const fundingAfter = (t: number) => {
    const interval = inst.fundingIntervalSec ?? 28800;
    const anchor = inst.nextFundingTime;
    if (anchor === undefined) return nextFunding(t);
    return anchor > t ? anchor - Math.floor((anchor - t - 1) / interval) * interval : anchor + (Math.floor((t - anchor) / interval) + 1) * interval;
  };
  let divCash = 0;
  let divCount = 0;
  let ambiguous = 0;
  const fxPtr = new Map(Object.keys(opts.fx ?? {}).map((k) => [k, -1]));
  const fxTick = (t: number) => {
    for (const [k, cs] of Object.entries(opts.fx ?? {})) {
      let j = fxPtr.get(k)!;
      while (j + 1 < cs.length && cs[j + 1].time < t) j++;
      fxPtr.set(k, j);
      const c0 = j >= 0 ? cs[j] : cs[0];
      if (c0) broker.quotes.set(k, { symbol: k, bid: c0.close, ask: c0.close, last: c0.close, time: t, kind: 'path', synthSpread: true });
    }
  };
  const periodAt = (t: number) => {
    const day = Math.floor(t / 86400);
    return cfg.rebalance === 'weekly' ? Math.floor((day + 3) / 7) : day; // Monday UTC
  };
  const rebalanceAtOpen = (price: number) => {
    const p = broker.positions.get(inst.symbol);
    if (!p || exposureTarget?.tradeId !== p.tradeId || exposureTarget.entryBar === bar) return;
    const { equity, freeMargin } = broker.summary();
    const unitUsd = broker.notionalUsd(inst, 1, price);
    if (!(equity > 0 && unitUsd > 0)) return;
    const current = Math.abs(p.qty);
    const desired = Math.max(inst.minQty, equity * exposureTarget.ratio / unitUsd);
    const diff = desired - current;
    // Leave margin for fees and round toward the existing position.
    const allowed = diff > 0 ? Math.min(diff, Math.max(0, freeMargin) * p.leverage * 0.995 / unitUsd) : -diff;
    const rounded = +(Math.floor(allowed / inst.qtyStep + 1e-9) * inst.qtyStep).toFixed(12);
    const qty = depth && diff > 0 ? broker.affordableReplayMarketQty(inst.symbol, p.qty > 0 ? 'buy' : 'sell', rounded, p.leverage) : rounded;
    if (Math.abs(diff) < Math.max(inst.minQty, inst.qtyStep)) return;
    if (qty < inst.minQty) { missedRebalances++; return; }
    try {
      const order = diff < 0 ? broker.closePosition(inst.symbol, qty) :
        broker.placeOrder({ symbol: inst.symbol, side: p.qty > 0 ? 'buy' : 'sell', type: 'market', qty, kind: 'entry' });
      if (order.filledQty > 0) rebalanceOrders++;
      else missedRebalances++;
      const resized = broker.positions.get(inst.symbol);
      if (diff > 0 && resized) {
        for (const protection of [...broker.orders.values()]) {
          if (protection.symbol === inst.symbol && (protection.kind === 'sl' || protection.kind === 'tp') && protection.qty < Math.abs(resized.qty)) {
            broker.modifyOrder(protection.id, { qty: Math.abs(resized.qty) });
          }
        }
      }
    } catch (err) {
      if (!(err instanceof OrderError)) throw err;
      missedRebalances++;
    }
  };
  for (bar = 0; bar < n; bar++) {
    const c = candles[bar];
    fxTick(c.time);
    // ambiguity: both the stop and the target sit inside this bar, so the intrabar path decides the outcome
    const pv = broker.positions.size ? positionView() : null;
    const path = pathOf(c);
    if (inst.perp && inst.financing === 'funding' && cfg.financing && bar > startBar && holdNextFunding !== undefined) {
      for (const step of path) while (holdNextFunding <= step.time) {
        const observed = opts.financing?.at(holdNextFunding);
        const rate = observed?.fundingRate;
        if (rate === undefined) missingHoldFunding++;
        const applied = observed?.fundingBeforeFirst ? Math.max(0, rate ?? 0) : rate ?? inst.fundingRate ?? 0;
        holdFundingFactor *= Math.max(0, 1 - applied);
        if (holdFundingFactor === 0) holdWipedOut = true;
        holdNextFunding = fundingAfter(holdNextFunding);
      }
    }
    const fromTicks = path.length > 1 && path[1].qty !== undefined;
    if (!magnifier && !fromTicks && pv && pv.stop !== undefined && pv.target !== undefined) {
      const hitStop = pv.side === 'long' ? c.low <= pv.stop : c.high >= pv.stop;
      const hitTarget = pv.side === 'long' ? c.high >= pv.target : c.low <= pv.target;
      if (hitStop && hitTarget) ambiguous++;
    }
    // ex-dividend at this bar's open: holders at the previous close are paid (before today's orders run)
    while (divPtr < divs.length && divs[divPtr].exTime <= c.time) {
      const d = divs[divPtr++];
      const prevClose = bar > 0 ? candles[bar - 1].close : c.open;
      if (bar > startBar && prevClose > 0) holdFactor *= 1 + d.amount / prevClose;
      const got = broker.applyDividend(inst.symbol, d.amount, c.time);
      if (got !== 0) (divCash += got), divCount++;
    }
    tick(path[0].price, path[0].time, 'open');
    const actions = queue;
    queue = [];
    for (const a of actions) a();
    // Funding due at the open belongs to the position held into it; subsequent funding uses the resized quantity.
    if (cfg.rebalance !== 'none' && bar > startBar && periodAt(c.time) !== periodAt(candles[bar - 1].time)) rebalanceAtOpen(c.open);
    for (let k = 1; k < path.length; k++) {
      // with real prints, a flat book with no resting orders cannot change inside the bar: skip to the close
      if (fromTicks && broker.orders.size === 0 && broker.positions.size === 0) {
        const last = path[path.length - 1];
        tick(last.price, last.time, 'path');
        break;
      }
      tick(path[k].price, path[k].time, path[k].kind, path[k]);
    }
    if (inst.perp && inst.financing === 'funding' && cfg.financing && bar === startBar) holdNextFunding = fundingAfter(path[path.length - 1].time);
    // the bar has closed
    if (bar >= warm - 1) strategy.onBar(ctx as BarContext<any>);
    for (const [id, exp] of entryExpiry) {
      if (bar >= exp) {
        entryExpiry.delete(id);
        if (broker.orders.has(id)) broker.cancelOrder(id, 'entry expired');
      }
    }
    if (bar >= startBar) {
      const s = broker.summary();
      const p = broker.positions.get(inst.symbol);
      const expo = p && s.equity > 0 ? (Math.sign(p.qty) * broker.notionalUsd(inst, p.qty, c.close)) / s.equity : 0;
      if (p && exposureTarget?.tradeId === p.tradeId && expo !== 0) {
        maxExposureToTarget = Math.max(maxExposureToTarget ?? 0, Math.abs(expo) / exposureTarget.ratio);
      }
      const point = { time: c.time, equity: s.equity, hold: cfg.balance * (c.close / holdBase) * holdFactor * holdFundingFactor, exposure: expo };
      executionCosts.mark(point);
      equity.push(point);
    }
  }
  bar = n - 1;
  // what the strategy holds and has resting at the end, before any end-of-run close (the forward runner
  // drives a live account from this)
  const fp = broker.positions.get(inst.symbol);
  const resting = [...broker.orders.values()].filter((o) => o.symbol === inst.symbol);
  const slO = resting.find((o) => o.kind === 'sl');
  const tpO = resting.find((o) => o.kind === 'tp');
  const final = {
    position: fp ? { qty: fp.qty, avgPrice: fp.avgPrice, openedAt: fp.openedAt, sl: slO?.stopPrice ?? slO?.price, tp: tpO?.price ?? tpO?.stopPrice } : null,
    orders: resting.filter((o) => o.kind !== 'sl' && o.kind !== 'tp').map((o) => ({ side: o.side, type: o.type, qty: o.qty, price: o.price, stopPrice: o.stopPrice, kind: o.kind, reduceOnly: o.reduceOnly, stopLoss: o.stopLoss, takeProfit: o.takeProfit })),
    equity: broker.summary().equity,
  };
  if (cfg.closeAtEnd) {
    for (const o of [...broker.orders.values()]) broker.cancelOrder(o.id, 'backtest ended');
    if (broker.positions.has(inst.symbol)) {
      try {
        broker.closePosition(inst.symbol);
      } catch {
        broker.flatten('replay_end');
      }
      if (equity.length) executionCosts.mark(equity[equity.length - 1], broker.summary().equity);
    }
  }

  if (ambiguous > 0)
    warnings.push(
      `${ambiguous} bar(s) touched both the stop and the target; the intrabar path (open → nearer extreme → farther extreme → close) decided them. Re-run with a lower-timeframe magnifier to resolve them from real data.`,
    );
  if (tape) {
    const notCovered = n - tickBars;
    if (notCovered > 0) warnings.push(`Tick replay covered ${tickBars} of ${n} bars; the other ${notCovered} used ${magnifier ? 'the magnifier' : 'the synthetic open → extremes → close path'} (no prints for them).`);
    if (tickMismatch > 0) warnings.push(`${tickMismatch} bar(s) disagree with their prints (open/high/low off by more than a tick) — the bars and the ticks may come from different venues.`);
  }
  if (cfg.fill === 'close') warnings.push("fill=close executes on the signal bar's close — optimistic; next_open is the honest default.");
  if (inst.financing === 'none' && cfg.financing && inst.market !== 'stock' && (inst.market !== 'crypto' || inst.perp || leverage > 1))
    warnings.push('No historical financing for this instrument: overnight swap/funding is not charged. Real carry can be material for multi-day holds.');
  else if (cfg.financing && inst.financing !== 'none' && !opts.financing)
    warnings.push("Financing uses today's rate for every past day (no free history for this instrument). Carry in other rate regimes may have been very different.");
  if (opts.financing?.note) warnings.push(`Financing: ${opts.financing.note}.`);
  if (inst.perp && inst.financing === 'funding' && cfg.financing) warnings.push('Perpetual benchmark models a 1x long; funding compounds on current equity.');
  if (holdWipedOut) warnings.push('Perpetual benchmark equity hit zero after funding and remains at zero.');
  if (inst.perp && inst.financing === 'funding' && cfg.financing && (!opts.financing || missingHoldFunding)) warnings.push(`Perpetual hold funding history unavailable for ${missingHoldFunding} settlement(s); the benchmark uses the instrument's fallback rate (zero if absent).`);
  if (divs.length) warnings.push(`Total return: ${divCount} dividend payment(s) ${divCash >= 0 ? 'credited' : 'charged'} (${divCash >= 0 ? '+' : ''}$${divCash.toFixed(2)}, before tax); the buy-and-hold benchmark reinvests them.`);
  else if (inst.market === 'stock' && opts.config?.dividends !== false) warnings.push('Price-only data: dividends are not included, which understates holding stocks (≈1–2%/yr for broad US indices).');
  if (cfg.impact && IMPACT.has(inst.market) && !liquidity(candles[n - 1].time)) warnings.push(depth
    ? 'No volume in this data: sizes outside the measured public depth ladder use the last measured impact as a floor.'
    : 'No volume in this data: market impact could not be modelled (fills assume unlimited liquidity).');

  const reference = cfg.costMultiplier === 1 ? undefined : computeMetrics(equity.map(e => ({ ...e, equity: e.referenceEquity ?? e.equity, referenceEquity: undefined })), closed, cfg.balance, tfSec, rejected, true);
  executionCosts.trades(closed);
  if (cfg.costMultiplier !== 1) warnings.push(COST_SENSITIVITY_NOTE);
  const metrics = computeMetrics(equity, closed, cfg.balance, tfSec, rejected, cfg.fast, reference);
  metrics.positionSizing = {
    method: 'entry-orders', defaultStopRiskFraction: cfg.risk, filledEntries,
    stopRiskFractionRange: sizingRanges.stopRisk, notionalFractionRange: sizingRanges.notional,
    peakNotionalToEquity: metrics.maxExposure,
    note: 'Stop-risk fractions size entries from their stop distance. Notional fractions allocate equity to exposure. Explicit-quantity entries use the requested units. Fractions are sizing targets and gaps can increase losses.',
  };
  if (inst.perp) {
    metrics.perpExposure = { rebalance: cfg.rebalance, maxExposureToTarget, rebalanceOrders, missedRebalances, fundingNetUsd, peakAbsoluteCumulativeFundingUsd };
    metrics.financing = fundingNetUsd;
    if (cfg.rebalance !== 'none') warnings.push(`Perpetual exposure resets ${cfg.rebalance} at the first observed UTC period open to actual entry notional/equity, subject to margin and lot size. Broker funding uses actual held notional at each settlement. ${rebalanceOrders} resize order(s) filled; ${missedRebalances} resize attempt(s) could not be filled or completed.`);
    if (maxExposureToTarget !== null && maxExposureToTarget > 1.2) warnings.push(`Perpetual exposure drift exceeded 1.2x of its entry target (peak ${maxExposureToTarget.toFixed(2)}x at bar closes).`);
    if (peakAbsoluteCumulativeFundingUsd > cfg.balance) warnings.push(`Cumulative perpetual funding exceeded starting balance in absolute value (peak ${peakAbsoluteCumulativeFundingUsd.toFixed(2)} USD; net ${fundingNetUsd.toFixed(2)} USD).`);
  }
  if (inst.perp && cfg.rebalance === 'none' && metrics.maxExposure > 0) warnings.push(`Perpetual positions use fixed quantity after entry, not a continuously rebalanced exposure target; price moves, P&L and funding can change notional/equity. Maximum absolute exposure at bar closes: ${metrics.maxExposure.toFixed(2)}x (intrabar peaks may be higher).`);
  if (metrics.trades < 30) warnings.unshift(`Only ${metrics.trades} trades — far too few to separate skill from luck (aim for 100+).`);

  return {
    strategy: strategy.name,
    params,
    symbol: inst.symbol,
    tf: opts.tf,
    from: candles[startBar].time,
    to: candles[n - 1].time,
    config: { ...cfg, leverage, spread: spreadAt(candles[startBar].open), magnifier: !!magnifier, financingSource: opts.financing?.source, calibration: opts.config?.calibration, calibrationEvidence: opts.config?.calibrationEvidence, ticks: tape ? { bars: tickBars, prints: tape.length, source: tape.source, queueFactor: opts.config?.queueFactor ?? 1 } : undefined },
    metrics,
    trades: closed,
    equity,
    plots,
    signals,
    warnings,
    final,
  };
}

export function computeMetrics(equity: EquityPoint[], trades: BacktestTrade[], balance: number, tfSec: number, rejected = 0, fast = false, costReference?: BacktestMetrics): BacktestMetrics {
  const eq = equity.map((e) => e.equity);
  const hold = equity.map((e) => e.hold);
  const rets = equity.map((point, i) => barReturn(point, equity[i - 1], balance));
  const holdRets: number[] = [];
  for (let i = 1; i < eq.length; i++) {
    holdRets.push(hold[i - 1] > 0 ? hold[i] / hold[i - 1] - 1 : 0);
  }
  const span = equity.length > 1 ? equity[equity.length - 1].time - equity[0].time : tfSec;
  const years = Math.max(span / (365.25 * 86400), tfSec / (365.25 * 86400));
  // bars per year from the data itself, so session gaps (weekends, exchange hours) are handled
  const barsPerYear = equity.length > 1 ? (equity.length - 1) / years : 365.25 * (86400 / tfSec);
  const start = balance;
  const end = eq[eq.length - 1] ?? balance;
  const totalReturn = start > 0 ? end / start - 1 : 0;
  const cagr = start > 0 && end > 0 ? (end / start) ** (1 / years) - 1 : -1;
  const net = rets.map(r => r.net);
  const m = moments(net);
  const reference = moments(rets.map(r => r.reference));
  const conventional = moments(rets.map(r => r.compounded));
  const sr = reference.std > 0 ? m.mean / reference.std : 0;
  const mdd = maxDrawdownPct([start, ...eq]);
  let peak = start;
  let under = 0;
  let longest = 0;
  for (const e of eq) {
    if (e >= peak) {
      peak = e;
      under = 0;
    } else longest = Math.max(longest, ++under);
  }
  const wins = trades.filter((t) => t.pnl > 0);
  const losses = trades.filter((t) => t.pnl < 0);
  const gp = wins.reduce((a, t) => a + t.pnl, 0);
  const gl = losses.reduce((a, t) => a + t.pnl, 0);
  const rs = trades.filter((t) => typeof t.rMultiple === 'number').map((t) => t.rMultiple as number);
  const winR = rs.filter((r) => r > 0);
  const lossR = rs.filter((r) => r < 0);
  let ls = 0;
  let maxLs = 0;
  for (const t of trades) {
    if (t.pnl < 0) maxLs = Math.max(maxLs, ++ls);
    else if (t.pnl > 0) ls = 0;
  }
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const ci = !fast && rs.length >= 2 ? bootstrapMeanCI(rs) : null;
  return {
    bars: eq.length,
    years,
    barsPerYear,
    startEquity: start,
    endEquity: end,
    totalReturn,
    cagr,
    annVol: conventional.std * Math.sqrt(barsPerYear),
    sharpe: sr * Math.sqrt(barsPerYear),
    ...(costReference ? { executionSensitivity: {
      reference: { sharpe: costReference.sharpe, sortino: costReference.sortino, totalReturn: costReference.totalReturn,
        calmar: costReference.calmar, expectancyR: costReference.expectancyR, expectancyUsd: costReference.expectancyUsd,
        profitFactor: costReference.profitFactor, maxDrawdown: costReference.maxDrawdown },
      conventionalSharpe: conventional.std > 0 ? conventional.mean / conventional.std * Math.sqrt(barsPerYear) : 0,
      label: COST_SENSITIVITY_NOTE,
    } } : {}),
    sortino: sortino(rets.map(r => r.compounded)) * Math.sqrt(barsPerYear),
    calmar: mdd > 0 ? cagr / mdd : null,
    maxDrawdown: mdd,
    maxDrawdownBars: longest,
    ulcer: ulcerIndex(eq),
    exposure: equity.length ? equity.filter((e) => e.exposure !== 0).length / equity.length : 0,
    maxExposure: equity.reduce((max, e) => Math.max(max, Math.abs(e.exposure)), 0),
    trades: trades.length,
    winRate: trades.length ? wins.length / trades.length : 0,
    profitFactor: gl < 0 ? gp / -gl : null,
    expectancyUsd: trades.length ? (gp + gl) / trades.length : 0,
    expectancyR: avg(rs),
    avgWinR: avg(winR),
    avgLossR: avg(lossR),
    avgHoldBars: trades.length ? trades.reduce((a, t) => a + ((t.exitBar ?? t.entryBar) - t.entryBar), 0) / trades.length : 0,
    fees: trades.reduce((a, t) => a + t.fees, 0),
    financing: trades.reduce((a, t) => a + t.swap, 0),
    longestLossStreak: maxLs,
    psr: probabilisticSharpe(conventional.std > 0 ? conventional.mean / conventional.std : 0, 0, conventional.n, conventional.skew, conventional.kurt),
    holdReturn: hold.length ? hold[hold.length - 1] / hold[0] - 1 : 0,
    holdMaxDrawdown: maxDrawdownPct(hold),
    holdSharpe: sharpe(holdRets) * Math.sqrt(barsPerYear),
    expectancyRCI: ci ? { lo: ci.lo, hi: ci.hi } : null,
    monteCarlo: !fast ? monteCarloTrades(trades, equity.length > 1 ? span / (365.25 * 86400) : 0) : null,
    rejectedOrders: rejected,
    // alpha / beta / tracking error / capture against the buy-and-hold column (daily, so any timeframe works)
    vsHold: !fast ? statsVsHold(equity, 'buy & hold') : null,
  };
}
