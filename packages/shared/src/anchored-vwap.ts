import type { Candle } from './types.ts';

/** Causal volume-weighted typical price and weighted population deviation from the anchor onward. */
export function anchoredVwap(bars: Candle[], anchor: number): { time: number; value: number; sigma: number }[] {
  let weight = 0, mean = 0, m2 = 0;
  const out: { time: number; value: number; sigma: number }[] = [];
  for (const b of bars) {
    if (b.time < anchor) continue;
    const price = (b.high + b.low + b.close) / 3;
    const w = b.volume || 1;
    const next = weight + w;
    const delta = price - mean;
    mean += w * delta / next;
    m2 += w * delta * (price - mean);
    weight = next;
    out.push({ time: b.time, value: mean, sigma: Math.sqrt(Math.max(0, m2 / weight)) });
  }
  return out;
}
