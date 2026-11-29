/**
 * Multiple-testing ledger, persisted. Every optimisation and walk-forward is recorded against its dataset
 * (symbols + timeframe); the next run on overlapping data deflates its winner against every trial ever run
 * there — across strategies, because trying a second strategy on the same chart is still searching.
 */
import { type TrialStats, datasetKey, priorFromLedger } from '@trader/backtest';
import * as repo from './repo.ts';
import { allStrategies, allPortfolioStrategies } from '@trader/backtest';
import { STRATEGY_DIRS } from './paths.ts';

export function priorTrials(symbols: string[], tf: string, from: number, to: number, strategy?: string): { hypothesisStats: TrialStats; stats: TrialStats; runs: number; strategies: string[]; key: string } {
  const key = datasetKey(symbols, tf);
  try {
    const rows = repo.trialsFor(key);
    return { ...priorFromLedger(rows, key, from, to), hypothesisStats: priorFromLedger(strategy ? rows.filter(r => r.strategy === strategy) : [], key, from, to).stats, key };
  } catch {
    // no DB (e.g. a read-only checkout): deflate against this run only, never fail the run
    return { hypothesisStats: { n: 0, sum: 0, sumSq: 0 }, stats: { n: 0, sum: 0, sumSq: 0 }, runs: 0, strategies: [], key };
  }
}

export function recordTrials(symbols: string[], tf: string, strategy: string, kind: string, from: number, to: number, stats: TrialStats | undefined, identity?: { fingerprint: string; runId: string }) {
  if (!stats || stats.n <= 0) return;
  try {
    const row = { key: datasetKey(symbols, tf), strategy, kind, from, to, n: stats.n, sum: stats.sum, sumSq: stats.sumSq, time: Date.now() / 1000 };
    if (identity) return repo.addUniqueTrials(row, identity.fingerprint, identity.runId);
    repo.addTrials(row);
  } catch {
    /* ledger is best effort */
  }
}

/** The whole ledger grouped by dataset, for `trader trials` and /api/trials. */
export async function trialsSummary() {
  const [single, portfolio] = await Promise.all([allStrategies(STRATEGY_DIRS), allPortfolioStrategies(STRATEGY_DIRS)]);
  const loaded = new Set([...single.strategies, ...portfolio.strategies].map(s => s.name));
  const rows = repo.trialsFor();
  const by = new Map<string, { key: string; runs: number; trials: number; strategies: Map<string, number>; from: number; to: number; last: number }>();
  for (const r of rows) {
    const g = by.get(r.key) ?? { key: r.key, runs: 0, trials: 0, strategies: new Map(), from: r.from, to: r.to, last: r.time };
    g.runs++;
    g.trials += r.n;
    g.strategies.set(r.strategy, (g.strategies.get(r.strategy) ?? 0) + r.n);
    g.from = Math.min(g.from, r.from);
    g.to = Math.max(g.to, r.to);
    g.last = Math.max(g.last, r.time);
    by.set(r.key, g);
  }
  return [...by.values()]
    .sort((a, b) => b.last - a.last)
    .map((g) => ({ ...g, deskN: g.trials, hypotheses: [...g.strategies].map(([strategy, trials]) => ({ strategy, dataset: g.key, trials })), strategies: Object.fromEntries(g.strategies), strategySources: Object.fromEntries([...g.strategies.keys()].map(name => [name, loaded.has(name) ? 'loaded' : 'not loaded'])) }));
}
