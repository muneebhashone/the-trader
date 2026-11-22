import type { Candle } from './types.ts';

export interface Pivot {
  index: number;
  time: number;
  price: number;
  kind: 'high' | 'low';
}

/** Swing highs/lows: bar whose high/low is the extreme within `left` bars before and `right` bars after. */
export function findPivots(c: Candle[], left = 3, right = 3): Pivot[] {
  const out: Pivot[] = [];
  for (let i = left; i < c.length - right; i++) {
    let isHigh = true;
    let isLow = true;
    for (let j = i - left; j <= i + right; j++) {
      if (j === i) continue;
      if (c[j].high >= c[i].high) isHigh = false;
      if (c[j].low <= c[i].low) isLow = false;
    }
    if (isHigh) out.push({ index: i, time: c[i].time, price: c[i].high, kind: 'high' });
    if (isLow) out.push({ index: i, time: c[i].time, price: c[i].low, kind: 'low' });
  }
  return out;
}

export function lastSwing(c: Candle[], kind: 'high' | 'low', left = 3, right = 3): Pivot | undefined {
  const p = findPivots(c, left, right).filter((x) => x.kind === kind);
  return p[p.length - 1];
}

/** Classify trend from the last 2 swing highs and lows. */
export function marketStructure(c: Candle[]): 'uptrend' | 'downtrend' | 'range' {
  const piv = findPivots(c, 3, 3);
  const highs = piv.filter((p) => p.kind === 'high').slice(-2);
  const lows = piv.filter((p) => p.kind === 'low').slice(-2);
  if (highs.length < 2 || lows.length < 2) return 'range';
  const hh = highs[1].price > highs[0].price;
  const hl = lows[1].price > lows[0].price;
  if (hh && hl) return 'uptrend';
  if (!hh && !hl) return 'downtrend';
  return 'range';
}
