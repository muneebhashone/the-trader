/**
 * Parameter search that tells you how much of the result is luck.
 *
 * Naive optimisers (including the "optimize a TradingView strategy in seconds" tools) rank thousands of
 * parameter sets by net profit and hand you the top one — which is, almost by construction, the most
 * overfit. This one reports, next to the winner:
 *   - the Deflated Sharpe Ratio: the chance the winner's Sharpe beats the best of N worthless tries
 *   - plateau robustness: how the neighbouring parameter sets did (a lone spike is a curve-fit)
 *   - walk-forward: optimise on one window, trade the next unseen one, stitch only unseen results
 */
import { LOADED_TRIALS_NOTE, type TrialStats, emptyStats, mergeStats, statsOf, statsVariance } from './trials.ts';
import { type Candle, deflatedSharpe, expectedMaxSharpe, moments, quantile, seededRng } from '@trader/shared';
import { barReturn } from './cost-sensitivity.ts';
import { defaultParams, runBacktest, type RunOptions, warmupBars } from './engine.ts';
import { type PortfolioOptions, type PortfolioResult, type PortfolioStrategy, runPortfolioBacktest } from './portfolio.ts';
import type { BacktestMetrics, BacktestResult, EquityPoint, ParamSpec, Params, Strategy } from './types.ts';

/** anything with metrics and an equity curve: a single-symbol or a portfolio result */
interface Scored {
  metrics: BacktestMetrics;
  equity: EquityPoint[];
  /**
   * How much the strategy actually did, for the min-trades filter and the walk-forward sample check.
   * Defaults to closed trades. A rebalancing portfolio holds its names throughout and rarely closes
   * one, so it counts rebalance orders instead.
   */
  activity?: number;
}

export type Objective = 'sharpe' | 'sortino' | 'return' | 'calmar' | 'expectancy' | 'profit_factor';

export const OBJECTIVES: Objective[] = ['sharpe', 'sortino', 'return', 'calmar', 'expectancy', 'profit_factor'];

export function score(m: Pick<BacktestMetrics, 'sharpe' | 'sortino' | 'totalReturn' | 'calmar' | 'expectancyR' | 'expectancyUsd' | 'profitFactor'>, objective: Objective): number {
  switch (objective) {
    case 'sharpe':
      return m.sharpe;
    case 'sortino':
      return m.sortino;
    case 'return':
      return m.totalReturn;
    case 'calmar':
      return m.calmar ?? (m.totalReturn > 0 ? Infinity : 0);
    case 'expectancy':
      return m.expectancyR ?? m.expectancyUsd;
    case 'profit_factor':
      return m.profitFactor ?? 0;
  }
}

export interface SearchSpace {
  [param: string]: (number | string | boolean)[];
}

/** Grid from each parameter's min/max/step (fixed parameters stay at `fixed` or their default). */
export function gridFromSpecs(s: { params: Record<string, ParamSpec> }, only?: string[], fixed: Params = {}): SearchSpace {
  const space: SearchSpace = {};
  for (const [k, spec] of Object.entries(s.params)) {
    if (k in fixed) {
      space[k] = [fixed[k]];
      continue;
    }
    if (only && !only.includes(k)) {
      space[k] = [spec.default];
      continue;
    }
    if (spec.type === 'bool') { space[k] = [false, true]; continue; }
    if (spec.type === 'enum') {
      if (!spec.options?.length) throw new Error(`enum parameter ${k} needs options`);
      space[k] = [...spec.options];
      continue;
    }
    if (spec.min === undefined || spec.max === undefined) { space[k] = [spec.default]; continue; }
    const step = spec.step ?? (Number.isInteger(spec.min) && Number.isInteger(spec.max) ? 1 : (spec.max - spec.min) / 10);
    const vals: number[] = [];
    for (let v = spec.min; v <= spec.max + step / 1e6; v += step) vals.push(Number(v.toFixed(10)));
    space[k] = vals;
  }
  return space;
}

export function spaceSize(space: SearchSpace): number {
  return Object.values(space).reduce((a, v) => a * v.length, 1);
}

export function* product(space: SearchSpace): Generator<Params> {
  const keys = Object.keys(space);
  const ix = keys.map(() => 0);
  if (keys.some((k) => space[k].length === 0)) return;
  while (true) {
    const p: Params = {};
    keys.forEach((k, j) => (p[k] = space[k][ix[j]]));
    yield p;
    let j = keys.length - 1;
    while (j >= 0 && ++ix[j] >= space[keys[j]].length) ix[j--] = 0;
    if (j < 0) return;
  }
}

export interface Trial {
  params: Params;
  score: number;
  sharpe: number;
  /** per-bar Sharpe (unannualised) for the deflation math */
  srBar: number;
  totalReturn: number;
  maxDrawdown: number;
  trades: number;
  expectancyR: number | null;
  profitFactor: number | null;
  valid: boolean;
  borderlineActivity: boolean;
}

