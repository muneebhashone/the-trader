import { describe, expect, it } from 'vitest';
import { scoreCall, scorecard, type Candle, type DeskCall } from '@trader/shared';

const T0 = Date.parse('2026-11-23T00:00:00Z') / 1000;
const bar = (i: number, step: number, o: number, h: number, l: number, c: number): Candle => ({ time: T0 + i * step, open: o, high: h, low: l, close: c, volume: 0 });
const base = { id: 1, made: '2026-11-23T00:00:00Z', symbol: 'XAUUSD', ref: 100, claim: 'x', prob: 0.6, deadline: '2026-11-30' };

describe('desk scoring', () => {
  it('touch: hit when target comes first', () => {
    const call: DeskCall = { ...base, kind: 'touch', target: 110, invalidation: 95 };
    const h = [bar(0, 3600, 100, 104, 97, 103), bar(1, 3600, 103, 111, 102, 109)];
    expect(scoreCall(call, { hourly: h }, T0 + 7200).status).toBe('hit');
  });
  it('touch: miss when invalidation comes first, or both in one bar', () => {
    const call: DeskCall = { ...base, kind: 'touch', target: 110, invalidation: 95 };
    expect(scoreCall(call, { hourly: [bar(0, 3600, 100, 101, 94, 96)] }, T0 + 3600).status).toBe('miss');
    expect(scoreCall(call, { hourly: [bar(0, 3600, 100, 112, 94, 96)] }, T0 + 3600).status).toBe('miss');
  });
  it('touch: down targets work and open calls report progress', () => {
    const call: DeskCall = { ...base, kind: 'touch', target: 90, invalidation: 105 };
    const r = scoreCall(call, { hourly: [bar(0, 3600, 100, 101, 94, 95)] }, T0 + 3600);
    expect(r.status).toBe('open');
    expect(r.progress).toBeCloseTo(0.5);
  });
  it('touch: expires as a miss after the deadline', () => {
    const call: DeskCall = { ...base, kind: 'touch', target: 110, invalidation: 95 };
    expect(scoreCall(call, { hourly: [bar(0, 3600, 100, 101, 99, 100)] }, T0 + 30 * 86400).resolution).toMatch(/expired/);
  });
  it('hold: miss on a daily close beyond, hit after deadline otherwise', () => {
    const call: DeskCall = { ...base, kind: 'hold', level: 105, side: 'below' };
    expect(scoreCall(call, { daily: [bar(0, 86400, 100, 108, 99, 104)] }, T0 + 86400).status).toBe('open'); // wick above is fine
    expect(scoreCall(call, { daily: [bar(0, 86400, 100, 108, 99, 106)] }, T0 + 86400).status).toBe('miss');
    expect(scoreCall(call, { daily: [bar(0, 86400, 100, 104, 99, 101)] }, T0 + 30 * 86400).status).toBe('hit');
  });
  it('close_at: compares the last close on the deadline', () => {
    const call: DeskCall = { ...base, kind: 'close_at', level: 102, side: 'above' };
    const d = [bar(0, 86400, 100, 101, 99, 100), bar(7, 86400, 100, 104, 99, 103)];
    expect(scoreCall(call, { daily: d }, T0 + 3 * 86400).status).toBe('open');
    expect(scoreCall(call, { daily: d }, T0 + 30 * 86400).status).toBe('hit');
  });
  it('scorecard: brier and buckets', () => {
    const calls: DeskCall[] = [
      { ...base, kind: 'hold', prob: 0.7, status: 'hit' },
      { ...base, id: 2, kind: 'hold', prob: 0.55, status: 'miss' },
      { ...base, id: 3, kind: 'hold', prob: 0.8, status: 'open' },
      { ...base, id: 4, kind: 'hold', prob: 0.35, status: 'miss' },
      { ...base, id: 5, kind: 'hold', prob: 1, status: 'hit' },
    ];
    const s = scorecard(calls);
    expect(s.resolved).toBe(4);
    expect(s.open).toBe(1);
    expect(s.brier).toBeCloseTo((0.3 ** 2 + 0.55 ** 2 + 0.35 ** 2) / 4);
    expect(s.buckets.find((b) => b.label === '70-80%')!.hits).toBe(1);
    expect(s.buckets.find((b) => b.label === '30-40%')!.n).toBe(1);
    expect(s.buckets.find((b) => b.label === '90-100%')!.hits).toBe(1);
  });
});
