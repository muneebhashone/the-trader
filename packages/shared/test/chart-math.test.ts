import { describe, expect, it } from 'vitest';
import { anchoredVwap, volumeProfile, vwap, type Candle } from '../src/index.ts';

const bar = (time: number, low: number, high: number, volume: number): Candle => ({ time, open: low, low, high, close: high, volume });
describe('chart calculations', () => {
  it('finds POC and contiguous 70% value area from distributed bar volume', () => {
    const p = volumeProfile([bar(1, 0, 1, 10), bar(2, 1, 2, 60), bar(3, 2, 3, 30)], 3);
    expect(p.bins.map(x => x.volume)).toEqual([10, 60, 30]);
    expect(p.poc).toBe(1.5);
    expect(p.val).toBe(1);
    expect(p.vah).toBe(3);
    expect(p.totalVolume).toBe(100);
  });
  it('anchored VWAP is causal and matches session VWAP at UTC session open', () => {
    const bars = [bar(86400, 1, 2, 10), bar(86460, 2, 4, 20), bar(86520, 3, 5, 30)];
    const full = anchoredVwap(bars, 86400);
    full.forEach((x, i) => expect(x.value).toBeCloseTo(vwap(bars)[i]!, 12));
    expect(anchoredVwap(bars.slice(0, 2), 86400)).toEqual(full.slice(0, 2));
    expect(anchoredVwap(bars, 86460)).toHaveLength(2);
  });
});
