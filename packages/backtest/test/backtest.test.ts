import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type Candle, resolveInstrument, deflatedSharpe, expectedMaxSharpe, normCdf, normInv, probabilisticSharpe, seededRng, bootstrapMeanCI, monteCarloTrades } from '@trader/shared';
import {
  BUILTIN_STRATEGIES,
  buyAndHold,
  donchianBreakout,
  gridFromSpecs,
  liquidityModel,
  loadCsv,
  findPython,
  loadPythonStrategy,
  lookaheadAudit,
  optimize,
  runBacktest,
  smaCross,
  pairsZscore,
  spaceSize,
  walkForward,
  type Strategy,
} from '../src/index.ts';

const DAY = 86400;
const T0 = Date.UTC(2020, 0, 1) / 1000;

const python = findPython();
it.skipIf(!python)(`Python SMA cross matches TypeScript trades${python ? '' : ' (Python not found)'}`, () => {
  const candles = walk(300, { seed: 14 });
  const params = { fast: 5, slow: 20, atrStop: 3, shorts: 1 };
  const opts = { symbol: 'AAPL', tf: '1d', params, config: { fast: true } };
  const py = loadPythonStrategy(path.resolve('strategies/sma_cross.py'));
  const actual = runBacktest(candles, py, opts);
  const expected = runBacktest(candles, smaCross, opts);
  expect(expected.trades.length).toBeGreaterThan(0);
  expect(actual.trades).toEqual(expected.trades);
  expect(lookaheadAudit(candles, py, opts, [0.5]).ok).toBe(true);
});

