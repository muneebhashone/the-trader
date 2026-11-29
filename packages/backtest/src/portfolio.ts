/**
 * Multi-symbol portfolio backtester: one shared account, many instruments, one clock.
 *
 * Event-time engine (no cross-symbol lookahead):
 *   - The timeline is the union of every symbol's bar times. At each time t, every symbol that has a
 *     bar at t opens, its queued orders execute at that open, and then all of those bars' intrabar
 *     paths are merged by timestamp and fed to the one broker, so stops on different symbols trigger
 *     in the order they really would have, against the same margin.
 *   - When those bars close, the strategy sees each symbol's latest *closed* bar only, with its age:
 *     a stock that did not trade over the weekend is visibly stale next to a crypto bar.
 *   - Orders queue per symbol and execute at that symbol's next tradable open, not the next global
 *     event (an order on a closed market waits for the market).
 *   - Equity is marked from the last real quote of every holding (stale marks are not refreshed).
 */
import { Broker, DEFAULT_SETTINGS, OrderError } from '@trader/engine';
import { type Account, type Candle, type Instrument, type Quote, barPath, nextFunding, replaySpread, resolveInstrument, tfSeconds } from '@trader/shared';
import { COST_SENSITIVITY_NOTE, ExecutionCostSensitivity } from './cost-sensitivity.ts';
import { computeMetrics, liquidityModel } from './engine.ts';
import { seriesView } from './series.ts';
import type { BacktestConfig, BacktestMetrics, BacktestTrade, EquityPoint, Indicators, ParamSpec, Params } from './types.ts';

export type Rebalance = 'bar' | 'week' | 'month';

export interface SymbolView {
  readonly symbol: string;
  readonly inst: Instrument;
  /** true once the symbol has `warmup` closed bars */
  readonly ready: boolean;
  /** number of closed bars seen so far */
  readonly bars: number;
  /** seconds since this symbol's latest closed bar closed (0 = it closed just now) */
  readonly age: number;
  /** true when this symbol produced a bar at the current decision time */
  readonly fresh: boolean;
  close(back?: number): number;
  open(back?: number): number;
  high(back?: number): number;
  low(back?: number): number;
  volume(back?: number): number;
  candle(back?: number): Candle;
  /** close-to-close return over the last `n` bars, ending `skip` bars ago (null if not enough history) */
  ret(n: number, skip?: number): number | null;
  ind: Indicators;
  /** signed position quantity (0 = flat) */
  readonly qty: number;
  /** current position value as a signed fraction of equity */
  readonly weight: number;
  /** Point-in-time membership and availability at the decision time (always true outside PIT). */
  readonly member: boolean;
}

export interface PortfolioContext<P extends Params = Params> {
  readonly time: number;
  readonly params: P;
  readonly symbols: readonly string[];
  sym(symbol: string): SymbolView;
  /** All symbols as views — with a point-in-time universe, only members still available for trading. */
  all(): SymbolView[];
  readonly equity: number;
  /**
   * Rebalance to target weights (fraction of equity; negative = short, omitted symbols are closed).
   * Each symbol trades at its own next open. Changes smaller than `minTrade` of equity are skipped.
   */
  target(weights: Record<string, number>, opts?: { stops?: Record<string, number> }): void;
  /** close one symbol (or every symbol) at the next open */
  exit(symbol?: string): void;
  state: Record<string, unknown>;
  plot(name: string, value: number | null): void;
}

export interface PortfolioStrategy<P extends Params = Params> {
  name: string;
  description: string;
  kind: 'portfolio';
  params: { [K in keyof P]: ParamSpec };
  /** bars each symbol needs before it counts as ready */
  warmup?(p: P): number;
  /** when onRebalance runs (default 'bar') */
  rebalance?: Rebalance | ((p: P) => Rebalance);
  onRebalance(ctx: PortfolioContext<P>): void;
  source?: string;
}

