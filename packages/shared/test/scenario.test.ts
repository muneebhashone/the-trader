import { describe, expect, it } from 'vitest';
import { type Candle, type OptionRiskLeg, BUILTIN_SCENARIOS, legValue, scenarioShock } from '../src/index.ts';

const DAY = 86400;
function series(returns: number[], dates?: number[]): Candle[] {
  let p = 100;
  const prices = [p, ...returns.map((r) => p *= 1 + r)];
  return prices.map((close, i) => ({ time: (dates?.[i] ?? i) * DAY, open: close, high: close, low: close, close, volume: 1 }));
}
const factor = Array.from({ length: 120 }, (_, i) => Math.sin(i * 0.8) * 0.01 + Math.cos(i * 0.19) * 0.003);
const other = Array.from({ length: 120 }, (_, i) => Math.cos(i * 0.51) * 0.012);
const option: OptionRiskLeg = { symbol: 'SPY-C', underlying: 'SPY', S: 100, strike: 100, T: 0.5, sigma: 0.3, r: 0, units: 100, type: 'call', style: 'equity' };

describe('scenario shocks', () => {
  it('moves a pure-beta position by beta times the factor shock and reports R²', () => {
    const out = scenarioShock([{ symbol: 'ABC', exposureUsd: 1000 }, { symbol: 'SPY', exposureUsd: -1000 }], { SPY: series(factor), ABC: series(factor.map((r) => 1.5 * r)) }, 10000, [{ name: 'test', moves: { SPY: -0.1 } }]);
    const [position, direct] = out.scenarios[0].positions;
    expect(position.method).toBe('beta');
    expect(position.beta?.SPY).toBeCloseTo(1.5, 8);
    expect(position.r2).toBeCloseTo(1, 8);
    expect(position.pnl).toBeCloseTo(-150, 8);
    expect(direct).toMatchObject({ method: 'direct', move: -0.1, pnl: 100 });
    expect(out.scenarios[0].pnl).toBeCloseTo(-50, 8);
    expect(out.scenarios[0].label).toBe('modelled shock, not a historical observation');
  });
  it('retains a weak beta in the full estimate and excludes its linear and option P&L from the sensitivity', () => {
    const leg = { ...option, symbol: 'ABC-C', underlying: 'ABC' };
    const history = { SPY: series(factor), ABC: series(factor.map((r, i) => 0.65 * r + other[i])) };
    const result = scenarioShock({
      positions: [{ symbol: 'SPY', exposureUsd: -1000 }, { symbol: 'ABC', exposureUsd: 1000 }],
      options: [leg],
    }, history, 10_000, [{ name: 'test', moves: { SPY: -0.1 }, ivShift: 5 }]).scenarios[0];
    const [, linear, opt] = result.positions;
    expect(linear.r2).toBeLessThan(0.30);
    expect(linear.betaQuality).toBe('weak');
    expect(opt.betaQuality).toBe('weak');
    expect(result.weakFit).toMatchObject({ count: 2, retainedPositions: 1, minR2: 0.30 });
    expect(result.weakFit.pnl).toBeCloseTo(linear.pnl! + opt.pnl!);
    expect(result.pnl).toBeCloseTo(100 + result.weakFit.pnl);
    expect(result.pnlExcludingWeakFit).toBeCloseTo(100);
    expect(result.pnlPctEquityExcludingWeakFit).toBeCloseTo(0.01);
    expect(result.complete).toBe(true);
  });
  it('uses a joint regression for multiple factors', () => {
    const history = { SPY: series(factor), TLT: series(other), ABC: series(factor.map((r, i) => r * 1.2 - other[i] * 0.5)) };
    const row = scenarioShock([{ symbol: 'ABC', exposureUsd: 1000 }], history, 10000, [{ name: 'two', moves: { SPY: -0.1, TLT: -0.05 } }]).scenarios[0].positions[0];
    expect(row.beta?.SPY).toBeCloseTo(1.2, 8);
    expect(row.beta?.TLT).toBeCloseTo(-0.5, 8);
    expect(row.pnl).toBeCloseTo(-95, 8);
  });
  it('maps BTC and ETH through QQQ and the requested dollar factor, and flags an all-weak result', () => {
    const history = {
      QQQ: series(factor), UUP: series(other),
      BTCUSDT: series(factor.map((r, i) => r * 1.2 - other[i] * 0.5)),
      ETHUSDT: series(factor.map((_r, i) => 0.02 * Math.sin(i * 1.93))),
    };
    const shocks = [{ name: 'macro', moves: { SPY: -0.1, UUP: 0.03 } }];
    const btc = { symbol: 'BTCUSDT', exposureUsd: 1000 };
    const eth = { symbol: 'ETHUSDT', exposureUsd: 1000 };
    const [both] = scenarioShock([btc, eth], history, 10000, shocks).scenarios;
    expect(both.positions[0].factorMoves).toEqual({ QQQ: -0.1, UUP: 0.03 });
    expect(both.positions[0].beta?.QQQ).toBeCloseTo(1.2);
    expect(both.positions[0].beta?.UUP).toBeCloseTo(-0.5);
    expect(both.positions[0].r2).toBeCloseTo(1);
    expect(both.positions[0].pnl).toBeCloseTo(-135);
    const [weak] = scenarioShock([eth], history, 10000, shocks).scenarios;
    expect(weak.positions[0].r2).toBeLessThan(0.3);
    expect(weak.weakFit.allBetaFitsWeak).toBe(true);
    expect(weak.pnlExcludingWeakFit).toBeNull();
    expect(weak.warnings.join(' ')).toMatch(/all estimated beta fits are weak/i);
  });
  it('limits each fit to the latest 500 common return intervals', () => {
    const long = Array.from({ length: 600 }, (_, i) => Math.sin(i * 0.8) * 0.01);
    const row = scenarioShock([{ symbol: 'ABC', exposureUsd: 1000 }], { SPY: series(long), ABC: series(long.map((r) => r * 2)) }, 10000, [{ name: 'test', moves: { SPY: -0.1 } }]).scenarios[0].positions[0];
    expect(row.observations).toBe(500);
    expect(row.beta?.SPY).toBeCloseTo(2, 8);
  });
  it('fully revalues option legs with an IV shift and no time passing', () => {
    const out = scenarioShock({ positions: [], options: [option] }, {}, 10000, [{ name: 'test', moves: { SPY: -0.1 }, ivShift: 20 }]).scenarios[0];
    const expected = 100 * (legValue(option, 90, option.T, 0.5) - legValue(option, 100, option.T, 0.3));
    expect(out.positions[0]).toMatchObject({ method: 'direct', ivShift: 20, type: 'option' });
    expect(out.pnl).toBeCloseTo(expected, 8);
    expect(out.complete).toBe(true);
  });
  it('fully revalues an option on a beta-mapped underlying', () => {
    const leg = { ...option, symbol: 'ABC-C', underlying: 'ABC' };
    const out = scenarioShock({ positions: [], options: [leg] }, { SPY: series(factor), ABC: series(factor.map((r) => 1.5 * r)) }, 10000, [{ name: 'equities', moves: { SPY: -0.1 } }]).scenarios[0];
    expect(out.positions[0].method).toBe('beta');
    expect(out.positions[0].beta?.SPY).toBeCloseTo(1.5, 8);
    expect(out.pnl).toBeCloseTo(leg.units * (legValue(leg, 85, leg.T, leg.sigma) - legValue(leg, 100, leg.T, leg.sigma)), 8);
  });
  it('reports unpriced and unknown symbols with null P&L and an incomplete total', () => {
    const out = scenarioShock({ positions: [{ symbol: 'UNKNOWN', exposureUsd: 1000 }], unpricedOptions: [{ symbol: 'OPT', underlying: 'UNKNOWN' }] }, { SPY: series(factor) }, 10000, [{ name: 'test', moves: { SPY: -0.1 } }]).scenarios[0];
    expect(out.complete).toBe(false);
    expect(out.positions.map((x) => [x.symbol, x.pnl, x.method])).toEqual([['UNKNOWN', null, 'unknown'], ['OPT', null, 'unknown']]);
    expect(out.warnings.join(' ')).toContain('UNKNOWN');
    expect(out.warnings.join(' ')).toContain('OPT');
  });
  it('includes the requested built-in factors and applies BTC IV shocks only to BTC', () => {
    expect(BUILTIN_SCENARIOS).toHaveLength(9);
    const btc = { ...option, symbol: 'BTC-C', underlying: 'BTCUSDT', style: 'crypto' as const };
    const eth = { ...btc, symbol: 'ETH-C', underlying: 'ETHUSDT' };
    const out = scenarioShock({ positions: [], options: [btc, eth] }, { BTCUSDT: series(factor), ETHUSDT: series(factor) }, 10000, [BUILTIN_SCENARIOS[7]]).scenarios[0];
    expect(out.positions.map((p) => p.ivShift)).toEqual([20, 0]);
  });
  it('reports a singular regression instead of silently assigning zero beta', () => {
    const out = scenarioShock([{ symbol: 'ABC', exposureUsd: 1000 }], { ABC: series(factor), SPY: series(factor), TLT: series(factor) }, 10000, [{ name: 'singular', moves: { SPY: -0.1, TLT: -0.05 } }]).scenarios[0];
    expect(out.complete).toBe(false);
    expect(out.positions[0].warning).toContain('Regression unavailable');
  });
});