export interface OptimizeOptions extends RunOptions {
  objective?: Objective;
  space?: SearchSpace;
  /** minimum activity; default scales with sample duration */
  minTrades?: number;
  /** cap on the number of backtests; a bigger grid is sampled at random (seeded) */
  maxTrials?: number;
  /** a constraint the user cares about, e.g. reject sets with a drawdown over 0.3 */
  maxDrawdown?: number;
  onProgress?: (done: number, total: number) => void;
  seed?: number;
  /**
   * Trials already run on this same data (from the multiple-testing ledger). The deflation counts them too:
   * the 50 sets you tried yesterday are part of the search that produced today's winner.
   */
  priorTrials?: TrialStats;
  priorLoadedTrials?: TrialStats;
}

/** One common activity rule for full samples and each walk-forward training window. */
export interface SelectionRule {
  minTrades: number;
  maxDrawdown: number | null;
  activity: 'closed trades' | 'orders';
  basis: 'user' | 'sample duration';
  sampleYears: number;
  borderlineMinimum: number;
  tolerance: number;
  explanation: string;
}
export function selectionRuleFor(times: number[], minTrades: number | undefined, maxDrawdown: number | undefined, activity: SelectionRule['activity']): SelectionRule {
  const sampleYears = times.length > 1 ? Math.max(0, (times[times.length - 1] - times[0]) / (365.25 * 86400)) : 0;
  const minimum = minTrades ?? Math.max(5, Math.ceil(3 * sampleYears));
  const borderlineMinimum = minimum > 0 ? Math.max(1, Math.ceil(minimum * 0.8 - 1e-9)) : 0;
  return { minTrades: minimum, borderlineMinimum, tolerance: 0.2, maxDrawdown: maxDrawdown ?? null, activity, basis: minTrades === undefined ? 'sample duration' : 'user', sampleYears, explanation: minTrades === undefined ? `Default: max(5, ceil(3 ${activity} per year × ${sampleYears.toFixed(2)} sample years)); requested config with at least ${borderlineMinimum} ${activity} is borderline eligible (20% tolerance); a low-turnover screening heuristic, not evidence of significance.` : `User-specified minimum of ${minimum} ${activity}; requested config with at least ${borderlineMinimum} is borderline eligible (20% tolerance).` };
}

export interface RequestedConfig {
  label: string;
  params: Params;
  eligible: boolean;
  borderlineActivity: boolean;
  reason: string | null;
  metrics: BacktestMetrics | null;
  activity: number | null;
}
export function assessRequested(params: Params, result: { metrics: BacktestMetrics; activity?: number } | null, rule: SelectionRule, error?: string): RequestedConfig {
  if (!result) return { label: 'requested config (failed)', params, eligible: false, borderlineActivity: false, reason: error ?? 'backtest failed', metrics: null, activity: null };
  const count = result.activity ?? result.metrics.trades;
  const reasons = [];
  const borderlineActivity = count < rule.minTrades && count >= rule.borderlineMinimum && count > 0;
  if (count < rule.minTrades && !borderlineActivity) reasons.push(`${count} ${rule.activity} < ${rule.minTrades} required`);
  const selectionDrawdown = result.metrics.executionSensitivity?.reference.maxDrawdown ?? result.metrics.maxDrawdown;
  if (rule.maxDrawdown !== null && selectionDrawdown > rule.maxDrawdown) reasons.push(`reference max drawdown ${(selectionDrawdown * 100).toFixed(2)}% > ${(rule.maxDrawdown * 100).toFixed(2)}% allowed`);
  const reason = reasons.join('; ') || null;
  return { label: reason ? `requested config (ineligible: ${reason})` : borderlineActivity ? `requested config (borderline activity: ${count} of ${rule.minTrades})` : 'requested config (eligible)', params, eligible: !reason, borderlineActivity, reason, metrics: result.metrics, activity: count };
}

export interface OptimizeResult<R extends Scored = BacktestResult> {
  objective: Objective;
  selectionRule: SelectionRule;
  requestedConfig: RequestedConfig;
  trials: Trial[];
  tested: number;
  gridSize: number;
  best: Trial | null;
  bestResult: R | null;
  /** P(best's true Sharpe > best-of-N luck). Under ~0.95 means the winner is not distinguishable from noise. */
  deflatedSharpe: number | null;
  inheritedOnlyDeflatedSharpe: { value: number | null; rawTrials: number; label: string } | null;
  runOnlyDeflatedSharpe: { value: number | null; rawTrials: number; label: string } | null;
  /** the annualised Sharpe the best of N worthless tries would reach by chance */
  luckSharpe: number;
  /** mean score of the best set's grid neighbours ÷ best score (1 = flat plateau, ~0 = isolated spike) */
  plateau: number | null;
  verdict: string;
  /** per-bar Sharpe statistics of this run's trials — what the ledger records */
  trialStats: TrialStats;
  trialConfigurations: Params[];
  loadedStrategiesOnlyDeflatedSharpe: { value: number | null; rawTrials: number; excludedInheritedTrials: number; label: string } | null;
  /** trials from earlier runs on the same data that the deflation also counted */
  priorTrials: number;
  /** total N used by the Deflated Sharpe: prior + this run */
  cumulativeTrials: number;
}