export interface PortfolioOptions {
  tf: string;
  params?: Partial<Params>;
  config?: BacktestConfig & {
    /** skip weight changes smaller than this fraction of equity (default 0.005) */
    minTrade?: number;
  };
  instruments?: Record<string, Instrument>;
  financing?: Record<string, { at: (t: number) => { fundingRate?: number; fundingBeforeFirst?: boolean; swapLong?: number; swapShort?: number } | undefined; source: string; note?: string }>;
  /** conversion series (e.g. USDPKR daily) ticked into the broker so non-USD P&L converts at the rate of the day */
  fx?: Record<string, Candle[]>;
  /** USD per unit of a currency the universe itself does not quote (e.g. PKR from the live USDPKR rate) */
  usdRate?: (ccy: string) => number | undefined;
  /** cash dividends per symbol (per share, quote currency): credited on the ex-date, reinvested in the hold */
  dividends?: Record<string, { exTime: number; amount: number }[]>;
  onProgress?: (done: number, total: number) => void;
  /**
   * Point-in-time universe (e.g. S&P 500 membership history). A strategy only sees, and may only hold, symbols
   * that were members at each decision time; a holding that leaves the index is sold at its next open, as an
   * index fund would. The benchmark becomes the equal-weight index of members (with data), not today's list.
   */
  membership?: { isMember: (symbol: string, t: number) => boolean; source: string };
  /** Retrospective PIT sensitivity: settle held names at their last observed close, optionally haircut. */
  delisting?: { mode: 'last' } | { mode: 'haircut'; haircut: number };
}

export interface DelistingEvent {
  symbol: string;
  time: number;
  lastPrice: number;
  settlementPrice: number;
  qty: number;
  /** Subsequent UTC weekdays on which this name remained a member, through the final portfolio bar. */
  affectedMemberDays: number;
}

export interface SurvivorshipScenario {
  assumption: 'last' | 'haircut30' | 'haircut100';
  haircut: number;
  cagr: number;
  sharpe: number;
  maxDrawdown: number;
  equity: EquityPoint[];
  affectedNames: string[];
  affectedMemberDays: number;
  delistings: DelistingEvent[];
}

export interface SurvivorshipSensitivity {
  description: string;
  affectedNames: string[];
  affectedMemberDays: number;
  scenarios: SurvivorshipScenario[];
  warnings: string[];
}

export interface PortfolioResult {
  strategy: string;
  params: Params;
  symbols: string[];
  tf: string;
  from: number;
  to: number;
  metrics: BacktestMetrics;
  trades: BacktestTrade[];
  equity: EquityPoint[];
  /** per-symbol contribution: realised P&L, trades, average |weight| while held */
  bySymbol: { symbol: string; pnl: number; trades: number; avgWeight: number; exposure: number }[];
  /** rebalance orders that were placed (the portfolio's sample size: it rarely closes a whole position) */
  orders: number;
  activity: number;
  /** Times of rebalance orders actually placed, for train-window activity filters. */
  activityTimes: number[];
  /** weights at each rebalance (for a stacked-area chart) */
  weights: { time: number; w: Record<string, number> }[];
  plots: Record<string, { time: number; value: number | null }[]>;
  warnings: string[];
  /** Present on PIT sensitivity runs; one actual simulated exit for each holding whose data ended early. */
  delistings?: DelistingEvent[];
  survivorship?: SurvivorshipSensitivity;
}

const periodKey = (t: number, r: Rebalance) => {
  const d = new Date(t * 1000);
  if (r === 'month') return d.getUTCFullYear() * 12 + d.getUTCMonth();
  if (r === 'week') return Math.floor((t / 86400 + 3) / 7); // ISO weeks start Monday
  return t;
};

export function isPortfolioStrategy(x: unknown): x is PortfolioStrategy {
  return !!x && typeof x === 'object' && (x as PortfolioStrategy).kind === 'portfolio' && typeof (x as PortfolioStrategy).onRebalance === 'function';
}

