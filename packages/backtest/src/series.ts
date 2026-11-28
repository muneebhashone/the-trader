/** Causal per-symbol series access shared by the single-symbol and portfolio engines. */
import {
  type Candle,
  type Series,
  atr as atrSeries,
  bollinger,
  ema as emaSeries,
  macd as macdSeries,
  rsi as rsiSeries,
  sma as smaSeries,
  stdev as stdevSeries,
  stochastic,
  vwap as vwapSeries,
} from '@trader/shared';
import type { Indicators } from './types.ts';

export function seriesView(
  candles: Candle[],
  barOf: () => number,
  onCustom?: (name: string, compute: (candles: readonly Candle[]) => (number | null)[]) => void,
): { ind: Indicators; idx: (back?: number) => number; at: (s: Series, back?: number) => number | null } {
  const opts = { onCustom };
  const closes = candles.map((c) => c.close);
  const memo = new Map<string, unknown>();
  const cached = <T>(key: string, make: () => T): T => {
    let v = memo.get(key) as T | undefined;
    if (v === undefined) {
      v = make();
      memo.set(key, v);
    }
    return v;
  };
  const at = (s: Series, back = 0): number | null => {
    if (!Number.isInteger(back) || back < 0) throw new Error('lookahead: back must be a non-negative integer');
    const k = barOf() - back;
    return k >= 0 && k < s.length ? s[k] : null;
  };
  const idx = (back = 0) => {
    if (back < 0) throw new Error('lookahead: back must be >= 0');
    return Math.max(0, barOf() - back);
  };
  const ind: Indicators = {
    sma: (p, b) => at(cached(`sma${p}`, () => smaSeries(closes, p)), b),
    ema: (p, b) => at(cached(`ema${p}`, () => emaSeries(closes, p)), b),
    rsi: (p = 14, b) => at(cached(`rsi${p}`, () => rsiSeries(closes, p)), b),
    atr: (p = 14, b) => at(cached(`atr${p}`, () => atrSeries(candles, p)), b),
    stdev: (p, b) => at(cached(`sd${p}`, () => stdevSeries(closes, p)), b),
    vwap: (b) => at(cached('vwap', () => vwapSeries(candles)), b),
    bb: (p = 20, m = 2, b) => {
      const s = cached(`bb${p}:${m}`, () => bollinger(closes, p, m));
      const u = at(s.upper, b);
      const mid = at(s.middle, b);
      const l = at(s.lower, b);
      return u === null || mid === null || l === null ? null : { upper: u, middle: mid, lower: l };
    },
    macd: (f = 12, sl = 26, sg = 9, b) => {
      const s = cached(`macd${f}:${sl}:${sg}`, () => macdSeries(closes, f, sl, sg));
      const m = at(s.macd, b);
      const g = at(s.signal, b);
      const h = at(s.histogram, b);
      return m === null || g === null || h === null ? null : { macd: m, signal: g, hist: h };
    },
    stoch: (k = 14, sm = 3, d = 3, b) => {
      const s = cached(`st${k}:${sm}:${d}`, () => stochastic(candles, k, sm, d));
      const kv = at(s.k, b);
      const dv = at(s.d, b);
      return kv === null || dv === null ? null : { k: kv, d: dv };
    },
    custom: (name, compute, b) =>
      at(
        cached(`custom:${name}`, () => {
          opts.onCustom?.(name, compute);
          return compute(candles as Candle[]);
        }),
        b,
      ),
    donchian: (len, b = 0) => {
      if (!Number.isInteger(b) || b < 0) throw new Error('lookahead: back must be a non-negative integer');
      const end = barOf() - b - 1; // the channel of the bars *before* the reference bar
      if (end - len + 1 < 0) return null;
      let hi = -Infinity;
      let lo = Infinity;
      for (let j = end - len + 1; j <= end; j++) {
        if (candles[j].high > hi) hi = candles[j].high;
        if (candles[j].low < lo) lo = candles[j].low;
      }
      return { upper: hi, lower: lo };
    },
  };

  return { ind, idx, at };
}
