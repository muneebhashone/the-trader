import { describe, expect, it } from 'vitest';
import { type Candle, normInv, seededRng } from '@trader/shared';
import {
  datasetKey,
  loadHistory,
  cpcv,
  type Strategy,
  isMemberAt,
  membersAt,
  membersBetween,
  membershipCoverage,
  optimize,
  parseMembershipCsv,
  priorFromLedger,
  runPortfolioBacktest,
  sampleMembers,
  smaCross,
  statsOf,
  statsVariance,
  walkForward,
  type PortfolioStrategy,
} from '../src/index.ts';

const DAY = 86400;
const T0 = Date.UTC(2020, 0, 6) / 1000; // a Monday
const d = (i: number) => new Date((T0 + i * DAY) * 1000).toISOString().slice(0, 10);

function series(n: number, drift: number, seed: number, start = 0): Candle[] {
  const rng = seededRng(seed);
  let p = 100;
  return Array.from({ length: n }, (_, i) => {
    const o = p;
    p = o * Math.exp(drift + 0.01 * normInv(Math.min(0.999999, Math.max(1e-6, rng()))));
    return { time: T0 + (start + i) * DAY, open: o, high: Math.max(o, p) * 1.002, low: Math.min(o, p) * 0.998, close: p, volume: 1e9 };
  });
}

it('uses benchmark alpha for the plain backtest verdict even with a high cash PSR', async () => {
  const { backtestVerdict } = await import('../src/index.ts');
  const metrics = { totalReturn: 0.2, holdReturn: 0.3, trades: 150, psr: 0.99, vsHold: { alphaAnn: -0.001, alphaT: -0.01 } };
  const verdict = () => backtestVerdict({ metrics } as Parameters<typeof backtestVerdict>[0]);
  expect(verdict()).toMatch(/beats cash, not the asset.*-0.01.*positive alpha is not established/i);
  metrics.vsHold = { alphaAnn: 0.02, alphaT: 2.5 };
  expect(verdict()).toMatch(/statistically supported positive alpha.*full sample/i);
});

