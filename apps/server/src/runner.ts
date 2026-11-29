import { DEFAULT_RULES, DEFAULT_SETTINGS } from '@trader/engine';
/**
 * Forward test: run a Strategy Lab strategy, unchanged, on live data against a dedicated paper account.
 *
 * How it stays "same code everywhere": on every newly closed bar the runner re-runs the ordinary backtest
 * engine over the history since warm-up, plus one extra bar made only of the live price at the new bar's
 * open. Actions the strategy queued at the close therefore execute exactly where a backtest would execute
 * them (the next open), and the backtest's final position, stops and resting orders become the live
 * account's target. There is no second implementation of the strategy API to drift from the first.
 *
 * Drift report: the backtest of the same period is the prediction; the paper account is what happened with
 * live quotes, real spread and real timing. Their gap is the forward-test result.
 */
import { allStrategies, loadHistory, loadStrategyAssets, runBacktest, type BacktestResult, warmupBars, defaultParams } from '@trader/backtest';
import type { MarketHub } from '@trader/data';
import { type Candle, resolveInstrument, tfSeconds } from '@trader/shared';
import type { BrokerManager } from './brokers.ts';
import type { Bus } from './bus.ts';
import { STRATEGY_DIR } from './paths.ts';
import * as repo from './repo.ts';

export interface RunSpec {
  id: string;
  strategy: string;
  symbol: string;
  tf: string;
  params: import('@trader/backtest').Params;
  risk: number;
  balance: number;
  accountId: string;
  startedAt: number;
  status: 'running' | 'stopped' | 'error';
  /** open time of the last closed bar processed */
  lastBar?: number;
  error?: string;
  /** mirror the account's fills to the broker's paper account */
  shadow?: boolean;
}

export interface RunSnapshot {
  time: number;
  liveEquity: number;
  btEquity: number;
  target: number;
  live: number;
  price: number;
  action?: string;
}

export interface DriftReport {
  run: RunSpec;
  bars: number;
  liveReturn: number;
  btReturn: number;
  /** live minus backtest return, in percentage points */
  gap: number;
  /** annualised std of the per-bar return differences */
  trackingError: number | null;
  btTrades: number;
  liveTrades: number;
  /** matched entries: live fill vs backtest fill, adverse = positive bp */
  entrySlipBps: number | null;
  matched: number;
  snapshots: RunSnapshot[];
  verdict: string;
}

