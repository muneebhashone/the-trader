/**
 * Statistics for judging whether a result is real or luck.
 *
 *  - Probabilistic Sharpe Ratio (Bailey & López de Prado, 2012): the probability that the true Sharpe
 *    exceeds a benchmark, given the sample length, skew and fat tails of the returns.
 *  - Deflated Sharpe Ratio (Bailey & López de Prado, 2014): the PSR against the Sharpe you would expect
 *    from the best of N tries of a worthless strategy. This is the honest score after optimisation.
 *  - Bootstrap confidence intervals and a trade-order Monte Carlo for drawdown and ruin.
 *
 * Everything here is deterministic when given a seeded rng.
 */

export const EULER_GAMMA = 0.5772156649015329;

/** Standard normal CDF (Abramowitz–Stegun 7.1.26 via erf, |error| < 1.5e-7). */
export function normCdf(x: number): number {
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}

/** Inverse standard normal CDF (Acklam's rational approximation, relative error < 1.2e-9). */
export function normInv(p: number): number {
  if (!(p > 0 && p < 1)) return p <= 0 ? -Infinity : Infinity;
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425;
  if (p < lo) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - lo) return -normInv(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

export interface Moments {
  n: number;
  mean: number;
  std: number; // sample standard deviation
  skew: number;
  /** kurtosis (not excess): 3 for a normal distribution */
  kurt: number;
}

export function moments(xs: number[]): Moments {
  const n = xs.length;
  if (n === 0) return { n: 0, mean: 0, std: 0, skew: 0, kurt: 3 };
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  let m2 = 0,
    m3 = 0,
    m4 = 0;
  for (const x of xs) {
    const d = x - mean;
    m2 += d * d;
    m3 += d * d * d;
    m4 += d * d * d * d;
  }
  m2 /= n;
  m3 /= n;
  m4 /= n;
  const std = n > 1 ? Math.sqrt((m2 * n) / (n - 1)) : 0;
  const skew = m2 > 0 ? m3 / m2 ** 1.5 : 0;
  const kurt = m2 > 0 ? m4 / (m2 * m2) : 3;
  return { n, mean, std, skew, kurt };
}

/** Per-period Sharpe (no annualisation, zero risk-free rate). */
export function sharpe(returns: number[]): number {
  const m = moments(returns);
  return m.std > 0 ? m.mean / m.std : 0;
}

/** Per-period Sortino: mean over downside deviation (target 0). */
export function sortino(returns: number[]): number {
  if (!returns.length) return 0;
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const dd = Math.sqrt(returns.reduce((a, r) => a + Math.min(0, r) ** 2, 0) / returns.length);
  return dd > 0 ? mean / dd : 0;
}

/**
 * Probabilistic Sharpe Ratio: P(true SR > benchmark). `sr` and `benchmark` are per-period (not annualised).
 * Returns null when there is too little data to say anything.
 */
export function probabilisticSharpe(sr: number, benchmark: number, n: number, skew: number, kurt: number): number | null {
  if (n < 3) return null;
  const denom = 1 - skew * sr + ((kurt - 1) / 4) * sr * sr;
  if (!(denom > 0)) return null;
  return normCdf(((sr - benchmark) * Math.sqrt(n - 1)) / Math.sqrt(denom));
}

/**
 * The Sharpe the best of `trials` independent tries would show by luck alone,
 * given the variance of the Sharpe ratios across those tries (per-period units).
 */
export function expectedMaxSharpe(trials: number, srVariance: number): number {
  if (trials <= 1 || !(srVariance > 0)) return 0;
  const sd = Math.sqrt(srVariance);
  return sd * ((1 - EULER_GAMMA) * normInv(1 - 1 / trials) + EULER_GAMMA * normInv(1 - 1 / (trials * Math.E)));
}

/** Deflated Sharpe Ratio: PSR against the luck benchmark of `trials` tries. */
export function deflatedSharpe(returns: number[], trials: number, srVariance: number): number | null {
  const m = moments(returns);
  const sr = m.std > 0 ? m.mean / m.std : 0;
  return probabilisticSharpe(sr, expectedMaxSharpe(trials, srVariance), m.n, m.skew, m.kurt);
}

/** Small fast seeded PRNG (mulberry32). */
export function seededRng(seed = 42): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** Percentile bootstrap confidence interval for the mean. */
export function bootstrapMeanCI(xs: number[], level = 0.95, sims = 2000, rng = seededRng(7)): { mean: number; lo: number; hi: number } | null {
  const n = xs.length;
  if (n < 2) return null;
  const means: number[] = [];
  for (let s = 0; s < sims; s++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += xs[Math.floor(rng() * n)];
    means.push(sum / n);
  }
  means.sort((a, b) => a - b);
  const a = (1 - level) / 2;
  return { mean: xs.reduce((p, c) => p + c, 0) / n, lo: quantile(means, a), hi: quantile(means, 1 - a) };
}

type Percentiles = { p5: number; p50: number; p95: number };

export interface MonteCarloTrade {
  pnl: number;
  equityAtOpen: number;
  initialRisk?: number;
  maxEntryNotionalUsd?: number;
}

export type MonteCarloResult = { trades: number; years: number; note: string } & (
  | { reliable: false }
  | { reliable: true; sims: number; blockLength: number; cagr: Percentiles; maxDrawdown: Percentiles;
      probLoss: number; probRuin: number; ruinDrawdown: number; riskFraction: number | null; notionalFraction: number | null }
);

/** Resample contiguous blocks in close order, with a common sizing budget capped by each trade's actual size. */
export function monteCarloTrades(trades: MonteCarloTrade[], years: number, sims = 1000, ruinDrawdown = 0.5, rng = seededRng(11)): MonteCarloResult {
  const sample = trades.flatMap(t => {
    const planned = Number.isFinite(t.initialRisk) && t.initialRisk! > 0;
    const basis = planned ? t.initialRisk! : t.maxEntryNotionalUsd ?? 0;
    if (!(basis > 0 && Number.isFinite(basis) && t.equityAtOpen > 0 && Number.isFinite(t.equityAtOpen) && Number.isFinite(t.pnl / basis))) return [];
    return [{ planned, unitReturn: t.pnl / basis, actualFraction: basis / t.equityAtOpen }];
  });
  const n = sample.length;
  const context = { trades: n, years };
  if (n < 30) return { ...context, reliable: false, note: 'Too few trades for Monte Carlo (requires 30 closed trades with sizing data).' };
  if (!(years >= 0.25 && Number.isFinite(years))) return { ...context, reliable: false, note: 'Sample too short for Monte Carlo (requires at least three months).' };
  const target = (planned: boolean) => {
    const fractions = sample.filter(t => t.planned === planned).map(t => t.actualFraction).sort((a, b) => a - b);
    return fractions.length ? Math.min(1, quantile(fractions, 0.5)) : null;
  };
  const riskFraction = target(true);
  const notionalFraction = target(false);
  const returns = sample.map(t => t.unitReturn * Math.min(t.actualFraction, (t.planned ? riskFraction : notionalFraction)!));
  const blockLength = Math.ceil(Math.cbrt(n));
  const cagrs: number[] = [];
  const drawdowns: number[] = [];
  let ruined = 0;
  let losses = 0;
  for (let s = 0; s < sims; s++) {
    let logEquity = 0;
    let peak = 0;
    let maxDrawdown = 0;
    for (let i = 0; i < n; i += blockLength) {
      const start = Math.floor(rng() * (n - blockLength + 1));
      for (let j = 0; j < Math.min(blockLength, n - i); j++) {
        logEquity += Math.log1p(Math.max(-1, returns[start + j]));
        peak = Math.max(peak, logEquity);
        maxDrawdown = Math.max(maxDrawdown, -Math.expm1(logEquity - peak));
      }
      if (logEquity === -Infinity) break;
    }
    const cagr = Math.expm1(logEquity / years);
    if (!Number.isFinite(cagr)) return { ...context, reliable: false, note: 'Monte Carlo CAGR exceeds the representable range at the observed sizing.' };
    cagrs.push(cagr);
    drawdowns.push(maxDrawdown);
    if (maxDrawdown >= ruinDrawdown) ruined++;
    if (logEquity < 0) losses++;
  }
  const percentiles = (xs: number[]) => {
    xs.sort((a, b) => a - b);
    return { p5: quantile(xs, 0.05), p50: quantile(xs, 0.5), p95: quantile(xs, 0.95) };
  };
  return {
    ...context, reliable: true, sims, blockLength, riskFraction, notionalFraction,
    note: 'Contiguous blocks of closed trades over the evaluated span. Sizing uses median observed risk, or entry notional when no stop risk was recorded, capped at each trade’s observed fraction. Drawdown is measured at trade closes and excludes intratrade moves and overlap.',
    cagr: percentiles(cagrs), maxDrawdown: percentiles(drawdowns), probLoss: losses / sims, probRuin: ruined / sims, ruinDrawdown,
  };
}

/** Max drawdown of an equity series, as a fraction of the running peak. */
export function maxDrawdownPct(equity: number[]): number {
  let peak = -Infinity;
  let max = 0;
  for (const e of equity) {
    if (e > peak) peak = e;
    if (peak > 0) max = Math.max(max, 1 - e / peak);
  }
  return max;
}

/** Ulcer index: RMS of percentage drawdowns (punishes long, deep underwater periods). */
export function ulcerIndex(equity: number[]): number {
  if (!equity.length) return 0;
  let peak = -Infinity;
  let s = 0;
  for (const e of equity) {
    if (e > peak) peak = e;
    const dd = peak > 0 ? 1 - e / peak : 0;
    s += dd * dd;
  }
  return Math.sqrt(s / equity.length);
}

/** Pearson correlation of two equal-length series. */
export function correlation(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 2) return 0;
  let ma = 0,
    mb = 0;
  for (let i = 0; i < n; i++) {
    ma += a[i];
    mb += b[i];
  }
  ma /= n;
  mb /= n;
  let sab = 0,
    saa = 0,
    sbb = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - ma;
    const db = b[i] - mb;
    sab += da * db;
    saa += da * da;
    sbb += db * db;
  }
  return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : 0;
}
