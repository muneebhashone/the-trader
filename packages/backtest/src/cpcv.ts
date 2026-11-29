/**
 * CPCV: the Lab's headline answer to "is this edge real?".
 *
 * Every configuration in the search space is backtested once over the whole sample, with costs, on the same
 * engine as everything else. That gives a bars × configs matrix of per-bar returns. Then:
 *   - CPCV (López de Prado): the bars are cut into N groups; for every choice of k test groups, the config with the
 *     best Sharpe on the remaining (purged, embargoed) train bars is picked, and scored on the test bars. The
 *     test pieces assemble into φ = k/N·C(N,k) complete out-of-sample paths, so the result is a distribution of
 *     OOS Sharpes, not one lucky walk-forward.
 *   - PBO by CSCV on the same matrix: how often the in-sample winner is below median out of sample.
 *   - Deflated Sharpe of the full-sample winner against every trial (this run's and the ledger's).
 *   - MinBTL: is the sample even long enough for this many trials?
 *   - Hansen's SPA: does any config beat cash, after the search?
 *
 * Selection uses each config's full-sample per-bar returns on the train bars, purged before and embargoed after
 * every test block by the strategy's holding horizon (95th percentile of trade length), so a trade that touches a
 * test block can't inform the choice. Scoring does not reuse the full-sample run: the chosen config is re-run on
 * each test block from flat, with warm-up history before it and entries allowed only inside the block, the way
 * walk-forward scores its folds. PBO and SPA work on the full-sample matrix (CSCV is defined that way).
 */
import { barReturn, COST_SENSITIVITY_NOTE } from './cost-sensitivity.ts';
import type { EquityPoint } from './types.ts';
import { type Candle, betaMatchedAlphaBootstrap, choose, cpcvPaths, cpcvSplits, deflatedSharpe, expectedMaxSharpe, hansenSpa, minBacktestLength, moments, pbo, sharpeOf } from '@trader/shared';
import { runPortfolioBacktest, type PortfolioOptions, type PortfolioStrategy } from './portfolio.ts';
import { runBacktest, warmupBars, type RunOptions } from './engine.ts';
import { type OptimizeOptions, type SearchSpace, gridFromSpecs, product, spaceSize, selectionRuleFor, assessRequested, type RequestedConfig, type SelectionRule } from './optimize.ts';
import { LOADED_TRIALS_NOTE, mergeStats, statsOf, statsVariance, type TrialStats } from './trials.ts';
import type { Params, Strategy } from './types.ts';

export interface CpcvOptions extends Pick<OptimizeOptions, 'symbol' | 'tf' | 'config' | 'params' | 'priorTrials' | 'priorLoadedTrials' | 'seed'>, Pick<RunOptions, 'inst' | 'financing' | 'dividends' | 'fx' | 'assets'> {
  /** Current request walk-forward trials, included in the run-only DSR sensitivity. */
  currentRunPriorTrials?: TrialStats;
  lowTurnover?: boolean;
  space?: SearchSpace;
  /** N groups (default 6) */
  groups?: number;
  /** k test groups per split (default 2) */
  testGroups?: number;
  /** bars dropped before AND after each test block; default: the 95th percentile holding period (min 5) */
  purge?: number;
  /** extra fraction of all bars dropped after each test block (default 0.01) */
  embargo?: number;
  /** configs below this activity minimum are excluded; default scales with sample duration */
  minTrades?: number;
  /** Maximum allowed drawdown fraction for a configuration. */
  maxDrawdown?: number;
  /** cap on configs; a bigger grid is sampled (seeded). Default 200 */
  maxTrials?: number;
  onProgress?: (done: number, total: number) => void;
}

export type CpcvVerdict = 'likely-real' | 'inconclusive' | 'likely-overfit' | 'no-edge';

interface DsrHeadline {
  deskLedger: { value: number | null; rawTrials: number; effectiveTrials: number | null };
  runOnly: { value: number | null; rawTrials: number; effectiveTrials: number | null };
  inheritedTrials: number;
  loadedStrategiesOnly?: { value: number | null; rawTrials: number; effectiveTrials: number | null; excludedInheritedTrials: number; label: string };
  note: string;
}

interface PboAssessment {
  status: 'unavailable' | 'diagnostic' | 'usable';
  reasons: string[];
  method: string;
}

const CSCV_BLOCKS = 16;
const PBO_METHOD = 'CSCV on the full return matrix, independent of CPCV purge and path count.';
const ALPHA_FALLBACK_LABEL = 'Fallback alpha test on the selected configuration across the full evaluated window. Buy-and-hold uses the CPCV benchmark including costs and available funding. OLS beta estimates average market sensitivity. The paired stationary bootstrap tests positive alpha, with Bonferroni scaled by the same effective desk trial count used for DSR (an approximate correction for correlated searches). The alpha p-values are supplementary. The CPCV headline and verdict use the desk-ledger DSR and existing CPCV checks.';
const DSR_NOTE = 'Desk-ledger DSR governs the verdict. Run-only DSR is a sensitivity that excludes inherited trials.';