it.skipIf(!python)('stops a Python strategy that does not respond', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-python-'));
  const file = path.join(dir, 'hang.py');
  try {
    fs.writeFileSync(file, 'import sys, json, time\nif "--describe" in sys.argv:\n print(json.dumps({"name":"hang","params":{}}))\nelse:\n time.sleep(60)\n');
    const strategy = loadPythonStrategy(file);
    expect(() => runBacktest(walk(4), strategy, { symbol: 'AAPL', tf: '1d', pythonTimeoutMs: 300, config: { fast: true } })).toThrow(/timed out after 300ms/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it('reports CSV quality and refuses duplicate or unsorted timestamps', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-csv-'));
  const file = path.join(dir, 'bars.csv');
  try {
    const header = 'time,open,high,low,close,volume\n';
    fs.writeFileSync(file, header + '2020-01-01T00:00:00Z,1,2,1,2,10\n1578009600,0,1,2,1,10\n');
    const data = loadCsv(file, '1d');
    expect(data.source).toBe(`csv:${file}`);
    expect(data.warnings[0]).toContain('1 gaps');
    expect(data.warnings[0]).toContain('1 rows with non-positive');
    expect(data.warnings[0]).toContain('1 rows with high < low');
    fs.writeFileSync(file, header + '1,1,2,1,2,10\n1,1,2,1,2,10\n');
    expect(() => loadCsv(file, '1d')).toThrow(/duplicate/);
    fs.writeFileSync(file, header + '2,1,2,1,2,10\n1,1,2,1,2,10\n');
    expect(() => loadCsv(file, '1d')).toThrow(/unsorted/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it('exposes only asset bars closed by the main bar close', () => {
  const main = walk(12);
  const other = walk(12).map(c => ({ ...c, time: c.time + DAY / 2 }));
  const seen: number[] = [];
  const strategy: Strategy<{}> = { name: 'clock', description: '', params: {}, warmup: () => 1, onBar(ctx) {
    const a = ctx.asset('SPY');
    seen.push(a.bars ? a.candle().time : -1);
    if (a.bars) expect(a.candle().time + DAY).toBeLessThanOrEqual(ctx.time + DAY);
  } };
  runBacktest(main, strategy, { symbol: 'SPY', tf: '1d', assets: { SPY: other }, config: { fast: true } });
  expect(seen[0]).toBe(-1);
  expect(seen[1]).toBe(other[0].time);
});

it('runs and audits the pairs example', () => {
  const main = walk(100, { seed: 1 });
  const assets = { SPY: walk(100, { seed: 2 }) };
  const opts = { symbol: 'AAPL', tf: '1d', assets, config: { fast: true } };
  expect(runBacktest(main, pairsZscore, opts).plots.zscore.some(x => x !== null)).toBe(true);
  expect(lookaheadAudit(main, pairsZscore, opts).ok).toBe(true);
});

it('builds typed parameter grids and respects fixed values', () => {
  const strategy = { params: {
    length: { default: 2, min: 2, max: 4, step: 1 },
    hedge: { type: 'enum' as const, default: 'none', options: ['none', 'other'] },
    enabled: { type: 'bool' as const, default: false },
  } };
  const grid = gridFromSpecs(strategy);
  expect(grid).toEqual({ length: [2, 3, 4], hedge: ['none', 'other'], enabled: [false, true] });
  expect(spaceSize(grid)).toBe(12);
  expect(spaceSize(gridFromSpecs(strategy, undefined, { hedge: 'none' }))).toBe(6);
  expect(gridFromSpecs(strategy, ['enabled'])).toEqual({ length: [2], hedge: ['none'], enabled: [false, true] });
});

/** Geometric random walk with optional drift, deterministic. */
function walk(n: number, opts: { drift?: number; vol?: number; seed?: number; start?: number; volume?: number } = {}): Candle[] {
  const rng = seededRng(opts.seed ?? 1);
  const out: Candle[] = [];
  let p = opts.start ?? 100;
  for (let i = 0; i < n; i++) {
    const o = p;
    const z = normInv(Math.min(0.999999, Math.max(1e-6, rng())));
    const c = o * Math.exp((opts.drift ?? 0) + (opts.vol ?? 0.02) * z);
    const h = Math.max(o, c) * (1 + 0.005 * rng());
    const l = Math.min(o, c) * (1 - 0.005 * rng());
    out.push({ time: T0 + i * DAY, open: o, high: h, low: l, close: c, volume: opts.volume ?? 1e9 });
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
    const trades = Array.from({ length: 40 }, (_, i) => ({ pnl: i % 8 < 4 ? 20 : -10, equityAtOpen: 1000, initialRisk: 10 }));
    const mc = monteCarloTrades(trades, 2);
    expect(mc).toEqual(monteCarloTrades(trades, 2));
    expect(mc).toMatchObject({ reliable: true, years: 2, blockLength: 4, riskFraction: 0.01 });
    if (mc.reliable) {
      expect(mc.maxDrawdown.p95).toBeGreaterThan(0);
      expect(monteCarloTrades(trades, 1)).toMatchObject({ cagr: { p50: expect.closeTo((1 + mc.cagr.p50) ** 2 - 1, 3) } });
    }
  });

  it('suppresses unstable trade-resampling percentiles on a 21-trade sample', () => {
    const trades = Array.from({ length: 21 }, (_, i) => ({ pnl: i % 3 ? 550 : -200, equityAtOpen: 1000, initialRisk: 10 }));
    const result = monteCarloTrades(trades, 0.3);
    expect(result).toMatchObject({ reliable: false, trades: 21, note: expect.stringMatching(/too few trades for Monte Carlo/i) });
    expect(result).not.toHaveProperty('cagr');
    expect(result).not.toHaveProperty('probRuin');
    expect(monteCarloTrades([...trades, ...trades], 0.1)).toMatchObject({ reliable: false, note: expect.stringMatching(/sample too short/i) });
  });

  it('caps a fixed sizing budget at the actual size of each sampled trade', () => {
    const small = { pnl: 10, equityAtOpen: 1000, initialRisk: 5 };
    const large = { pnl: 400, equityAtOpen: 1000, initialRisk: 100 };
    const trades = [...Array(4).fill(small), ...Array(36).fill(large)];
    const result = monteCarloTrades(trades, 2, 1, 0.5, () => 0);
    expect(result).toMatchObject({ reliable: true, riskFraction: 0.1, cagr: { p50: expect.closeTo(1.01 ** 20 - 1, 8) } });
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
    expect(r.metrics.positionSizing).toMatchObject({
      filledEntries: { stopRisk: 1, notional: 0, explicitQty: 0 },
      defaultStopRiskFraction: 0.01, stopRiskFractionRange: [0.02, 0.02], notionalFractionRange: null,
    });
  });

  it('the benchmark and a buy-and-hold strategy start from the same balance (both bought at the first open)', () => {
    // the first traded bar opens at 100 and closes at 110: a benchmark priced from that close would start 10% behind
    const c = flat(120, 100).map((b, i) => (i === 50 ? { ...b, open: 100, high: 111, low: 99, close: 110 } : i > 50 ? { ...b, open: 110, high: 110, low: 110, close: 110 } : b));
    const r = runBacktest(c, buyAndHold, { ...base, config: { tradeFrom: 50 } });
    const first = r.equity[0];
    // the strategy pays fees and the half spread; otherwise the two marks are the same on the first bar
    expect(Math.abs(first.equity - first.hold) / first.hold).toBeLessThan(0.01);
  });

  it('a costed buy-and-hold lands just under the raw price change', () => {
    const c = walk(400, { drift: 0.001, seed: 9 });
    const r = runBacktest(c, buyAndHold, { ...base, config: { slippage: 'realistic' } });
    expect(r.metrics.trades).toBe(1);
    expect(r.metrics.totalReturn).toBeLessThan(r.metrics.holdReturn + 1e-9);
    expect(1 + r.metrics.totalReturn).toBeGreaterThan((1 + r.metrics.holdReturn) * 0.99);
    expect(r.metrics.fees).toBeGreaterThan(0);
    expect(r.metrics.positionSizing).toMatchObject({
      filledEntries: { stopRisk: 0, notional: 1, explicitQty: 0 },
      stopRiskFractionRange: null, notionalFractionRange: [1, 1],
    });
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
      const a = lookaheadAudit(c, s, { ...base, assets: { SPY: walk(700, { seed: 22 }) } });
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

describe('market impact and historical financing', () => {
  it('liquidityModel only uses complete past days', () => {
    const c = walk(60, { volume: 500 });
    c[40] = { ...c[40], volume: 1e9 }; // a huge day: must not be visible on that same day
    const liq = liquidityModel(c);
    expect(liq(c[40].time)!.adv).toBeCloseTo(500, 6);
    expect(liq(c[41].time)!.adv).toBeGreaterThan(1e7);
    expect(liq(c[2].time)).toBeUndefined();
  });

  it('a thin market costs the square root of participation, and too big an order is refused', () => {
    const s: Strategy = { name: 't', description: '', params: {}, warmup: () => 1, onBar: (ctx) => ctx.i === 30 && ctx.buy({ qty: 1 }) };
    const deep = runBacktest(walk(60, { seed: 3 }), s, { ...base, config: { slippage: 'off', spread: 0 } });
    const thin = runBacktest(walk(60, { seed: 3, volume: 50 }), s, { ...base, config: { slippage: 'off', spread: 0 } });
    const off = runBacktest(walk(60, { seed: 3, volume: 50 }), s, { ...base, config: { slippage: 'off', spread: 0, impact: false } });
    expect(thin.trades[0].entryPrice).toBeGreaterThan(deep.trades[0].entryPrice * 1.001);
    expect(off.trades[0].entryPrice).toBeCloseTo(deep.trades[0].entryPrice, 8);
    const huge: Strategy = { ...s, onBar: (ctx) => ctx.i === 30 && ctx.buy({ qty: 20 }) };
    const r = runBacktest(walk(60, { seed: 3, volume: 50 }), huge, { ...base, config: { slippage: 'off', spread: 0, balance: 1e7 } });
    expect(r.trades.length).toBe(0);
    expect(r.warnings.join(' ')).toMatch(/average daily volume/);
  });

  it('charges the historical funding print at each settlement, not one fixed rate', () => {
    const c = flat(10, 100);
    const s: Strategy = { name: 't', description: '', params: {}, warmup: () => 1, onBar: (ctx) => ctx.i === 1 && ctx.buy({ qty: 10 }) };
    const inst = { ...resolveInstrument('BTCUSDT'), perp: true, financing: 'funding' as const, fundingRate: 0 };
    const mid = c[5].time;
    const r = runBacktest(c, s, {
      ...base,
      inst,
      config: { slippage: 'off', spread: 0 },
      financing: { at: (t) => ({ fundingRate: t < mid ? 0.001 : -0.001 }), source: 'test' },
    });
    const run = (f: (t: number) => number) => runBacktest(c, s, { ...base, inst, config: { slippage: 'off', spread: 0 }, financing: { at: (t) => ({ fundingRate: f(t) }), source: 'test' } }).trades[0].swap;
    const pays = run(() => 0.001);
    const earns = run(() => -0.001);
    const varying = run((t) => (t < mid ? 0.001 : -0.001));
    expect(pays).toBeLessThan(-20); // long pays positive funding: 0.1% of $1000 per 8h
    expect(earns).toBeCloseTo(-pays, 6);
    expect(varying).toBeGreaterThan(pays + 5);
    expect(varying).toBeLessThan(earns - 5);
  });
});

describe('total return: dividends', () => {
  // weekday daily bars at 14:30 UTC (US open) with a flat price, so the only P&L is the dividend
  const weekdays = (n: number, price = 100): Candle[] => {
    const out: Candle[] = [];
    for (let d = 0; out.length < n; d++) {
      const t = Date.UTC(2024, 0, 2 + d, 14, 30) / 1000;
      const wd = new Date(t * 1000).getUTCDay();
      if (wd === 0 || wd === 6) continue;
      out.push({ time: t, open: price, high: price, low: price, close: price, volume: 1e9 });
    }
    return out;
  };
  const shortHold: Strategy = { name: 'short-hold', description: '', params: {}, warmup: () => 1, onBar: (c) => void (!c.state.done && (c.sell({ qty: 10 }), (c.state.done = true))) };
  const longHold: Strategy = { name: 'long-hold', description: '', params: {}, warmup: () => 1, onBar: (c) => void (!c.state.done && (c.buy({ qty: 10 }), (c.state.done = true))) };

  it('credits a long, charges a short, and the hold benchmark reinvests', () => {
    const cs = weekdays(60);
    const ex = cs[30].time;
    const opts = { symbol: 'SPY', tf: '1d', config: { slippage: 'off' as const, financing: false, impact: false, balance: 100000 }, dividends: [{ exTime: ex, amount: 2 }] };
    const lng = runBacktest(cs, longHold, opts);
    const shrt = runBacktest(cs, shortHold, opts);
    const none = runBacktest(cs, longHold, { ...opts, dividends: [] });
    // 10 shares × $2
    expect(lng.metrics.totalReturn * 100000 - none.metrics.totalReturn * 100000).toBeCloseTo(20, 4);
    expect(shrt.final!.equity - (runBacktest(cs, shortHold, { ...opts, dividends: [] }).final!.equity)).toBeCloseTo(-20, 4);
    // hold: +2% (2 / 100) from the ex-date on
    const h = lng.equity;
    expect(h[h.length - 1].hold / h[0].hold).toBeCloseTo(1.02, 6);
    expect(lng.warnings.some((w) => w.startsWith('Total return'))).toBe(true);
    expect(none.warnings.some((w) => /Price-only data/.test(w))).toBe(true);
  });

  it('a dividend before the position opened is not paid', () => {
    const cs = weekdays(60);
    const r = runBacktest(cs, longHold, { symbol: 'SPY', tf: '1d', config: { slippage: 'off', financing: false, impact: false }, dividends: [{ exTime: cs[1].time, amount: 5 }] });
    expect(r.warnings.find((w) => w.startsWith('Total return'))).toMatch(/0 dividend payment/);
  });
});