export function optimize(candles: Candle[], strategy: Strategy<any>, opts: OptimizeOptions): OptimizeResult {
  const space = opts.space ?? gridFromSpecs(strategy, undefined, opts.params as Params);
  return search((p, fast) => runBacktest(candles, strategy, { ...opts, params: p, config: { ...opts.config, fast: fast || opts.config?.fast } }), { ...opts, space, strategyDefaults: defaultParams(strategy), requestedParams: { ...defaultParams(strategy), ...(opts.params as Params) }, selectionRule: selectionRuleFor(candles.slice(Math.max(0, opts.config?.tradeFrom ?? 0)).map(c => c.time), opts.minTrades, opts.maxDrawdown, 'closed trades') });
}

export interface PortfolioOptimizeOptions extends PortfolioOptions, Omit<SearchOptions, 'space' | 'selectionRule' | 'requestedParams' | 'strategyDefaults'> {
  space?: SearchSpace;
}

export function optimizePortfolio(data: Record<string, Candle[]>, strategy: PortfolioStrategy<any>, opts: PortfolioOptimizeOptions): OptimizeResult<PortfolioResult> {
  const space = opts.space ?? gridFromSpecs(strategy, undefined, opts.params as Params);
  const times = [...new Set(Object.values(data).flatMap(cs => cs.map(c => c.time)))].sort((a, b) => a - b).filter(t => t >= (opts.config?.tradeFrom ?? 0));
  return search((p, fast) => runPortfolioBacktest(data, strategy, { ...opts, onProgress: undefined, params: p, config: { ...opts.config, fast: fast || opts.config?.fast } }), { ...opts, space, strategyDefaults: Object.fromEntries(Object.entries(strategy.params).map(([k, v]) => [k, v.default])), requestedParams: { ...Object.fromEntries(Object.entries(strategy.params).map(([k, v]) => [k, v.default])), ...(opts.params as Params) }, selectionRule: selectionRuleFor(times, opts.minTrades, opts.maxDrawdown, 'orders') });
}

type SearchOptions = Pick<OptimizeOptions, 'objective' | 'minTrades' | 'maxTrials' | 'maxDrawdown' | 'onProgress' | 'seed' | 'priorTrials' | 'priorLoadedTrials'> & { space: SearchSpace; selectionRule: SelectionRule; requestedParams: Params; strategyDefaults: Params };