describe('point-in-time membership', () => {
  const csv = ['ticker,start_date,end_date', `AAA,${d(0)},${d(100)}`, `BBB,${d(0)},`, `CCC,${d(50)},`, `AAA,${d(150)},`, `DDD,${d(0)},${d(20)}`].join('\n');
  const m = parseMembershipCsv(csv, 'test');

  it('answers membership by date, with leaving and rejoining', () => {
    expect(isMemberAt(m, 'AAA', T0 + 10 * DAY)).toBe(true);
    expect(isMemberAt(m, 'AAA', T0 + 100 * DAY)).toBe(false); // the end date is the first day out
    expect(isMemberAt(m, 'AAA', T0 + 160 * DAY)).toBe(true);
    expect(isMemberAt(m, 'CCC', T0 + 49 * DAY)).toBe(false);
    expect(membersAt(m, T0 + 60 * DAY)).toEqual(['AAA', 'BBB', 'CCC']);
    expect(membersBetween(m, T0 + 30 * DAY, T0 + 40 * DAY)).toEqual(['AAA', 'BBB']);
    expect(membersBetween(m, T0, T0 + 200 * DAY)).toEqual(['AAA', 'BBB', 'CCC', 'DDD']);
  });

  it('samples from everyone who was ever a member, deterministically', () => {
    const all = Array.from({ length: 50 }, (_, i) => `T${i}`);
    const a = sampleMembers(all, 10, 7);
    expect(a).toEqual(sampleMembers(all, 10, 7));
    expect(new Set(a).size).toBe(10);
    expect(sampleMembers(all, 10, 8)).not.toEqual(a);
  });

  it('reports coverage and lists members with no price history instead of dropping them', () => {
    const data = { AAA: series(200, 0, 1), BBB: series(200, 0, 2), CCC: series(150, 0, 3, 50) }; // DDD: none
    const c = membershipCoverage(m, ['AAA', 'BBB', 'CCC', 'DDD'], data, T0, T0 + 199 * DAY);
    expect(c.missing).toEqual(['DDD']);
    expect(c.fraction).toBeGreaterThan(0.9);
    expect(c.fraction).toBeLessThan(1);
  });

  it('a portfolio may only hold members: leavers are sold, joiners bought only after joining', () => {
    const data = { AAA: series(200, 0.001, 1), BBB: series(200, 0.001, 2), CCC: series(150, 0.001, 3, 50) };
    const seen: { t: number; syms: string[] }[] = [];
    const ew: PortfolioStrategy = {
      name: 'ew-all-symbols',
      description: '',
      kind: 'portfolio',
      params: {},
      rebalance: 'month',
      // deliberately tries to hold every symbol it knows, members or not
      onRebalance: (ctx) => {
        seen.push({ t: ctx.time, syms: ctx.all().map((v) => v.symbol) });
        ctx.target(Object.fromEntries(ctx.symbols.map((s) => [s, 1 / ctx.symbols.length])));
      },
    };
    const r = runPortfolioBacktest(data, ew, { tf: '1d', config: { slippage: 'off', impact: false }, membership: { isMember: (s, t) => isMemberAt(m, s, t), source: 'test' } });
    // ctx.all() only lists members
    for (const x of seen) for (const s of x.syms) expect(isMemberAt(m, s, x.t)).toBe(true);
    // AAA was held while a member, then sold after it left at day 100 (and rebought on rejoining at 150)
    const aaa = r.trades.filter((t) => t.symbol === 'AAA');
    expect(aaa.length).toBeGreaterThanOrEqual(1);
    const firstExit = Math.min(...aaa.map((t) => t.closedAt ?? Infinity));
    expect(firstExit).toBeGreaterThanOrEqual(T0 + 100 * DAY);
    expect(firstExit).toBeLessThan(T0 + 103 * DAY);
    // CCC never bought before it joined at day 50
    const ccc = r.trades.filter((t) => t.symbol === 'CCC');
    expect(Math.min(...ccc.map((t) => t.openedAt))).toBeGreaterThanOrEqual(T0 + 50 * DAY);
    expect(r.warnings.join(' ')).toMatch(/Point-in-time universe/);
    expect(r.warnings.join(' ')).toMatch(/target weight\(s\) on non-members were ignored/);
  });
});

describe('closed price history', () => {
  it('sorts fetched bars and excludes the currently forming bar with a warning', async () => {
    const now = Math.floor(Date.now() / 1000), start = Math.floor(now / 86400) * 86400;
    const mk = (time: number, close: number) => ({ time, open: close, high: close, low: close, close, volume: 1 });
    const fetch = async () => ({ source: 'test', candles: [mk(start, 110), mk(start - 86400, 100)] });
    const a = await loadHistory(fetch, 'BTCUSDT', '1d');
    expect(a.candles).toEqual([mk(start - 86400, 100)]);
    expect(a.warnings.join(' ')).toMatch(/incomplete.*closed bars/);
  });
});