export interface CpcvResult {
  selectionRule: SelectionRule;
  requestedConfig: RequestedConfig;
  groupsTried: { groups: number; testGroups: number; paths: number; minTrainBars: number; cap: number; required: number; capped: boolean; reason: string }[];
  walkForwardBootstrap?: NonNullable<import('./optimize.ts').WalkForwardResult['oosBootstrap']>;
  walkForward?: { oosSharpe: number; efficiency: number | null; oosTrades: number; anyValid: boolean | undefined; setup: import('./optimize.ts').WalkForwardResult['setup']; comparisonToDefault: { differs: boolean; differences: string[]; basis: string } } | null;
  configs: number;
  gridSize: number;
  bars: number;
  barsPerYear: number;
  groups: number;
  testGroups: number;
  splits: number;
  /** annualised OOS Sharpe of each complete CPCV path */
  pathSharpes: number[];
  /** Legacy path summary; use details for the band when it is not a distribution. */
  oosTotalReturn?: { label: string; value: number };
  oosSharpe: { mean: number; p5: number; p50: number; p95: number };
  details: { oosSharpeBand: { p5: number; p95: number } | null };
  /** how often each config was the train-set winner */
  chosen: { params: Params; times: number; borderlineActivity: boolean }[];
  unmatchedTrainSplits: number;
  trainingActivity: { testGroups: number[]; sampleYears: number; minTrades: number; requestedActivity: number | null; requestedBorderline: boolean; selected: boolean }[];
  pbo: { pbo: number; degradationSlope: number; probLoss: number; combinations: number } | null;
  best: { params: Params; sharpe: number; trades: number; borderlineActivity: boolean; positionSizing?: import('./types.ts').PositionSizing; perpExposure?: import('./types.ts').BacktestMetrics['perpExposure'] } | null;
  /** DSR against the effective number of independent trials (drives the verdict) */
  deflatedSharpe: number | null;
  /** DSR against the raw trial count: the conservative bound */
  deflatedSharpeRawTrials: number | null;
  inheritedOnlyDeflatedSharpe: { value: number | null; rawTrials: number; label: string } | null;
  runOnlyDeflatedSharpe: { value: number | null; rawTrials: number; effectiveTrials: number; label: string } | null;
  /** annualised Sharpe the best of N worthless configs reaches by luck */
  luckSharpe: number;
  /** MinBTL uses the effective number of independent trials: correlated configs are not separate tries */
  minBtl: { years: number; haveYears: number; ok: boolean; effectiveTrials: number } | null;
  /** participation ratio of the configs' return correlations, M² / Σρ² */
  effectiveConfigs: number;
  /** Correlation-adjusted count of eligible configurations in this run. */
  configEffectiveN: number;
  /** Effective count across this and prior dataset searches, used for DSR and MinBTL. */
  ledgerEffectiveTrials: number | null;
  oosBandIsDistribution: boolean;
  /** bars purged / embargoed around each test block */
  purge: number;
  purgeCapped: boolean;
  fallbackAlpha: { label: string; reason?: string; observations: number; blockLengthDays: number; beta?: number; dailyAlpha?: number; annualizedAlpha?: number; pValue?: number; adjustedPValue?: number; effectiveAdjustedPValue?: number; selectionTrials: number | null; rawLedgerTrials: number; samples?: number } | null;
  fallbackBootstrap: { label: string; blockLengthDays: number; medianHoldingDays: number; observations: number; samples: number; sharpeCI: { low: number; high: number }; probabilitySharpePositive: number } | null;
  warnings: string[];
  purgeSensitivity: { label: string; measuredHoldingBars: number; rows: { multiple: number; requestedPurge: number; effectivePurge: number | null; purgeCapped: boolean | null; groups: number | null; testGroups: number | null; paths: number | null; medianOosSharpe: number | null; oosStatistic: { label: string; value: number } | null; pbo: number | null; unmatchedTrainSplits: number | null; error?: string }[] } | null;
  spa: { pValue: number; pLower: number; pUpper: number } | null;
  /**
   * The same questions against buy-and-hold instead of cash: beating cash on a rising market can be beta. A long
   * strategy that doesn't beat holding has not shown skill, whatever its Sharpe. Skill = alpha: SPA on each config's
   * returns minus β × the asset's (β by OLS per config), so a smaller, smoother long book and a short in a bull
   * market are both judged on what they add beyond their market exposure. `beats` = alpha SPA p < 0.05.
   * Buy-and-hold pays a flat 10 bp round trip each way (in on the first bar, out on the last); `beats` is true without
   * the test when the best config's β ≤ 0.1, since a flat or short book can't be "just holding the asset".
   */
  vsHold: { holdSharpe: number; pathSharpe: number | null; beta: number; alphaPerBar: number; alphaSpaPValue: number | null; adjustedPValue: number | null; beats: boolean; beatsDefinition: string } | null;
  trialStats: TrialStats;
  trialConfigurations: Params[];
  cumulativeTrials: number;
  headline: { oosSharpeMedian: number | null; oosSharpeStatistic: { label: string; value: number } | null; walkForwardOosSharpe: number | null; walkForwardEfficiency: number | null; dsr: number | null; deflation: DsrHeadline; pbo: number | null; pboAssessment: PboAssessment; verdict: CpcvVerdict; reasons: string[] };
}

const q = (xs: number[], p: number) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const i = (s.length - 1) * p;
  const lo = Math.floor(i);
  return s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (i - lo);
};

export interface CpcvPortfolioOptions extends PortfolioOptions, Omit<CpcvOptions, 'symbol' | 'tf' | 'config' | 'params' | 'inst' | 'financing' | 'dividends' | 'fx' | 'assets'> {}

type Column = { perpExposure?: import('./types.ts').BacktestMetrics['perpExposure']; perpWarnings: string[]; positionSizing?: import('./types.ts').PositionSizing; params: Params; rets: Float64Array; reference: Float64Array; trades: number; sharpe: number; srBar: number; holds: number[]; holdDays: number[]; activityIntervals: [number, number][]; isRequested: boolean; borderlineActivity: boolean };

export function cpcv(candles: Candle[], strategy: Strategy<any>, opts: CpcvOptions): CpcvResult {
  let benchmark: { time: number; hold: number }[] = [];
  const sourceWarnings: string[] = [];
  const offset = Math.max(0, Math.min(opts.config?.tradeFrom ?? 0, candles.length - 1));
  return calculateCpcv(candles.slice(offset).map(c => c.time), strategy, { ...opts, config: { ...opts.config, tradeFrom: 0 } }, (p) => {
    const r = runBacktest(candles, strategy, { ...opts, params: p, config: { ...opts.config, fast: true } } as any);
    if (!benchmark.length) { benchmark = r.equity; sourceWarnings.push(...r.warnings.filter(w => /funding history|perpetual benchmark/i.test(w))); }
    return { ...r, activityIntervals: r.trades.map(t => [Math.max(0, t.entryBar - offset), Math.max(0, (t.exitBar ?? candles.length - 1) - offset)] as [number, number]), holds: r.trades.map(t => (t.exitBar ?? candles.length - 1) - t.entryBar).filter(x => x >= 0), holdDays: r.trades.map(t => Math.max(0, ((t.closedAt ?? candles.at(-1)!.time) - t.openedAt) / 86400)) };
  }, (p, a, b) => {
    a += offset; b += offset;
    const warm = Math.min(a, warmupBars(strategy, p) + 1);
    return runBacktest(candles.slice(a - warm, b), strategy, { ...opts, params: p, config: { ...opts.config, fast: true, tradeFrom: warm } } as any).equity;
  }, () => { const byTime = new Map(benchmark.map(e => [e.time, e.hold])); return candles.slice(offset).map((c, i, sample) => i > 0 && (byTime.get(sample[i - 1].time) ?? 0) > 0 ? (byTime.get(c.time) ?? byTime.get(sample[i - 1].time)!) / byTime.get(sample[i - 1].time)! - 1 : 0); }, sourceWarnings, 'closed trades');
}

