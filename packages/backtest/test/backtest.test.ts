import { describe, expect, it } from 'vitest';
import { type Candle, deflatedSharpe, expectedMaxSharpe, normCdf, normInv, probabilisticSharpe, seededRng, bootstrapMeanCI, monteCarloTrades } from '@trader/shared';
import {
  BUILTIN_STRATEGIES,
  buyAndHold,
  donchianBreakout,
  gridFromSpecs,
  lookaheadAudit,
  optimize,
  runBacktest,
  smaCross,
  spaceSize,
  walkForward,
  type Strategy,
} from '../src/index.ts';

const DAY = 86400;
const T0 = Date.UTC(2020, 0, 1) / 1000;

/** Geometric random walk with optional drift, deterministic. */
function walk(n: number, opts: { drift?: number; vol?: number; seed?: number; start?: number } = {}): Candle[] {
  const rng = seededRng(opts.seed ?? 1);
  const out: Candle[] = [];
  let p = opts.start ?? 100;
  for (let i = 0; i < n; i++) {
    const o = p;
    const z = normInv(Math.min(0.999999, Math.max(1e-6, rng())));
    const c = o * Math.exp((opts.drift ?? 0) + (opts.vol ?? 0.02) * z);
    const h = Math.max(o, c) * (1 + 0.005 * rng());
    const l = Math.min(o, c) * (1 - 0.005 * rng());
    out.push({ time: T0 + i * DAY, open: o, high: h, low: l, close: c, volume: 1000 });
    p = c;
  }
  return out;
}

const flat = (n: number, price = 100): Candle[] => Array.from({ length: n }, (_, i) => ({ time: T0 + i * DAY, open: price, high: price, low: price, close: price, volume: 1 }));

const base = { symbol: 'BTCUSDT', tf: '1d' };

describe('quant stats', () => {
  it('normal CDF and inverse agree', () => {
    expect(normCdf(0)).toBeCloseTo(0.5, 6);
    expect(normCdf(1.96)).toBeCloseTo(0.975, 3);
    for (const p of [0.01, 0.2, 0.5, 0.9, 0.999]) expect(normCdf(normInv(p))).toBeCloseTo(p, 5);
  });
  it('PSR rises with sample size for the same Sharpe', () => {
    const a = probabilisticSharpe(0.05, 0, 100, 0, 3)!;
    const b = probabilisticSharpe(0.05, 0, 2000, 0, 3)!;
    expect(b).toBeGreaterThan(a);
    expect(b).toBeGreaterThan(0.95);
  });
  it('more trials raise the luck benchmark and deflate the Sharpe', () => {
    expect(expectedMaxSharpe(1000, 0.01)).toBeGreaterThan(expectedMaxSharpe(10, 0.01));
    const rng = seededRng(3);
    const rets = Array.from({ length: 500 }, () => 0.001 + 0.01 * normInv(Math.max(1e-6, rng())));
    expect(deflatedSharpe(rets, 1000, 0.002)!).toBeLessThan(deflatedSharpe(rets, 2, 0.002)!);
  });
  it('bootstrap CI brackets the mean; Monte Carlo is deterministic', () => {
    const xs = [1, -1, 2, -0.5, 1.5, -1, 0.8, 1.2];
    const ci = bootstrapMeanCI(xs)!;
    expect(ci.lo).toBeLessThan(ci.mean);
    expect(ci.hi).toBeGreaterThan(ci.mean);
    expect(monteCarloTrades([0.02, -0.01, 0.03, -0.02])).toEqual(monteCarloTrades([0.02, -0.01, 0.03, -0.02]));
  });
});

