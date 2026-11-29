import { holmAdjustedPValues } from '../src/overfit.ts';
import { describe, expect, it } from 'vitest';
import { choose, cpcvPaths, cpcvSplits, hansenSpa, minBacktestLength, pbo, seededRng } from '../src/index.ts';

const gauss = (rnd: () => number) => Math.sqrt(-2 * Math.log(rnd() || 1e-12)) * Math.cos(2 * Math.PI * rnd());

describe('CPCV splits', () => {
  it('C(6,2) = 15 splits and φ = 5 paths, each group tested on every path', () => {
    const { splits, paths } = cpcvSplits(600, { groups: 6, testGroups: 2 });
    expect(splits).toHaveLength(15);
    expect(paths).toBe(5);
    const p = cpcvPaths(splits, 6);
    expect(p).toHaveLength(5);
    for (const path of p) path.forEach((split, g) => expect(splits[split].testGroups).toContain(g));
    expect(choose(10, 3)).toBe(120);
  });

  it('no train bar inside a test block, its purge before, or its embargo after', () => {
    const n = 1000;
    const { splits } = cpcvSplits(n, { groups: 5, testGroups: 2, purge: 15, embargo: 0.02 });
    for (const s of splits) {
      const train = new Set(s.train.flatMap(([a, b]) => Array.from({ length: b - a }, (_, i) => a + i)));
      for (const [a, b] of s.test) {
        for (let i = a - 15; i < b + 20; i++) if (i >= 0 && i < n) expect(train.has(i)).toBe(false);
      }
      // everything else is train
      const testish = s.test.reduce((acc, [a, b]) => acc + Math.min(n, b + 20) - Math.max(0, a - 15), 0);
      expect(train.size).toBeGreaterThanOrEqual(n - testish);
    }
  });
});

describe('PBO (CSCV)', () => {
  it('≈ 0.5 when every configuration is noise', { timeout: 30_000 }, () => {
    const rnd = seededRng(11);
    const m = Array.from({ length: 800 }, () => Array.from({ length: 20 }, () => gauss(rnd) * 0.01));
    expect(pbo(m, 16).pbo).toBeGreaterThan(0.3);
    expect(pbo(m, 16).pbo).toBeLessThan(0.7);
  });
  it('< 0.1 when one configuration truly dominates', { timeout: 30_000 }, () => {
    const rnd = seededRng(12);
    const m = Array.from({ length: 800 }, () => Array.from({ length: 20 }, (_, c) => gauss(rnd) * 0.01 + (c === 3 ? 0.004 : 0)));
    const r = pbo(m, 16);
    expect(r.pbo).toBeLessThan(0.1);
    expect(r.probLoss).toBeLessThan(0.1);
  });
});

describe('MinBTL', () => {
  it('45 trials need about 5 years for an annual Sharpe of 1 (Bailey et al. 2014)', () => {
    const y = minBacktestLength(45, 1);
    expect(y).toBeGreaterThan(4.5);
    expect(y).toBeLessThan(5.5);
    expect(minBacktestLength(1, 1)).toBe(0);
  });
});

describe('Holm adjusted p-values', () => {
  it('steps down across hypotheses and keeps adjustments monotone by rank', () => {
    const out = holmAdjustedPValues([0.04, 0.01, 0.02, 0.8]);
    expect(out[0]).toBeCloseTo(0.08);
    expect(out[1]).toBeCloseTo(0.04);
    expect(out[2]).toBeCloseTo(0.06);
    expect(out[3]).toBeCloseTo(0.8);
    expect(holmAdjustedPValues([0.04, 0.05, 0.06])).toEqual([0.12, 0.12, 0.12]);
  });
});

describe('Hansen SPA', () => {
  it('rejects a true null about as often as its level says (size ≤ ~10% at 5%)', () => {
    let rejections = 0;
    const runs = 40;
    for (let k = 0; k < runs; k++) {
      const rnd = seededRng(100 + k);
      const d = Array.from({ length: 300 }, () => Array.from({ length: 10 }, () => gauss(rnd)));
      if (hansenSpa(d, { B: 200, seed: k }).pValue < 0.05) rejections++;
    }
    expect(rejections / runs).toBeLessThanOrEqual(0.125);
  }, 60_000);
  it('a strategy worse than the benchmark is not "superior"', () => {
    const rnd = seededRng(5);
    const d = Array.from({ length: 500 }, () => Array.from({ length: 5 }, () => gauss(rnd) - 0.2));
    expect(hansenSpa(d, { B: 300 }).pValue).toBeGreaterThan(0.5);
  });
  it('rejects when one strategy has a real edge', () => {
    const rnd = seededRng(6);
    const d = Array.from({ length: 500 }, () => Array.from({ length: 10 }, (_, m) => gauss(rnd) + (m === 7 ? 0.3 : 0)));
    const r = hansenSpa(d, { B: 400 });
    expect(r.pValue).toBeLessThan(0.05);
    expect(r.best).toBe(7);
    expect(r.pLower).toBeLessThanOrEqual(r.pValue + 1e-9);
    expect(r.pUpper).toBeGreaterThanOrEqual(r.pValue - 1e-9);
  });

  it('SPA alpha mode: pure beta is rejected at about its size; a real intercept is found (beta re-fitted per draw)', () => {
    const make = (s0: number, a: number, b: number) => {
      let seed = s0 * 7919;
      const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296 - 0.5);
      const h = Array.from({ length: 1500 }, () => 0.0006 + 0.03 * rnd());
      return { h, r: h.map((x) => [b * x + a + 0.004 * rnd()]) };
    };
    let rej = 0;
    for (let s = 1; s <= 40; s++) {
      const { h, r } = make(s, 0, 1.2);
      if (hansenSpa(r, { B: 200, regressor: h, seed: s }).pValue < 0.05) rej++;
    }
    expect(rej / 40).toBeLessThanOrEqual(0.125);
    const { h, r } = make(3, 0.0015, 0.8);
    expect(hansenSpa(r, { B: 300, regressor: h }).pValue).toBeLessThan(0.01);
  });
});