describe('sample-scaled research eligibility', () => {
  const slow: Strategy = {
    name: 'slow-clock', description: 'approximately three trades per year', params: {}, warmup: () => 1,
    onBar(ctx) { if (ctx.i % 100 === 2) ctx.buy({ notional: 0.2 }); else if (ctx.i % 100 === 50 && ctx.position) ctx.exit(); },
  };
  const candles = series(2000, 0.0002, 55);
  const base = { symbol: 'BTCUSDT', tf: '1d', space: {}, config: { fast: true, financing: false } };
  it('scales the same rule for full samples and each fold and admits a slow strategy', () => {
    const opt = optimize(candles, slow, base);
    const cp = cpcv(candles, slow, { ...base, groups: 4, testGroups: 1 });
    const wf = walkForward(candles, slow, { ...base, folds: 3 });
    expect(opt.best).not.toBeNull(); expect(cp.best).not.toBeNull(); expect(wf.anyValid).toBe(true);
    expect(opt.selectionRule).toEqual(cp.selectionRule);
    expect(opt.selectionRule.minTrades).toBeGreaterThanOrEqual(5);
    expect(opt.selectionRule.minTrades).toBeLessThan(30);
    expect(opt.selectionRule.explanation).toMatch(/not evidence of significance/);
    expect(wf.folds.every(f => f.selectionRule.minTrades >= 5 && f.selectionRule.minTrades < opt.selectionRule.minTrades)).toBe(true);
  });
  it('records no trial statistics when every configuration is filtered', () => {
    const opts = { ...base, minTrades: 10000 };
    const opt = optimize(candles, slow, opts);
    const cp = cpcv(candles, slow, opts);
    const wf = walkForward(candles, slow, { ...opts, folds: 3 });
    expect(opt.tested).toBe(1); expect(opt.trialStats.n).toBe(0); expect(opt.cumulativeTrials).toBe(0);
    expect(opt.verdict).toMatch(/no trials.*ledger/i);
    expect(cp.trialStats.n).toBe(0); expect(cp.cumulativeTrials).toBe(0);
    expect(cp.headline.reasons.join(' ')).toMatch(/no trials.*ledger/i);
    expect(wf.anyValid).toBe(false); expect(wf.trialStats!.n).toBe(0);
    expect(wf.verdict).toMatch(/loosen/i);
  });
  it('distinguishes current effective configurations from ledger deflation trials and suppresses thin bands from the headline', () => {
    const cp = cpcv(candles, slow, { ...base, minTrades: 1, groups: 4, testGroups: 1, purge: 200, priorTrials: { n: 100, sum: 0, sumSq: 0.01 } });
    expect(cp.configEffectiveN).toBeCloseTo(1);
    expect(cp.ledgerEffectiveTrials!).toBeGreaterThan(cp.configEffectiveN);
    expect(cp.oosBandIsDistribution).toBe(false);
    const headline = cp.headline.reasons.join(' ');
    expect(headline).toMatch(/configEffectiveN.*correlation-adjusted/);
    expect(headline).toMatch(/ledgerEffectiveTrials.*DSR and MinBTL/);
    expect(headline).not.toMatch(/5–95%/);
    expect(cp.details.oosSharpeBand).toHaveProperty('p5'); expect(cp.details.oosSharpeBand).toHaveProperty('p95');
  });
});

