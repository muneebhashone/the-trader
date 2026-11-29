import { describe, expect, it } from 'vitest';
import { calibrate, type CalibrationSample } from '../src/calibrate.ts';

const gen = (n: number, mean: number, sd: number, market: any = 'stock', seed = 1): CalibrationSample[] => {
  let s = seed;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  return Array.from({ length: n }, () => {
    const z = Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
    return { market, symbol: 'X', diffBps: mean + sd * z };
  });
};

describe('cost calibration', () => {
  it('recommends the measured gap when it is clearly positive', () => {
    const r = calibrate(gen(200, 3, 4));
    const m = r.markets[0];
    expect(m.lo95).toBeGreaterThan(0);
    expect(m.recommendedBps).toBeGreaterThan(2);
    expect(m.recommendedBps).toBeLessThan(4);
    expect(r.settings.stock).toBe(m.recommendedBps);
  });
  it('leaves the model alone for noise, for too few fills, and when the sim is conservative', () => {
    expect(calibrate(gen(200, 0, 5)).settings.stock).toBeUndefined();
    expect(calibrate(gen(10, 10, 1)).markets[0].verdict).toMatch(/Only 10/);
    expect(calibrate(gen(200, -3, 2)).settings.stock).toBeUndefined();
  });
  it('a few absurd prints do not move the fit', () => {
    const xs = [...gen(100, 1, 1), { market: 'stock' as const, symbol: 'X', diffBps: 5000 }, { market: 'stock' as const, symbol: 'X', diffBps: 9000 }];
    expect(calibrate(xs).markets[0].meanBps).toBeLessThan(2);
  });
  it('separates environments and labels their evidence without mixing samples', () => {
    const paper = gen(15, 10, 1).map(x => ({ ...x, env: 'paper' as const }));
    const live = gen(15, 2, 1).map(x => ({ ...x, env: 'live' as const }));
    const r = calibrate([...paper, ...live]);
    expect(r.markets).toHaveLength(2);
    expect(r.markets.every(x => x.n === 15 && x.recommendedBps === 0)).toBe(true);
    expect(r.markets.find(x => x.env === 'live')?.evidence).toBe('validated: live-execution');
    expect(r.markets.find(x => x.env === 'paper')?.evidence).toBe('consistency-check');
    expect(r.settings.stock).toBeUndefined();
  });
  it('live evidence decides alone: paper cannot override a live "no gap"', () => {
    const paper = gen(60, 8, 1).map(x => ({ ...x, env: 'paper' as const }));
    const live = gen(30, 0, 1).map(x => ({ ...x, env: 'live' as const }));
    const r = calibrate([...paper, ...live]);
    expect(r.markets.find(x => x.env === 'paper')!.recommendedBps).toBeGreaterThan(5);
    expect(r.settings.stock).toBeUndefined();
    expect(r.evidence.stock).toEqual({ env: 'live', evidence: 'validated: live-execution' });
    // without live fills, paper's fit applies, labelled as a consistency check
    const p = calibrate(paper);
    expect(p.settings.stock).toBeGreaterThan(5);
    expect(p.evidence.stock?.evidence).toBe('consistency-check');
  });
  it('fits each market separately', () => {
    const r = calibrate([...gen(100, 5, 2, 'crypto', 3), ...gen(100, 0, 2, 'forex', 4)]);
    expect(r.settings.crypto).toBeGreaterThan(4);
    expect(r.settings.forex).toBeUndefined();
  });
});
