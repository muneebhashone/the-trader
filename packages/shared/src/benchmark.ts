/**
 * Benchmark-relative performance: did the strategy beat simply holding the market, and how?
 * alpha / beta from a regression of strategy returns on benchmark returns (risk-free rate 0),
 * tracking error, information ratio, and up/down capture.
 */
import type { Candle } from './types.ts';
import { ols } from './regression.ts';

export interface BenchmarkStats {
  benchmark: string;
  /** overlapping periods used */
  n: number;
  periodsPerYear: number;
  /** annualised intercept: return not explained by benchmark exposure */
  alphaAnn: number;
  /** Newey–West t-stat of alpha; |t| < 2 means the alpha could easily be luck */
  alphaT: number;
  beta: number;
  correlation: number;
  r2: number;
  /** annualised volatility of (strategy − benchmark) */
  trackingError: number;
  /** annualised active return ÷ tracking error */
  informationRatio: number | null;
  /** annualised mean active return (strategy − benchmark) */
  activeReturnAnn: number;
  /** mean strategy return ÷ mean benchmark return on benchmark-up periods (1 = moves with it) */
  upCapture: number | null;
  /** same on benchmark-down periods (< 1 = loses less than the market when it falls) */
  downCapture: number | null;
}

const DAY = 86400;

/** Last value per UTC day, keyed by day number. */
export function dailyLevels(points: { time: number; value: number }[]): Map<number, number> {
  const last = new Map<number, number>();
  for (const p of points) if (p.value > 0) last.set(Math.floor(p.time / DAY), p.value);
  return last;
}

export const candleLevels = (c: Candle[]) => dailyLevels(c.map((x) => ({ time: x.time, value: x.close })));

/**
 * Returns of both series between consecutive days on which BOTH have a value. A 7-day crypto account
 * against a 5-day stock benchmark is compared Friday→Monday on both sides, not Sunday→Monday vs Friday→Monday.
 */
export function alignedReturns(a: Map<number, number>, b: Map<number, number>): { days: number[]; a: number[]; b: number[] } {
  const days = [...a.keys()].filter((d) => b.has(d)).sort((x, y) => x - y);
  const out = { days: [] as number[], a: [] as number[], b: [] as number[] };
  for (let i = 1; i < days.length; i++) {
    out.days.push(days[i]);
    out.a.push(a.get(days[i])! / a.get(days[i - 1])! - 1);
    out.b.push(b.get(days[i])! / b.get(days[i - 1])! - 1);
  }
  return out;
}

/** Exposure-weighted daily-rebalanced blend of several benchmark level series, as a level series. */
export function blendLevels(parts: { levels: Map<number, number>; weight: number }[]): Map<number, number> {
  const tot = parts.reduce((a, p) => a + Math.abs(p.weight), 0);
  const out = new Map<number, number>();
  if (!tot || !parts.length) return out;
  const days = [...parts[0].levels.keys()].filter((d) => parts.every((p) => p.levels.has(d))).sort((a, b) => a - b);
  let v = 1;
  days.forEach((d, i) => {
    if (i > 0) v *= 1 + parts.reduce((a, p) => a + (p.weight / tot) * (p.levels.get(d)! / p.levels.get(days[i - 1])! - 1), 0);
    out.set(d, v);
  });
  return out;
}

/** `strategy` and `bench` are daily LEVEL series (equity, price), keyed by UTC day number. */
export function benchmarkStats(strategy: Map<number, number>, bench: Map<number, number>, label: string, periodsPerYear?: number): BenchmarkStats | null {
  const al = alignedReturns(strategy, bench);
  if (al.days.length < 20) return null;
  const r = al.a;
  const b = al.b;
  const n = r.length;
  // periods per year from the observed calendar: ~252 for stock days, ~365 for 24/7
  const span = (al.days[n - 1] - al.days[0]) / 365.25;
  periodsPerYear ??= span > 0 ? Math.round(n / span) : 252;
  const mean = (x: number[]) => x.reduce((s, v) => s + v, 0) / x.length;
  const sd = (x: number[]) => {
    const m = mean(x);
    return Math.sqrt(x.reduce((s, v) => s + (v - m) ** 2, 0) / (x.length - 1));
  };
  const vb = sd(b);
  if (!(vb > 0)) return null;
  const fit = ols(r, b.map((x) => [x]), { lags: 'auto' });
  const active = r.map((x, i) => x - b[i]);
  const te = sd(active) * Math.sqrt(periodsPerYear);
  const act = mean(active) * periodsPerYear;
  const cap = (pred: (x: number) => boolean) => {
    const idx = b.map((x, i) => (pred(x) ? i : -1)).filter((i) => i >= 0);
    if (idx.length < 5) return null;
    const mb = mean(idx.map((i) => b[i]));
    return mb !== 0 ? mean(idx.map((i) => r[i])) / mb : null;
  };
  const sr = sd(r);
  const cov = r.reduce((s, x, i) => s + (x - mean(r)) * (b[i] - mean(b)), 0) / (n - 1);
  return {
    benchmark: label,
    n,
    periodsPerYear,
    alphaAnn: fit.beta[0] * periodsPerYear,
    alphaT: fit.t[0],
    beta: fit.beta[1],
    correlation: sr > 0 ? cov / (sr * vb) : 0,
    r2: fit.r2,
    trackingError: te,
    informationRatio: te > 0 ? act / te : null,
    activeReturnAnn: act,
    upCapture: cap((x) => x > 0),
    downCapture: cap((x) => x < 0),
  };
}

/** Benchmark stats from an equity curve carrying its own buy-and-hold column (backtest output). */
export function statsVsHold(equity: { time: number; equity: number; hold: number }[], label: string): BenchmarkStats | null {
  return benchmarkStats(
    dailyLevels(equity.map((e) => ({ time: e.time, value: e.equity }))),
    dailyLevels(equity.map((e) => ({ time: e.time, value: e.hold }))),
    label,
  );
}

/** The natural benchmark for a market: SPY for stocks/ETFs, BTCUSDT for crypto, else none. */
export function defaultBenchmark(market: string): string | null {
  if (market === 'stock') return 'SPY';
  if (market === 'crypto') return 'BTCUSDT';
  return null;
}
