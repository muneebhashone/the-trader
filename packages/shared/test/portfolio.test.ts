import { describe, expect, it } from 'vitest';
import { bookRisk, type Candle, type OptionRiskLeg, legValue, portfolioRisk, seededRng, normInv } from '../src/index.ts';

const DAY = 86400;
function series(rets: number[]): Candle[] {
  let p = 100;
  const out: Candle[] = [{ time: 0, open: p, high: p, low: p, close: p, volume: 1 }];
  rets.forEach((r, i) => {
    p *= 1 + r;
    out.push({ time: (i + 1) * DAY, open: p, high: p, low: p, close: p, volume: 1 });
  });
  return out;
}

describe('portfolio risk', () => {
  const rng = seededRng(5);
  const r = Array.from({ length: 400 }, () => 0.02 * normInv(Math.max(1e-6, rng())));

  it('replaces asynchronous FX correlations and USD betas without changing historical VaR', async () => {
    const daily = { UUP: series(r), EURUSD: series(r.map((_, i) => r[(i + 1) % r.length])) };
    const extra = [{ symbol: 'EURUSD', exposureUsd: 1000 }, { symbol: 'UUP', exposureUsd: 1000 }];
    const fetch = async (s: string) => ({ candles: daily[s as keyof typeof daily], source: 'daily' });
    const baseline = portfolioRisk(extra, daily, 10000);
    const risk = await bookRisk([], extra, 10000, fetch, 500, [], {}, async () => ({
      candles: series(r.map(x => -x)), source: 'aligned mock', venue: 'dukascopy',
    }));
    expect(risk.var95).toBe(baseline.var95);
    expect(risk.correlations[0]).toMatchObject({ rho: expect.closeTo(-1), observations: 400, dollarFit: { beta: expect.closeTo(-1), r2: expect.closeTo(1) } });
    expect(risk.sources).toContainEqual(expect.objectContaining({ symbol: 'EURUSD', venue: 'dukascopy' }));
    const fail = await bookRisk([], extra, 10000, fetch, 500, [], {}, async () => { throw new Error('clock data down'); });
    expect(fail.correlations).toEqual([]);
    expect(fail.warnings.join(' ')).toContain('clock data down');
  });

  it('a perfect hedge has no tail risk; a doubled bet has twice the VaR and no diversification', () => {
    const h = { A: series(r), B: series(r) };
    const hedged = portfolioRisk([{ symbol: 'A', exposureUsd: 1000 }, { symbol: 'B', exposureUsd: -1000 }], h, 10000);
    expect(hedged.var95).toBeCloseTo(0, 6);
    const single = portfolioRisk([{ symbol: 'A', exposureUsd: 1000 }], h, 10000);
    const doubled = portfolioRisk([{ symbol: 'A', exposureUsd: 1000 }, { symbol: 'B', exposureUsd: 1000 }], h, 10000);
    expect(doubled.var95).toBeCloseTo(single.var95 * 2, 6);
    expect(doubled.diversification!).toBeCloseTo(1, 6);
    expect(doubled.warnings.join(' ')).toMatch(/one bet, sized twice/);
    expect(doubled.positions.reduce((a, p) => a + p.esContribution, 0)).toBeCloseTo(1, 6);
  });

  it('reprices six ATR gaps using inverse DVOL moves, and labels an assumed IV or unavailable ATR', () => {
    const bars = Array.from({ length: 25 }, (_, i) => {
      const close = i % 2 ? 101 : 100;
      return { time: i * DAY, open: close, high: close + 2, low: close - 2, close, volume: 1 };
    });
    const leg: OptionRiskLeg = { symbol: 'BTC-C', underlying: 'BTCUSDT', S: 200, strike: 200, T: 0.1, sigma: 0.5, r: 0, type: 'call', style: 'crypto', units: 2 };
    const dvol = new Map(bars.map((_c, i) => [i, i % 2 ? 50 : 55]));
    const [gap] = portfolioRisk([], { BTCUSDT: bars }, 10_000, [leg], { BTCUSDT: dvol }).optionGapRisk;
    expect(gap.atr).toBe(4);
    expect(gap.scenarios.map(s => s.atrMultiple)).toEqual([-3, -2, -1, 1, 2, 3]);
    const down = gap.scenarios[0], up = gap.scenarios[5];
    expect(down.spotReturn).toBeCloseTo(-0.12);
    expect(down.ivMultiplier).toBeGreaterThan(1);
    expect(up.ivMultiplier).toBeLessThan(1);
    const pnl = 2 * (legValue(leg, 176, leg.T, leg.sigma * down.ivMultiplier!) - legValue(leg, 200, leg.T, leg.sigma));
    expect(down.pnl).toBeCloseTo(pnl, 10);
    expect(down.loss).toBeCloseTo(Math.max(0, -pnl), 10);
    const [assumed] = portfolioRisk([], { BTCUSDT: bars }, 10_000, [leg]).optionGapRisk;
    expect(assumed).toMatchObject({ ivModel: expect.stringMatching(/assumed/i) });
    expect(assumed.scenarios[0].ivShiftPoints).toBe(15);
    expect(portfolioRisk([], {}, 10_000, [leg]).optionGapRisk[0]).toMatchObject({ atr: null, scenarios: [] });
  });

  it('VaR99 ≥ VaR95, ES ≥ VaR95, and the worst day is the most negative P&L', () => {
    const k = portfolioRisk([{ symbol: 'A', exposureUsd: 1000 }], { A: series(r) }, 10000);
    expect(k.var99).toBeGreaterThanOrEqual(k.var95);
    expect(k.es975).toBeGreaterThanOrEqual(k.var95);
    expect(k.worstDays[0].pnl).toBeCloseTo(1000 * Math.min(...r), 6);
  });
});