export function runPortfolioBacktest(data: Record<string, Candle[]>, strategy: PortfolioStrategy<any>, opts: PortfolioOptions): PortfolioResult {
  if (opts.delisting?.mode === 'haircut' && (!Number.isFinite(opts.delisting.haircut) || opts.delisting.haircut < 0 || opts.delisting.haircut > 1)) throw new Error('delisting haircut must be between 0 and 1');
  const symbols = Object.keys(data).filter((s) => data[s].length > 0);
  if (symbols.length < 1) throw new Error('portfolio backtest needs at least one symbol with data');
  const cfg = {
    balance: opts.config?.balance ?? 10000,
    slippage: opts.config?.slippage ?? 'realistic',
    costMultiplier: opts.config?.costMultiplier ?? 1,
    limitFill: opts.config?.limitFill ?? 'through',
    financing: opts.config?.financing ?? true,
    impact: opts.config?.impact ?? true,
    minTrade: opts.config?.minTrade ?? 0.005,
    tradeFrom: opts.config?.tradeFrom ?? 0,
    fast: opts.config?.fast ?? false,
    leverage: opts.config?.leverage ?? 0,
  };
  const params: Params = { ...Object.fromEntries(Object.entries(strategy.params).map(([k, v]) => [k, v.default])), ...(opts.params as Params) };
  const tfSec = tfSeconds(opts.tf);
  const warmup = Math.max(1, Math.ceil(strategy.warmup?.(params as any) ?? 1));
  const rebalance: Rebalance = typeof strategy.rebalance === 'function' ? strategy.rebalance(params as any) : (strategy.rebalance ?? 'bar');
  const warnings: string[] = [];

  const insts = new Map<string, Instrument>();
  for (const s of symbols) {
    let inst = opts.instruments?.[s] ?? resolveInstrument(s);
    if (!cfg.financing) inst = { ...inst, financing: 'none' };
    insts.set(s, inst);
  }
  const markets = new Set([...insts.values()].map((i) => i.market));
  const levFor = (i: Instrument) => (cfg.leverage > 0 ? cfg.leverage : DEFAULT_SETTINGS.defaultLeverage[i.market]);
  const defaultLeverage = { ...DEFAULT_SETTINGS.defaultLeverage };
  const maxLeverage = { ...DEFAULT_SETTINGS.maxLeverage };
  for (const m of markets) {
    const l = cfg.leverage > 0 ? cfg.leverage : DEFAULT_SETTINGS.defaultLeverage[m];
    defaultLeverage[m] = l;
    maxLeverage[m] = Math.max(l, DEFAULT_SETTINGS.maxLeverage[m]);
  }
  const t0 = Math.min(...symbols.map((s) => data[s][0].time));
  const account: Account = {
    id: 'portfolio',
    name: 'Portfolio backtest',
    mode: 'replay',
    startingBalance: cfg.balance,
    balance: cfg.balance,
    createdAt: t0,
    settings: {
      ...DEFAULT_SETTINGS,
      slippage: cfg.slippage,
      calibration: opts.config?.calibration,
      limitFill: cfg.limitFill,
      swaps: cfg.financing,
      impact: { ...DEFAULT_SETTINGS.impact!, enabled: cfg.impact },
      defaultLeverage,
      maxLeverage,
    },
  };
  const liq = new Map(symbols.map((s) => [s, liquidityModel(data[s])]));
  let seq = 0;
  const broker = new Broker(
    { account },
    {
      costMultiplier: 1,
      replayBooks: opts.config?.publicBooks,
      instrument: (s) => insts.get(s) ?? resolveInstrument(s),
      rng: () => 0.5,
      idGen: (p) => `${p}${++seq}`,
      financing: opts.financing ? (i, t) => opts.financing![i.symbol]?.at(t) : undefined,
      liquidity: (s, t) => liq.get(s)?.(t),
      usdRate: opts.usdRate,
    },
  );
  for (const [s, i] of insts) {
    if (!['USD', 'USDT', 'USDC'].includes(i.quote) && !opts.usdRate?.(i.quote) && !Object.keys(opts.fx ?? {}).some((x) => x.includes(i.quote)) && !symbols.some((x) => x === `${i.quote}USD` || x === `USD${i.quote}`) && i.base !== 'USD')
      warnings.push(`${s} is quoted in ${i.quote} with no conversion rate in the universe; P&L is converted at the catalog rate.`);
  }

  const pit = opts.membership;
  const isMember = (s: string, t: number) => !pit || pit.isMember(s, t);
  let ignoredNonMember = 0;
  let forcedExits = 0;
  let ignoredUnavailable = 0;
  const unavailable = new Set<string>();
  const delistings: DelistingEvent[] = [];
  let settling: string | undefined;

  // ---- per-symbol cursors and views
  const ptr = new Map(symbols.map((s) => [s, -1])); // index of latest closed bar
  const lastTime = new Map(symbols.map((s) => [s, -Infinity]));
  const views = new Map<string, SymbolView>();
  let now = t0;
  let decisionBarTime = t0;
  let freshSet = new Set<string>();
  for (const s of symbols) {
    const cs = data[s];
    const barOf = () => Math.max(0, ptr.get(s)!);
    const sv = seriesView(cs, barOf);
    const get = (back = 0) => {
      if (back < 0) throw new Error('lookahead: back must be >= 0');
      const k = ptr.get(s)! - back;
      if (k < 0) throw new Error(`${s}: no closed bar ${back} back yet`);
      return cs[k];
    };
    views.set(s, {
      symbol: s,
      inst: insts.get(s)!,
      get ready() {
        return ptr.get(s)! + 1 >= warmup;
      },
      get bars() {
        return ptr.get(s)! + 1;
      },
      get age() {
        return ptr.get(s)! < 0 ? Infinity : now - (cs[ptr.get(s)!].time + tfSec);
      },
      get fresh() {
        return freshSet.has(s);
      },
      close: (b) => get(b).close,
      open: (b) => get(b).open,
      high: (b) => get(b).high,
      low: (b) => get(b).low,
      volume: (b) => get(b).volume,
      candle: (b) => get(b),
      ret: (n, skip = 0) => {
        const k = ptr.get(s)! - skip;
        if (k - n < 0 || n < 1) return null;
        const a = cs[k - n].close;
        return a > 0 ? cs[k].close / a - 1 : null;
      },
      ind: sv.ind,
      get qty() {
        return broker.positions.get(s)?.qty ?? 0;
      },
      get weight() {
        const p = broker.positions.get(s);
        const eq = broker.summary().equity;
        return p && eq > 0 ? (Math.sign(p.qty) * broker.notionalUsd(insts.get(s)!, p.qty, broker.markPrice(p))) / eq : 0;
      },
      get member() {
        return isMember(s, now) && !unavailable.has(s);
      },
    });
  }

  // ---- orders: queued per symbol, executed at that symbol's next open
  type Phase = 'reduce' | 'increase';
  const queues = new Map<string, ((phase: Phase) => void)[]>(symbols.map((s) => [s, []]));
  let rejected = 0;
  const guard = (s: string, a: (phase: Phase) => void) => (phase: Phase) => {
    try {
      a(phase);
    } catch (e) {
      if (!(e instanceof OrderError)) throw e;
      rejected++;
      if (warnings.length < 25) warnings.push(`${new Date(now * 1000).toISOString().slice(0, 10)} ${s}: ${e.message}`);
    }
  };
  const tradeSym = new Map<string, string>();
  const closed: BacktestTrade[] = [];
  const entryAt = new Map<string, number>();
  const executionCosts = new ExecutionCostSensitivity(cfg.costMultiplier);
  broker.on((e) => {
    if (e.type === 'fill') executionCosts.record(e.fill, broker.usdPerQuote(insts.get(e.fill.symbol)!), broker.positions.get(e.fill.symbol));
    if (e.type === 'fill' && e.fill.kind === 'entry' && !entryAt.has(e.fill.tradeId)) entryAt.set(e.fill.tradeId, now);
    if (e.type === 'trade_closed') {
      const t = e.trade;
      tradeSym.set(t.id, t.symbol);
      closed.push({ ...t, exitReason: settling === t.symbol ? 'delisting' : t.exitReason === 'manual' ? 'signal' : t.exitReason, entryBar: 0, exitBar: 0, ret: t.equityAtOpen > 0 ? t.pnl / t.equityAtOpen : 0 });
    }
  });

  /** phase 'reduce' only shrinks or closes (freeing margin); 'increase' does the rest */
  let orders = 0;
  const activityTimes: number[] = [];
  const rebalanceTo = (s: string, w: number, stop: number | undefined, phase: Phase) => {
    const inst = insts.get(s)!;
    const q = broker.quotes.get(s);
    if (!q) return;
    const eq = broker.summary().equity;
    const px = (q.bid + q.ask) / 2;
    const usd = broker.usdPerQuote(inst);
    const cur = broker.positions.get(s)?.qty ?? 0;
    let want = (w * eq) / (px * usd);
    const step = inst.qtyStep;
    want = Math.sign(want) * Math.floor(Math.abs(want) / step + 1e-9) * step;
    const delta = Number((want - cur).toFixed(12));
    if (Math.abs(delta) < inst.minQty) return;
    if (Math.abs(delta * px * usd) < cfg.minTrade * eq && want !== 0) return;
    if (want === 0) {
      if (phase === 'reduce') broker.closePosition(s);
      return;
    }
    if (phase === 'reduce' && cur !== 0 && Math.sign(want) !== Math.sign(cur)) broker.closePosition(s);
    const after = broker.positions.get(s)?.qty ?? 0;
    const reducing = Math.abs(want) < Math.abs(after);
    if ((phase === 'reduce') !== reducing) return;
    let d = Number((want - after).toFixed(12));
    if (!reducing) {
      // never ask for more than free margin allows (leave room for the fee)
      const maxAdd = (broker.summary().freeMargin * levFor(inst) * 0.995) / (px * usd);
      if (Math.abs(d) > maxAdd) d = Math.sign(d) * Math.floor(maxAdd / step + 1e-9) * step;
      if (opts.config?.publicBooks?.[s]) d = Math.sign(d) * broker.affordableReplayMarketQty(s, d > 0 ? 'buy' : 'sell', Math.abs(d), levFor(inst));
    }
    d = Number(d.toFixed(12));
    if (Math.abs(d) < inst.minQty) return;
    broker.placeOrder({ symbol: s, side: d > 0 ? 'buy' : 'sell', type: 'market', qty: Math.abs(d), kind: reducing ? 'close' : 'entry', reduceOnly: reducing, leverage: levFor(inst) });
    orders++;
    activityTimes.push(now);
    if (stop !== undefined) broker.setPositionStops(s, { sl: stop });
  };

  const weightsLog: { time: number; w: Record<string, number> }[] = [];
  const plots: Record<string, { time: number; value: number | null }[]> = {};
  const state: Record<string, unknown> = {};
  const ctx: PortfolioContext = {
    get time() {
      return now;
    },
    params,
    symbols,
    sym: (s) => {
      const v = views.get(s);
      if (!v) throw new Error(`unknown symbol ${s}`);
      return v;
    },
    all: () => (pit ? symbols.filter((s) => isMember(s, now) && !unavailable.has(s)) : symbols).map((s) => views.get(s)!),
    get equity() {
      return broker.summary().equity;
    },
    target: (weights, o) => {
      const w: Record<string, number> = {};
      for (const s of symbols) {
        w[s] = Number.isFinite(weights[s]) ? weights[s] : 0;
        if (w[s] !== 0 && !isMember(s, now)) {
          ignoredNonMember++;
          w[s] = 0; // not in the index at this date: a point-in-time strategy may not buy it
        }
        if (w[s] !== 0 && unavailable.has(s)) { ignoredUnavailable++; w[s] = 0; }
      }
      weightsLog.push({ time: now, w });
      if (decisionBarTime < (cfg.tradeFrom || -Infinity)) return;
      for (const s of symbols) {
        const cur = broker.positions.get(s)?.qty ?? 0;
        if (w[s] === 0 && cur === 0 && !queues.get(s)!.length) continue;
        const q = queues.get(s)!;
        q.length = 0; // a newer target replaces an unexecuted one
        q.push(guard(s, (ph) => rebalanceTo(s, w[s], o?.stops?.[s], ph)));
      }
    },
    exit: (s) => {
      for (const x of s ? [s] : symbols) {
        const q = queues.get(x)!;
        q.length = 0;
        q.push(guard(x, (ph) => ph === 'reduce' && broker.positions.has(x) && broker.closePosition(x)));
      }
    },
    state,
    plot: (name, value) => (plots[name] ??= []).push({ time: now, value }),
  };

  // ---- timeline
  const times = [...new Set(symbols.flatMap((s) => data[s].map((c) => c.time)))].sort((a, b) => a - b);
  const index = new Map(symbols.map((s) => [s, new Map(data[s].map((c, i) => [c.time, i]))]));
  const holdUnits = new Map<string, number>();
  const holdCash = { v: cfg.balance };
  const holdNextFunding = new Map<string, number>();
  const missingHoldFunding = new Set<string>();
  const pitFundingFactor = new Map<string, number>();
  const wipedHold = new Set<string>();
  const fundingAfter = (inst: Instrument, t: number) => {
    const interval = inst.fundingIntervalSec ?? 28800, anchor = inst.nextFundingTime;
    if (anchor === undefined) return nextFunding(t);
    return anchor > t ? anchor - Math.floor((anchor - t - 1) / interval) * interval : anchor + (Math.floor((t - anchor) / interval) + 1) * interval;
  };
  const tick = (s: string, price: number, time: number, kind: 'open' | 'path') => {
    const inst = insts.get(s)!;
    const sp = replaySpread(price, inst.defaultSpread, opts.config?.spread, opts.config?.publicBooks?.[s]);
    const units = holdUnits.get(s);
    let next = holdNextFunding.get(s);
    if (units && next !== undefined) while (next <= time) {
      const observed = opts.financing?.[s]?.at(next);
      const rate = observed?.fundingRate;
      if (rate === undefined) missingHoldFunding.add(s);
      const factor = Math.max(0, 1 - (observed?.fundingBeforeFirst ? Math.max(0, rate ?? 0) : rate ?? inst.fundingRate ?? 0));
      if (factor === 0) wipedHold.add(s);
      if (pit) pitFundingFactor.set(s, (pitFundingFactor.get(s) ?? 1) * factor);
      else holdUnits.set(s, (holdUnits.get(s) ?? 0) * factor);
      next = fundingAfter(inst, next);
      holdNextFunding.set(s, next);
    }
    const q: Quote = { symbol: s, bid: price - sp / 2, ask: price + sp / 2, last: price, time, kind, synthSpread: true };
    broker.onQuote(q);
  };

  const equity: EquityPoint[] = [];
  const divs = new Map(symbols.map((s) => [s, opts.config?.dividends === false ? [] : [...(opts.dividends?.[s] ?? [])].sort((a, b) => a.exTime - b.exTime)]));
  const divPtr = new Map(symbols.map((s) => [s, 0]));
  let divCash = 0;
  let divCount = 0;
  let lastKey: number | undefined;
  const weightSum = new Map(symbols.map((s) => [s, { sum: 0, held: 0 }]));
  const fxPtr = new Map(Object.keys(opts.fx ?? {}).map((k) => [k, -1]));
  let pitHold: number | undefined;
  for (let ti = 0; ti < times.length; ti++) {
    const t = times[ti];
    pitFundingFactor.clear();
    decisionBarTime = t;
    now = t;
    // conversion rates: the latest close strictly before t (known at t), as a quote
    for (const [k, cs] of Object.entries(opts.fx ?? {})) {
      let j = fxPtr.get(k)!;
      while (j + 1 < cs.length && cs[j + 1].time < t) j++;
      fxPtr.set(k, j);
      if (j >= 0) broker.quotes.set(k, { symbol: k, bid: cs[j].close, ask: cs[j].close, last: cs[j].close, time: t, kind: 'path', synthSpread: true });
    }
    const opening: [string, Candle][] = [];
    for (const s of symbols) {
      const i = index.get(s)!.get(t);
      if (i !== undefined) opening.push([s, data[s][i]]);
    }
    // ex-dividend before the open: whoever held at the previous close is paid; the hold reinvests
    for (const [s, c] of opening) {
      const ds = divs.get(s)!;
      let k = divPtr.get(s)!;
      while (k < ds.length && ds[k].exTime <= c.time) {
        const d = ds[k++];
        const prev = data[s][Math.max(0, ptr.get(s)!)]?.close;
        const u = holdUnits.get(s);
        if (u && prev > 0) holdUnits.set(s, u * (1 + d.amount / prev));
        const got = broker.applyDividend(s, d.amount, c.time);
        if (got !== 0) (divCash += got), divCount++;
      }
      divPtr.set(s, k);
    }
    // opens first (and their queued orders), then the merged intrabar paths
    for (const [s, c] of opening) tick(s, c.open, t, 'open');
    const due = opening.flatMap(([s]) => {
      const q = queues.get(s)!;
      queues.set(s, []);
      return q;
    });
    // sells before buys: cash released by reductions is available to the increases at the same open
    for (const a of due) a('reduce');
    for (const a of due) a('increase');
    const events: { s: string; price: number; time: number; kind: 'open' | 'path' }[] = [];
    for (const [s, c] of opening) for (const st of barPath(c).slice(1)) events.push({ s, price: st.price, time: t + st.frac * tfSec, kind: st.kind });
    events.sort((a, b) => a.time - b.time);
    for (const e of events) tick(e.s, e.price, e.time, e.kind);

    // bars closed
    now = t + tfSec;
    freshSet = new Set(opening.map(([s]) => s));
    for (const [s] of opening) {
      ptr.set(s, index.get(s)!.get(t)!);
      lastTime.set(s, t);
    }
    // The sensitivity deliberately uses hindsight to identify the final bar. Settle before the next decision,
    // so the realised loss and released margin affect every subsequent target and order.
    if (pit && opts.delisting && ti < times.length - 1) for (const [s, c] of opening) {
      const position = broker.positions.get(s);
      if (!position || !isMember(s, t) || data[s][data[s].length - 1].time !== t) continue;
      const haircut = opts.delisting.mode === 'last' ? 0 : opts.delisting.haircut;
      const qty = position.qty;
      const settlementPrice = c.close * (1 - haircut);
      const day = 86400;
      let affectedMemberDays = 0;
      for (let d = (Math.floor(t / day) + 1) * day, end = Math.floor(times[times.length - 1] / day) * day; d <= end; d += day) {
        const weekday = new Date(d * 1000).getUTCDay();
        if (weekday !== 0 && weekday !== 6 && isMember(s, d)) affectedMemberDays++;
      }
      settling = s;
      broker.settleReplayPosition(s, settlementPrice, now);
      settling = undefined;
      unavailable.add(s);
      queues.get(s)!.length = 0;
      delistings.push({ symbol: s, time: now, lastPrice: c.close, settlementPrice, qty, affectedMemberDays });
    }
    // equal-weight buy-and-hold benchmark of whatever is tradable, bought as each symbol first appears
    for (const [s, c] of opening) {
      if (!holdUnits.has(s) && t >= cfg.tradeFrom) {
        holdUnits.set(s, 0);
        const alloc = cfg.balance / symbols.length;
        holdCash.v -= alloc;
        holdUnits.set(s, alloc / c.open); // bought at the open, like the strategy's first fills
        const inst = insts.get(s)!;
        if (cfg.financing && inst.perp && inst.financing === 'funding') holdNextFunding.set(s, fundingAfter(inst, t + 0.99 * tfSec));
        if (cfg.financing && inst.perp && inst.financing === 'funding' && !opts.financing?.[s]) missingHoldFunding.add(s);
      }
    }
    // a holding that dropped out of the index is sold at its next open, rebalance day or not
    if (pit)
      for (const s of broker.positions.keys())
        if (!isMember(s, now) && !queues.get(s)!.length) {
          forcedExits++;
          ctx.exit(s);
        }
    if (pit && t >= cfg.tradeFrom) {
      // benchmark: equal-weight index of the members that traded at t, rebalanced every bar, no costs
      let sum = 0;
      let k = 0;
      for (const [s, c] of opening) {
        const i = index.get(s)!.get(t)!;
        if (i > 0 && isMember(s, t)) {
          const prev = data[s][i - 1].close;
          if (prev > 0) {
            sum += (c.close / prev) * (pitFundingFactor.get(s) ?? 1) - 1;
            k++;
          }
        }
      }
      if (pitHold === undefined) pitHold = cfg.balance;
      else if (k) pitHold *= 1 + sum / k;
    }
    const key = periodKey(now, rebalance);
    const anyReady = symbols.some((s) => views.get(s)!.ready && !unavailable.has(s));
    if (anyReady && (rebalance === 'bar' || key !== lastKey)) {
      lastKey = key;
      strategy.onRebalance(ctx as PortfolioContext<any>);
    }
    if (t >= cfg.tradeFrom) {
      const sm = broker.summary();
      let hold = holdCash.v;
      for (const [s, u] of holdUnits) hold += u * data[s][Math.max(0, ptr.get(s)!)].close;
      let gross = 0;
      for (const [s, p] of broker.positions) {
        const n = broker.notionalUsd(insts.get(s)!, p.qty, broker.markPrice(p));
        gross += n;
        const ws = weightSum.get(s)!;
        if (sm.equity > 0) {
          ws.sum += n / sm.equity;
          ws.held++;
        }
      }
      const point = { time: t, equity: sm.equity, hold: pit ? (pitHold ?? cfg.balance) : hold, exposure: sm.equity > 0 ? gross / sm.equity : 0 };
      executionCosts.mark(point);
      equity.push(point);
    }
    if (opts.onProgress && ti % 500 === 0) opts.onProgress(ti, times.length);
  }
  for (const o of [...broker.orders.values()]) broker.cancelOrder(o.id, 'backtest ended');
  for (const s of [...broker.positions.keys()]) {
    try {
      broker.closePosition(s);
    } catch {
      /* market closed for this symbol: flatten below */
    }
  }
  if (broker.positions.size) broker.flatten('replay_end');
  if (equity.length) executionCosts.mark(equity[equity.length - 1], broker.summary().equity);
  const reference = cfg.costMultiplier === 1 ? undefined : computeMetrics(equity.map(e => ({ ...e, equity: e.referenceEquity ?? e.equity, referenceEquity: undefined })), closed, cfg.balance, tfSec, rejected, true);
  executionCosts.trades(closed);
  if (cfg.costMultiplier !== 1) warnings.push(COST_SENSITIVITY_NOTE);

  const metrics = computeMetrics(equity, closed, cfg.balance, tfSec, rejected, cfg.fast, reference);
  metrics.positionSizing = {
    method: 'portfolio-weights', peakNotionalToEquity: metrics.maxExposure,
    note: 'Strategy target weights allocate notional as fractions of equity. A stop can exit a position, but weights determine its size.',
  };
  if (metrics.trades < 30) warnings.unshift(`Only ${metrics.trades} trades — too few to separate skill from luck.`);
  const nTimes = Math.max(1, equity.length);
  const bySymbol = symbols.map((s) => {
    const ts = closed.filter((t) => t.symbol === s);
    const ws = weightSum.get(s)!;
    return { symbol: s, pnl: ts.reduce((a, t) => a + t.pnl, 0), trades: ts.length, avgWeight: ws.held ? ws.sum / ws.held : 0, exposure: ws.held / nTimes };
  });
  const missing = symbols.filter((s) => data[s][0].time > t0 + 30 * 86400);
  if (opts.dividends && Object.keys(opts.dividends).length) warnings.push(`Total return: ${divCount} dividend payment(s), ${divCash >= 0 ? '+' : ''}$${divCash.toFixed(2)} before tax; the equal-weight hold reinvests them.`);
  if (missingHoldFunding.size) warnings.push(`Perpetual hold funding history unavailable for ${[...missingHoldFunding].join(', ')}; the benchmark uses fallback rates (zero if absent).`);
  if ([...insts.values()].some(i => i.perp && i.financing === 'funding') && cfg.financing) warnings.push('Perpetual benchmark models 1x longs; funding compounds on current equity.');
  if (wipedHold.size) warnings.push(`Perpetual benchmark equity hit zero for ${[...wipedHold].join(', ')} after funding.`);
  if (pit) {
    warnings.push(`Point-in-time universe (${pit.source}): only index members at each date could be held; the benchmark is the equal-weight index of members with data.`);
    if (forcedExits) warnings.push(`${forcedExits} holding(s) were sold because they left the index.`);
    if (ignoredNonMember) warnings.push(`${ignoredNonMember} target weight(s) on non-members were ignored.`);
    if (ignoredUnavailable) warnings.push(`${ignoredUnavailable} target weight(s) on settled, unavailable names were ignored.`);
  } else if (missing.length) warnings.push(`History starts later for ${missing.join(', ')}: they join the universe when their data begins (survivorship: the universe is today's list, not the list as it was).`);
  else warnings.push("Survivorship: the universe is the list you chose today. Delisted losers are missing, which flatters any backtest of 'the index'.");
  return {
    strategy: strategy.name,
    params,
    symbols,
    tf: opts.tf,
    from: equity[0]?.time ?? t0,
    to: equity[equity.length - 1]?.time ?? t0,
    metrics,
    trades: closed,
    orders,
    activity: orders,
    activityTimes,
    equity,
    bySymbol,
    weights: weightsLog,
    plots,
    warnings,
    ...(opts.delisting ? { delistings } : {}),
  };
}