const uid = () => `run_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** skip re-sizing an open position by less than this fraction of the target */
export const RESIZE_DEADBAND = 0.02;

export class StrategyRunner {
  private busy = new Set<string>();
  private timer?: NodeJS.Timeout;
  private last = new Map<string, BacktestResult>();
  now = () => Date.now() / 1000;

  constructor(
    private hub: MarketHub,
    private brokers: BrokerManager,
    private bus: Bus,
  ) {}

  specs(): RunSpec[] {
    return repo.kvGet<RunSpec[]>('runner:specs', []);
  }
  private save(specs: RunSpec[]) {
    repo.kvSet('runner:specs', specs);
  }
  private update(id: string, p: Partial<RunSpec>) {
    const all = this.specs().map((s) => (s.id === id ? { ...s, ...p } : s));
    this.save(all);
    return all.find((s) => s.id === id)!;
  }
  snapshots(id: string): RunSnapshot[] {
    return repo.kvGet<RunSnapshot[]>(`runner:snap:${id}`, []);
  }
  private snap(id: string, s: RunSnapshot) {
    const all = this.snapshots(id);
    all.push(s);
    repo.kvSet(`runner:snap:${id}`, all.slice(-5000));
  }
  /** symbols the runner needs quotes for */
  symbols(): string[] {
    return this.specs().filter((s) => s.status === 'running').map((s) => s.symbol);
  }

  startLoop(everyMs = 15000) {
    this.timer = setInterval(() => void this.tick(), everyMs);
    void this.tick();
  }
  stopLoop() {
    if (this.timer) clearInterval(this.timer);
  }

  async start(req: { strategy: string; symbol: string; tf: string; params?: import('@trader/backtest').Params; risk?: number; balance?: number; shadow?: boolean }): Promise<RunSpec> {
    const { strategies } = await allStrategies(STRATEGY_DIR);
    const s = strategies.find((x) => x.name === req.strategy);
    if (!s) throw new Error(`unknown strategy ${req.strategy}`);
    const inst = resolveInstrument(req.symbol);
    tfSeconds(req.tf);
    const balance = req.balance ?? 10000;
    // a forward test mirrors the backtest, so it runs on the research defaults (no retail rules or caps)
    const acc = this.brokers.create(`Run · ${s.name} · ${inst.display} ${req.tf}`, 'live', balance, true, { ...DEFAULT_SETTINGS, rules: { ...DEFAULT_RULES, enabled: false }, ...(req.shadow ? { route: { shadow: true } } : {}) });
    const tf = tfSeconds(req.tf);
    const spec: RunSpec = {
      id: uid(),
      strategy: s.name,
      symbol: inst.symbol,
      tf: req.tf,
      params: { ...defaultParams(s), ...(req.params ?? {}) },
      risk: req.risk ?? 0.01,
      balance,
      accountId: acc.id,
      // the first bar that may trade is the next one to open
      startedAt: Math.floor(this.now() / tf) * tf + tf,
      status: 'running',
      shadow: req.shadow,
    };
    this.save([...this.specs(), spec]);
    this.bus.emit('accounts_changed');
    this.bus.broadcast({ t: 'accounts' });
    return spec;
  }

  stop(id: string, flatten = true): RunSpec {
    const spec = this.specs().find((s) => s.id === id);
    if (!spec) throw new Error(`unknown run ${id}`);
    if (flatten) {
      const b = this.brokers.get(spec.accountId);
      for (const o of [...b.orders.values()]) b.cancelOrder(o.id, 'run stopped');
      if (b.positions.has(spec.symbol)) b.closePosition(spec.symbol);
    }
    return this.update(id, { status: 'stopped' });
  }

  async tick() {
    for (const spec of this.specs()) {
      if (spec.status !== 'running' || this.busy.has(spec.id)) continue;
      const tf = tfSeconds(spec.tf);
      const lastClosedOpen = Math.floor(this.now() / tf) * tf - tf;
      if (spec.lastBar !== undefined && lastClosedOpen <= spec.lastBar) continue;
      this.busy.add(spec.id);
      try {
        await this.step(spec);
      } catch (e) {
        this.update(spec.id, { error: (e as Error).message });
      } finally {
        this.busy.delete(spec.id);
      }
    }
  }

  /** Process the latest closed bar: re-run the backtest and bring the paper account to its state. */
  async step(spec: RunSpec, opts: { candles?: Candle[]; price?: number } = {}) {
    const { strategies } = await allStrategies(STRATEGY_DIR);
    const strategy = strategies.find((x) => x.name === spec.strategy);
    if (!strategy) throw new Error(`strategy ${spec.strategy} no longer exists`);
    const inst = resolveInstrument(spec.symbol);
    const tf = tfSeconds(spec.tf);
    const b = this.brokers.get(spec.accountId);
    const q = b.quotes.get(inst.symbol);
    const price = opts.price ?? (q ? (q.bid + q.ask) / 2 : undefined);
    if (!price) return; // no live quote yet: try again next tick
    const warm = warmupBars(strategy, spec.params as any);
    let candles = opts.candles;
    if (!candles) {
      const fetch = (s: string, t: string, r: { from?: number; to?: number; limit?: number }) => this.hub.getCandles(s, t, r);
      candles = (await loadHistory(fetch, inst.symbol, spec.tf, { from: spec.startedAt - (warm + 60) * tf, to: this.now() })).candles;
    }
    const now = this.now();
    const closed = candles.filter((c) => c.time + tf <= now);
    if (closed.length < warm + 2) throw new Error(`only ${closed.length} closed ${spec.tf} bars; need ${warm + 2}`);
    const lastClosed = closed[closed.length - 1];
    // the new bar, known only by its opening price (= the live price now)
    const openBar: Candle = { time: lastClosed.time + tf, open: price, high: price, low: price, close: price, volume: 0 };
    const series = [...closed, openBar];
    const fetchAsset = (s: string, t: string, r: { from?: number; to?: number; limit?: number }) => this.hub.getCandles(s, t, r);
    const assets = await loadStrategyAssets(fetchAsset, strategy, spec.tf, closed);
    let tradeFrom = series.findIndex((c) => c.time >= spec.startedAt);
    if (tradeFrom < 0) tradeFrom = series.length - 1;
    const res = runBacktest(series, strategy, {
      symbol: inst.symbol,
      tf: spec.tf,
      params: spec.params,
      assets,
      config: { balance: spec.balance, risk: spec.risk, tradeFrom, closeAtEnd: false },
    });
    this.last.set(spec.id, res);
    const action = this.sync(spec, res);
    const s = b.summary();
    this.snap(spec.id, { time: openBar.time, liveEquity: s.equity, btEquity: res.final?.equity ?? spec.balance, target: res.final?.position?.qty ?? 0, live: b.positions.get(inst.symbol)?.qty ?? 0, price, action });
    this.update(spec.id, { lastBar: lastClosed.time, error: undefined });
    return res;
  }

  /** Bring the paper account to the backtest's final state. Returns a short description of what changed. */
  private sync(spec: RunSpec, res: BacktestResult): string | undefined {
    const b = this.brokers.get(spec.accountId);
    const sym = spec.symbol;
    const inst = resolveInstrument(sym);
    const f = res.final;
    if (!f) return;
    const target = f.position?.qty ?? 0;
    const live = b.positions.get(sym)?.qty ?? 0;
    const did: string[] = [];
    // resting entry orders: replace when they differ
    const sig = (o: { side: string; type: string; qty: number; price?: number; stopPrice?: number }) => `${o.side}:${o.type}:${o.qty}:${o.price ?? ''}:${o.stopPrice ?? ''}`;
    const liveEntries = [...b.orders.values()].filter((o) => o.symbol === sym && o.kind !== 'sl' && o.kind !== 'tp');
    const want = f.orders.filter((o) => o.type !== 'market');
    if (liveEntries.map(sig).sort().join('|') !== want.map(sig).sort().join('|')) {
      for (const o of liveEntries) b.cancelOrder(o.id, 'runner resync');
      for (const o of want) {
        try {
          b.placeOrder({ symbol: sym, side: o.side, type: o.type as any, qty: o.qty, price: o.price, stopPrice: o.stopPrice, kind: (o.kind as any) ?? 'entry', reduceOnly: o.reduceOnly, stopLoss: o.stopLoss, takeProfit: o.takeProfit });
          did.push(`rest ${o.side} ${o.type} ${o.qty}`);
        } catch (e) {
          did.push(`order refused: ${(e as Error).message}`);
        }
      }
    }
    const d = Number((target - live).toFixed(10));
    // deadband: a re-size of an open position by under 2% (risk sizing re-run on a new bar) is noise, not a trade
    const resize = live !== 0 && target !== 0 && Math.sign(live) === Math.sign(target);
    const dust = resize && Math.abs(d) < RESIZE_DEADBAND * Math.abs(target);
    if (Math.abs(d) >= inst.minQty && !dust) {
      const reducing = live !== 0 && Math.sign(d) !== Math.sign(live) && Math.abs(d) <= Math.abs(live);
      try {
        b.placeOrder({ symbol: sym, side: d > 0 ? 'buy' : 'sell', type: 'market', qty: Math.abs(d), kind: reducing ? 'close' : 'entry', reduceOnly: reducing });
        did.push(`${d > 0 ? 'buy' : 'sell'} ${Math.abs(d)}`);
      } catch (e) {
        did.push(`order refused: ${(e as Error).message}`);
      }
    }
    if (target !== 0 && b.positions.has(sym) && (f.position?.sl !== undefined || f.position?.tp !== undefined)) {
      try {
        b.setPositionStops(sym, { sl: f.position?.sl ?? null, tp: f.position?.tp ?? null });
      } catch {
        /* position may have been stopped out meanwhile */
      }
    }
    return did.length ? did.join('; ') : undefined;
  }

  drift(id: string): DriftReport {
    const run = this.specs().find((s) => s.id === id);
    if (!run) throw new Error(`unknown run ${id}`);
    const snaps = this.snapshots(id);
    const res = this.last.get(id);
    const b = this.brokers.brokers.get(run.accountId);
    const liveEq = b ? b.summary().equity : (snaps[snaps.length - 1]?.liveEquity ?? run.balance);
    const btEq = snaps[snaps.length - 1]?.btEquity ?? run.balance;
    const liveReturn = liveEq / run.balance - 1;
    const btReturn = btEq / run.balance - 1;
    const diffs: number[] = [];
    for (let i = 1; i < snaps.length; i++) diffs.push(snaps[i].liveEquity / snaps[i - 1].liveEquity - snaps[i].btEquity / snaps[i - 1].btEquity);
    const tfSec = tfSeconds(run.tf);
    let te: number | null = null;
    if (diffs.length > 2) {
      const m = diffs.reduce((a, x) => a + x, 0) / diffs.length;
      const sd = Math.sqrt(diffs.reduce((a, x) => a + (x - m) ** 2, 0) / (diffs.length - 1));
      te = sd * Math.sqrt((365.25 * 86400) / tfSec);
    }
    // closed trades plus the position still open, on both sides
    const fp = res?.final?.position;
    const btOpen = fp && fp.openedAt !== undefined ? [{ side: fp.qty > 0 ? 'long' : 'short', entryPrice: fp.avgPrice, openedAt: fp.openedAt }] : [];
    const btTrades = [...(res?.trades ?? []), ...btOpen].filter((t) => t.openedAt >= run.startedAt);
    const liveTrades = repo.queryTrades({ accountId: run.accountId, limit: 10000 } as any).filter((t) => t.openedAt >= run.startedAt);
    // match each backtest entry to the live trade opened within one bar on the same side
    const slips: number[] = [];
    for (const t of btTrades) {
      const l = liveTrades.find((x) => x.side === t.side && Math.abs(x.openedAt - t.openedAt) <= tfSec);
      if (l) slips.push(((t.side === 'long' ? l.entryPrice - t.entryPrice : t.entryPrice - l.entryPrice) / t.entryPrice) * 1e4);
    }
    const entrySlipBps = slips.length ? slips.reduce((a, x) => a + x, 0) / slips.length : null;
    const gap = (liveReturn - btReturn) * 100;
    const verdict =
      snaps.length < 20
        ? `Only ${snaps.length} bars forward — too early to judge. Keep it running.`
        : Math.abs(gap) < 0.5 && (te ?? 0) < 0.05
          ? `Live tracks the backtest closely (${gap >= 0 ? '+' : ''}${gap.toFixed(2)} pp over ${snaps.length} bars). The backtest's cost model holds up for this strategy.`
          : gap < 0
            ? `Live is ${(-gap).toFixed(2)} pp behind the backtest over ${snaps.length} bars${entrySlipBps !== null ? `, with entries ${entrySlipBps.toFixed(1)} bp worse on average` : ''}. The backtest is optimistic for this strategy — trust its results less.`
            : `Live is ${gap.toFixed(2)} pp ahead of the backtest over ${snaps.length} bars — luck or conservative costs; not a reason to size up.`;
    return { run, bars: snaps.length, liveReturn, btReturn, gap, trackingError: te, btTrades: btTrades.length, liveTrades: liveTrades.length, entrySlipBps, matched: slips.length, snapshots: snaps.slice(-500), verdict };
  }
}
