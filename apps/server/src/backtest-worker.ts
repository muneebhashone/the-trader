/**
 * Runs one backtest / optimisation / walk-forward off the main thread, so a 2 000-set grid search
 * never stalls live quotes, the paper broker or the websocket.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { findStrategy, lookaheadAudit, optimize, runBacktest, walkForward, backtestVerdict } from '@trader/backtest';
import type { BacktestJob } from './backtest.ts';

const job = workerData as BacktestJob;

async function main() {
  const strategy = await findStrategy(job.strategy, job.strategyDir);
  const base = { symbol: job.symbol, tf: job.tf, params: job.params, config: { ...job.config, magnifier: job.magnifier } };
  if (job.mode === 'backtest') {
    const r = runBacktest(job.candles, strategy, base);
    const audit = job.audit ? lookaheadAudit(job.candles, strategy, base) : undefined;
    return { kind: 'backtest', result: { ...r, signals: undefined }, verdict: backtestVerdict(r), audit };
  }
  const progress = (d: number, t: number) => parentPort?.postMessage({ progress: { done: d, total: t } });
  const opt = { ...base, space: job.space, objective: job.objective, minTrades: job.minTrades, maxDrawdown: job.maxDrawdown, maxTrials: job.maxTrials, onProgress: progress };
  if (job.mode === 'optimize') {
    const o = optimize(job.candles, strategy, opt);
    return { kind: 'optimize', result: { ...o, trials: o.trials.slice(0, 200), bestResult: o.bestResult ? { ...o.bestResult, signals: undefined } : null } };
  }
  const w = walkForward(job.candles, strategy, { ...opt, folds: job.folds, oosFraction: job.oosFraction, anchored: job.anchored });
  return { kind: 'walkforward', result: w };
}

main().then(
  (r) => parentPort?.postMessage({ done: r }),
  (e) => parentPort?.postMessage({ error: (e as Error).message }),
);
