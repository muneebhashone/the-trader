/**
 * Runs one backtest / optimisation / walk-forward off the main thread, so a 2 000-set grid search
 * never stalls live quotes, the paper broker or the websocket.
 */
import { applyResearchCoverage } from './research-coverage.ts';
import { parentPort, workerData } from 'node:worker_threads';
import {
  backtestVerdict,
  cpcv,
  cpcvPortfolio,
  findPortfolioStrategy,
  findStrategy,
  foldSharpeBootstrap,
  mergeStats,
  statsOf,
  statsVariance,
  lookaheadAudit,
  optimize,
  optimizePortfolio,
  portfolioLookaheadAudit,
  runBacktest,
  runPortfolioBacktest,
  runPortfolioBacktestWithSurvivorship,
  walkForward,
  walkForwardPortfolio,
} from '@trader/backtest';
import { deflatedSharpe, moments } from '@trader/shared';
import { financingFrom } from '@trader/data';
import type { BacktestJob, FinancingPayload } from './backtest.ts';

const fin = (f?: FinancingPayload) => (f ? financingFrom(f.data, f.source, f.note) : undefined);

const job = workerData as BacktestJob;

function registration(run: { equity: { equity: number }[] }, cpcvResult?: ReturnType<typeof cpcv>) {
  const declaration = job.preRegistered;
  if (!declaration) return {};
  const returns = run.equity.slice(1).map((point, i) => run.equity[i].equity > 0 ? point.equity / run.equity[i].equity - 1 : 0);
  const observed = moments(returns);
  const trialStats = returns.length ? statsOf([observed.std > 0 ? observed.mean / observed.std : 0]) : statsOf([]);
  const pooled = mergeStats(job.priorTrials, trialStats);
  const effectiveTrials = cpcvResult?.ledgerEffectiveTrials ?? pooled.n;
  const dsr = observed.std > 0 ? cpcvResult?.deflatedSharpe ?? deflatedSharpe(returns, effectiveTrials, statsVariance(pooled) ?? 0) : null;
  const declaredOnly = { value: observed.std > 0 ? deflatedSharpe(returns, 1, 0) : null, rawTrials: 1, effectiveTrials: 1 };
  const deskLedger = { value: dsr, rawTrials: pooled.n, effectiveTrials };
  const priorRuns = job.registrationPrior ?? [];
  const note = 'The declaration and its timestamp are user-supplied. Declared-only DSR uses one hypothesis; prior activity on the same strategy and symbols is shown below. The full desk ledger governs headline DSR. Without a CPCV correlation estimate, it uses the raw number of qualifying ledger trials.';
  const preRegistered = { ...declaration, declaredOnly, deskLedger,
    priorTrials: priorRuns.reduce((n, r) => n + r.trials, 0),
    priorTrialsBeforeDeclaration: priorRuns.reduce((n, r) => n + (r.ranAt < declaration.declaredAt ? r.trials : 0), 0),
    firstPriorRunAt: priorRuns[0]?.ranAt ?? null, lastPriorRunAt: priorRuns.at(-1)?.ranAt ?? null,
    priorRuns, note, ...(observed.std === 0 ? { reason: 'Variable per-bar returns are needed to estimate DSR.' } : {}) };
  return { preRegistered, deflatedSharpe: dsr, cumulativeTrials: pooled.n, ledgerEffectiveTrials: effectiveTrials,
    trialStats, trialConfigurations: trialStats.n ? [declaration.config] : [],
    ...(cpcvResult ? { headline: { ...cpcvResult.headline, dsr, deflation: { ...cpcvResult.headline.deflation, deskLedger, declaredOnly } } }
      : { headline: { dsr, deflation: { deskLedger, declaredOnly, note } } }) };
}

