/**
 * Multiple-testing ledger, persisted. Every optimisation and walk-forward is recorded against its dataset
 * (symbols + timeframe); the next run on overlapping data deflates its winner against every trial ever run
 * there — across strategies, because trying a second strategy on the same chart is still searching.
 */
import { type Params, type TrialStats, datasetKey, overlap, priorFromLedger, SAME_DATA_OVERLAP } from '@trader/backtest';
import * as repo from './repo.ts';
import { allStrategies, allPortfolioStrategies } from '@trader/backtest';
import { STRATEGY_DIRS } from './paths.ts';
import { loadRun } from './manifest.ts';

export function priorTrials(symbols: string[], tf: string, from: number, to: number, strategy?: string): { hypothesisStats: TrialStats; stats: TrialStats; runs: number; strategies: string[]; key: string; rows: repo.TrialContributor[] } {
  const key = datasetKey(symbols, tf);
  try {
    const rows = repo.trialsFor(key).filter(r => overlap(from, to, r.from, r.to) >= SAME_DATA_OVERLAP);
    return { ...priorFromLedger(rows, key, from, to), hypothesisStats: priorFromLedger(strategy ? rows.filter(r => r.strategy === strategy) : [], key, from, to).stats, key, rows };
  } catch {
    // no DB (e.g. a read-only checkout): deflate against this run only, never fail the run
    return { hypothesisStats: { n: 0, sum: 0, sumSq: 0 }, stats: { n: 0, sum: 0, sumSq: 0 }, runs: 0, strategies: [], key, rows: [] };
  }
}

export function recordTrials(symbols: string[], tf: string, strategy: string, kind: string, from: number, to: number, stats: TrialStats | undefined, identity?: { fingerprint: string; runId: string }, configurations?: Params[]) {
  if (!stats || stats.n <= 0) return;
  try {
    const row = { key: datasetKey(symbols, tf), strategy, kind, from, to, n: stats.n, sum: stats.sum, sumSq: stats.sumSq, time: Date.now() / 1000 };
    if (identity) return repo.addUniqueTrials(row, identity.fingerprint, identity.runId, configurations);
    repo.addTrials(row, configurations);
  } catch {
    /* ledger is best effort */
  }
}

/** The whole ledger grouped by dataset, for `trader trials` and /api/trials. */
export async function loadedStrategyNames() {
  const [single, portfolio] = await Promise.all([allStrategies(STRATEGY_DIRS), allPortfolioStrategies(STRATEGY_DIRS)]);
  return new Set([...single.strategies, ...portfolio.strategies].map(s => s.name));
}

function explainContributor(r: repo.TrialContributor, loaded: Set<string>) {
  return {
    ledgerId: r.id, runId: r.runId, strategy: r.strategy, kind: r.kind, range: [r.from, r.to], recordedAt: r.time,
    strategySource: loaded.has(r.strategy) ? 'loaded' : 'not loaded',
    trials: r.n, configurations: r.configurations ? JSON.parse(r.configurations) as Params[] : null,
  };
}

export async function trialAudit(runId: string) {
  const { job } = loadRun(runId);
  if (!Array.isArray(job.ledgerContributorIds)) return { runId, available: false, reason: 'This run did not record a ledger snapshot.' };
  const loaded = await loadedStrategyNames();
  const ids = new Set<number>(job.ledgerContributorIds);
  const excluded = new Set<number>(job.excludedLedgerContributorIds);
  const priorRuns = repo.trialsFor(undefined, true).filter(r => ids.has(r.id)).map(r => ({
    ...explainContributor(r, loaded), excludedFromSensitivity: job.priorLoadedTrials ? excluded.has(r.id) : undefined,
  }));
  const complete = priorRuns.length === ids.size;
  return { runId, available: true, complete, inheritedTrials: job.priorTrials?.n ?? 0, priorRuns,
    note: 'These are the inherited searches used for deflation in this run. Strategy load status is current. Null configurations or run ID indicate legacy records without that metadata.' };
}

export async function trialsSummary(explain = false) {
  const loaded = await loadedStrategyNames();
  const rows = repo.trialsFor(undefined, explain);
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
    .map((g) => ({ ...g, deskN: g.trials, hypotheses: [...g.strategies].map(([strategy, trials]) => ({ strategy, dataset: g.key, trials })), strategies: Object.fromEntries(g.strategies), strategySources: Object.fromEntries([...g.strategies.keys()].map(name => [name, loaded.has(name) ? 'loaded' : 'not loaded'])),
      ...(explain ? { priorRuns: rows.filter(r => r.key === g.key).map(r => explainContributor(r, loaded)) } : {}) }));
}