describe('execution timing', () => {
  it('a signal on bar i fills at the open of bar i+1, not the close it saw', () => {
    const c = walk(50, { seed: 5 });
    const s: Strategy = { name: 't', description: '', params: {}, warmup: () => 1, onBar: (ctx) => ctx.i === 10 && ctx.buy({ notional: 0.5 }) };
    const r = runBacktest(c, s, { ...base, config: { slippage: 'off', spread: 0 } });
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0].entryPrice).toBeCloseTo(c[11].open, 2);
    expect(r.trades[0].entryBar).toBe(11);
  });

  it('fill=close executes on the signal bar and warns that it is optimistic', () => {
    const c = walk(50, { seed: 5 });
    const s: Strategy = { name: 't', description: '', params: {}, warmup: () => 1, onBar: (ctx) => ctx.i === 10 && ctx.buy({ notional: 0.5 }) };
    const r = runBacktest(c, s, { ...base, config: { slippage: 'off', spread: 0, fill: 'close' } });
    expect(r.trades[0].entryPrice).toBeCloseTo(c[10].close, 2);
    expect(r.warnings.join(' ')).toMatch(/optimistic/);
  });

  it('a stop that the next bar gaps through fills at the gap open, not the stop', () => {
    const c = flat(30);
    c[21] = { ...c[21], open: 90, high: 91, low: 89, close: 90 }; // gap down through a 95 stop
    for (let i = 22; i < 30; i++) c[i] = { ...c[i], open: 90, high: 90, low: 90, close: 90 };
    const s: Strategy = { name: 't', description: '', params: {}, warmup: () => 1, onBar: (ctx) => ctx.i === 10 && ctx.buy({ stop: 95 }) };
    const r = runBacktest(c, s, { ...base, config: { slippage: 'off', spread: 0 } });
    expect(r.trades).toHaveLength(1);
    expect(r.trades[0].exitReason).toBe('sl');
    expect(r.trades[0].exitPrice).toBeCloseTo(90, 6);
    expect(r.trades[0].rMultiple!).toBeLessThan(-1.9); // a gap turns a 1R stop into a 2R loss
  });

  it('risk sizing loses the configured fraction at the stop', () => {
    const c = flat(30);
    for (let i = 15; i < 30; i++) c[i] = { ...c[i], open: i === 15 ? 100 : 94, high: 100, low: 94, close: 94 };
    const s: Strategy = { name: 't', description: '', params: {}, warmup: () => 1, onBar: (ctx) => ctx.i === 10 && ctx.buy({ stop: 95, risk: 0.02 }) };
    const r = runBacktest(c, s, { ...base, config: { slippage: 'off', spread: 0, balance: 10000 } });
    const t = r.trades[0];
    expect(t.exitPrice).toBeCloseTo(95, 6);
    expect(t.grossPnl).toBeCloseTo(-200, 0);
  });

  it('a costed buy-and-hold lands just under the raw price change', () => {
    const c = walk(400, { drift: 0.001, seed: 9 });
    const r = runBacktest(c, buyAndHold, { ...base, config: { slippage: 'realistic' } });
    expect(r.metrics.trades).toBe(1);
    expect(r.metrics.totalReturn).toBeLessThan(r.metrics.holdReturn + 1e-9);
    expect(1 + r.metrics.totalReturn).toBeGreaterThan((1 + r.metrics.holdReturn) * 0.99);
    expect(r.metrics.fees).toBeGreaterThan(0);
  });

  it('flags bars where both stop and target were inside the bar', () => {
    const c = flat(30);
    c[12] = { ...c[12], high: 120, low: 80 };
    const s: Strategy = { name: 't', description: '', params: {}, warmup: () => 1, onBar: (ctx) => ctx.i === 10 && ctx.buy({ stop: 90, target: 110 }) };
    const r = runBacktest(c, s, { ...base, config: { slippage: 'off', spread: 0 } });
    expect(r.warnings.join(' ')).toMatch(/both the stop and the target/);
  });

  it('the magnifier resolves which of stop and target came first from real lower-timeframe bars', () => {
    const c = flat(30);
    c[12] = { ...c[12], open: 100, high: 120, low: 80, close: 100 };
    // inside bar 12: the high comes first (target), then the low
    const H = 3600;
    const sub: Candle[] = [];
    for (let h = 0; h < 24; h++) {
      const t = c[12].time + h * H;
      const hi = h === 3 ? 120 : 100;
      const lo = h === 10 ? 80 : 100;
      sub.push({ time: t, open: 100, high: hi, low: lo, close: 100, volume: 1 });
    }
    const s: Strategy = { name: 't', description: '', params: {}, warmup: () => 1, onBar: (ctx) => ctx.i === 10 && ctx.buy({ stop: 90, target: 110 }) };
    // bar 12 closes flat (bullish-or-equal path visits the low first → stop) — the magnifier must override that
    const plain = runBacktest(c, s, { ...base, config: { slippage: 'off', spread: 0 } });
    const mag = runBacktest(c, s, { ...base, config: { slippage: 'off', spread: 0, magnifier: sub } });
    expect(plain.trades[0].exitReason).toBe('sl');
    expect(mag.trades[0].exitReason).toBe('tp');
  });
});

