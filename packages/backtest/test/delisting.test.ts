import { describe, expect, it } from 'vitest';
import { type Candle } from '@trader/shared';
import { runPortfolioBacktest, runPortfolioBacktestWithSurvivorship, type PortfolioStrategy } from '../src/index.ts';

const DAY = 86400;
const T0 = Date.UTC(2020, 0, 6) / 1000;
const series = (n: number, drift = 0): Candle[] => Array.from({ length: n }, (_, i) => {
  const price = 100 * (1 + drift) ** i * (1 + (drift ? 0.002 * Math.sin(i) : 0));
  return { time: T0 + i * DAY, open: price, high: price, low: price, close: price, volume: 1e9 };
});
const membership = { source: 'test membership', isMember: (s: string, t: number) => s !== 'AAA' || t < T0 + 25 * DAY };
const opts = { tf: '1d', membership, config: { slippage: 'off' as const, impact: false, financing: false, spread: 0, minTrade: 0 } };
const once = (held: string): PortfolioStrategy => ({ name: 'hold-one', description: '', kind: 'portfolio', params: {}, onRebalance(ctx) { if (!ctx.state.bought) { ctx.target({ [held]: 0.5 }); ctx.state.bought = true; } } });

describe('point-in-time delisting sensitivity', () => {
  it('settles the held name at its last bar and independently reruns all three paths', () => {
    const data = { AAA: series(10), BBB: series(30) };
    const baseline = runPortfolioBacktest(data, once('AAA'), opts);
    const result = runPortfolioBacktestWithSurvivorship(data, once('AAA'), opts);
    const sensitivity = result.survivorship!;
    const [last, haircut30, haircut100] = sensitivity.scenarios;
    expect(last.assumption).toBe('last');
    expect(last.equity.at(-1)!.equity).toBeCloseTo(baseline.equity.at(-1)!.equity, 8);
    expect(result.equity).toEqual(last.equity);
    expect(haircut100.equity.at(-1)!.equity).toBeLessThan(haircut30.equity.at(-1)!.equity);
    expect(haircut30.equity.at(-1)!.equity).toBeLessThan(last.equity.at(-1)!.equity);
    expect(haircut100.delistings[0]).toMatchObject({ symbol: 'AAA', lastPrice: 100, settlementPrice: 0, time: T0 + 10 * DAY });
    expect(haircut30.delistings[0].settlementPrice).toBeCloseTo(70, 10);
    expect(result.trades.find((t) => t.symbol === 'AAA')?.exitReason).toBe('delisting');
    expect(sensitivity.affectedNames).toEqual(['AAA']);
    const expectedDays = Array.from({ length: 20 }, (_, i) => T0 + (10 + i) * DAY).filter((time) => { const dow = new Date(time * 1000).getUTCDay(); return dow !== 0 && dow !== 6 && membership.isMember('AAA', time); }).length;
    expect(sensitivity.affectedMemberDays).toBe(expectedDays);
    expect(haircut100.maxDrawdown).toBeGreaterThan(last.maxDrawdown);
  });
  it('does not change the outcome or report an affected name if the disappearing name was never held', () => {
    const data = { AAA: series(10), BBB: series(30, 0.001) };
    const result = runPortfolioBacktestWithSurvivorship(data, once('BBB'), opts);
    expect(result.survivorship!.affectedNames).toEqual([]);
    expect(result.survivorship!.affectedMemberDays).toBe(0);
    const curves = result.survivorship!.scenarios.map((x) => x.equity.map((p) => p.equity));
    expect(curves[1]).toEqual(curves[0]);
    expect(curves[2]).toEqual(curves[0]);
    expect(curves[0]).toEqual(runPortfolioBacktest({ BBB: data.BBB }, once('BBB'), opts).equity.map((p) => p.equity));
  });
  it('runs later allocations on reduced equity and excludes a settled name from subsequent decisions', () => {
    const data = { AAA: series(10), BBB: series(30, 0.002) };
    const strategy: PortfolioStrategy = { name: 'rebalance', description: '', kind: 'portfolio', params: {}, onRebalance(ctx) { ctx.plot('bbbQty', ctx.sym('BBB').qty); const ready = ctx.all().filter((s) => s.ready); ctx.target(Object.fromEntries(ready.map((s) => [s.symbol, 0.9 / ready.length]))); } };
    const result = runPortfolioBacktestWithSurvivorship(data, strategy, opts);
    const [last, , loss] = result.survivorship!.scenarios;
    expect(loss.equity[11].equity).toBeLessThan(last.equity[11].equity);
    expect(loss.equity.at(-1)!.equity).toBeLessThan(last.equity.at(-1)!.equity);
    const lastRun = runPortfolioBacktest(data, strategy, { ...opts, delisting: { mode: 'last' } });
    const lossRun = runPortfolioBacktest(data, strategy, { ...opts, delisting: { mode: 'haircut', haircut: 1 } });
    expect(lossRun.plots.bbbQty[12].value!).toBeLessThan(lastRun.plots.bbbQty[12].value!);
    expect(loss.affectedNames).toContain('AAA');
    expect(result.warnings.join(' ')).toContain('retrospective');
  });
  it('does not settle names whose final bar is the final portfolio bar', () => {
    const data = { AAA: series(30), BBB: series(30) };
    const result = runPortfolioBacktestWithSurvivorship(data, once('AAA'), opts);
    expect(result.survivorship!.affectedNames).toEqual([]);
  });
  it('settles a short at zero as a gain and rejects invalid haircut assumptions', () => {
    const data = { AAA: series(10), BBB: series(30) };
    const short = once('AAA');
    short.onRebalance = (ctx) => { if (!ctx.state.bought) { ctx.target({ AAA: -0.5 }); ctx.state.bought = true; } };
    const result = runPortfolioBacktestWithSurvivorship(data, short, opts).survivorship!;
    expect(result.scenarios[2].equity.at(-1)!.equity).toBeGreaterThan(result.scenarios[0].equity.at(-1)!.equity);
    expect(result.scenarios[2].delistings[0].qty).toBeLessThan(0);
    expect(() => runPortfolioBacktest(data, short, { ...opts, delisting: { mode: 'haircut', haircut: 1.1 } })).toThrow(/between 0 and 1/);
  });
});
