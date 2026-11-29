import { describe, expect, it } from 'vitest';
import { backtestVar, baselZone, binomCdf, christoffersen, kupiec, seededRng, validateVar, normInv } from '../src/index.ts';

describe('VaR backtests', () => {
  it('Kupiec POF matches the textbook value (250 days, 10 breaks of a 99% VaR)', () => {
    const k = kupiec(10, 250, 0.01);
    expect(k.lr).toBeCloseTo(12.9555, 3);
    expect(k.pValue).toBeLessThan(0.001);
    expect(kupiec(2, 250, 0.01).pValue).toBeGreaterThan(0.5); // 2.5 expected: fine
    expect(kupiec(0, 250, 0.01).lr).toBeCloseTo(-2 * 250 * Math.log(0.99), 6);
  });

  it('Basel traffic light reproduces the 250-day table (green ≤ 4, yellow 5–9, red ≥ 10)', () => {
    expect(binomCdf(4, 250, 0.01)).toBeCloseTo(0.8922, 3);
    for (let x = 0; x <= 4; x++) expect(baselZone(x, 250, 0.01)).toBe('green');
    for (let x = 5; x <= 9; x++) expect(baselZone(x, 250, 0.01)).toBe('yellow');
    expect(baselZone(10, 250, 0.01)).toBe('red');
  });

  it('Christoffersen flags clustered breaks and passes scattered ones', () => {
    const scattered = Array.from({ length: 500 }, (_, i) => i % 20 === 0);
    const clustered = Array.from({ length: 500 }, (_, i) => i >= 100 && i < 125);
    expect(christoffersen(scattered, 0.05).pValueInd).toBeGreaterThan(0.05);
    expect(christoffersen(clustered, 0.05).pValueInd).toBeLessThan(0.001);
  });

  // P&L with volatility regimes: calm, then a shock that persists (what kills plain historical VaR)
  const regimes = (n: number, seed = 5) => {
    const rng = seededRng(seed);
    const out: number[] = [];
    for (let i = 0; i < n; i++) {
      const vol = i < 400 ? 100 : i < 520 ? 400 : 120;
      out.push(vol * normInv(Math.min(1 - 1e-9, Math.max(1e-9, rng()))));
    }
    return out;
  };

  it('on i.i.d. P&L, historical simulation passes', () => {
    const rng = seededRng(9);
    const pnl = Array.from({ length: 900 }, () => 100 * normInv(Math.min(1 - 1e-9, Math.max(1e-9, rng()))));
    const bt = backtestVar(pnl, { level: 0.95, model: 'hs' })!;
    expect(bt.kupiec.pValue).toBeGreaterThan(0.05);
    expect(bt.zone).not.toBe('red');
  });

  it('after a volatility shock, plain HS breaks too often and clusters; FHS adapts', () => {
    const pnl = regimes(800);
    const hs = backtestVar(pnl, { level: 0.99, model: 'hs' })!;
    const fhs = backtestVar(pnl, { level: 0.99, model: 'fhs' })!;
    expect(hs.kupiec.exceptions).toBeGreaterThan(fhs.kupiec.exceptions);
    expect(hs.pass).toBe(false);
    expect(fhs.kupiec.pValue).toBeGreaterThan(0.05);
    const v = validateVar(pnl)!;
    expect(v.recommended).toBe('fhs');
    expect(v.summary).toMatch(/Quote FHS/);
  });

  it('needs enough history', () => {
    expect(validateVar(Array(100).fill(1))).toBeNull();
  });
});