function addWalkForwardHeadline(result: ReturnType<typeof cpcv>, w: ReturnType<typeof walkForward> | null, walkError?: string) {
  if (result.pathSharpes.length < 6) {
    const unavailable = foldSharpeBootstrap([], 0);
    result.walkForwardBootstrap = w?.oosBootstrap ?? { label: unavailable.label, folds: 0, sharpeCI: null, reason: walkError ?? 'Walk-forward OOS folds were unavailable in this request.' };
  }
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
    return { kind: 'portfolio', result: { ...r, ...registration(r) }, verdict: backtestVerdict(r), audit, financingSources: Object.fromEntries(Object.entries(job.financingBySymbol ?? {}).map(([s, f]) => [s, f.source])) };
  }
  const baseline = job.mode === 'portfolio-optimize' || job.mode === 'cpcv' ? runPortfolioBacktest(data, strategy, { ...base, params: job.params, config: { ...base.config, fast: true } }) : undefined;
  const turnoverPrecheck = baseline ? turnoverCheck(baseline.activity, [...new Set(Object.values(data).flatMap(cs => cs.map(c => c.time)).filter(t => t >= (job.config.tradeFrom ?? 0)))].sort((a, b) => a - b).map(time => ({ time })), 'orders', baseline.params) : undefined;
  const opt = { ...base, space: job.space, objective: job.objective, minTrades: job.minTrades, maxDrawdown: job.maxDrawdown, maxTrials: job.maxTrials, priorTrials: job.priorTrials, priorLoadedTrials: job.priorLoadedTrials, onProgress: progress };
  if (job.mode === 'cpcv') {
    const bars = Math.max(...Object.values(data).map(c => c.length));
    const cheap = bars * Math.min(job.walkForwardMaxTrials ?? job.maxTrials ?? 200, Object.values(job.space ?? {}).reduce((n, x) => n * x.length, 1)) * Object.keys(data).length <= 300000;
    let w: ReturnType<typeof walkForwardPortfolio> | null = null;
    let walkError: string | undefined;
    const result = cpcvPortfolio(data, strategy, { ...opt, lowTurnover: turnoverPrecheck?.flagged, groups: job.groups, testGroups: job.testGroups, purge: job.purge, embargo: job.embargo });
    if ((cheap || result.pathSharpes.length < 6) && !job.skipEmbeddedWalkForward) try { w = walkForwardPortfolio(data, strategy, { ...opt, bootstrapOos: result.pathSharpes.length < 6, maxTrials: job.walkForwardMaxTrials ?? job.maxTrials, folds: job.folds, oosFraction: job.oosFraction, anchored: job.anchored, onProgress: undefined }); } catch (e) { walkError = (e as Error).message; }
    result.walkForward = w ? { oosSharpe: w.oosSharpe, efficiency: w.efficiency, oosTrades: w.oosTrades, anyValid: w.anyValid, setup: w.setup, comparisonToDefault: walkForwardComparison(w, 300) } : null;
    if (!result.best) result.cumulativeTrials = job.priorTrials?.n ?? 0;
    addWalkForwardHeadline(result, w, walkError);
    if (result.walkForward) result.headline.reasons.push(result.walkForward.comparisonToDefault.differs ? `Embedded walk-forward differs from default: ${result.walkForward.comparisonToDefault.differences.join('; ')}.` : 'Embedded walk-forward uses the default fold setup for this grid and filters.');
    if (!w) result.warnings.push(`Default walk-forward unavailable: ${walkError ?? (job.skipEmbeddedWalkForward ? 'omitted for the full-history comparison' : 'estimated work exceeds the cheap-run limit')}; run research_walkforward separately.`);
    if (turnoverPrecheck?.warning) { if (result.headline.verdict !== 'no-edge') result.headline.verdict = 'inconclusive'; result.headline.reasons.unshift(turnoverPrecheck.warning); result.warnings.unshift(turnoverPrecheck.warning); }
    return { kind: 'cpcv', result: { ...result, ...(baseline ? registration(baseline, result) : {}), turnoverPrecheck } };
  }
  if (job.mode === 'portfolio-optimize') {
    const o = optimizePortfolio(data, strategy, opt);
    return { kind: 'portfolio-optimize', result: { ...o, turnoverPrecheck, trials: o.trials.slice(0, 200) } };
  }
  return { kind: 'portfolio-walkforward', result: walkForwardPortfolio(data, strategy, { ...opt, folds: job.folds, oosFraction: job.oosFraction, anchored: job.anchored }) };
}

function turnoverCheck(trades: number, candles: { time: number }[], activity: 'trades' | 'orders', params: BacktestJob['params']) {
  const years = Math.max(0, (candles.at(-1)!.time - candles[0].time) / (365.25 * 86400));
  const low = trades < 30;
  const warning = low && !job.force ? `Untestable at this turnover: requested configuration made ${trades} ${activity} in ${years.toFixed(2)} years; DSR/CPCV cannot decide; lower timeframe or longer history.` : null;
  const result = { trades, activity, years, measured: 'requested configuration', params, minimumTrades: 30, flagged: !!warning, forced: !!job.force, warning };
  if (warning) parentPort?.postMessage({ progress: { stage: 'turnover-precheck', done: 0, total: 1, message: warning } });
  return result;
}

