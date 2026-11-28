import { describe, expect, it } from 'vitest';
import { type Candle, portfolioRisk, seededRng, normInv } from '../src/index.ts';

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

  it('VaR99 ≥ VaR95, ES ≥ VaR95, and the worst day is the most negative P&L', () => {
    const k = portfolioRisk([{ symbol: 'A', exposureUsd: 1000 }], { A: series(r) }, 10000);
    expect(k.var99).toBeGreaterThanOrEqual(k.var95);
    expect(k.es975).toBeGreaterThanOrEqual(k.var95);
    expect(k.worstDays[0].pnl).toBeCloseTo(1000 * Math.min(...r), 6);
  });
});
