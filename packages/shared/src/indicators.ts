import type { Candle, IndicatorType } from './types.ts';

export type Series = (number | null)[];

export function sma(values: number[], period: number): Series {
  const out: Series = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

export function ema(values: number[], period: number): Series {
  const out: Series = new Array(values.length).fill(null);
  const k = 2 / (period + 1);
  let prev: number | null = null;
  let seed = 0;
  for (let i = 0; i < values.length; i++) {
    if (prev === null) {
      seed += values[i];
      if (i === period - 1) {
        prev = seed / period;
        out[i] = prev;
      }
    } else {
      prev = values[i] * k + prev * (1 - k);
      out[i] = prev;
    }
  }
  return out;
}

/** Wilder smoothing (RMA) */
export function rma(values: number[], period: number): Series {
  const out: Series = new Array(values.length).fill(null);
  let prev: number | null = null;
  let seed = 0;
  for (let i = 0; i < values.length; i++) {
    if (prev === null) {
      seed += values[i];
      if (i === period - 1) {
        prev = seed / period;
        out[i] = prev;
      }
    } else {
      prev = (prev * (period - 1) + values[i]) / period;
      out[i] = prev;
    }
  }
  return out;
}

export function stdev(values: number[], period: number): Series {
  const out: Series = new Array(values.length).fill(null);
  for (let i = period - 1; i < values.length; i++) {
    let s = 0;
    for (let j = i - period + 1; j <= i; j++) s += values[j];
    const m = s / period;
    let v = 0;
    for (let j = i - period + 1; j <= i; j++) v += (values[j] - m) ** 2;
    out[i] = Math.sqrt(v / period);
  }
  return out;
}

export function rsi(closes: number[], period = 14): Series {
  const gains: number[] = [0];
  const losses: number[] = [0];
  for (let i = 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    gains.push(Math.max(d, 0));
    losses.push(Math.max(-d, 0));
  }
  const g = rma(gains.slice(1), period);
  const l = rma(losses.slice(1), period);
  const out: Series = [null];
  for (let i = 0; i < g.length; i++) {
    const gi = g[i];
    const li = l[i];
    if (gi === null || li === null) out.push(null);
    else if (li === 0) out.push(100);
    else out.push(100 - 100 / (1 + gi / li));
  }
  return out;
}

export function trueRange(c: Candle[]): number[] {
  return c.map((b, i) =>
    i === 0 ? b.high - b.low : Math.max(b.high - b.low, Math.abs(b.high - c[i - 1].close), Math.abs(b.low - c[i - 1].close)),
  );
}

export function atr(c: Candle[], period = 14): Series {
  return rma(trueRange(c), period);
}

export function bollinger(closes: number[], period = 20, mult = 2) {
  const mid = sma(closes, period);
  const sd = stdev(closes, period);
  return {
    middle: mid,
    upper: mid.map((m, i) => (m === null || sd[i] === null ? null : m + mult * (sd[i] as number))),
    lower: mid.map((m, i) => (m === null || sd[i] === null ? null : m - mult * (sd[i] as number))),
  };
}

export function macd(closes: number[], fast = 12, slow = 26, signal = 9) {
  const f = ema(closes, fast);
  const s = ema(closes, slow);
  const line: Series = f.map((v, i) => (v === null || s[i] === null ? null : v - (s[i] as number)));
  const firstIdx = line.findIndex((v) => v !== null);
  const sig: Series = new Array(closes.length).fill(null);
  if (firstIdx >= 0) {
    const compact = line.slice(firstIdx) as number[];
    const e = ema(compact, signal);
    e.forEach((v, i) => (sig[firstIdx + i] = v));
  }
  const hist: Series = line.map((v, i) => (v === null || sig[i] === null ? null : v - (sig[i] as number)));
  return { macd: line, signal: sig, histogram: hist };
}

export function stochastic(c: Candle[], kPeriod = 14, kSmooth = 3, dPeriod = 3) {
  const raw: Series = c.map((_, i) => {
    if (i < kPeriod - 1) return null;
    let hh = -Infinity;
    let ll = Infinity;
    for (let j = i - kPeriod + 1; j <= i; j++) {
      hh = Math.max(hh, c[j].high);
      ll = Math.min(ll, c[j].low);
    }
    return hh === ll ? 50 : ((c[i].close - ll) / (hh - ll)) * 100;
  });
  const smoothNullable = (s: Series, p: number): Series => {
    const first = s.findIndex((v) => v !== null);
    const out: Series = new Array(s.length).fill(null);
    if (first < 0) return out;
    sma(s.slice(first) as number[], p).forEach((v, i) => (out[first + i] = v));
    return out;
  };
  const k = smoothNullable(raw, kSmooth);
  const d = smoothNullable(k, dPeriod);
  return { k, d };
}

/** Session VWAP, resetting each UTC day. */
export function vwap(c: Candle[]): Series {
  let day = -1;
  let pv = 0;
  let vol = 0;
  return c.map((b) => {
    const d = Math.floor(b.time / 86400);
    if (d !== day) {
      day = d;
      pv = 0;
      vol = 0;
    }
    const tp = (b.high + b.low + b.close) / 3;
    const v = b.volume || 1;
    pv += tp * v;
    vol += v;
    return pv / vol;
  });
}

export function heikinAshi(c: Candle[]): Candle[] {
  const out: Candle[] = [];
  c.forEach((b, i) => {
    const close = (b.open + b.high + b.low + b.close) / 4;
    const open = i === 0 ? (b.open + b.close) / 2 : (out[i - 1].open + out[i - 1].close) / 2;
    out.push({ time: b.time, open, close, high: Math.max(b.high, open, close), low: Math.min(b.low, open, close), volume: b.volume });
  });
  return out;
}

export interface IndicatorMeta {
  type: IndicatorType;
  name: string;
  overlay: boolean;
  defaults: Record<string, number>;
  outputs: string[];
}

export const INDICATORS: IndicatorMeta[] = [
  { type: 'sma', name: 'Simple Moving Average', overlay: true, defaults: { period: 20 }, outputs: ['value'] },
  { type: 'ema', name: 'Exponential Moving Average', overlay: true, defaults: { period: 50 }, outputs: ['value'] },
  { type: 'vwap', name: 'VWAP (daily)', overlay: true, defaults: {}, outputs: ['value'] },
  { type: 'bb', name: 'Bollinger Bands', overlay: true, defaults: { period: 20, mult: 2 }, outputs: ['upper', 'middle', 'lower'] },
  { type: 'volume', name: 'Volume', overlay: true, defaults: {}, outputs: ['value'] },
  { type: 'rsi', name: 'RSI', overlay: false, defaults: { period: 14 }, outputs: ['value'] },
  { type: 'macd', name: 'MACD', overlay: false, defaults: { fast: 12, slow: 26, signal: 9 }, outputs: ['macd', 'signal', 'histogram'] },
  { type: 'stoch', name: 'Stochastic', overlay: false, defaults: { k: 14, smooth: 3, d: 3 }, outputs: ['k', 'd'] },
  { type: 'atr', name: 'ATR', overlay: false, defaults: { period: 14 }, outputs: ['value'] },
];

export function computeIndicator(type: IndicatorType, c: Candle[], p: Record<string, number>): Record<string, Series> {
  const closes = c.map((b) => b.close);
  switch (type) {
    case 'sma':
      return { value: sma(closes, p.period ?? 20) };
    case 'ema':
      return { value: ema(closes, p.period ?? 50) };
    case 'vwap':
      return { value: vwap(c) };
    case 'bb': {
      const r = bollinger(closes, p.period ?? 20, p.mult ?? 2);
      return { upper: r.upper, middle: r.middle, lower: r.lower };
    }
    case 'volume':
      return { value: c.map((b) => b.volume) };
    case 'rsi':
      return { value: rsi(closes, p.period ?? 14) };
    case 'macd': {
      const r = macd(closes, p.fast ?? 12, p.slow ?? 26, p.signal ?? 9);
      return { macd: r.macd, signal: r.signal, histogram: r.histogram };
    }
    case 'stoch': {
      const r = stochastic(c, p.k ?? 14, p.smooth ?? 3, p.d ?? 3);
      return { k: r.k, d: r.d };
    }
    case 'atr':
      return { value: atr(c, p.period ?? 14) };
  }
}
