/**
 * Runs one backtest / optimisation / walk-forward off the main thread, so a 2 000-set grid search
 * never stalls live quotes, the paper broker or the websocket.
 */
import { parentPort, workerData } from 'node:worker_threads';
import {
  backtestVerdict,
  cpcv,
  cpcvPortfolio,
  findPortfolioStrategy,
  findStrategy,
  lookaheadAudit,
  mergeStats,
  optimize,
  optimizePortfolio,
  portfolioLookaheadAudit,
  runBacktest,
  runPortfolioBacktest,
  runPortfolioBacktestWithSurvivorship,
  walkForward,
  walkForwardPortfolio,
} from '@trader/backtest';
import { financingFrom } from '@trader/data';
import type { BacktestJob, FinancingPayload } from './backtest.ts';

const fin = (f?: FinancingPayload) => (f ? financingFrom(f.data, f.source, f.note) : undefined);

const job = workerData as BacktestJob;

function addWalkForwardHeadline(result: ReturnType<typeof cpcv>, w: ReturnType<typeof walkForward> | null) {
  if (w?.anyValid) {
    result.headline.walkForwardOosSharpe = w.oosSharpe;
    result.headline.walkForwardEfficiency = w.efficiency;
    result.headline.reasons.push(`Walk-forward OOS Sharpe ${w.oosSharpe.toFixed(2)}; efficiency ${w.efficiency === null ? 'unavailable' : w.efficiency.toFixed(2)}.`);
  } else result.headline.reasons.push(w ? 'Walk-forward OOS Sharpe unavailable: no training fold passed the activity/drawdown filters.' : 'Walk-forward OOS Sharpe unavailable in this request; run research_walkforward separately.');
}


function walkForwardComparison(w: ReturnType<typeof walkForward>, defaultMaxTrials: number) {
  const s = w.setup;
  const differences: string[] = [];
  if (s.folds !== 5) differences.push(`folds ${s.folds} vs 5`);
  if (s.anchored) differences.push('anchored vs rolling');
  if (s.oosFraction !== 0.25) differences.push(`OOS fraction ${s.oosFraction} vs 0.25`);
  if (s.maxTrials !== defaultMaxTrials) differences.push(`maxTrials ${s.maxTrials} vs ${defaultMaxTrials}`);
  if (s.objective !== 'sharpe') differences.push(`objective ${s.objective} vs sharpe`);
  if (job.minTrades !== undefined) differences.push(`minTrades ${job.minTrades} vs duration-scaled default`);
  if (job.maxDrawdown !== undefined) differences.push(`maxDrawdown ${job.maxDrawdown} vs no maximum`);
  return { differs: differences.length > 0, differences, basis: 'Compared with a default server walk-forward on the same data and parameter grid; default activity and drawdown filters.' };
}

async function portfolio() {
  const strategy = await findPortfolioStrategy(job.strategyPath ?? job.strategy, job.strategyDir);
  const progress = (d: number, t: number) => parentPort?.postMessage({ progress: { done: d, total: t } });
  const financing = Object.fromEntries(Object.entries(job.financingBySymbol ?? {}).map(([s, f]) => [s, fin(f)!]));
  const mem = job.membership ? new Map(job.membership.intervals) : undefined;
  const membership = mem
    ? {
        source: job.membership!.source,
        isMember: (s: string, t: number) => (mem.get(s.toUpperCase()) ?? []).some(([a, b]) => t >= a && t < (b ?? Infinity)),
      }
    : undefined;
  const base = { tf: job.tf, params: job.params, config: job.config, instruments: job.instruments, fx: job.fx, financing, membership, dividends: job.dividendsBySymbol };
  const data = job.universe!;
  if (job.mode === 'portfolio') {
    const r = membership ? runPortfolioBacktestWithSurvivorship(data, strategy, { ...base, onProgress: progress }) : runPortfolioBacktest(data, strategy, { ...base, onProgress: progress });
    const audit = job.audit ? portfolioLookaheadAudit(data, strategy, base) : undefined;
    return { kind: 'portfolio', result: r, audit, financingSources: Object.fromEntries(Object.entries(job.financingBySymbol ?? {}).map(([s, f]) => [s, f.source])) };
  }
  const opt = { ...base, space: job.space, objective: job.objective, minTrades: job.minTrades, maxDrawdown: job.maxDrawdown, maxTrials: job.maxTrials, priorTrials: job.priorTrials, onProgress: progress };
  if (job.mode === 'cpcv') {
    const bars = Math.max(...Object.values(data).map(c => c.length));
    const cheap = bars * Math.min(job.walkForwardMaxTrials ?? job.maxTrials ?? 200, Object.values(job.space ?? {}).reduce((n, x) => n * x.length, 1)) * Object.keys(data).length <= 300000;
    let w: ReturnType<typeof walkForwardPortfolio> | null = null;
    let walkError: string | undefined;
    if (cheap && !job.skipEmbeddedWalkForward) try { w = walkForwardPortfolio(data, strategy, { ...opt, maxTrials: job.walkForwardMaxTrials ?? job.maxTrials, folds: job.folds, oosFraction: job.oosFraction, anchored: job.anchored, onProgress: undefined }); } catch (e) { walkError = (e as Error).message; }
    const result = cpcvPortfolio(data, strategy, { ...opt, currentRunPriorTrials: w?.trialStats, priorTrials: w?.trialStats ? mergeStats(job.priorTrials ?? { n: 0, sum: 0, sumSq: 0 }, w.trialStats) : job.priorTrials, groups: job.groups, testGroups: job.testGroups, purge: job.purge, embargo: job.embargo });
    result.walkForward = w ? { oosSharpe: w.oosSharpe, efficiency: w.efficiency, oosTrades: w.oosTrades, anyValid: w.anyValid, setup: w.setup, comparisonToDefault: walkForwardComparison(w, 300) } : null;
    if (!result.best) result.cumulativeTrials = job.priorTrials?.n ?? 0;
    if (result.best && w?.trialStats) result.trialStats = mergeStats(result.trialStats, w.trialStats);
    addWalkForwardHeadline(result, w);
    if (result.walkForward) result.headline.reasons.push(result.walkForward.comparisonToDefault.differs ? `Embedded walk-forward differs from default: ${result.walkForward.comparisonToDefault.differences.join('; ')}.` : 'Embedded walk-forward uses the default fold setup for this grid and filters.');
    if (!w) result.warnings.push(`Default walk-forward unavailable: ${walkError ?? 'estimated work exceeds the cheap-run limit'}; run research_walkforward separately.`);
    return { kind: 'cpcv', result };
  }
  if (job.mode === 'portfolio-optimize') {
    const o = optimizePortfolio(data, strategy, opt);
    return { kind: 'portfolio-optimize', result: { ...o, trials: o.trials.slice(0, 200) } };
  }
  return { kind: 'portfolio-walkforward', result: walkForwardPortfolio(data, strategy, { ...opt, folds: job.folds, oosFraction: job.oosFraction, anchored: job.anchored }) };
}