/** The search itself, independent of what is being backtested. */
function search<R extends Scored>(run: (p: Params, fast: boolean) => R, opts: SearchOptions): OptimizeResult<R> {
  const objective = opts.objective ?? 'sharpe';
  const minTrades = opts.selectionRule.minTrades;
  const space = opts.space;
  const gridSize = spaceSize(space);
  const maxTrials = opts.maxTrials ?? 2000;
  let sets = [...product(space)];
  if (sets.length > maxTrials) {
    // seeded Fisher–Yates sample, so a rerun tests the same sets
    let s = (opts.seed ?? 1) >>> 0;
    const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
    for (let i = sets.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [sets[i], sets[j]] = [sets[j], sets[i]];
    }
    sets = sets.slice(0, maxTrials);
  }
  let requestedResult: R | null = null;
  let requestedError: string | undefined;
  try { requestedResult = run(opts.requestedParams, false); } catch (e) { requestedError = (e as Error).message; }
  const requestedConfig = assessRequested(opts.requestedParams, requestedResult, opts.selectionRule, requestedError);
  const sameRequested = (p: Params) => Object.keys(opts.requestedParams).every(k => (p[k] ?? opts.strategyDefaults[k]) === opts.requestedParams[k]);
  const requestedExtra = requestedResult !== null && !sets.some(sameRequested);
  if (requestedExtra && requestedConfig.eligible && requestedConfig.borderlineActivity) sets.push(opts.requestedParams);
  const trials: Trial[] = [];
  sets.forEach((p, k) => {
    let r: R;
    try {
      r = sameRequested(p) && requestedResult ? requestedResult : run(p, true);
    } catch {
      return;
    }
    const m = r.metrics;
    const rank = m.executionSensitivity?.reference ?? m;
    const borderlineActivity = sameRequested(p) && requestedConfig.borderlineActivity;
    const valid = ((r.activity ?? m.trades) >= minTrades || borderlineActivity) && (opts.maxDrawdown === undefined || rank.maxDrawdown <= opts.maxDrawdown);
    const s = score(rank, objective);
    trials.push({
      params: p,
      score: Number.isFinite(s) ? s : 1e9,
      sharpe: m.sharpe,
      srBar: m.barsPerYear > 0 ? rank.sharpe / Math.sqrt(m.barsPerYear) : 0,
      totalReturn: m.totalReturn,
      maxDrawdown: m.maxDrawdown,
      trades: m.trades,
      expectancyR: m.expectancyR,
      profitFactor: m.profitFactor,
      valid,
      borderlineActivity,
    });
    opts.onProgress?.(k + 1, sets.length);
  });
  trials.sort((a, b) => Number(b.valid) - Number(a.valid) || b.score - a.score);
  const best = trials.find((t) => t.valid) ?? null;
  let bestResult: R | null = null;
  let dsr: number | null = null;
  let luck = 0;
  let plateau: number | null = null;
  let runOnlyDeflatedSharpe: OptimizeResult<R>['runOnlyDeflatedSharpe'] = null;
  let inheritedOnlyDeflatedSharpe: OptimizeResult<R>['inheritedOnlyDeflatedSharpe'] = null;
  const active = trials.filter((t) => t.trades > 0 && Number.isFinite(t.srBar));
  const separateRequested = requestedExtra && !sets.some(sameRequested);
  const requestedSr = requestedResult && requestedResult.metrics.barsPerYear > 0 ? (requestedResult.metrics.executionSensitivity?.reference.sharpe ?? requestedResult.metrics.sharpe) / Math.sqrt(requestedResult.metrics.barsPerYear) : null;
  const evaluated = best ? trials.filter(t => Number.isFinite(t.srBar)).map(t => ({ params: { ...opts.strategyDefaults, ...t.params }, srBar: t.srBar })) : [];
  if (best && separateRequested && requestedSr !== null) evaluated.push({ params: opts.requestedParams, srBar: requestedSr });
  const trialStats = statsOf(evaluated.map(t => t.srBar));
  const trialConfigurations = evaluated.map(t => t.params);
  let loadedStrategiesOnlyDeflatedSharpe: OptimizeResult<R>['loadedStrategiesOnlyDeflatedSharpe'] = null;
  const prior = opts.priorTrials && opts.priorTrials.n > 0 ? opts.priorTrials : undefined;
  const tested = trials.length + (separateRequested ? 1 : 0);
  const N = (best ? tested : 0) + (prior?.n ?? 0);
  if (best) {
    bestResult = run(best.params, false);
    // variance of trial Sharpes across every trial on this data, this run's and earlier runs'
    const srVar = statsVariance(prior ? mergeStats(prior, trialStats) : trialStats) ?? moments(active.map((t) => t.srBar)).std ** 2;
    const eq = bestResult.equity.map((e) => e.equity);
    const rets = eq.slice(1).map((e, i) => (eq[i] > 0 ? e / eq[i] - 1 : 0));
    dsr = deflatedSharpe(rets, N, srVar);
    if (opts.priorLoadedTrials) {
      const filtered = mergeStats(opts.priorLoadedTrials, trialStats);
      const excludedInheritedTrials = (prior?.n ?? 0) - opts.priorLoadedTrials.n;
      loadedStrategiesOnlyDeflatedSharpe = { value: deflatedSharpe(rets, N - excludedInheritedTrials, statsVariance(filtered) ?? moments(active.map(t => t.srBar)).std ** 2), rawTrials: N - excludedInheritedTrials, excludedInheritedTrials, label: LOADED_TRIALS_NOTE };
    }
    runOnlyDeflatedSharpe = { value: deflatedSharpe(rets, tested, statsVariance(trialStats) ?? moments(active.map(t => t.srBar)).std ** 2), rawTrials: tested, label: 'This-run-only DSR sensitivity; the headline DSR uses the global ledger by design.' };
    if (prior) inheritedOnlyDeflatedSharpe = { value: deflatedSharpe(rets, prior.n, statsVariance(prior) ?? srVar), rawTrials: prior.n, label: 'Inherited ledger only sensitivity; headline uses the global ledger including this run.' };
    luck = expectedMaxSharpe(N, srVar) * Math.sqrt(bestResult.metrics.barsPerYear);
    plateau = plateauScore(best, trials, space);
  }
  let verdict = best ? verdictOf(best, dsr, plateau) : `No configuration passed the ${minTrades} ${opts.selectionRule.activity} minimum${opts.maxDrawdown === undefined ? '' : ` and maximum drawdown ${(opts.maxDrawdown * 100).toFixed(1)}%`}; no trials were added to the ledger. Lower minTrades or loosen maxDrawdown, or use a longer sample.`;
  if (prior && best) verdict = `Deflated against all ${N} trials run on this data so far (${prior.n} in earlier runs, ${trials.length} now). ` + verdict;
  return { objective, selectionRule: opts.selectionRule, requestedConfig, trials, tested, gridSize, best, bestResult, deflatedSharpe: dsr, runOnlyDeflatedSharpe, inheritedOnlyDeflatedSharpe, luckSharpe: luck, plateau, verdict, trialStats, trialConfigurations, loadedStrategiesOnlyDeflatedSharpe, priorTrials: prior?.n ?? 0, cumulativeTrials: N };
}

