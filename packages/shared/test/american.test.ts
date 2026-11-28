import { describe, expect, it } from 'vitest';
import { americanPrice, baw, binomialAmerican, bsm, earlyExerciseOptimal, impliedVolAmerican, payoff, parseOcc, yearsTo } from '../src/index.ts';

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
    const result = binomialAmerican(p, { steps: 201, dividends, boundary: true });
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
  it('tree theta matches bump-and-reprice with a dividend (the LR middle node is not at spot)', () => {
    // the Pro Day case: SPY deep ITM put, cash dividend before expiry
    const p = { S: 728.32, K: 760, T: 33 / 365, r: 0.04, sigma: 0.164, type: 'put' as const };
    const dividends = [{ t: 19 / 365, amount: 1.889 }];
    const tree = binomialAmerican(p, { steps: 801, dividends });
    const dt = 1 / 3650;
    const bump = (binomialAmerican({ ...p, T: p.T - dt }, { steps: 801, dividends: dividends.map((d) => ({ ...d, t: d.t - dt })) }).price - tree.price) / dt;
    expect(Math.abs(tree.theta - bump)).toBeLessThan(Math.max(2, Math.abs(bump) * 0.15));
    const g = americanPrice({ type: 'put', strike: 760 }, { S: p.S, T: p.T, r: p.r, sigma: p.sigma, dividends, steps: 801 });
    expect(Math.abs(g.theta / 365)).toBeLessThan(0.3); // ≈ −$0.09/day, not −$0.89
  });
});


it('prices equity payoff legs with the American model', () => {
  const c = parseOcc('SPY261218P00650000')!;
  const now = Date.UTC(2026, 10, 28) / 1000;
  const result = payoff([{ kind: 'option', contract: c, qty: 1, price: 0, iv: 0.4 }], { spot: 600, now, r: 0.04, b: 0.04 });
  const expected = americanPrice(c, { S: 600, T: yearsTo(c.expiry, now), r: 0.04, b: 0.04, sigma: 0.4 });
  expect(result.greeks.value).toBeCloseTo(expected.price * 100, 6);
});

describe('payoff with discrete dividends', () => {
  it('reprices an equity put at the mid its IV was solved from when given the same dividends', async () => {
    const { payoff, parseOcc, impliedVolAmerican } = await import('../src/index.ts');
    const now = Date.parse('2026-11-28T18:00:00Z') / 1000;
    const c = parseOcc('SPY261231P00750000')!;
    const divs = [{ time: Date.parse('2026-12-18T14:30:00Z') / 1000, amount: 1.889 }];
    const T = (c.expiry - now) / (365 * 86400);
    const dividends = divs.map((d) => ({ t: (d.time - now) / (365 * 86400), amount: d.amount }));
    const iv = impliedVolAmerican(28.91, c, { S: 728.32, T, r: 0.04, b: 0.04, dividends, steps: 101 })!;
    const legs = [{ kind: 'option' as const, qty: 1, price: 28.91, iv, contract: c }];
    const withDivs = payoff(legs, { spot: 728.32, now, r: 0.04, b: 0.04, dividends: divs });
    expect(Math.abs(withDivs.greeks.value)).toBeLessThan(5); // ≈ $0 of P&L on one contract (×100)
    const without = payoff(legs, { spot: 728.32, now, r: 0.04, b: 0.04 });
    expect(Math.abs(without.greeks.value)).toBeGreaterThan(50); // ignoring the ex-date misprices it
  });
});