/** Run three independent PIT portfolios. The last-price run is the main result; the other curves are not overlays. */
export function runPortfolioBacktestWithSurvivorship(data: Record<string, Candle[]>, strategy: PortfolioStrategy<any>, opts: PortfolioOptions): PortfolioResult {
  if (!opts.membership) return runPortfolioBacktest(data, strategy, opts);
  if (opts.delisting) throw new Error('the three-case sensitivity chooses its own delisting assumptions');
  const last = runPortfolioBacktest(data, strategy, { ...opts, delisting: { mode: 'last' } });
  const stress = (haircut: number) => runPortfolioBacktest(data, strategy, { ...opts, onProgress: undefined, config: { ...opts.config, fast: true }, delisting: { mode: 'haircut', haircut } });
  const runs = [last, stress(0.3), stress(1)];
  const assumptions: SurvivorshipScenario['assumption'][] = ['last', 'haircut30', 'haircut100'];
  const scenarios = runs.map((r, i): SurvivorshipScenario => ({
    assumption: assumptions[i], haircut: [0, 0.3, 1][i], cagr: r.metrics.cagr, sharpe: r.metrics.sharpe, maxDrawdown: r.metrics.maxDrawdown,
    equity: r.equity, affectedNames: [...new Set((r.delistings ?? []).map((x) => x.symbol))].sort(),
    affectedMemberDays: (r.delistings ?? []).reduce((sum, x) => sum + x.affectedMemberDays, 0), delistings: r.delistings ?? [],
  }));
  const union = new Map<string, DelistingEvent>();
  for (const scenario of scenarios) for (const event of scenario.delistings) union.set(event.symbol, event);
  const warnings = [
    'Retrospective sensitivity: the final available bar is identified using the full dataset; a data ending can reflect an outage, rename, takeover, or holiday rather than a delisting.',
    'Only names held on their final bar are settled; names with no price history or insufficient data to load cannot be held or modelled. Refer to membership coverage and skipped names.',
    'Affected member-days count subsequent UTC weekdays still in the index through the last portfolio bar; the combined count is the union across the three paths, not days actually held after settlement.',
    'Each settlement uses the assumed exact close and normal fees; subsequent decisions are rerun with the settled name unavailable. The benchmark is unchanged.',
  ];
  last.survivorship = { description: 'PIT delisting sensitivity: independently rerun last-price, 30% haircut, and 100% haircut settlements.', affectedNames: [...union.keys()].sort(), affectedMemberDays: [...union.values()].reduce((sum, event) => sum + event.affectedMemberDays, 0), scenarios, warnings };
  last.warnings.push('PIT delisting sensitivity uses retrospective last-bar identification; see survivorship for assumptions, coverage and all three independently rerun curves.');
  return last;
}