/** Neighbours = sets one grid step away in exactly one parameter. */
function plateauScore(best: Trial, trials: Trial[], space: SearchSpace): number | null {
  if (!(best.score > 0)) return null;
  const keyOf = (p: Params) => Object.keys(space).map((k) => p[k]).join('|');
  const byKey = new Map(trials.map((t) => [keyOf(t.params), t]));
  const scores: number[] = [];
  for (const [k, vals] of Object.entries(space)) {
    const j = vals.indexOf(best.params[k]);
    for (const d of [-1, 1]) {
      const v = vals[j + d];
      if (v === undefined) continue;
      const t = byKey.get(keyOf({ ...best.params, [k]: v }));
      if (t) scores.push(t.valid ? t.score : 0);
    }
  }
  if (!scores.length) return null;
  return scores.reduce((a, b) => a + b, 0) / scores.length / best.score;
}

function verdictOf(best: Trial | null, dsr: number | null, plateau: number | null): string {
  if (!best) return 'No parameter set produced enough trades. Loosen the filters or test a longer period.';
  const parts: string[] = [];
  if (dsr === null) parts.push('Not enough data to deflate the Sharpe.');
  else if (dsr >= 0.95) parts.push(`Deflated Sharpe ${(dsr * 100).toFixed(0)}%: the winner beats best-of-N luck with high confidence.`);
  else if (dsr >= 0.5) parts.push(`Deflated Sharpe ${(dsr * 100).toFixed(0)}%: better than luck more often than not, but not proven.`);
  else parts.push(`Deflated Sharpe ${(dsr * 100).toFixed(0)}%: the winner is what you'd expect from trying this many random variations. Treat it as noise.`);
  if (plateau !== null) {
    if (plateau >= 0.7) parts.push('Neighbouring settings score similarly (a plateau) — the edge is not a knife-edge fit.');
    else if (plateau >= 0.3) parts.push('Neighbouring settings are noticeably worse — partly fitted to this sample.');
    else parts.push('Neighbouring settings collapse — an isolated spike. Classic curve-fit.');
  }
  parts.push('Confirm with walk-forward before trusting it.');
  return parts.join(' ');
}

// ------------------------------------------------------------------ walk-forward

export interface WalkForwardOptions extends OptimizeOptions {
  bootstrapOos?: boolean;
  folds?: number;
  /** fraction of each window used for the out-of-sample test (default 0.25) */
  oosFraction?: number;
  /** anchored: in-sample always starts at bar 0 (expanding window). Default rolling. */
  anchored?: boolean;
}

export interface Fold {
  fold: number;
  isFrom: number;
  isTo: number;
  oosFrom: number;
  oosTo: number;
  params: Params | null;
  isScore: number | null;
  isReturnAnn: number | null;
  oos: BacktestMetrics | null;
  selectionRule: SelectionRule;
  trainBars: number;
  testBars: number;
  warmupBars: number;
  trainFrom: number;
}

export interface WalkForwardResult {
  oosBootstrap?: ReturnType<typeof foldSharpeBootstrap>;
  objective: Objective;
  setup: { folds: number; window: 'anchored' | 'rolling'; anchored: boolean; oosFraction: number; gridSize: number; searchSpace: SearchSpace; maxTrials: number; objective: Objective; selectionRule: string; windows: { fold: number; trainFrom: number; trainTo: number; testFrom: number; testTo: number; trainBars: number; testBars: number; warmupBars: number; selectionRule: SelectionRule }[] };
  selectionRule: string;
  folds: Fold[];
  /** out-of-sample equity, stitched by compounding each fold's returns */
  equity: { time: number; equity: number }[];
  oosReturn: number;
  oosCagr: number;
  oosSharpe: number;
  oosMaxDrawdown: number;
  oosTrades: number;
  /** pooled statistics of distinct in-sample configurations across the folds (for the multiple-testing ledger) */
  trialStats?: TrialStats;
  trialConfigurations?: Params[];
  /** what oosTrades counts: closed trades, or rebalance orders for a portfolio */
  oosUnit?: 'trades' | 'orders';
  /** false when no fold found a parameter set that passed the filters */
  anyValid?: boolean;
  /** annualised OOS return ÷ annualised IS return. > 0.5 is good; < 0 means the optimisation only found noise */
  efficiency: number | null;
  /** how often the chosen parameters changed between folds (0 = stable, 1 = new every fold) */
  paramChurn: number;
  verdict: string;
}