async function main() {
  if (job.mode.startsWith('portfolio') || (job.mode === 'cpcv' && job.universe)) return portfolio();
  const strategy = await findStrategy(job.strategyPath ?? job.strategy, job.strategyDir);
  const base = { symbol: job.symbol, tf: job.tf, params: job.params, inst: job.inst, fx: job.fx, assets: job.assets, financing: fin(job.financing), dividends: job.dividends, config: { ...job.config, magnifier: job.magnifier } };
  if (job.mode === 'backtest') {
    const r = runBacktest(job.candles, strategy, base);
    r.warnings.push(...(job.dataWarnings ?? []));
    const audit = job.audit ? lookaheadAudit(job.candles, strategy, base) : undefined;
    return { kind: 'backtest', result: { ...r, signals: undefined }, verdict: backtestVerdict(r), audit };
  }
  const progress = (d: number, t: number) => parentPort?.postMessage({ progress: { done: d, total: t } });
  const opt = { ...base, space: job.space, objective: job.objective, minTrades: job.minTrades, maxDrawdown: job.maxDrawdown, maxTrials: job.maxTrials, priorTrials: job.priorTrials, onProgress: progress };
  if (job.mode === 'optimize') {
    const o = optimize(job.candles, strategy, opt);
    return { kind: 'optimize', result: { ...o, trials: o.trials.slice(0, 200), bestResult: o.bestResult ? { ...o.bestResult, signals: undefined } : null } };
  }
  if (job.mode === 'cpcv') {
    const cheap = job.candles.length * Math.min(job.walkForwardMaxTrials ?? job.maxTrials ?? 200, Object.values(job.space ?? {}).reduce((n, x) => n * x.length, 1)) <= 300000;
    let w: ReturnType<typeof walkForward> | null = null;
    let walkError: string | undefined;
    if (cheap && !job.skipEmbeddedWalkForward) try { w = walkForward(job.candles, strategy, { ...opt, maxTrials: job.walkForwardMaxTrials ?? job.maxTrials, folds: job.folds, oosFraction: job.oosFraction, anchored: job.anchored, onProgress: undefined }); } catch (e) { walkError = (e as Error).message; }
    const r = cpcv(job.candles, strategy, { ...opt, currentRunPriorTrials: w?.trialStats, priorTrials: w?.trialStats ? mergeStats(job.priorTrials ?? { n: 0, sum: 0, sumSq: 0 }, w.trialStats) : job.priorTrials, groups: job.groups, testGroups: job.testGroups, purge: job.purge, embargo: job.embargo });
    r.walkForward = w ? { oosSharpe: w.oosSharpe, efficiency: w.efficiency, oosTrades: w.oosTrades, anyValid: w.anyValid, setup: w.setup, comparisonToDefault: walkForwardComparison(w, 1000) } : null;
    if (!r.best) r.cumulativeTrials = job.priorTrials?.n ?? 0;
    if (r.best && w?.trialStats) r.trialStats = mergeStats(r.trialStats, w.trialStats);
    addWalkForwardHeadline(r, w);
    if (r.walkForward) r.headline.reasons.push(r.walkForward.comparisonToDefault.differs ? `Embedded walk-forward differs from default: ${r.walkForward.comparisonToDefault.differences.join('; ')}.` : 'Embedded walk-forward uses the default fold setup for this grid and filters.');
    if (!w) r.warnings.push(`Default walk-forward unavailable: ${walkError ?? 'estimated work exceeds the cheap-run limit'}; run research_walkforward separately.`);
    return { kind: 'cpcv', result: r };
  }
  const w = walkForward(job.candles, strategy, { ...opt, folds: job.folds, oosFraction: job.oosFraction, anchored: job.anchored });
  return { kind: 'walkforward', result: w };
}

main().then(
  (r) => parentPort?.postMessage({ done: r }),
  (e) => parentPort?.postMessage({ error: (e as Error).message }),
);