async function main() {
  if (job.mode.startsWith('portfolio') || (job.mode === 'cpcv' && job.universe)) return portfolio();
  const strategy = await findStrategy(job.strategyPath ?? job.strategy, job.strategyDir);
  const base = { symbol: job.symbol, tf: job.tf, params: job.params, inst: job.inst, fx: job.fx, assets: job.assets, financing: fin(job.financing), dividends: job.dividends, config: { ...job.config, magnifier: job.magnifier } };
  if (job.mode === 'backtest') {
    const r = runBacktest(job.candles, strategy, base);
    r.warnings.push(...(job.dataWarnings ?? []));
    const audit = job.audit ? lookaheadAudit(job.candles, strategy, base) : undefined;
    return { kind: 'backtest', result: { ...r, ...registration(r), signals: undefined }, verdict: backtestVerdict(r), audit };
  }
  const baseline = job.mode === 'optimize' || job.mode === 'cpcv' ? runBacktest(job.candles, strategy, { ...base, params: job.params, config: { ...base.config, fast: true } }) : undefined;
  const turnoverPrecheck = baseline ? turnoverCheck(baseline.metrics.trades, job.candles.slice(job.config.tradeFrom ?? 0), 'trades', baseline.params) : undefined;
  const progress = (d: number, t: number) => parentPort?.postMessage({ progress: { done: d, total: t } });
  const opt = { ...base, space: job.space, objective: job.objective, minTrades: job.minTrades, maxDrawdown: job.maxDrawdown, maxTrials: job.maxTrials, priorTrials: job.priorTrials, priorLoadedTrials: job.priorLoadedTrials, onProgress: progress };
  if (job.mode === 'optimize') {
    const o = optimize(job.candles, strategy, opt);
    return { kind: 'optimize', result: { ...o, turnoverPrecheck, trials: o.trials.slice(0, 200), bestResult: o.bestResult ? { ...o.bestResult, signals: undefined } : null } };
  }
  if (job.mode === 'cpcv') {
    const cheap = job.candles.length * Math.min(job.walkForwardMaxTrials ?? job.maxTrials ?? 200, Object.values(job.space ?? {}).reduce((n, x) => n * x.length, 1)) <= 300000;
    let w: ReturnType<typeof walkForward> | null = null;
    let walkError: string | undefined;
    const r = cpcv(job.candles, strategy, { ...opt, lowTurnover: turnoverPrecheck?.flagged, groups: job.groups, testGroups: job.testGroups, purge: job.purge, embargo: job.embargo });
    if ((cheap || r.pathSharpes.length < 6) && !job.skipEmbeddedWalkForward) try { w = walkForward(job.candles, strategy, { ...opt, bootstrapOos: r.pathSharpes.length < 6, maxTrials: job.walkForwardMaxTrials ?? job.maxTrials, folds: job.folds, oosFraction: job.oosFraction, anchored: job.anchored, onProgress: undefined }); } catch (e) { walkError = (e as Error).message; }
    r.walkForward = w ? { oosSharpe: w.oosSharpe, efficiency: w.efficiency, oosTrades: w.oosTrades, anyValid: w.anyValid, setup: w.setup, comparisonToDefault: walkForwardComparison(w, 1000) } : null;
    if (!r.best) r.cumulativeTrials = job.priorTrials?.n ?? 0;
    addWalkForwardHeadline(r, w, walkError);
    if (r.walkForward) r.headline.reasons.push(r.walkForward.comparisonToDefault.differs ? `Embedded walk-forward differs from default: ${r.walkForward.comparisonToDefault.differences.join('; ')}.` : 'Embedded walk-forward uses the default fold setup for this grid and filters.');
    if (!w) r.warnings.push(`Default walk-forward unavailable: ${walkError ?? (job.skipEmbeddedWalkForward ? 'omitted for the full-history comparison' : 'estimated work exceeds the cheap-run limit')}; run research_walkforward separately.`);
    if (turnoverPrecheck?.warning) { if (r.headline.verdict !== 'no-edge') r.headline.verdict = 'inconclusive'; r.headline.reasons.unshift(turnoverPrecheck.warning); r.warnings.unshift(turnoverPrecheck.warning); }
    return { kind: 'cpcv', result: { ...r, ...(baseline ? registration(baseline, r) : {}), turnoverPrecheck } };
  }
  const w = walkForward(job.candles, strategy, { ...opt, folds: job.folds, oosFraction: job.oosFraction, anchored: job.anchored });
  return { kind: 'walkforward', result: w };
}

main().then(
  (r) => {
    const fundingInputs = job.universe
      ? Object.entries(job.universe).map(([symbol, candles]) => ({ symbol, candles: candles.filter(c => c.time >= (job.config.tradeFrom ?? 0)), instrument: job.instruments?.[symbol], funding: job.financingBySymbol?.[symbol]?.data }))
      : [{ symbol: job.symbol, candles: job.candles.slice(job.config.tradeFrom ?? 0), instrument: job.inst, funding: job.financing?.data }];
    const coverage: Record<string, unknown> = {};
    for (const input of fundingInputs) {
      const funding = input.funding;
      if (!input.instrument?.perp || job.config.financing === false || funding?.kind !== 'funding' || !funding.points.length) continue;
      const first = funding.points[0];
      const affectedBars = input.candles.filter(c => c.time < first.time).length;
      if (!affectedBars) continue;
      const share = affectedBars / input.candles.length;
      const warning = `${input.symbol}: funding before ${new Date(first.time * 1000).toISOString().slice(0, 10)} assumed = first observed rate or zero, whichever costs the position more; ${affectedBars}/${input.candles.length} bars (${(share * 100).toFixed(1)}%) affected. The long benchmark uses the same conservative rule.`;
      coverage[input.symbol] = { firstObserved: first.time, firstObservedRate: first.rate, affectedBars, totalBars: input.candles.length, share, assumption: warning };
      const warnings = (r.result as any).warnings ?? ((r.result as any).warnings = []);
      warnings.push(warning);
    }
    if (Object.keys(coverage).length) (r.result as any).fundingCoverage = job.universe ? coverage : coverage[job.symbol];
    applyResearchCoverage(r, job.historyCoverage);
    parentPort?.postMessage({ done: r });
  },
  (e) => parentPort?.postMessage({ error: (e as Error).message }),
);
