import { describe, expect, it } from 'vitest';
import { BUILTIN_STRATEGIES, cpcv } from '../src/index.ts';

function walk(n: number, seed: number, drift = 0) {
  let s = seed;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  let p = 100;
  return Array.from({ length: n }, (_, i) => {
    const o = p;
    p *= 1 + (rnd() - 0.5) * 0.04 + drift;
    return { time: 1_500_000_000 + i * 86400, open: o, high: Math.max(o, p) * 1.005, low: Math.min(o, p) * 0.995, close: p, volume: 1e6 };
  });
}

describe('cpcv', () => {
  const donchian = BUILTIN_STRATEGIES.find((s: any) => s.name === 'donchian-breakout')!;

  it('a breakout strategy on a random walk is not called real', () => {
    const r = cpcv(walk(1500, 99), donchian, { symbol: 'BTCUSDT', tf: '1d', maxTrials: 40 });
    expect(r.configs).toBeGreaterThan(5);
    expect(r.splits).toBe(15);
    expect(r.pathSharpes).toHaveLength(5);
    expect(r.headline.verdict).not.toBe('likely-real');
    expect(r.headline.reasons.length).toBeGreaterThan(2);
    expect(r.pbo).not.toBeNull();
  }, 120_000);

  it('on a strongly rising market, beating cash is not enough: it must beat buy & hold', () => {
    const r = cpcv(walk(1200, 3, 0.002), donchian, { symbol: 'BTCUSDT', tf: '1d', maxTrials: 30 });
    expect(r.vsHold).not.toBeNull();
    expect(r.vsHold!.holdSharpe).toBeGreaterThan(1);
    if (!r.vsHold!.beats) expect(r.headline.verdict).not.toBe('likely-real');
    expect(r.headline.reasons.join(' ')).toMatch(/buy & hold Sharpe/);
  }, 120_000);

  it('is deterministic and counts its trials for the ledger', () => {
    const c = walk(800, 5);
    const a = cpcv(c, donchian, { symbol: 'BTCUSDT', tf: '1d', maxTrials: 12, groups: 4, testGroups: 1 });
    const b = cpcv(c, donchian, { symbol: 'BTCUSDT', tf: '1d', maxTrials: 12, groups: 4, testGroups: 1 });
    expect(a.pathSharpes).toEqual(b.pathSharpes);
    expect(a.splits).toBe(4);
    expect(a.pathSharpes).toHaveLength(1);
    expect(a.cumulativeTrials).toBe(12);
    expect(a.trialStats.n).toBe(a.configs);
  }, 120_000);
});
