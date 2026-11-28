/**
 * Fit the simulator's cost model to reality.
 *
 * Input: pairs of (simulated fill, real broker fill) for the same order — from shadow mode, or from a
 * forward-test run matched to its backtest. The residual (real worse than sim, in bp) is the cost the model
 * is missing. Per market we estimate its mean with a seeded bootstrap 95% interval and recommend an
 * adjustment only when the interval is clear of zero: a noisy few fills must never move the model.
 */
import type { Market } from './types.ts';

export interface CalibrationSample {
  market: Market;
  symbol: string;
  /** real fill worse than simulated, in basis points (positive = the simulator flattered you) */
  diffBps: number;
  time?: number;
}

export interface MarketCalibration {
  market: Market;
  n: number;
  meanBps: number;
  medianBps: number;
  lo95: number;
  hi95: number;
  /** extra adverse slippage to apply, bp (0 = leave the model alone) */
  recommendedBps: number;
  verdict: string;
}

export interface CalibrationReport {
  markets: MarketCalibration[];
  /** ready to store as AccountSettings.calibration */
  settings: Partial<Record<Market, number>>;
  minSamples: number;
}

function quantile(sorted: number[], q: number) {
  if (!sorted.length) return NaN;
  const i = (sorted.length - 1) * q;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

/** Drop absurd residuals (bad prints, a fill hours apart) before fitting: beyond 8 MADs of the median. */
function trim(xs: number[]): number[] {
  if (xs.length < 5) return xs;
  const s = [...xs].sort((a, b) => a - b);
  const med = quantile(s, 0.5);
  const mad = quantile([...xs.map((x) => Math.abs(x - med))].sort((a, b) => a - b), 0.5) || 1;
  return xs.filter((x) => Math.abs(x - med) <= 8 * 1.4826 * mad);
}

export function calibrate(samples: CalibrationSample[], opts: { minSamples?: number; resamples?: number; seed?: number } = {}): CalibrationReport {
  const minSamples = opts.minSamples ?? 20;
  const B = opts.resamples ?? 2000;
  const by = new Map<Market, number[]>();
  for (const s of samples) if (Number.isFinite(s.diffBps)) by.set(s.market, [...(by.get(s.market) ?? []), s.diffBps]);
  const markets: MarketCalibration[] = [];
  const settings: Partial<Record<Market, number>> = {};
  for (const [market, raw] of by) {
    const xs = trim(raw);
    const n = xs.length;
    const mean = xs.reduce((a, x) => a + x, 0) / n;
    const sorted = [...xs].sort((a, b) => a - b);
    let s = (opts.seed ?? 7) >>> 0;
    const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
    const means: number[] = [];
    for (let b = 0; b < B; b++) {
      let t = 0;
      for (let i = 0; i < n; i++) t += xs[Math.floor(rnd() * n)];
      means.push(t / n);
    }
    means.sort((a, b) => a - b);
    const lo95 = quantile(means, 0.025);
    const hi95 = quantile(means, 0.975);
    let recommendedBps = 0;
    let verdict: string;
    if (n < minSamples) verdict = `Only ${n} matched fills — need ${minSamples} before changing the model.`;
    else if (lo95 > 0) {
      recommendedBps = Math.round(mean * 10) / 10;
      verdict = `Real fills are ${mean.toFixed(1)} bp worse than simulated (95% CI ${lo95.toFixed(1)}…${hi95.toFixed(1)}). Add ${recommendedBps} bp of slippage for ${market}.`;
    } else if (hi95 < 0) verdict = `The simulator is ${(-mean).toFixed(1)} bp conservative for ${market}. Left as is: a model that is slightly too harsh is the safe error.`;
    else verdict = `No significant gap for ${market} (${mean.toFixed(1)} bp, CI ${lo95.toFixed(1)}…${hi95.toFixed(1)}). The model holds.`;
    if (recommendedBps > 0) settings[market] = recommendedBps;
    markets.push({ market, n, meanBps: mean, medianBps: quantile(sorted, 0.5), lo95, hi95, recommendedBps, verdict });
  }
  return { markets: markets.sort((a, b) => b.n - a.n), settings, minSamples };
}