interface WalkAdapter<R extends Scored> {
  strategyDefaults: Params;
  /** timeline length (bars) */
  n: number;
  warm: number;
  gridSize: number;
  searchSpace: SearchSpace;
  maxTrials: number;
  timeAt(i: number): number;
  /** optimise on bars [from, to], trading allowed from bar `tradeFrom` */
  optimizeOn(from: number, to: number, tradeFrom: number): OptimizeResult<R>;
  /** run fixed params on bars [from, to], trading only from bar `tradeFrom` */
  runOn(from: number, to: number, tradeFrom: number, params: Params): R;
}

export function foldSharpeBootstrap(blocks: number[][], barsPerYear: number) {
  const label = 'Supplementary walk-forward OOS Sharpe CI. Resamples whole eligible test folds with replacement, preserving within-fold returns. No selection correction. CPCV verdict rules still apply.';
  const folds = blocks.length;
  if (folds < 2 || !(barsPerYear > 0) || moments(blocks.flat()).std === 0) {
    return { label, folds, sharpeCI: null, reason: 'Needs two eligible OOS folds and variable returns.' };
  }
  const rnd = seededRng(7);
  const samples = 2000;
  const sharpes = Array.from({ length: samples }, () => {
    const draw = Array.from({ length: folds }, () => blocks[Math.floor(rnd() * folds)]).flat();
    const { mean, std } = moments(draw);
    return std > 0 ? mean / std * Math.sqrt(barsPerYear) : 0;
  }).sort((a, b) => a - b);
  return { label, folds, samples, sharpeCI: { low: quantile(sharpes, 0.025), high: quantile(sharpes, 0.975) },
    ...(folds < 5 ? { warning: 'Fewer than five eligible test folds. The interval is fragile.' } : {}) };
}