export function cpcvPortfolio(data: Record<string, Candle[]>, strategy: PortfolioStrategy<any>, opts: CpcvPortfolioOptions): CpcvResult {
  const times = [...new Set(Object.values(data).flatMap(cs => cs.map(c => c.time)))].sort((a, b) => a - b).filter(t => t >= (opts.config?.tradeFrom ?? 0));
  const indexAt = (time: number) => { let lo = 0, hi = times.length; while (lo < hi) { const mid = (lo + hi) >>> 1; if (times[mid] < time) lo = mid + 1; else hi = mid; } return lo; };
  let benchmark: { time: number; hold: number }[] = [];
  const sourceWarnings: string[] = [];
  const run = (p: Params) => {
    const r = runPortfolioBacktest(data, strategy, { ...opts, params: p, config: { ...opts.config, fast: true } });
    if (!benchmark.length) { benchmark = r.equity; sourceWarnings.push(...r.warnings.filter(w => /funding/i.test(w))); }
    return { ...r, activityIntervals: r.activityTimes.map(t => { const i = Math.min(times.length - 1, indexAt(t)); return [i, i] as [number, number]; }), holds: r.trades.map(t => Math.max(0, indexAt(t.closedAt ?? times.at(-1)!) - indexAt(t.openedAt))), holdDays: r.trades.map(t => Math.max(0, ((t.closedAt ?? times.at(-1)!) - t.openedAt) / 86400)) };
  };
  return calculateCpcv(times, strategy, { ...opts, config: { ...opts.config, tradeFrom: 0 } }, run, (p, a, b) => {
    const warm = Math.max(1, Math.ceil(strategy.warmup?.({ ...Object.fromEntries(Object.entries(strategy.params).map(([k, v]) => [k, v.default])), ...p }) ?? 1)) + 1;
    const start = Math.min(...Object.values(data).map(cs => { const prior = cs.filter(c => c.time < times[a]); return prior[Math.max(0, prior.length - warm)]?.time ?? times[a]; }));
    const subset = Object.fromEntries(Object.entries(data).map(([s, cs]) => [s, cs.filter(c => c.time >= start && c.time < (times[b] ?? Infinity))]));
    return runPortfolioBacktest(subset, strategy, { ...opts, params: p, config: { ...opts.config, fast: true, tradeFrom: times[a] } }).equity;
  }, () => {
    const hold = new Array<number>(times.length).fill(0);
    let previous: number | undefined;
    for (const e of benchmark) { const i = indexAt(e.time); if (previous && previous > 0) hold[i] = e.hold / previous - 1; previous = e.hold; }
    return hold;
  }, sourceWarnings, 'orders');
}