describe('lookahead audit', () => {
  it('passes every built-in strategy', () => {
    const c = walk(700, { seed: 21, drift: 0.0003 });
    for (const s of BUILTIN_STRATEGIES) {
      const a = lookaheadAudit(c, s, base);
      expect(a.ok, `${s.name}: ${JSON.stringify(a.mismatches)}`).toBe(true);
    }
  });
  it('catches a repainting custom indicator that peeks one bar ahead', () => {
    const c = walk(400, { seed: 22 });
    // a "centred" indicator: value[i] uses candles[i + 1] — the classic repaint
    const nextClose = (cs: readonly Candle[]) => cs.map((_, i) => cs[i + 1]?.close ?? null);
    const cheat: Strategy = {
      name: 'cheat',
      description: '',
      params: {},
      warmup: () => 1,
      onBar(ctx) {
        const next = ctx.ind.custom('next', nextClose);
        if (!ctx.position && next !== null && next > ctx.close()) ctx.buy({ notional: 1 });
        else if (ctx.position && next !== null && next < ctx.close()) ctx.exit();
      },
    };
    const honest: Strategy = { ...cheat, name: 'honest', onBar: (ctx) => void (ctx.ind.custom('prev', (cs) => cs.map((x) => x.close)) ?? 0 > ctx.close() ? ctx.buy() : ctx.exit()) };
    const a = lookaheadAudit(c, cheat, base);
    expect(a.ok).toBe(false);
    expect(a.mismatches.length).toBeGreaterThan(0);
    expect(lookaheadAudit(c, honest, base).ok).toBe(true);
    // and the cheat looks spectacular — which is exactly why the audit exists
    expect(runBacktest(c, cheat, base).metrics.sharpe).toBeGreaterThan(3);
  });
  it('the context refuses to read the future', () => {
    const c = walk(50);
    const s: Strategy = { name: 'peek', description: '', params: {}, warmup: () => 1, onBar: (ctx) => void ctx.close(-1) };
    expect(() => runBacktest(c, s, base)).toThrow(/lookahead/);
  });
});

describe('optimiser and walk-forward', () => {
  it('builds a grid from the parameter specs', () => {
    const g = gridFromSpecs(smaCross, ['fast', 'slow']);
    expect(g.fast).toEqual([5, 10, 15, 20, 25, 30, 35, 40, 45, 50]);
    expect(g.atrStop).toEqual([3]);
    expect(spaceSize(g)).toBe(10 * 9 * 1 * 1);
  });

  it('on a pure random walk the winner is deflated to noise', () => {
    const c = walk(1500, { seed: 31 });
    const space = gridFromSpecs(donchianBreakout, ['entry', 'exit']);
    const o = optimize(c, donchianBreakout, { ...base, space, minTrades: 10 });
    expect(o.tested).toBe(spaceSize(space));
    expect(o.best).not.toBeNull();
    expect(o.deflatedSharpe!).toBeLessThan(0.95);
    expect(o.verdict).toMatch(/Deflated Sharpe/);
  });

  it('walk-forward tiles out-of-sample windows without overlap', () => {
    const c = walk(1600, { seed: 41, drift: 0.0005 });
    const space = { fast: [10, 20], slow: [50, 100], atrStop: [3], shorts: [0] };
    const w = walkForward(c, smaCross, { ...base, space, folds: 4, minTrades: 1 });
    expect(w.folds).toHaveLength(4);
    for (let i = 1; i < w.folds.length; i++) {
      expect(w.folds[i].oosFrom).toBeGreaterThan(w.folds[i - 1].oosFrom);
      expect(w.folds[i].isTo).toBeLessThan(w.folds[i].oosFrom);
    }
    expect(w.equity.length).toBeGreaterThan(0);
    expect(w.verdict.length).toBeGreaterThan(0);
  });
});
