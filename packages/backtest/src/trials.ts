/**
 * Multiple-testing ledger (pure part).
 *
 * The Deflated Sharpe Ratio asks: is the winner better than the best of N worthless tries? It is only honest
 * if N counts every try — including the optimisation you ran yesterday on the same data, and the other
 * strategy you tried on it last week. Data snooping does not reset when you start a new run.
 *
 * So every optimisation and walk-forward records its trial statistics against a dataset key (symbols + tf),
 * and the next run on overlapping data deflates against the pooled total. Persistence lives in the
 * server/CLI; this module only does the arithmetic.
 */

/** Sufficient statistics of a set of per-bar trial Sharpes: count, sum, sum of squares. */
export interface TrialStats {
  n: number;
  sum: number;
  sumSq: number;
}

export const emptyStats = (): TrialStats => ({ n: 0, sum: 0, sumSq: 0 });

export function statsOf(xs: number[]): TrialStats {
  let sum = 0;
  let sumSq = 0;
  for (const x of xs) {
    sum += x;
    sumSq += x * x;
  }
  return { n: xs.length, sum, sumSq };
}

export function mergeStats(...ss: (TrialStats | undefined | null)[]): TrialStats {
  const out = emptyStats();
  for (const s of ss) {
    if (!s) continue;
    out.n += s.n;
    out.sum += s.sum;
    out.sumSq += s.sumSq;
  }
  return out;
}

/** Sample variance of the pooled trial Sharpes (null with fewer than 2 trials). */
export function statsVariance(s: TrialStats): number | null {
  if (s.n < 2) return null;
  const mean = s.sum / s.n;
  return Math.max(0, (s.sumSq - s.n * mean * mean) / (s.n - 1));
}

/** Dataset identity: the same symbols on the same timeframe. Order of symbols does not matter. */
export function datasetKey(symbols: string[], tf: string): string {
  return `${[...new Set(symbols.map((s) => s.toUpperCase()))].sort().join(',')}@${tf}`;
}

export interface LedgerRow {
  key: string;
  strategy: string;
  kind: string;
  from: number;
  to: number;
  n: number;
  sum: number;
  sumSq: number;
  time: number;
}

/**
 * Fraction of [from, to] covered by [a, b]. A past run counts as "the same data" when it covered at least half
 * of the current range: shifting the start date by a week must not reset the trial count.
 */
export function overlap(from: number, to: number, a: number, b: number): number {
  const len = Math.max(1, to - from);
  return Math.max(0, Math.min(to, b) - Math.max(from, a)) / len;
}

export const SAME_DATA_OVERLAP = 0.5;
export const LOADED_TRIALS_NOTE = 'Loaded-strategies-only sensitivity excludes inherited searches whose strategy is not loaded. Headline DSR and the verdict use the full desk ledger.';

/** Pooled statistics of every earlier run on this dataset key whose range overlaps the current one enough. */
export function priorFromLedger(rows: LedgerRow[], key: string, from: number, to: number): { stats: TrialStats; runs: number; strategies: string[] } {
  const hits = rows.filter((r) => r.key === key && overlap(from, to, r.from, r.to) >= SAME_DATA_OVERLAP);
  return { stats: mergeStats(...hits), runs: hits.length, strategies: [...new Set(hits.map((r) => r.strategy))] };
}