function calculateCpcv(times: number[], strategy: { params: Strategy<any>['params'] }, opts: Omit<CpcvOptions, 'symbol' | 'tf' | 'inst' | 'financing' | 'dividends' | 'fx' | 'assets'>, run: (p: Params) => { equity: EquityPoint[]; metrics: import('./types.ts').BacktestMetrics; holds: number[]; holdDays: number[]; activityIntervals: [number, number][]; activity?: number; warnings: string[] }, block: (p: Params, a: number, b: number) => EquityPoint[], holdSeries: () => number[], sourceWarnings: string[] = [], activity: 'closed trades' | 'orders' = 'closed trades', sensitivityMode = false): CpcvResult {
  const start = opts.config?.tradeFrom ?? 0;
  const sampleTimes = activity === 'closed trades' ? times.slice(Math.max(0, start)) : times.filter(t => t >= start);
  const selectionRule = selectionRuleFor(sampleTimes, opts.minTrades, opts.maxDrawdown, activity);
  let N = opts.groups ?? 6;
  let k = opts.testGroups ?? 2;
  const space = opts.space ?? gridFromSpecs(strategy, undefined, opts.params as Params);
  const gridSize = spaceSize(space);
  let sets = [...product(space)];
  const maxTrials = opts.maxTrials ?? 200;
  if (sets.length > maxTrials) {
    let s = (opts.seed ?? 1) >>> 0;
    const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
    for (let i = sets.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [sets[i], sets[j]] = [sets[j], sets[i]];
    }
    sets = sets.slice(0, maxTrials);
  }
  const T = times.length;
  const at = new Map(times.map((t, i) => [t, i]));
  const strategyDefaults: Params = Object.fromEntries(Object.entries(strategy.params).map(([name, spec]) => [name, spec.default]));
  const requestedParams = { ...strategyDefaults, ...(opts.params as Params) };
  let requestedResult: ReturnType<typeof run> | null = null;
  let requestedError: string | undefined;
  try { requestedResult = run(requestedParams); } catch (e) { requestedError = (e as Error).message; }
  const requestedConfig = assessRequested(requestedParams, requestedResult, selectionRule, requestedError);
  const groupsTried: CpcvResult['groupsTried'] = [];
  const sameRequested = (p: Params) => Object.keys(requestedParams).every(k => (p[k] ?? strategyDefaults[k]) === requestedParams[k]);
  const requestedExtra = requestedResult !== null && !sets.some(sameRequested);
  if (requestedExtra && requestedConfig.eligible && requestedConfig.borderlineActivity) sets.push(requestedParams);
  const separateRequested = requestedExtra && !sets.some(sameRequested);
  const cols: Column[] = [];
  const evaluated: { params: Params; sharpe: number }[] = [];
  let barsPerYear = 0;
  sets.forEach((p, n) => {
    let r;
    try {
      r = sameRequested(p) && requestedResult ? requestedResult : run(p);
    } catch {
      return;
    }
    barsPerYear ||= r.metrics.barsPerYear;
    const rets = new Float64Array(T);
    const reference = new Float64Array(T);
    r.equity.forEach((e, j) => {
      const i = at.get(e.time);
      if (i === undefined) return;
      const ret = barReturn(e, r.equity[j - 1], r.metrics.startEquity);
      rets[i] = ret.net;
      reference[i] = ret.reference;
    });
    const baseline = r.metrics.executionSensitivity?.reference ?? r.metrics;
    if (r.metrics.barsPerYear > 0) evaluated.push({ params: { ...strategyDefaults, ...p }, sharpe: baseline.sharpe / Math.sqrt(r.metrics.barsPerYear) });
    const holds = r.holds;
    if (((r.activity ?? r.metrics.trades) >= selectionRule.minTrades || (sameRequested(p) && requestedConfig.borderlineActivity)) && (opts.maxDrawdown === undefined || baseline.maxDrawdown <= opts.maxDrawdown)) cols.push({ perpExposure: r.metrics.perpExposure, perpWarnings: r.warnings.filter(w => /Perpetual exposure|Perpetual positions use fixed quantity|Cumulative perpetual funding/i.test(w)), positionSizing: r.metrics.positionSizing, params: p, rets, reference, trades: r.metrics.trades, sharpe: r.metrics.sharpe, srBar: r.metrics.barsPerYear > 0 ? baseline.sharpe / Math.sqrt(r.metrics.barsPerYear) : 0, holds, holdDays: r.holdDays, activityIntervals: r.activityIntervals, isRequested: sameRequested(p), borderlineActivity: sameRequested(p) && requestedConfig.borderlineActivity });
    opts.onProgress?.(n + 1, sets.length);
  });
  const ann = Math.sqrt(barsPerYear || 252);
  if (cols.length && separateRequested && requestedResult && requestedResult.metrics.barsPerYear > 0) evaluated.push({ params: requestedParams, sharpe: (requestedResult.metrics.executionSensitivity?.reference.sharpe ?? requestedResult.metrics.sharpe) / Math.sqrt(requestedResult.metrics.barsPerYear) });
  const trialStats = statsOf(cols.length ? evaluated.map(t => t.sharpe) : []);
  const trialConfigurations = cols.length ? evaluated.map(t => t.params) : [];
  const prior = opts.priorTrials && opts.priorTrials.n > 0 ? opts.priorTrials : undefined;
  const Ntr = trialStats.n + (prior?.n ?? 0);
  const reasons: string[] = [];
  const loaded = opts.priorLoadedTrials;
  const loadedSensitivity = loaded ? { rawTrials: trialStats.n + loaded.n, excludedInheritedTrials: (prior?.n ?? 0) - loaded.n, label: LOADED_TRIALS_NOTE } : null;

  const empty = (why: string): CpcvResult => ({
    selectionRule, requestedConfig, groupsTried, configs: cols.length, gridSize, bars: T, barsPerYear, groups: N, testGroups: k, splits: 0, pathSharpes: [], oosSharpe: { mean: 0, p5: 0, p50: 0, p95: 0 }, details: { oosSharpeBand: null }, chosen: [], unmatchedTrainSplits: 0, trainingActivity: [], pbo: null, best: null, effectiveConfigs: cols.length, configEffectiveN: 0, ledgerEffectiveTrials: null, oosBandIsDistribution: false, purge: 0,
    deflatedSharpe: null, deflatedSharpeRawTrials: null, runOnlyDeflatedSharpe: null, inheritedOnlyDeflatedSharpe: null, luckSharpe: 0, minBtl: null, spa: null, vsHold: null, purgeCapped: false, fallbackBootstrap: null, fallbackAlpha: { label: ALPHA_FALLBACK_LABEL, reason: why, observations: 0, blockLengthDays: 0, selectionTrials: null, rawLedgerTrials: Ntr }, purgeSensitivity: null, warnings: [...sourceWarnings, 'OOS band is not a distribution: too few effective configurations or paths.'], trialStats, trialConfigurations, cumulativeTrials: Ntr, headline: { oosSharpeMedian: null, oosSharpeStatistic: null, walkForwardOosSharpe: null, walkForwardEfficiency: null, dsr: null, deflation: { deskLedger: { value: null, rawTrials: Ntr, effectiveTrials: null }, runOnly: { value: null, rawTrials: trialStats.n, effectiveTrials: null }, inheritedTrials: prior?.n ?? 0, ...(loadedSensitivity ? { loadedStrategiesOnly: { ...loadedSensitivity, value: null, effectiveTrials: null } } : {}), note: DSR_NOTE }, pbo: null, pboAssessment: { status: 'unavailable', reasons: [why], method: PBO_METHOD }, verdict: 'inconclusive', reasons: [why] },
  });
  if (!cols.length) return empty(`no configuration met the ${selectionRule.minTrades}-${activity} minimum${opts.maxDrawdown === undefined ? '' : ` and ${(opts.maxDrawdown * 100).toFixed(1)}% maximum drawdown`}; no trials added to the ledger. Lower minTrades or loosen maxDrawdown, or use a longer sample.`);

  // ---- CPCV paths
  const allHolds = cols.flatMap((c) => c.holds);
  const measuredHoldingBars = allHolds.length ? Math.ceil(q(allHolds, 0.95)) : null;
  const wantPurge = opts.purge ?? Math.max(5, measuredHoldingBars ?? 0);
  // Seek six paths without truncating the holding-period purge, while retaining at least 20 training bars in every split.
  // Prefer the requested layout when it already qualifies, then modest layouts with 2–3 test groups.
  const candidates: { groups: number; testGroups: number }[] = [];
  const add = (groups: number, testGroups: number) => {
    if (Number.isInteger(groups) && Number.isInteger(testGroups) && groups >= 2 && groups <= 10 && testGroups >= 1 && testGroups < groups && !candidates.some(x => x.groups === groups && x.testGroups === testGroups)) candidates.push({ groups, testGroups });
  };
  add(N, k);
  for (const groups of [6, 7, 8, 9, 10, 5, 4, 3, 2]) for (const testGroups of [2, 3, 1]) add(groups, testGroups);
  let chosenLayout: typeof candidates[number] | undefined;
  let bestFallback: typeof candidates[number] | undefined;
  let bestFallbackPaths = -1;
  for (const candidate of candidates) {
    const cap = Math.floor(T / (4 * candidate.groups));
    const capped = cap < wantPurge;
    const pathCount = choose(candidate.groups - 1, candidate.testGroups - 1);
    const usablePurge = Math.min(cap, wantPurge);
    const preview = cpcvSplits(T, { ...candidate, purge: usablePurge, embargo: (opts.embargo ?? 0.01) + usablePurge / T });
    const minTrainBars = Math.min(...preview.splits.map(split => split.train.reduce((n, [a,b]) => n + b - a, 0)));
    const reason = capped ? `cap ${cap} bars is below required purge ${wantPurge}` : minTrainBars < 20 ? `only ${minTrainBars} training bars in the smallest split (need 20)` : pathCount < 6 ? `purge fits but only ${pathCount} OOS paths (need 6)` : `purge fits, ${pathCount} paths and at least ${minTrainBars} training bars`;
    groupsTried.push({ ...candidate, paths: pathCount, minTrainBars, cap, required: wantPurge, capped, reason });
    if (!capped && minTrainBars >= 20 && pathCount >= 6) { chosenLayout = candidate; break; }
    if (!capped && minTrainBars >= 20 && pathCount > bestFallbackPaths) { bestFallback = candidate; bestFallbackPaths = pathCount; }
  }
  // If no uncapped six-path layout exists, keep the uncapped layout with the most paths; otherwise maximize block span.
  if (!chosenLayout) chosenLayout = bestFallback ?? [...candidates].sort((a,b) => a.groups - b.groups || a.testGroups - b.testGroups)[0];
  if (!chosenLayout) throw new Error('no valid CPCV group layout');
  N = chosenLayout.groups;
  k = chosenLayout.testGroups;
  const purge = Math.min(Math.floor(T / (4 * N)), wantPurge);
  const purgeCapped = purge < wantPurge;
  const chosenPaths = choose(N - 1, k - 1);
  const coverageReason = chosenPaths < 6 ? `Fewer than 6 OOS paths: every 2–10 group layout with at least 6 paths either caps the required ${wantPurge}-bar purge or has fewer than 20 training bars in a split; selected ${N} groups / ${k} test groups produces ${chosenPaths} path(s)${purgeCapped ? ' with a capped purge' : ' without capping the purge'}.` : null;
  if (coverageReason) sourceWarnings.push(coverageReason);
  const { splits, bounds } = cpcvSplits(T, { groups: N, testGroups: k, purge, embargo: (opts.embargo ?? 0.01) + purge / T });
  // Apply the same activity heuristic to each purged training window, counting only complete trades or orders
  // wholly within an available range. Disjoint ranges do not count the time gaps between them.
  const typicalBar = times.length > 1 ? (times[times.length - 1] - times[0]) / (times.length - 1) : 0;
  const borderlineBySplit: boolean[] = [];
  const trainingActivity: CpcvResult['trainingActivity'] = [];
  const pick = splits.map((split) => {
    const trainSeconds = split.train.reduce((n, [a, b]) => n + (b > a ? times[b - 1] - times[a] + typicalBar : 0), 0);
    const trainRule = selectionRuleFor([0, trainSeconds], opts.minTrades, opts.maxDrawdown, activity);
    let best = -1;
    let bestSr = -Infinity;
    let borderline = false;
    let requestedActivity: number | null = null;
    let requestedBorderline = false;
    cols.forEach((c, j) => {
      const count = c.activityIntervals.filter(([entry, exit]) => split.train.some(([a, b]) => entry >= a && exit < b)).length;
      const near = c.isRequested && count > 0 && count < trainRule.minTrades && count >= trainRule.borderlineMinimum;
      if (c.isRequested) { requestedActivity = count; requestedBorderline = near; }
      if (count < trainRule.minTrades && !near) return;
      const sr = sharpeOf(split.train.flatMap(([a, b]) => Array.from(c.reference.subarray(a, b))));
      if (sr > bestSr) { best = j; bestSr = sr; borderline = near; }
    });
    trainingActivity.push({ testGroups: split.testGroups, sampleYears: trainRule.sampleYears, minTrades: trainRule.minTrades, requestedActivity, requestedBorderline, selected: best >= 0 });
    borderlineBySplit.push(borderline);
    return best;
  });
  const unmatchedTrainSplits = pick.filter(j => j < 0).length;
  if (unmatchedTrainSplits) sourceWarnings.push(`${unmatchedTrainSplits} CPCV splits had no configuration meeting the training-window activity rule; their test blocks remain flat.`);
  // score: the chosen config re-run on each test block from flat (warm-up before it, entries only inside it)
  const blockCache = new Map<string, ReturnType<typeof barReturn>[]>();
  const blockRets = (j: number, g: number): ReturnType<typeof barReturn>[] => {
    const key = `${j}:${g}`;
    const hit = blockCache.get(key);
    if (hit) return hit;
    const [a, b] = bounds[g];
    const out = Array.from({ length: b - a }, () => ({ net: 0, reference: 0, compounded: 0 }));
    if (j < 0) return out;
    try {
      const equity = block(cols[j].params, a, b);
      equity.forEach((e, k) => {
        const i = at.get(e.time);
        if (i !== undefined && i >= a && i < b) out[i - a] = barReturn(e, equity[k - 1], opts.config?.balance ?? 10000);
      });
    } catch {
      /* a block too short to trade scores flat */
    }
    blockCache.set(key, out);
    return out;
  };
  const paths = cpcvPaths(splits, N);
  const pathMetrics = paths.map(use => {
    const returns = use.flatMap((split, g) => blockRets(pick[split], g));
    const vol = moments(returns.map(r => r.reference)).std;
    return {
      sharpe: vol > 0 ? moments(returns.map(r => r.net)).mean / vol * ann : 0,
      totalReturn: returns.reduce((equity, r) => equity * Math.max(0, 1 + r.compounded), 1) - 1,
    };
  });
  const pathSharpes = pathMetrics.map(p => p.sharpe);
  const pathReturns = pathMetrics.map(p => p.totalReturn);
  const tally = new Map<number, number>();
  for (const j of pick) if (j >= 0) tally.set(j, (tally.get(j) ?? 0) + 1);
  const chosen = [...tally].sort((a, b) => b[1] - a[1]).map(([j, times]) => ({ params: cols[j].params, times, borderlineActivity: cols[j].borderlineActivity || pick.some((x, i) => x === j && borderlineBySplit[i]) }));

  // ---- PBO, DSR, MinBTL, SPA on the matrix
  const matrix = Array.from({ length: T }, (_, t) => cols.map((c) => c.rets[t]));
  let pboOut: CpcvResult['pbo'] = null;
  if (cols.length >= 2 && T >= 64) {
    const r = pbo(matrix, CSCV_BLOCKS);
    pboOut = { pbo: r.pbo, degradationSlope: r.degradationSlope, probLoss: r.probLoss, combinations: r.combinations };
  }
  const bestCol = cols.reduce((a, c) => (c.srBar > a.srBar ? c : a), cols[0]);
  let fallbackBootstrap: CpcvResult['fallbackBootstrap'] = null;
  if (!sensitivityMode && (purgeCapped || paths.length < 6)) {
    const daily = new Map<number, number>();
    for (let i = 1; i < times.length; i++) { const day = Math.floor(times[i] / 86400); daily.set(day, (daily.get(day) ?? 1) * (1 + bestCol.rets[i])); }
    const days = [...daily.keys()].sort((a,b) => a-b);
    const returns = days.map(d => daily.get(d)! - 1);
    const medianHoldingDays = q(bestCol.holdDays, 0.5);
    const blockLengthDays = Math.max(1, Math.ceil(medianHoldingDays));
    const annual = days.length > 1 ? Math.sqrt((days.length - 1) / ((days.at(-1)! - days[0]) / 365.25)) : Math.sqrt(252);
    let state = (opts.seed ?? 7) >>> 0;
    const rnd = () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296);
    const samples: number[] = [];
    if (returns.length) for (let b = 0; b < 1000; b++) {
      let index = Math.floor(rnd() * returns.length);
      const draw: number[] = [];
      for (let i = 0; i < returns.length; i++) { if (i && rnd() < 1 / blockLengthDays) index = Math.floor(rnd() * returns.length); draw.push(returns[index]); index = (index + 1) % returns.length; }
      samples.push(sharpeOf(draw) * annual);
    }
    fallbackBootstrap = { label: 'stationary block bootstrap fallback; does not correct for selection', blockLengthDays, medianHoldingDays, observations: returns.length, samples: samples.length, sharpeCI: { low: q(samples, 0.025), high: q(samples, 0.975) }, probabilitySharpePositive: samples.length ? samples.filter(x => x > 0).length / samples.length : 0 };
  }
  let purgeSensitivity: CpcvResult['purgeSensitivity'] = null;
  if (!sensitivityMode && (purgeCapped || paths.length < 6)) {
    if (measuredHoldingBars === null) sourceWarnings.push('Purge sensitivity unavailable: no completed or open holding periods were observed.');
    else {
      const rows: NonNullable<CpcvResult['purgeSensitivity']>['rows'] = [];
      for (const multiple of [0.5, 1, 1.5]) {
        const requestedPurge = Math.ceil(measuredHoldingBars * multiple);
        try {
          const r = calculateCpcv(times, strategy, { ...opts, purge: requestedPurge, onProgress: undefined }, run, block, holdSeries, [], activity, true);
          rows.push({ multiple, requestedPurge, effectivePurge: r.purge, purgeCapped: r.purgeCapped, groups: r.groups, testGroups: r.testGroups, paths: r.pathSharpes.length, medianOosSharpe: r.headline.oosSharpeMedian, oosStatistic: r.headline.oosSharpeStatistic, pbo: r.pbo?.pbo ?? null, unmatchedTrainSplits: r.unmatchedTrainSplits });
        } catch (e) {
          rows.push({ multiple, requestedPurge, effectivePurge: null, purgeCapped: null, groups: null, testGroups: null, paths: null, medianOosSharpe: null, oosStatistic: null, pbo: null, unmatchedTrainSplits: null, error: (e as Error).message });
        }
      }
      purgeSensitivity = { label: 'Exploratory sensitivity to 0.5x, 1x and 1.5x the observed 95th-percentile holding period in bars. A shorter purge may leak across blocks; CSCV PBO uses the full return matrix and does not change with purge. This comparison does not correct for selection.', measuredHoldingBars, rows };
    }
  }
  const srVar = statsVariance(prior ? mergeStats(prior, trialStats) : trialStats) ?? moments(cols.map((c) => c.srBar)).std ** 2;
  const haveYears = T > 1 ? (times[T - 1] - times[0]) / (365.25 * 86400) : 0;
  // effective number of independent configs: participation ratio of the correlation matrix, M² / Σ ρ²
  const z = cols.map((c) => {
    const m = c.reference.reduce((a, x) => a + x, 0) / T;
    const v = Math.sqrt(c.reference.reduce((a, x) => a + (x - m) ** 2, 0)) || 1;
    return Array.from(c.reference, (x) => (x - m) / v);
  });
  let rho2 = 0;
  for (let i = 0; i < z.length; i++)
    for (let j = 0; j < z.length; j++) {
      let d = 0;
      for (let t = 0; t < T; t++) d += z[i][t] * z[j][t];
      rho2 += d * d;
    }
  const effectiveConfigs = rho2 > 0 ? (cols.length * cols.length) / rho2 : cols.length;
  // prior ledger trials are scaled by the same redundancy (they searched the same kind of grid)
  // floored at the number of distinct configs the splits actually chose and at 2, so MinBTL can never round to 0 years
  const distinctChosen = new Set(chosen.map((c) => JSON.stringify(c.params))).size;
  const effectiveTrials = (priorCount: number) => Math.max(2, distinctChosen, Math.round(effectiveConfigs + (priorCount + (separateRequested ? 1 : 0)) * effectiveConfigs / cols.length));
  const nEff = effectiveTrials(prior?.n ?? 0);
  const oosBandIsDistribution = effectiveConfigs >= 3 && pathSharpes.length >= 6 && !purgeCapped && !unmatchedTrainSplits;
  if (!oosBandIsDistribution) sourceWarnings.push(`OOS band is not a distribution: configEffectiveN ${effectiveConfigs.toFixed(2)} (current-run configurations), ledgerEffectiveTrials ${nEff} (deflation across runs), and ${pathSharpes.length} paths. The band needs at least 3 effective current-run configurations, 6 paths, and full purge and training coverage.`);
  // DSR deflates by the effective number of independent trials (Bailey & López de Prado 2014: correlated trials are
  // not independent draws); the raw-count DSR is reported beside it as the conservative bound
  const dsr = deflatedSharpe(Array.from(bestCol.rets.subarray(1)), nEff, srVar);
  const runStats = mergeStats(trialStats, opts.currentRunPriorTrials);
  const runEffectiveTrials = effectiveTrials(opts.currentRunPriorTrials?.n ?? 0);
  const runOnlyDeflatedSharpe = { value: deflatedSharpe(Array.from(bestCol.rets.subarray(1)), runEffectiveTrials, statsVariance(runStats) ?? moments(cols.map(c => c.srBar)).std ** 2), rawTrials: trialStats.n + (opts.currentRunPriorTrials?.n ?? 0), effectiveTrials: runEffectiveTrials, label: 'This-run-only DSR sensitivity; the headline DSR uses the global ledger by design.' };
  const inherited = prior ? { n: prior.n - (opts.currentRunPriorTrials?.n ?? 0), sum: prior.sum - (opts.currentRunPriorTrials?.sum ?? 0), sumSq: prior.sumSq - (opts.currentRunPriorTrials?.sumSq ?? 0) } : undefined;
  const inheritedOnlyDeflatedSharpe = inherited && inherited.n > 0 ? { value: deflatedSharpe(Array.from(bestCol.rets.subarray(1)), Math.max(2, Math.round(inherited.n * effectiveConfigs / Math.max(1, cols.length))), statsVariance(inherited) ?? srVar), rawTrials: inherited.n, label: 'Inherited ledger only sensitivity; headline uses global ledger including this run.' } : null;
  const deflation: DsrHeadline = {
    deskLedger: { value: dsr, rawTrials: Ntr, effectiveTrials: nEff },
    runOnly: { value: runOnlyDeflatedSharpe.value, rawTrials: runOnlyDeflatedSharpe.rawTrials, effectiveTrials: runEffectiveTrials },
    inheritedTrials: inherited?.n ?? 0,
    note: DSR_NOTE,
  };
  if (loaded && loadedSensitivity) {
    const n = effectiveTrials(loaded.n);
    const variance = statsVariance(mergeStats(loaded, trialStats)) ?? moments(cols.map(c => c.srBar)).std ** 2;
    deflation.loadedStrategiesOnly = { ...loadedSensitivity, effectiveTrials: n, value: deflatedSharpe(Array.from(bestCol.rets.subarray(1)), n, variance) };
  }
  const dsrRaw = deflatedSharpe(Array.from(bestCol.rets.subarray(1)), Ntr, srVar);
  const luckSharpe = expectedMaxSharpe(nEff, srVar) * ann;
  const minYears = minBacktestLength(nEff, bestCol.sharpe);
  const minBtl = bestCol.sharpe > 0 ? { years: minYears, haveYears, ok: haveYears >= minYears, effectiveTrials: nEff } : null;
  let spa: CpcvResult['spa'] = null;
  if (!sensitivityMode) try {
    const r = hansenSpa(matrix, { B: 500, seed: opts.seed ?? 7 });
    spa = { pValue: r.pValue, pLower: r.pLower, pUpper: r.pUpper };
  } catch {
    /* too short */
  }

  // ---- vs buy-and-hold: alpha (returns minus β × the asset), judged by SPA
  // buy-and-hold pays one round trip too: 10 bp in on the first bar, 10 bp out on the last
  const hold = sensitivityMode ? [] : holdSeries();
  if (hold.length > 2) {
    hold[1] -= 0.001;
    hold[hold.length - 1] -= 0.001;
  }
  const holdSharpe = sharpeOf(hold.slice(1)) * ann;
  const hm = hold.reduce((a, x) => a + x, 0) / T;
  const hv = hold.reduce((a, x) => a + (x - hm) ** 2, 0);
  const betas = cols.map((c) => (hv > 0 ? c.rets.reduce((a, x, t) => a + x * (hold[t] - hm), 0) / hv : 0));
  const bestIdx = cols.indexOf(bestCol);
  let vsHold: CpcvResult['vsHold'] = null;
  if (!sensitivityMode) {
    const beta = betas[bestIdx];
    const alphaPerBar = moments(Array.from(bestCol.rets)).mean - beta * hm;
    const oosSharpe = pathSharpes.length ? q(pathSharpes, 0.5) : null;
    const beatsDefinition = 'Requires at least six uncapped OOS paths with complete training coverage, positive OOS path Sharpe above the same-window hold Sharpe, and positive beta-adjusted alpha for the selected configuration with a search-adjusted SPA p-value below 0.05.';
    let alphaSpaPValue: number | null = null;
    if (hv > 0) try {
      alphaSpaPValue = hansenSpa(matrix.map(row => [row[bestIdx]]), { B: 500, seed: (opts.seed ?? 7) + 1, regressor: hold }).pValue;
    } catch {
      /* benchmark or strategy returns are too degenerate to test */
    }
    const adjustedPValue = alphaSpaPValue === null ? null : Math.min(1, alphaSpaPValue * trialConfigurations.length);
    const beats = paths.length >= 6 && !purgeCapped && !unmatchedTrainSplits && oosSharpe !== null && oosSharpe > Math.max(0, holdSharpe) && alphaPerBar > 0 && adjustedPValue !== null && adjustedPValue < 0.05;
    vsHold = { holdSharpe, pathSharpe: oosSharpe, beta, alphaPerBar, alphaSpaPValue, adjustedPValue, beats, beatsDefinition };
  }

  // ---- headline
  const med = q(pathSharpes, 0.5);
  const P = pboOut?.pbo ?? null;
  const pboReasons: string[] = [];
  if (P === null) pboReasons.push('CSCV needs at least two evaluated configurations and enough bars for its blocks.');
  else {
    if (effectiveConfigs < 3) pboReasons.push('Fewer than three effective current-run configurations.');
    if (paths.length < 6) pboReasons.push('Fewer than six CPCV paths to corroborate the result.');
    if (purgeCapped || unmatchedTrainSplits) pboReasons.push('CPCV has capped purge or incomplete training coverage.');
    if (measuredHoldingBars !== null && measuredHoldingBars > Math.floor(T / CSCV_BLOCKS)) pboReasons.push('The 95th-percentile holding period exceeds a CSCV block.');
  }
  const pboAssessment: PboAssessment = { status: P === null ? 'unavailable' : pboReasons.length ? 'diagnostic' : 'usable', reasons: pboReasons, method: PBO_METHOD };
  const statisticLabel = paths.length === 1 ? 'single path Sharpe' : paths.length === 2 ? 'mean of 2 paths' : 'median path Sharpe';
  const statistic = paths.length === 2 ? (pathSharpes[0] + pathSharpes[1]) / 2 : med;
  if (coverageReason) reasons.push(coverageReason);
  if (P !== null) reasons.push(`PBO${pboAssessment.status === 'diagnostic' ? ' (diagnostic only)' : ''} ${(P * 100).toFixed(0)}%: the in-sample winner ranks below median out of sample in ${(P * 100).toFixed(0)}% of ${pboOut!.combinations} CSCV splits`);
  if (pboAssessment.status === 'diagnostic') reasons.push(...pboReasons);
  if (dsr !== null) {
    const own = deflation.runOnly;
    reasons.push(`Desk-ledger DSR ${(dsr * 100).toFixed(1)}% (${Ntr} raw, ${nEff} effective, ${deflation.inheritedTrials} inherited); run-only DSR ${own.value === null ? 'unavailable' : `${(own.value * 100).toFixed(1)}%`} (${own.rawTrials} raw, ${own.effectiveTrials} effective), sensitivity only.`);
  }
  if (purgeCapped) reasons.push(`purge capped at ${purge} bars (a quarter of a block) below the required ${wantPurge} bars: train and test may share trade exposure. Inconclusive. Use fewer groups or more data.`);
  reasons.push(`CPCV: ${statisticLabel} ${statistic.toFixed(2)} over ${paths.length} paths${oosBandIsDistribution ? ` (5–95%: ${q(pathSharpes, 0.05).toFixed(2)} to ${q(pathSharpes, 0.95).toFixed(2)})` : '; band is not a distribution and is reported only in details'}`);
  reasons.push('Training activity is counted only for completed trades or orders inside each purged train window; each split uses its own duration-scaled threshold.');
  reasons.push(`Purge layouts tried: ${groupsTried.length}; selected ${N} groups and ${k} test groups (purge ${purge} bars).`);
  reasons.push(`configEffectiveN ${effectiveConfigs.toFixed(2)}: correlation-adjusted eligible configurations in this run; used to scale prior trials and any separately tested request for deflation.`);
  reasons.push(`ledgerEffectiveTrials ${nEff}: effective trials across this and prior dataset searches, used for DSR and MinBTL (${Ntr} raw); distinct configurations count once, not per split or fold.`);
  if (minBtl && !minBtl.ok) reasons.push(`MinBTL: ${nEff} effective trials (of ${Ntr} raw) need ${minBtl.years.toFixed(1)} years of data for SR ${bestCol.sharpe.toFixed(2)} to mean anything; this sample has ${haveYears.toFixed(1)}`);
  if (spa) reasons.push(`Hansen SPA p = ${spa.pValue.toFixed(2)} for "some config beats cash"`);
  if (vsHold) reasons.push(`buy & hold Sharpe ${holdSharpe.toFixed(2)}; best config β ${vsHold.beta.toFixed(2)}${vsHold.adjustedPValue !== null ? `; selected-config alpha SPA p = ${vsHold.alphaSpaPValue!.toFixed(2)}, search-adjusted p = ${vsHold.adjustedPValue.toFixed(2)}` : ''}${vsHold.beats ? '; cleared the OOS and alpha hurdles' : '; did not clear both the OOS and alpha hurdles'}`);
  // Verdict. likely-overfit: the out-of-sample median Sharpe is ≤ 0. A positive median is at most inconclusive (PBO
  // above ½ only blocks likely-real). likely-real needs every test to agree: PBO < 0.2, effective-N DSR > 0.95, MinBTL,
  // SPA against cash and alpha over a costed hold, and an uncapped purge. When the purge cap binds, trades straddle
  // train and test in both directions, so no verdict is given: inconclusive.
  let verdict: CpcvVerdict = 'inconclusive';
  const spaOk = spa !== null && spa.pValue < 0.05;
  // A positive out-of-sample median is never called overfit: it is at most inconclusive.
  if (purgeCapped || paths.length < 6 || unmatchedTrainSplits > 0) verdict = 'inconclusive';
  else if (med <= 0 || (trialConfigurations.length === 1 && q(pathReturns, 0.5) <= 0)) verdict = trialConfigurations.length === 1 ? 'no-edge' : 'likely-overfit';
  else if (pboAssessment.status === 'usable' && P !== null && P < 0.2 && dsr !== null && dsr > 0.95 && (minBtl?.ok ?? false) && spaOk && (vsHold?.beats ?? false) && !purgeCapped) verdict = 'likely-real';
  if (verdict === 'no-edge') reasons.push('The single configuration showed no edge out of sample. There was no configuration search to call overfit.');
  if (opts.config?.costMultiplier !== undefined && opts.config.costMultiplier !== 1) reasons.push(COST_SENSITIVITY_NOTE);
  if (pboAssessment.status === 'usable' && P !== null && P > 0.5 && verdict !== 'likely-overfit') reasons.push('PBO above ½ blocks likely-real: the in-sample winner is not reliably the out-of-sample winner');
  if (unmatchedTrainSplits) reasons.push(`${unmatchedTrainSplits} training splits found no eligible configuration; flat test blocks and an inconclusive verdict.`);
  if (requestedConfig.borderlineActivity) reasons.push(`Requested configuration has borderline activity (${requestedConfig.activity} of ${selectionRule.minTrades}); the 20% tolerance is applied only to it.`);
  if (cols.length < 2) reasons.push('only one configuration traded: PBO needs a search to judge');

  let fallbackAlpha: CpcvResult['fallbackAlpha'] = null;
  if (!sensitivityMode && (verdict === 'inconclusive' || opts.lowTurnover) && (paths.length < 6 || pboAssessment.status !== 'usable')) {
    const daily = new Map<number, { strategy: number; hold: number }>();
    for (let i = 1; i < T; i++) {
      const day = Math.floor(times[i] / 86400);
      const pair = daily.get(day) ?? { strategy: 1, hold: 1 };
      pair.strategy *= 1 + bestCol.rets[i];
      pair.hold *= 1 + hold[i];
      daily.set(day, pair);
    }
    const pairs = [...daily.values()];
    const blockLengthDays = Math.max(1, Math.ceil(q(bestCol.holdDays, 0.5)));
    const selectionTrials = nEff;
    const test = betaMatchedAlphaBootstrap(pairs.map(p => p.strategy - 1), pairs.map(p => p.hold - 1), blockLengthDays, opts.seed);
    const basis = { label: ALPHA_FALLBACK_LABEL, observations: pairs.length, blockLengthDays, selectionTrials, rawLedgerTrials: Ntr };
    const effectiveAdjustedPValue = test ? Math.min(1, test.pValue * selectionTrials) : undefined;
    fallbackAlpha = test ? { ...basis, ...test,
      annualizedAlpha: test.dailyAlpha * (pairs.length - 1) / haveYears,
      effectiveAdjustedPValue, adjustedPValue: effectiveAdjustedPValue,
    } : { ...basis, reason: 'Requires a varying benchmark and at least 30 paired daily returns spanning at least two mean bootstrap blocks.' };
  }

  return {
    configs: cols.length,
    gridSize,
    bars: T,
    barsPerYear,
    groups: N,
    testGroups: k,
    splits: splits.length,
    pathSharpes,
    ...(paths.length ? { oosTotalReturn: { label: paths.length === 1 ? 'single path total return' : paths.length === 2 ? 'mean total return of 2 paths' : 'median path total return', value: q(pathReturns, 0.5) } } : {}),
    oosSharpe: { mean: pathSharpes.reduce((a, b) => a + b, 0) / Math.max(1, pathSharpes.length), p5: q(pathSharpes, 0.05), p50: med, p95: q(pathSharpes, 0.95) },
    details: { oosSharpeBand: { p5: q(pathSharpes, 0.05), p95: q(pathSharpes, 0.95) } },
    chosen,
    unmatchedTrainSplits,
    trainingActivity,
    pbo: pboOut,
    best: { ...(bestCol.perpExposure ? { perpExposure: bestCol.perpExposure } : {}), positionSizing: bestCol.positionSizing, params: bestCol.params, sharpe: bestCol.sharpe, trades: bestCol.trades, borderlineActivity: bestCol.borderlineActivity },
    deflatedSharpe: dsr,
    deflatedSharpeRawTrials: dsrRaw,
    runOnlyDeflatedSharpe,
    inheritedOnlyDeflatedSharpe,
    luckSharpe,
    minBtl,
    spa,
    vsHold,
    effectiveConfigs,
    configEffectiveN: effectiveConfigs,
    ledgerEffectiveTrials: nEff,
    oosBandIsDistribution,
    purge,
    selectionRule,
    requestedConfig,
    groupsTried,
    purgeCapped,
    fallbackBootstrap,
    fallbackAlpha,
    purgeSensitivity,
    warnings: [...sourceWarnings, ...bestCol.perpWarnings],
    trialStats,
    trialConfigurations,
    cumulativeTrials: Ntr,
    headline: { oosSharpeMedian: paths.length > 2 ? med : null, oosSharpeStatistic: { label: statisticLabel, value: statistic }, walkForwardOosSharpe: null, walkForwardEfficiency: null, dsr, deflation, pbo: P, pboAssessment, verdict, reasons },
  };
}