describe('multiple-testing ledger', () => {
  it('pools trial statistics exactly', () => {
    const a = [0.01, 0.02, -0.01];
    const b = [0.03, 0.0];
    const s = statsOf([...a, ...b]);
    const v = statsVariance(s)!;
    const mean = s.sum / s.n;
    const ref = [...a, ...b].reduce((x, y) => x + (y - mean) ** 2, 0) / (s.n - 1);
    expect(v).toBeCloseTo(ref, 12);
  });

  it('counts earlier runs on overlapping data, across strategies, but not unrelated data', () => {
    const key = datasetKey(['ETHUSDT', 'BTCUSDT'], '1d');
    expect(key).toBe(datasetKey(['btcusdt', 'ETHUSDT'], '1d'));
    const rows = [
      { key, strategy: 'a', kind: 'optimize', from: 0, to: 1000, n: 100, sum: 1, sumSq: 1, time: 1 },
      { key, strategy: 'b', kind: 'optimize', from: 100, to: 1100, n: 50, sum: 1, sumSq: 1, time: 2 },
      { key, strategy: 'a', kind: 'optimize', from: 5000, to: 6000, n: 999, sum: 1, sumSq: 1, time: 3 }, // other period
      { key: datasetKey(['SPY'], '1d'), strategy: 'a', kind: 'optimize', from: 0, to: 1000, n: 999, sum: 1, sumSq: 1, time: 4 },
    ];
    const p = priorFromLedger(rows, key, 50, 1050);
    expect(p.stats.n).toBe(150);
    expect(p.runs).toBe(2);
    expect(p.strategies.sort()).toEqual(['a', 'b']);
  });

  it('earlier trials deflate today\'s winner and raise the luck bar', () => {
    const c = series(800, 0.0004, 11);
    const opts = { symbol: 'SPY', tf: '1d', space: { fast: [5, 10, 20], slow: [50, 100] }, minTrades: 1, config: { slippage: 'off' as const } };
    const fresh = optimize(c, smaCross, opts);
    expect(fresh.cumulativeTrials).toBe(fresh.tested);
    expect(fresh.trialStats.n).toBeGreaterThan(0);
    const prior = { n: 2000, sum: fresh.trialStats.sum / fresh.trialStats.n * 2000, sumSq: (fresh.trialStats.sumSq / fresh.trialStats.n) * 2000 };
    const again = optimize(c, smaCross, { ...opts, priorTrials: prior });
    expect(again.cumulativeTrials).toBe(fresh.tested + 2000);
    expect(again.luckSharpe).toBeGreaterThan(fresh.luckSharpe);
    expect(again.runOnlyDeflatedSharpe).toEqual(fresh.runOnlyDeflatedSharpe);
    expect(again.runOnlyDeflatedSharpe?.label).toMatch(/global ledger by design/);
    if (fresh.deflatedSharpe !== null && again.deflatedSharpe !== null) expect(again.deflatedSharpe).toBeLessThanOrEqual(fresh.deflatedSharpe);
    expect(again.verdict).toMatch(/all \d+ trials run on this data so far/);
  });

  it('bootstraps OOS Sharpe with whole fold blocks and labels insufficient folds', async () => {
    const { foldSharpeBootstrap } = await import('../src/index.ts');
    const blocks = [[0.01, 0.03], [-0.04, -0.02]];
    const result = foldSharpeBootstrap(blocks, 252);
    expect(result).toEqual(foldSharpeBootstrap(blocks, 252));
    expect(result.sharpeCI?.low).toBeLessThan(0);
    expect(result.sharpeCI?.high).toBeGreaterThan(0);
    expect(result).toMatchObject({ folds: 2, warning: expect.stringContaining('fragile') });
    expect(foldSharpeBootstrap([blocks[0]], 252).sharpeCI).toBeNull();
  });

  it('reports rolling and anchored fold setup including effective windows and search filters', () => {
    const c = series(900, 0.0003, 12);
    const opts = { symbol: 'SPY', tf: '1d', space: { fast: [5, 10], slow: [50, 100] }, minTrades: 1, folds: 3, maxTrials: 3, config: { slippage: 'off' as const } };
    const rolling = walkForward(c, smaCross, opts);
    expect(rolling.trialStats!.n).toBeLessThanOrEqual(4);
    const anchored = walkForward(c, smaCross, { ...opts, folds: 4, anchored: true });
    expect(rolling.setup).toMatchObject({ folds: 3, window: 'rolling', anchored: false, oosFraction: 0.25, gridSize: 4, maxTrials: 3 });
    expect(anchored.setup).toMatchObject({ folds: 4, window: 'anchored', anchored: true, gridSize: 4, maxTrials: 3 });
    expect(rolling.setup.windows.every(x => x.trainBars > 0 && x.testBars > 0 && x.trainFrom <= x.trainTo && x.trainTo < x.testFrom && x.testFrom <= x.testTo && x.selectionRule.minTrades === 1)).toBe(true);
    expect(anchored.setup.windows.at(-1)!.trainBars).toBeGreaterThan(anchored.setup.windows[0].trainBars);
    expect(rolling.setup.windows.map(x => x.trainBars)).toEqual(rolling.folds.map(x => x.trainBars));
  });

  it('walk-forward reports the trials it ran, for the ledger', () => {
    const c = series(900, 0.0003, 12);
    const w = walkForward(c, smaCross, { symbol: 'SPY', tf: '1d', space: { fast: [5, 10], slow: [50, 100] }, minTrades: 1, folds: 3, config: { slippage: 'off' } });
    expect(w.trialStats!.n).toBeGreaterThan(0);
    expect(w.trialStats!.n).toBeLessThanOrEqual(3 * 5);
  });
});
