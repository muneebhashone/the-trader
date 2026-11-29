import { expect, it } from 'vitest';
import { cpcv, emaTrend, optimize, runBacktest, smaCross, walkForward } from '../src/index.ts';
import type { Strategy } from '../src/types.ts';

const steps = [0, 0.5, 1, 1.5, 2];
function history(base: number) {
  return Array.from({ length: 540 }, (_, i) => {
    const open = base * (1 + 0.018 * Math.sin(i / 7) + i / 25000);
    const close = open * (1 + Math.sin(i * 1.91) * 0.002);
    return { time: 1_600_000_000 + i * 14400, open, close, high: Math.max(open, close) * 1.004, low: Math.min(open, close) * 0.996, volume: 1e6 };
  });
}

function expectDecreasing(values: number[]) {
  expect(values[0]).toBeGreaterThan(values.at(-1)!);
  values.slice(1).forEach((value, i) => expect(value).toBeLessThanOrEqual(values[i] + 1e-12));
}

it.each([
  { symbol: 'EURUSD', base: 1.1, strategy: smaCross, params: { fast: 5, slow: 20, atrStop: 1, shorts: 1 } },
  { symbol: 'BTCUSDT', base: 20000, strategy: emaTrend, params: { fast: 5, slow: 20 } },
  { symbol: 'SPY', base: 400, strategy: smaCross, params: { fast: 5, slow: 20, atrStop: 1 } },
])('$symbol costs move Sharpe and return in one direction, on identical trades', ({ symbol, base, strategy, params }) => {
  const bars = history(base).map((bar, i) => symbol === 'EURUSD' && i % 43 === 30 ? { ...bar, low: bar.low * 0.97, high: bar.high * 1.03 } : bar);
  const reference = { symbol, tf: '4h', params, config: { fast: true, financing: false } };
  const baseline = runBacktest(bars, strategy as Strategy<any>, reference);
  const results = steps.map(costMultiplier => runBacktest(bars, strategy as Strategy<any>, { ...reference, config: { ...reference.config, costMultiplier } }));
  expect(baseline.trades.length).toBeGreaterThan(3);
  if (symbol === 'EURUSD') expect(baseline.trades.some(trade => trade.exitReason === 'sl')).toBe(true);
  for (const r of results) {
    expect(r.trades.map(t => [t.openedAt, t.closedAt, t.qty])).toEqual(baseline.trades.map(t => [t.openedAt, t.closedAt, t.qty]));
  }
  expect(results[0].metrics.fees).toBe(0);
  expect(results[2].metrics.sharpe).toBe(baseline.metrics.sharpe);
  expect(results[2].metrics.totalReturn).toBe(baseline.metrics.totalReturn);
  expectDecreasing(results.map(r => r.metrics.sharpe));
  expectDecreasing(results.map(r => r.metrics.totalReturn));
});

it('preserves selection and monotone OOS Sharpe and return across EURUSD cost sensitivities', () => {
  const bars = history(1.1);
  const base = { symbol: 'EURUSD', tf: '4h', params: { fast: 5, slow: 20 }, space: { fast: [5, 8], slow: [20] }, minTrades: 0, purge: 0, folds: 3 };
  const options = steps.map(costMultiplier => ({ ...base, config: { fast: true, financing: false, costMultiplier } }));
  const cv = options.map(opts => cpcv(bars, smaCross, opts));
  expect(cv[0].pathSharpes.length).toBeGreaterThanOrEqual(6);
  expectDecreasing(cv.map(r => r.headline.oosSharpeStatistic!.value));
  expectDecreasing(cv.map(r => r.oosTotalReturn!.value));
  expect(cv.at(-1)!.chosen).toEqual(cv[0].chosen);
  const wf = options.map(opts => walkForward(bars, smaCross, opts));
  expectDecreasing(wf.map(r => r.oosSharpe));
  expectDecreasing(wf.map(r => r.oosReturn));
  const runs = options.map(opts => optimize(bars, smaCross, opts));
  expectDecreasing(runs.map(r => r.best!.sharpe));
  expectDecreasing(runs.map(r => r.best!.totalReturn));
  expect(runs.at(-1)!.best!.params).toEqual(runs[0].best!.params);
}, 30000);

it('calls a single losing OOS config no-edge and never treats negative beta as a win over holding', () => {
  const short: Strategy = { name: 'short-rally', params: {}, description: '', onBar(ctx) {
    if (ctx.position && ctx.position.bars >= 4) ctx.exit();
    else if (!ctx.position) ctx.sell({ notional: 0.5 });
  } };
  let price = 100;
  const bars = history(price).map((bar, i) => {
    const open = price;
    price *= 1 + 0.003 + 0.006 * Math.sin(i);
    return { ...bar, open, close: price, high: Math.max(open, price), low: Math.min(open, price) };
  });
  const r = cpcv(bars, short, { symbol: 'BTCUSDT', tf: '4h', space: {}, minTrades: 0, purge: 0 });
  expect(r.pathSharpes.length).toBeGreaterThanOrEqual(6);
  expect(r.headline).toMatchObject({ verdict: 'no-edge' });
  expect(r.oosTotalReturn!.value).toBeLessThan(0);
  expect(r.vsHold!.beta).toBeLessThan(0);
  expect(r.vsHold!.holdSharpe).toBeGreaterThan(0);
  expect(r.vsHold!.beats).toBe(false);
  expect(r.vsHold!.beatsDefinition).toMatch(/positive OOS path Sharpe/);
});
