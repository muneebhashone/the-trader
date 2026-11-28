import { describe, expect, it } from 'vitest';
import { americanPrice, baw, binomialAmerican, bsm, earlyExerciseOptimal, impliedVolAmerican } from '../src/index.ts';

describe('American options', () => {
  const base = { S: 100, K: 100, T: 0.25, r: 0.08, b: -0.04, sigma: 0.2, type: 'call' as const };
  it('matches BAW reference values and bounds', () => {
    // Haug, Table 3-1: futures calls and puts.
    const haug = { ...base, T: 0.1, r: 0.1, b: 0, sigma: 0.15 };
    expect(Math.abs(baw(haug) - 1.8771)).toBeLessThan(1e-3);
    expect(Math.abs(baw({ ...haug, type: 'put' }) - 1.8770)).toBeLessThan(1e-3);
    expect(baw(base)).toBeCloseTo(3.5249, 3);
    const put = { ...base, type: 'put' as const };
    expect(baw(put)).toBeGreaterThanOrEqual(bsm(put).price);
    const call = { ...base, b: base.r };
    expect(baw(call)).toBe(bsm(call).price);
  });
  it('converges to the continuous exercise and European prices', () => {
    const p = { ...base, type: 'put' as const };
    expect(Math.abs(binomialAmerican(p, { steps: 1001 }).price - baw(p))).toBeLessThan(0.01);
    const call = { ...base, b: base.r };
    expect(binomialAmerican(call, { steps: 501 }).price).toBeCloseTo(bsm(call).price, 2);
  });
  it('models cash dividends and signals exercise', () => {
    const p = { ...base, S: 130, K: 100, T: 0.1, b: base.r };
    const dividends = [{ t: 1 / 365, amount: 8 }];
    const result = binomialAmerican(p, { steps: 201, dividends });
    expect(result.price).toBeGreaterThanOrEqual(bsm({ ...p, S: p.S - 8 * Math.exp(-p.r / 365) }).price);
    expect(result.boundary.length).toBeGreaterThan(0);
    expect(earlyExerciseOptimal({ type: 'call', strike: 100 }, 130, p.T, p.r, 0, p.sigma, dividends[0]).optimal).toBe(true);
  });
  it('solves implied volatility and rejects prices below intrinsic', () => {
    const contract = { type: 'put' as const, strike: 100 };
    const inputs = { S: 95, T: 0.5, r: 0.05 };
    const price = americanPrice(contract, { ...inputs, sigma: 0.3 }).price;
    expect(impliedVolAmerican(price, contract, inputs)).toBeCloseTo(0.3, 5);
    expect(impliedVolAmerican(4, contract, inputs)).toBeNull();
  });
});