function walk<R extends Scored>(a: WalkAdapter<R>, opts: { bootstrapOos?: boolean; folds?: number; oosFraction?: number; anchored?: boolean; objective?: Objective; onProgress?: (d: number, t: number) => void }): WalkForwardResult {
  const folds = Math.max(2, opts.folds ?? 5);
  const oosFrac = Math.min(0.5, Math.max(0.05, opts.oosFraction ?? 0.25));
  const objective = opts.objective ?? 'sharpe';
  const { n, warm } = a;
  // windows: each fold = in-sample L bars then out-of-sample O bars, with L / (L + O) = 1 - oosFrac.
  // The OOS segments tile the end of the data, so every OOS bar is tested exactly once.
  const usable = n - warm;
  const ratio = (1 - oosFrac) / oosFrac;
  const O = Math.floor(usable / (folds + ratio));
  const L = Math.floor(O * ratio);
  if (O < 20 || L < 50) throw new Error(`not enough data for ${folds} folds (${n} bars). Use fewer folds or a longer period.`);
  const firstOos = n - O * folds;
  const out: Fold[] = [];
  const stitched: { time: number; equity: number }[] = [];
  let mult = 1;
  const oosRets: number[] = [];
  const referenceRets: number[] = [];
  const oosBlocks: number[][] = [];
  let oosTrades = 0;
  let trialStats = emptyStats();
  const uniqueTrials = new Map<string, { params: Params; sharpes: number[] }>();
  let unit: 'trades' | 'orders' = 'trades';
  let anyValid = false;
  let isAnnSum = 0;
  let isAnnN = 0;
  for (let f = 0; f < folds; f++) {
    const oosFrom = firstOos + f * O;
    const oosTo = oosFrom + O - 1;
    const isTo = oosFrom - 1;
    const isFrom = opts.anchored ? 0 : Math.max(0, isTo - L + 1 - warm);
    const opt = a.optimizeOn(isFrom, isTo, Math.min(isFrom + warm, isTo));
    if (opt.best) for (const trial of opt.trials) {
      if (!Number.isFinite(trial.srBar)) continue;
      const params = { ...a.strategyDefaults, ...trial.params };
      const key = JSON.stringify(Object.entries(params).sort(([a], [b]) => a.localeCompare(b)));
      const item = uniqueTrials.get(key) ?? { params, sharpes: [] };
      item.sharpes.push(trial.srBar);
      uniqueTrials.set(key, item);
    }
    trialStats = statsOf([...uniqueTrials.values()].map(({ sharpes }) => sharpes.reduce((a, b) => a + b, 0) / sharpes.length));
    const fold: Fold = { fold: f + 1, isFrom: a.timeAt(isFrom), isTo: a.timeAt(isTo), oosFrom: a.timeAt(oosFrom), oosTo: a.timeAt(oosTo), params: opt.best?.params ?? null, isScore: opt.best?.score ?? null, isReturnAnn: null, oos: null, selectionRule: opt.selectionRule, trainBars: isTo - Math.min(isFrom + warm, isTo) + 1, testBars: O, warmupBars: Math.min(warm, isTo - isFrom), trainFrom: a.timeAt(Math.min(isFrom + warm, isTo)) };
    if (opt.best && opt.bestResult) {
      anyValid = true;
      fold.isReturnAnn = opt.bestResult.metrics.cagr;
      isAnnSum += opt.bestResult.metrics.cagr;
      isAnnN++;
      // the OOS run gets warm-up history but may only trade from oosFrom
      const r = a.runOn(Math.max(0, oosFrom - warm), oosTo, oosFrom, opt.best.params);
      fold.oos = r.metrics;
      oosTrades += r.activity ?? r.metrics.trades;
      if (r.activity !== undefined) unit = 'orders';
      const e = r.equity;
      const block: number[] = [];
      for (let k = 0; k < e.length; k++) {
        const ret = barReturn(e[k], e[k - 1], r.metrics.startEquity);
        oosRets.push(ret.net);
        referenceRets.push(ret.reference);
        if (opts.bootstrapOos) block.push(ret.compounded);
        mult *= Math.max(0, 1 + ret.compounded);
        stitched.push({ time: e[k].time, equity: mult });
      }
      if (block.length) oosBlocks.push(block);
    }
    out.push(fold);
    opts.onProgress?.(f + 1, folds);
  }
  const years = stitched.length > 1 ? (stitched[stitched.length - 1].time - stitched[0].time) / (365.25 * 86400) : 0;
  const oosCagr = years > 0 ? mult ** (1 / years) - 1 : 0;
  const m = moments(oosRets);
  const bpy = years > 0 ? oosRets.length / years : 0;
  let peak = -Infinity;
  let mdd = 0;
  for (const p of stitched) {
    peak = Math.max(peak, p.equity);
    mdd = Math.max(mdd, 1 - p.equity / peak);
  }
  const isAnn = isAnnN ? isAnnSum / isAnnN : 0;
  const efficiency = isAnnN && isAnn > 0 ? oosCagr / isAnn : null;
  const keys = out.filter((f) => f.params).map((f) => JSON.stringify(f.params));
  let changes = 0;
  for (let i = 1; i < keys.length; i++) if (keys[i] !== keys[i - 1]) changes++;
  const churn = keys.length > 1 ? changes / (keys.length - 1) : 0;
  const res: WalkForwardResult = {
    ...(opts.bootstrapOos ? { oosBootstrap: foldSharpeBootstrap(oosBlocks, bpy) } : {}),
    objective,
    setup: { folds, window: opts.anchored ? 'anchored' : 'rolling', anchored: !!opts.anchored, oosFraction: oosFrac, gridSize: a.gridSize, searchSpace: a.searchSpace, maxTrials: a.maxTrials, objective, selectionRule: 'Each fold uses its own duration-scaled minimum activity and the requested configuration has a 20% borderline tolerance.', windows: out.map(f => ({ fold: f.fold, trainFrom: f.trainFrom, trainTo: f.isTo, testFrom: f.oosFrom, testTo: f.oosTo, trainBars: f.trainBars, testBars: f.testBars, warmupBars: f.warmupBars, selectionRule: f.selectionRule })) },
    selectionRule: 'Each fold applies its selectionRule to its own training window; default max(5, ceil(3 activities per sample year)), or the user-specified minimum.',
    folds: out,
    equity: stitched,
    oosReturn: mult - 1,
    oosCagr,
    oosSharpe: moments(referenceRets).std > 0 ? (m.mean / moments(referenceRets).std) * Math.sqrt(bpy) : 0,
    oosMaxDrawdown: mdd,
    oosTrades,
    trialStats,
    trialConfigurations: [...uniqueTrials.values()].map(t => t.params),
    oosUnit: unit,
    anyValid,
    efficiency,
    paramChurn: churn,
    verdict: '',
  };
  res.verdict = wfVerdict(res);
  return res;
}

