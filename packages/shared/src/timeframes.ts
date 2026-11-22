import type { Candle } from './types.ts';

export const STANDARD_TIMEFRAMES = ['1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w'] as const;

const UNIT: Record<string, number> = { m: 60, h: 3600, d: 86400, w: 604800 };

export function tfSeconds(tf: string): number {
  const m = /^(\d+)([mhdw])$/.exec(tf.trim().toLowerCase());
  if (!m) throw new Error(`Invalid timeframe: ${tf}`);
  return Number(m[1]) * UNIT[m[2]];
}

export function isValidTf(tf: string): boolean {
  try {
    return tfSeconds(tf) >= 60;
  } catch {
    return false;
  }
}

const WEEK_OFFSET = 4 * 86400; // 1970-01-05 was a Monday

/** Start of the bucket containing t for a timeframe. Weeks start Monday 00:00 UTC. */
export function bucketStart(t: number, tfSec: number): number {
  if (tfSec % 604800 === 0) return t - ((((t - WEEK_OFFSET) % tfSec) + tfSec) % tfSec);
  return t - (((t % tfSec) + tfSec) % tfSec);
}

/** Aggregate ascending candles into a larger timeframe. */
export function resample(candles: Candle[], tfSec: number): Candle[] {
  const out: Candle[] = [];
  let cur: Candle | null = null;
  for (const c of candles) {
    const b = bucketStart(c.time, tfSec);
    if (!cur || cur.time !== b) {
      if (cur) out.push(cur);
      cur = { time: b, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume };
    } else {
      cur.high = Math.max(cur.high, c.high);
      cur.low = Math.min(cur.low, c.low);
      cur.close = c.close;
      cur.volume += c.volume;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** Pick the largest native timeframe (seconds) that divides the target evenly. */
export function pickBaseTf(targetSec: number, native: number[]): number | null {
  const candidates = native.filter((n) => n <= targetSec && targetSec % n === 0).sort((a, b) => b - a);
  return candidates[0] ?? null;
}

/** Intrabar tick path used to simulate fills from a bar (replay). */
export function barPath(c: Candle): { price: number; frac: number; kind: 'open' | 'path' }[] {
  const bullish = c.close >= c.open;
  const mid1 = bullish ? c.low : c.high;
  const mid2 = bullish ? c.high : c.low;
  return [
    { price: c.open, frac: 0, kind: 'open' },
    { price: mid1, frac: 0.33, kind: 'path' },
    { price: mid2, frac: 0.66, kind: 'path' },
    { price: c.close, frac: 0.99, kind: 'path' },
  ];
}

export function mergeCandles(a: Candle[], b: Candle[]): Candle[] {
  const map = new Map<number, Candle>();
  for (const c of a) map.set(c.time, c);
  for (const c of b) map.set(c.time, c);
  return [...map.values()].sort((x, y) => x.time - y.time);
}