export function walkForward(candles: Candle[], strategy: Strategy<any>, opts: WalkForwardOptions): WalkForwardResult {
  const warm = Math.max(warmupBars(strategy, defaultParams(strategy)), maxWarm(strategy, opts));
  const offset = Math.max(0, Math.min(opts.config?.tradeFrom ?? 0, candles.length - 1));
  const availableWarm = Math.min(offset, warm);
  const origin = offset - availableWarm;
  const window = candles.slice(origin);
  return walk(
    {
      n: window.length,
      strategyDefaults: defaultParams(strategy),
      warm: availableWarm || warm,
      gridSize: spaceSize(opts.space ?? gridFromSpecs(strategy, undefined, opts.params as Params)),
      searchSpace: opts.space ?? gridFromSpecs(strategy, undefined, opts.params as Params),
      maxTrials: opts.maxTrials ?? 2000,
      timeAt: (i) => window[i].time,
      optimizeOn: (from, to, tf) => optimize(window.slice(from, to + 1), strategy, { ...opts, onProgress: undefined, config: { ...opts.config, tradeFrom: tf - from } }),
      runOn: (from, to, tf, params) => runBacktest(window.slice(from, to + 1), strategy, { ...opts, params, config: { ...opts.config, tradeFrom: tf - from } }),
    },
    opts,
  );
}

export interface PortfolioWalkForwardOptions extends PortfolioOptimizeOptions {
  bootstrapOos?: boolean;
  folds?: number;
  oosFraction?: number;
  anchored?: boolean;
}

/** Walk-forward over the union timeline of a multi-symbol universe (windows are time ranges). */
export function walkForwardPortfolio(data: Record<string, Candle[]>, strategy: PortfolioStrategy<any>, opts: PortfolioWalkForwardOptions): WalkForwardResult {
  const allTimes = [...new Set(Object.values(data).flatMap((cs) => cs.map((c) => c.time)))].sort((x, y) => x - y);
  const boundary = opts.config?.tradeFrom ?? 0;
  const space = opts.space ?? gridFromSpecs(strategy, undefined, opts.params as Params);
  const defaults: Params = Object.fromEntries(Object.entries(strategy.params).map(([k, v]) => [k, v.default]));
  const maxes: Params = { ...defaults, ...Object.fromEntries(Object.entries(space).map(([k, v]) => [k, maxGridValue(v, defaults[k])])) };
  const warm = Math.max(1, ...[defaults, maxes].map((p) => Math.ceil(strategy.warmup?.(p as never) ?? 1)));
  const first = allTimes.findIndex(t => t >= boundary);
  const times = allTimes.slice(Math.max(0, first - warm));
  const slice = (from: number, to: number) => {
    const lo = times[from];
    const hi = times[to];
    return Object.fromEntries(Object.entries(data).map(([s, cs]) => [s, cs.filter((c) => c.time >= lo && c.time <= hi)]));
  };
  return walk(
    {
      n: times.length,
      strategyDefaults: defaults,
      warm,
      gridSize: spaceSize(space),
      searchSpace: space,
      maxTrials: opts.maxTrials ?? 2000,
      timeAt: (i) => times[i],
      optimizeOn: (from, to, tf) => optimizePortfolio(slice(from, to), strategy, { ...opts, space, onProgress: undefined, config: { ...opts.config, tradeFrom: times[tf] } }),
      runOn: (from, to, tf, params) => runPortfolioBacktest(slice(from, to), strategy, { ...opts, onProgress: undefined, params, config: { ...opts.config, tradeFrom: times[tf] } }),
    },
    opts,
  );
}

function maxWarm(s: Strategy<any>, opts: OptimizeOptions): number {
  const space = opts.space ?? gridFromSpecs(s, undefined, opts.params as Params);
  const defaults = defaultParams(s);
  const p: Params = {};
  for (const [k, v] of Object.entries(space)) p[k] = maxGridValue(v, defaults[k]);
  return warmupBars(s, p);
}

function maxGridValue(values: (number | string | boolean)[], fallback: number | string | boolean): number | string | boolean {
  const numbers = values.filter((v): v is number => typeof v === 'number');
  return numbers.length === values.length && numbers.length ? Math.max(...numbers) : fallback;
}

function wfVerdict(r: WalkForwardResult): string {
  const parts: string[] = [];
  if (r.anyValid === false) return 'No fold found a parameter set that passed the filters (min trades / max drawdown), so nothing was traded out of sample. Loosen --min-trades or --max-dd.';
  if (r.oosTrades < 30) parts.push(`Only ${r.oosTrades} out-of-sample ${r.oosUnit ?? 'trades'} — inconclusive.`);
  if (r.oosReturn <= 0) parts.push('The strategy lost money on data it was not tuned on. The in-sample results were fitted noise.');
  else if (r.efficiency !== null && r.efficiency >= 0.5) parts.push(`Out-of-sample kept ${(r.efficiency * 100).toFixed(0)}% of the in-sample return — a robust result.`);
  else if (r.efficiency !== null) parts.push(`Out-of-sample kept only ${(r.efficiency * 100).toFixed(0)}% of the in-sample return — much of the in-sample edge was fit.`);
  else parts.push('Profitable out of sample.');
  if (r.paramChurn > 0.6) parts.push('The best parameters changed almost every fold — the optimum is unstable.');
  return parts.join(' ');
}
