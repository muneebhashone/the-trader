import { type ReplayReport, compareReplay, loadRun, recordRun, searchFingerprint } from './manifest.ts';
import { Worker } from 'node:worker_threads';
import {
  allPortfolioStrategies,
  allStrategies,
  type BacktestConfig,
  conversionSeries,
  gridFromSpecs,
  loadHistory,
  type HistoryFeed,
  loadCsv,
  loadStrategyAssets,
  findStrategy,
  findPortfolioStrategy,
  type Objective,
  OBJECTIVES,
  type Params,
  resolveUniverse,
  type SearchSpace,
  type TrialStats,
  mergeStats,
  type ParamSpec,
  spaceSize,
  tradedInstrument,
  warmupBars,
  UNIVERSES,
} from '@trader/backtest';
import { dividendsFor, type FinancingData, historicalFinancing, type MarketHub } from '@trader/data';
import { type Candle, type Instrument, holmAdjustedPValues, isValidTf, resolveInstrument, tfSeconds } from '@trader/shared';
import { STRATEGY_DIRS } from './paths.ts';
import * as repo from './repo.ts';
import { loadedStrategyNames, priorTrials, recordTrials } from './trials-ledger.ts';
import { PIT_UNIVERSES, isPitSpec, resolvePitUniverse } from './pit-universe.ts';
import { membershipCoverage } from '@trader/backtest';
import { loadResearchHistory, researchCoverage, type ResearchCoverage } from './research-coverage.ts';
import { ResearchCostService, type ResearchCostReport } from './research-costs.ts';

export interface FinancingPayload {
  data: FinancingData;
  source: string;
  note?: string;
}

interface Registration { hypothesis: string; config: Params; declaredAt: string }
interface RegistrationTrial { runId: string | null; tf: string; trials: number; ranAt: string; inDeskDsr: boolean }

export interface BacktestJob {
  historyCoverage?: ResearchCoverage;
  costs?: ResearchCostReport;
  preRegistered?: Registration;
  registrationPrior?: RegistrationTrial[];
  mode: 'backtest' | 'optimize' | 'walkforward' | 'cpcv' | 'portfolio' | 'portfolio-optimize' | 'portfolio-walkforward';
  /** portfolio modes: candles per symbol */
  universe?: Record<string, Candle[]>;
  instruments?: Record<string, Instrument>;
  financingBySymbol?: Record<string, FinancingPayload>;
  inst?: Instrument;
  financing?: FinancingPayload;
  fx?: Record<string, Candle[]>;
  assets?: Record<string, Candle[]>;
  dividends?: { exTime: number; amount: number }[];
  dividendsBySymbol?: Record<string, { exTime: number; amount: number }[]>;
  strategy: string;
  strategyDir: string | string[];
  strategyPath?: string;
  symbol: string;
  tf: string;
  params: Params;
  config: BacktestConfig;
  candles: Candle[];
  dataWarnings?: string[];
  magnifier?: Candle[];
  audit?: boolean;
  space?: SearchSpace;
  objective?: Objective;
  minTrades?: number;
  maxDrawdown?: number;
  maxTrials?: number;
  walkForwardMaxTrials?: number;
  folds?: number;
  oosFraction?: number;
  anchored?: boolean;
  /** cpcv: N groups, k test groups, purge bars, embargo fraction */
  groups?: number;
  testGroups?: number;
  purge?: number;
  embargo?: number;
  /** multiple-testing ledger: trials already run on this data */
  priorTrials?: TrialStats;
  priorLoadedTrials?: TrialStats;
  ledgerContributorIds?: number[];
  excludedLedgerContributorIds?: number[];
  skipEmbeddedWalkForward?: boolean;
  force?: boolean;
  /** point-in-time universe membership (intervals, structured-clone safe) */
  membership?: { source: string; intervals: [string, [number, number][]][] };
}

export interface BacktestRequest {
  /** apply the cost calibration fitted from real broker fills (`trader calibrate --apply`) */
  force?: boolean;
  calibrated?: boolean;
  costMultiplier?: number;
  rebalance?: BacktestConfig['rebalance'];
  preRegistered?: Registration;
  excludeNotLoadedTrials?: boolean;
  mode?: BacktestJob['mode'];
  strategy: string;
  /** single-symbol modes */
  symbol?: string;
  /** portfolio modes: "@crypto" or "BTCUSDT,ETHUSDT,…" */
  universe?: string;
  /** model crypto as the perpetual swap with its historical funding */
  perp?: boolean;
  tf?: string;
  from?: number;
  to?: number;
  data?: { path: string };
  params?: Params;
  config?: Omit<BacktestConfig, 'magnifier' | 'tradeFrom' | 'fast' | 'publicBooks'>;
  magnify?: string;
  audit?: boolean;
  /** parameters to search (each over its min/max/step); others stay at `params` */
  optimize?: string[];
  objective?: Objective;
  minTrades?: number;
  maxDrawdown?: number;
  maxTrials?: number;
  folds?: number;
  oosFraction?: number;
  anchored?: boolean;
  /** cpcv mode: groups N (6), test groups k (2), purge bars (20), embargo fraction (0.01) */
  groups?: number;
  testGroups?: number;
  purge?: number;
  embargo?: number;
}

function declaredConfig(registration: Registration, specs: Record<string, ParamSpec>): Params {
  const config = registration.config;
  for (const [key, value] of Object.entries(config)) {
    const spec = Object.hasOwn(specs, key) ? specs[key] : undefined;
    const valid = spec && (spec.type === 'enum' ? spec.options?.includes(value as string | number) :
      typeof value === typeof spec.default && (typeof value !== 'number' || Number.isFinite(value)));
    if (!valid) throw new Error(`Invalid preRegistered.config parameter: ${key}`);
  }
  return { ...Object.fromEntries(Object.entries(specs).map(([key, spec]) => [key, spec.default])), ...config };
}

async function prepareTrials(job: BacktestJob, prior: ReturnType<typeof priorTrials> | undefined, sources: unknown, feeds: HistoryFeed[], excludeNotLoaded?: boolean, comparisonMainId?: number) {
  if (!prior) return undefined;
  const fingerprint = searchFingerprint(job, sources, feeds);
  let existing: ReturnType<typeof repo.trialIdentity>;
  try { existing = repo.trialIdentity(fingerprint); } catch { /* ledger is best effort */ }
  const contributors = prior.rows.filter(r => r.id !== existing?.id && r.id !== comparisonMainId);
  job.ledgerContributorIds = contributors.map(r => r.id);
  job.priorTrials = mergeStats(...contributors);
  if (job.preRegistered) {
    const symbolsKey = prior.key.slice(0, prior.key.lastIndexOf('@'));
    const inherited = new Set(job.ledgerContributorIds);
    job.registrationPrior = repo.trialsFor().filter(r => r.strategy === job.strategy && r.key.slice(0, r.key.lastIndexOf('@')) === symbolsKey)
      .sort((a, b) => a.time - b.time)
      .map(r => ({ runId: r.runId, tf: r.key.slice(r.key.lastIndexOf('@') + 1), trials: r.n, ranAt: new Date(r.time * 1000).toISOString(), inDeskDsr: inherited.has(r.id) }));
  }
  if (excludeNotLoaded) {
    const loaded = await loadedStrategyNames();
    job.priorLoadedTrials = mergeStats(...contributors.filter(r => loaded.has(r.strategy)));
    job.excludedLedgerContributorIds = contributors.filter(r => !loaded.has(r.strategy)).map(r => r.id);
  }
  return { fingerprint, existing };
}

function finishTrials(job: BacktestJob, id: string, syms: string[], range: [number, number], prior: ReturnType<typeof priorTrials> | undefined, identity: Awaited<ReturnType<typeof prepareTrials>>, out: any) {
  if (!prior || !identity) return undefined;
  const stats = out?.result?.trialStats as TrialStats | undefined;
  const duplicate = recordTrials(syms, job.tf, job.strategy, job.mode, ...range, stats, { fingerprint: identity.fingerprint, runId: id }, out?.result?.trialConfigurations) ?? identity.existing?.runId;
  const tested = stats?.n ?? 0;
  const added = duplicate ? 0 : tested;
  const inherited = job.priorTrials?.n ?? 0;
  const dsr = { myTrials: tested, inheritedTrials: inherited, myOnly: out?.result?.runOnlyDeflatedSharpe ?? null, inheritedOnly: out?.result?.inheritedOnlyDeflatedSharpe ?? null, headline: out?.result?.deflatedSharpe ?? null, ...(job.priorLoadedTrials ? { loadedStrategiesOnly: out?.result?.headline?.deflation?.loadedStrategiesOnly ?? out?.result?.loadedStrategiesOnlyDeflatedSharpe ?? null } : {}), label: 'Headline DSR uses the global ledger by design; sensitivities use this run or inherited trials alone. An identical rerun replaces its original contribution in the calculation.' };
  if (out?.result) out.trialDeflation = dsr;
  return { hypothesis: { strategy: job.strategy, symbols: syms, tf: job.tf, previous: prior.hypothesisStats.n, includingThisRun: prior.hypothesisStats.n + added }, desk: { previous: prior.stats.n, includingThisRun: prior.stats.n + added, rawUsedForDeflation: out?.result?.cumulativeTrials ?? null, effectiveUsedForDeflation: out?.result?.ledgerEffectiveTrials ?? null }, thisRun: added, testedThisRun: tested, myTrials: tested, inheritedTrials: inherited, ...(duplicate ? { rerunOf: duplicate, note: `rerun of ${duplicate}, no new trials` } : {}), label: 'My N is this strategy and dataset; desk N pools overlapping searches across strategies. Deflation uses the global desk ledger by design. This run counts distinct configurations once, not CPCV splits or walk-forward folds.' };
}

export class BacktestService {
  private running = 0;
  constructor(
    private hub: MarketHub,
    private onProgress: (id: string, p: { done: number; total: number }) => void = () => {},
    readonly costs = new ResearchCostService(),
  ) {}

  async strategies() {
    const { strategies, errors } = await allStrategies(STRATEGY_DIRS);
    const portfolios = await allPortfolioStrategies(STRATEGY_DIRS);
    return {
      dir: STRATEGY_DIRS[0],
      dirs: STRATEGY_DIRS,
      errors,
      objectives: OBJECTIVES,
      strategies: strategies.map((s) => ({ name: s.name, description: s.description, builtin: !!(s as any).builtin, params: s.params })),
      portfolioStrategies: portfolios.strategies.map((s) => ({ name: s.name, description: s.description, builtin: !!(s as any).builtin, params: s.params })),
      universes: {
        ...Object.fromEntries(Object.entries(UNIVERSES).map(([k, u]) => [k, { description: u.description, symbols: u.symbols }])),
        ...Object.fromEntries(Object.entries(PIT_UNIVERSES).map(([k, u]) => [k, { description: u.description, symbols: [] as string[], pointInTime: true }])),
      },
    };
  }

  private async researchCosts(req: BacktestRequest, instruments: Instrument[], feeds: HistoryFeed[]) {
    return this.costs.forBacktest(instruments, feeds, { ...req.config, costMultiplier: req.costMultiplier ?? req.config?.costMultiplier }, req.calibrated);
  }

  private async financing(inst: Instrument, candles: Candle[]): Promise<FinancingPayload | undefined> {
    if (!candles.length) return undefined;
    const h = await historicalFinancing(inst, candles[0].time, candles[candles.length - 1].time).catch(() => null);
    return h ? { data: h.data, source: h.source, note: h.note } : undefined;
  }

  private async runPortfolio(req: BacktestRequest, id: string, mode: BacktestJob['mode'], tf: string) {
    const selectedStrategy = await findPortfolioStrategy(req.strategy, STRATEGY_DIRS);
    if (req.preRegistered) {
      const config = declaredConfig(req.preRegistered, selectedStrategy.params);
      req = { ...req, params: config, preRegistered: { ...req.preRegistered, config } };
    }
    const pitSpec = isPitSpec(req.universe ?? '');
    if (pitSpec && req.from === undefined) req.from = Date.UTC(2008, 0, 1) / 1000;
    const pit = pitSpec ? await resolvePitUniverse(req.universe!, req.from!, req.to ?? Math.floor(Date.now() / 1000)) : undefined;
    const symbols = pit ? pit.symbols : resolveUniverse(req.universe ?? '');
    if (symbols.length < 2) throw new Error('a portfolio needs at least two symbols');
    if (symbols.length > 120)
      throw new Error(pit ? `${symbols.length} tickers were S&P 500 members in this window; use a sample here (e.g. @sp500-pit:100) — the CLI can load the full list` : 'at most 120 symbols per portfolio');
    const warmSpace = mode === 'portfolio' || req.preRegistered ? {} : gridFromSpecs(selectedStrategy, req.optimize?.length ? req.optimize : undefined, Object.fromEntries(Object.entries(req.params ?? {}).filter(([k]) => !req.optimize?.includes(k))));
    const defaults = Object.fromEntries(Object.entries(selectedStrategy.params).map(([k, v]) => [k, v.default]));
    const maxParams = { ...defaults, ...req.params, ...Object.fromEntries(Object.entries(warmSpace).filter(([, v]) => v.length).map(([k, v]) => [k, v.every(x => typeof x === 'number') ? Math.max(...(v as number[])) : v[0]])) };
    const requestedWarmup = Math.max(1, Math.ceil(selectedStrategy.warmup?.(maxParams) ?? 1)) * 3;
    const fetchFrom = req.from === undefined ? undefined : req.from - requestedWarmup * tfSeconds(tf) * 2;
    const fetch = (s: string, t: string, r: { from?: number; to?: number; limit?: number; prefer?: string }) => this.hub.getCandles(s, t, r);
    const universe: Record<string, Candle[]> = {};
    const skipped: string[] = [];
    const dataWarnings: string[] = [];
    const sources = new Set<string>();
    const candleFeeds: HistoryFeed[] = [];
    let next = 0;
    let loaded = 0;
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        while (next < symbols.length) {
          const s = symbols[next++];
          try {
            const r = await loadResearchHistory(fetch, s, tf, { from: fetchFrom, to: req.to, limit: fetchFrom === undefined ? 3000 : undefined }, req);
            if (r.candles.length < 30) throw new Error(`${r.candles.length} bars`);
            universe[resolveInstrument(s).symbol] = r.candles;
            r.sources.forEach((x) => sources.add(x));
            candleFeeds.push(...r.feeds);
            dataWarnings.push(...r.warnings);
          } catch (e) {
            skipped.push(`${s}: ${(e as Error).message.slice(0, 80)}`);
          }
          this.onProgress(id, { done: ++loaded, total: symbols.length, stage: 'loading' } as never);
        }
      }),
    );
    // Loaders finish in any order; restore the requested order (pairs-spread reads symbols[0] as the y leg).
    for (const s of symbols) {
      const k = resolveInstrument(s).symbol;
      if (k in universe) {
        const cs = universe[k];
        delete universe[k];
        universe[k] = cs;
      }
    }
    if (Object.keys(universe).length < 2) throw new Error(`not enough data: ${skipped.join('; ')}`);
    const span = timeSpan(universe);
    const warmupBySymbol = Object.fromEntries(Object.entries(universe).map(([symbol, cs]) => [symbol, req.from === undefined ? 0 : cs.filter(c => c.time < req.from!).length]));
    if (req.from !== undefined) for (const [symbol, count] of Object.entries(warmupBySymbol)) if (count < requestedWarmup) dataWarnings.push(`${symbol}: warm-up history limited to ${count} of ${requestedWarmup} requested bars.`);
    const { fx } = await conversionSeries(fetch, Object.keys(universe), ...span);
    const instruments = Object.fromEntries(Object.keys(universe).map((s) => [s, tradedInstrument(s, { perp: req.perp })]));
    const financingBySymbol: Record<string, FinancingPayload> = {};
    if (req.config?.financing !== false)
      for (const s of Object.keys(universe)) {
        const f = await this.financing(instruments[s], universe[s]);
        if (f) financingBySymbol[s] = f;
      }
    const dividendsBySymbol: Record<string, { exTime: number; amount: number }[]> = {};
    if (req.config?.dividends !== false)
      for (const s of Object.keys(universe)) {
        const cs = universe[s];
        const d = await dividendsFor(resolveInstrument(s), cs[0].time, cs[cs.length - 1].time + 86400);
        if (d.length) dividendsBySymbol[s] = d;
      }
    let space: SearchSpace | undefined;
    if (mode !== 'portfolio') {
      const { strategies } = await allPortfolioStrategies(STRATEGY_DIRS);
      const st = strategies.find((x) => x.name === req.strategy);
      if (!st) throw new Error(`unknown portfolio strategy ${req.strategy}`);
      space = req.preRegistered ? Object.fromEntries(Object.entries(req.preRegistered.config).map(([k, v]) => [k, [v]])) : gridFromSpecs(st, req.optimize?.length ? req.optimize : undefined, Object.fromEntries(Object.entries(req.params ?? {}).filter(([k]) => !req.optimize?.includes(k))));
    }
    const { report: costs, ...executionCosts } = await this.researchCosts(req, Object.values(instruments), candleFeeds);
    const job: BacktestJob = {
      mode,
      costs,
      strategy: req.strategy,
      preRegistered: req.preRegistered,
      force: req.force,
      strategyDir: STRATEGY_DIRS,
      strategyPath: selectedStrategy.source,
      symbol: '',
      tf,
      params: req.params ?? {},
      config: { ...(req.config ?? {}), tradeFrom: req.from ?? 0, costMultiplier: req.costMultiplier ?? req.config?.costMultiplier, ...executionCosts },
      candles: [],
      universe,
      instruments,
      financingBySymbol,
      dividendsBySymbol,
      fx,
      audit: req.audit,
      space,
      objective: req.objective,
      minTrades: req.minTrades,
      maxDrawdown: req.maxDrawdown,
      maxTrials: Math.min(req.maxTrials ?? 300, 2000),
      walkForwardMaxTrials: Math.min(req.maxTrials ?? 300, 2000),
      folds: req.folds,
      oosFraction: req.oosFraction,
      anchored: req.anchored,
      groups: req.groups, testGroups: req.testGroups, purge: req.purge, embargo: req.embargo,
    };
    const syms = Object.keys(universe);
    const range: [number, number] = [req.from === undefined ? span[0] : Math.max(span[0], req.from), span[1]];
    // PIT members intentionally enter and leave. Other portfolios need each requested constituent.
    const samples = pit ? [[...new Map(Object.values(universe).flat().map(c => [c.time, c])).values()].sort((a, b) => a.time - b.time)]
      : symbols.map(s => universe[resolveInstrument(s).symbol] ?? []);
    job.historyCoverage = samples.map(cs => researchCoverage(cs, tf, req)).reduce((worst, next) => next.fraction < worst.fraction ? next : worst);
    if (!pit) job.historyCoverage.note += ' For the portfolio this shows the least-covered requested constituent.';
    if (pit) job.membership = { source: pit.mem.source, intervals: [...pit.mem.intervals] };
    const coverage = pit ? membershipCoverage(pit.mem, pit.symbols, universe, req.from!, req.to ?? Math.floor(Date.now() / 1000)) : undefined;
    const prior = mode !== 'portfolio' || req.preRegistered ? priorTrials(syms, tf, ...range, req.strategy) : undefined;
    candleFeeds.sort((a, b) => a.symbol.localeCompare(b.symbol) || a.from - b.from);
    const identity = await prepareTrials(job, prior, [...sources], candleFeeds, req.excludeNotLoadedTrials);
    const out = await this.spawn(job, id);
    const trials = finishTrials(job, id, syms, range, prior, identity, out);
    const manifest = this.record(id, req, job, out, [...sources], candleFeeds);
    return { id, manifest, sources: [...sources], candleFeeds, costs, warnings: [...dataWarnings.sort(), ...costs.warnings], warmup: { barsBySymbol: warmupBySymbol, requestedBars: req.from === undefined ? 0 : requestedWarmup, tradingFrom: range[0] }, trials, coverage, pointInTime: pit?.mem.source, skipped, symbols: Object.keys(universe), gridSize: space ? spaceSize(space) : undefined, ...out };
  }

  /** Write the run manifest (never fails the run: a manifest that can't be written is reported, not thrown). */
  private record(id: string, req: unknown, job: BacktestJob, out: any, sources?: unknown, candleFeeds?: HistoryFeed[]) {
    try {
      return recordRun(id, req, job, out, { sources, candleFeeds });
    } catch (e) {
      return { error: `manifest not written: ${(e as Error).message}` };
    }
  }

  /** Re-run a recorded job and check the result matches bit for bit. The trials ledger is not touched. */
  async replay(id: string): Promise<ReplayReport> {
    const { manifest, job } = loadRun(id);
    if (this.running >= 2) throw new Error('two backtests are already running — wait for one to finish');
    const out = await this.spawn(job, `${id}-replay`);
    return compareReplay(manifest, out);
  }

  private async spawn(job: BacktestJob, id: string): Promise<any> {
    this.running++;
    try {
      return await new Promise<any>((resolve, reject) => {
        const w = new Worker(new URL('./backtest-worker.ts', import.meta.url), { workerData: job, execArgv: ['--import', 'tsx'] });
        const timer = setTimeout(() => {
          w.terminate();
          reject(new Error('backtest timed out after 10 minutes — narrow the grid, the universe or the date range'));
        }, 600_000);
        w.on('message', (m) => {
          if (m.progress) this.onProgress(id, m.progress);
          else if (m.done) {
            clearTimeout(timer);
            resolve(m.done);
            w.terminate();
          } else if (m.error) {
            clearTimeout(timer);
            reject(new Error(m.error));
            w.terminate();
          }
        });
        w.on('error', (e) => {
          clearTimeout(timer);
          reject(e);
        });
      });
    } finally {
      this.running--;
    }
  }

  async run(req: BacktestRequest, id = String(Date.now())) {
    const mode = req.mode ?? (req.preRegistered && req.universe ? 'portfolio' : 'backtest');
    if (req.preRegistered !== undefined) {
      const r = req.preRegistered;
      if (req.optimize !== undefined || (mode !== 'backtest' && mode !== 'portfolio' && mode !== 'cpcv')) throw new Error('preRegistered runs one declared configuration and cannot be combined with optimize or a search mode.');
      if (req.params !== undefined) throw new Error('Put strategy parameters in preRegistered.config.');
      if (!r || typeof r.hypothesis !== 'string' || !r.hypothesis.trim() || !r.config || typeof r.config !== 'object' || Array.isArray(r.config) || typeof r.declaredAt !== 'string') {
        throw new Error('preRegistered requires a hypothesis, a strategy config object and a declaredAt ISO date or timestamp.');
      }
      const date = Date.parse(r.declaredAt);
      const now = Date.now();
      if (!/^\d{4}-\d{2}-\d{2}(?:T.*(?:Z|[+-]\d{2}:\d{2}))?$/.test(r.declaredAt) || !Number.isFinite(date) || date > now + 600_000 ||
          new Date(Date.parse(r.declaredAt.slice(0, 10))).toISOString().slice(0, 10) !== r.declaredAt.slice(0, 10)) {
        throw new Error(`preRegistered.declaredAt must be a valid ISO date or timestamp no more than 10 minutes ahead of server time (${new Date(now).toISOString()}).`);
      }
      req = { ...req, preRegistered: { hypothesis: r.hypothesis.trim(), config: r.config, declaredAt: new Date(date).toISOString() } };
    }
    const rebalance = req.rebalance ?? req.config?.rebalance;
    if (rebalance !== undefined && rebalance !== 'none' && rebalance !== 'daily' && rebalance !== 'weekly') throw new Error('rebalance must be none, daily or weekly');
    const tf = req.tf ?? '1d';
    const costMultiplier = req.costMultiplier ?? req.config?.costMultiplier;
    if (costMultiplier !== undefined && (!Number.isFinite(costMultiplier) || costMultiplier < 0)) throw new Error('costMultiplier must be a finite non-negative number');
    if (!isValidTf(tf)) throw new Error(`invalid timeframe ${tf}`);
    if (this.running >= 2) throw new Error('two backtests are already running — wait for one to finish');
    if (mode.startsWith('portfolio') || (mode === 'cpcv' && req.universe)) {
      if (rebalance && rebalance !== 'none') throw new Error('Portfolio exposure follows the strategy’s rebalance schedule. The perp rebalance option applies to single-symbol runs.');
      if (!req.strategy || !req.universe) throw new Error('strategy and universe required');
      return this.runPortfolio(req, id, mode, tf);
    }
    if (!req.strategy || !req.symbol) throw new Error('strategy and symbol required');
    const inst = resolveInstrument(req.symbol);
    const fetch = (s: string, t: string, r: { from?: number; to?: number; limit?: number; prefer?: string }) => this.hub.getCandles(s, t, r);
    const own = req.data ? loadCsv(req.data.path, tf) : undefined;
    const fullDailyCrypto = mode === 'cpcv' && tf === '1d' && inst.market === 'crypto' && !!inst.sources.binance && !own;
    const historyStart = Date.UTC(2017, 0, 1) / 1000;
    const effectiveFrom = fullDailyCrypto && req.from === undefined ? historyStart : req.from;
    const strategy = await findStrategy(req.strategy, STRATEGY_DIRS);
    if (req.preRegistered) {
      const config = declaredConfig(req.preRegistered, strategy.params);
      req = { ...req, params: config, preRegistered: { ...req.preRegistered, config } };
    }
    const preliminarySpace = mode === 'backtest' || req.preRegistered ? {} : gridFromSpecs(strategy, req.optimize?.length ? req.optimize : undefined, Object.fromEntries(Object.entries(req.params ?? {}).filter(([k]) => !req.optimize?.includes(k))));
    const defaults = Object.fromEntries(Object.entries(strategy.params).map(([k, v]) => [k, v.default]));
    const maxParams = { ...defaults, ...req.params, ...Object.fromEntries(Object.entries(preliminarySpace).filter(([, v]) => v.length).map(([k, v]) => [k, v.every(x => typeof x === 'number') ? Math.max(...(v as number[])) : v[0]])) };
    const requestedWarmup = Math.max(warmupBars(strategy, { ...defaults, ...req.params }), warmupBars(strategy, maxParams)) * 3;
    // Extra calendar time allows for market closures; only actual bars count as warm-up.
    const fetchFrom = req.from === undefined ? effectiveFrom : req.from - requestedWarmup * tfSeconds(tf) * 2;
    const { candles, sources, feeds: candleFeeds, warnings: historyWarnings } = own ? { candles: own.candles.filter(c => (fetchFrom === undefined || c.time >= fetchFrom) && (req.to === undefined || c.time <= req.to)), sources: [own.source], feeds: [], warnings: own.warnings } : await loadResearchHistory(fetch, inst.symbol, tf, { from: fetchFrom, to: req.to, limit: fetchFrom === undefined ? 5000 : undefined }, req);
    const warmupUsed = req.from === undefined ? 0 : candles.filter(c => c.time < req.from!).length;
    if (candles.length - warmupUsed < (own ? 2 : 50)) throw new Error(`only ${candles.length - warmupUsed} ${tf} bars of ${inst.display} available — choose a longer range or a higher timeframe`);
    if (req.from !== undefined && warmupUsed < requestedWarmup) historyWarnings.push(`Warm-up history limited: ${warmupUsed} bars available; ${requestedWarmup} requested.`);
    const assets = await loadStrategyAssets(fetch, strategy, tf, candles);
    let magnifier: Candle[] | undefined;
    if (req.magnify) {
      if (!(tfSeconds(req.magnify) < tfSeconds(tf))) throw new Error('the magnifier timeframe must be lower than the test timeframe');
      magnifier = (await loadHistory(fetch, inst.symbol, req.magnify, { from: candles[0].time, to: candles[candles.length - 1].time + tfSeconds(tf) })).candles;
    }
    let space: SearchSpace | undefined;
    if (mode !== 'backtest') {
      const { strategies } = await allStrategies(STRATEGY_DIRS);
      const s = strategies.find((x) => x.name === req.strategy);
      if (!s) throw new Error(`unknown strategy ${req.strategy}`);
      space = req.preRegistered ? Object.fromEntries(Object.entries(req.preRegistered.config).map(([k, v]) => [k, [v]])) : gridFromSpecs(s, req.optimize?.length ? req.optimize : undefined, Object.fromEntries(Object.entries(req.params ?? {}).filter(([k]) => !req.optimize?.includes(k))));
    }
    const traded = tradedInstrument(inst.symbol, { perp: req.perp });
    if (rebalance && rebalance !== 'none' && !traded.perp) throw new Error('daily and weekly exposure rebalancing require a perpetual instrument');
    const { fx } = await conversionSeries(fetch, [inst.symbol], candles[0].time, candles[candles.length - 1].time);
    const financing = req.config?.financing === false ? undefined : await this.financing(traded, candles);
    const dividends = req.config?.dividends === false ? [] : await dividendsFor(inst, candles[0].time, candles[candles.length - 1].time + 86400);
    const { report: costs, ...executionCosts } = await this.researchCosts(req, [traded], candleFeeds);
    const job: BacktestJob = {
      mode,
      costs,
      inst: traded,
      fx,
      financing,
      dividends,
      strategy: req.strategy,
      preRegistered: req.preRegistered,
      force: req.force,
      strategyDir: STRATEGY_DIRS,
      strategyPath: (strategy as { source?: string }).source,
      symbol: inst.symbol,
      tf,
      params: req.params ?? {},
      config: { ...(req.config ?? {}), tradeFrom: warmupUsed, ...(rebalance !== undefined ? { rebalance: rebalance === 'none' ? undefined : rebalance } : {}), costMultiplier: req.costMultiplier ?? req.config?.costMultiplier, ...executionCosts },
      candles,
      dataWarnings: historyWarnings,
      assets,
      magnifier,
      audit: req.audit,
      space,
      objective: req.objective,
      minTrades: req.minTrades,
      maxDrawdown: req.maxDrawdown,
      maxTrials: mode === 'cpcv' ? Math.min(req.maxTrials ?? 200, 500) : Math.min(req.maxTrials ?? 1000, 5000),
      walkForwardMaxTrials: Math.min(req.maxTrials ?? 1000, 5000),
      folds: req.folds,
      oosFraction: req.oosFraction,
      anchored: req.anchored,
      groups: req.groups,
      testGroups: req.testGroups,
      purge: req.purge,
      embargo: req.embargo,
    };
    const range: [number, number] = [candles[warmupUsed].time, candles[candles.length - 1].time];
    job.historyCoverage = researchCoverage(candles.slice(warmupUsed), tf, req);
    const prior = mode !== 'backtest' || req.preRegistered ? priorTrials([inst.symbol], tf, ...range, req.strategy) : undefined;
    const identity = await prepareTrials(job, prior, sources, candleFeeds, req.excludeNotLoadedTrials);
    const out = await this.spawn(job, id);
    const trials = finishTrials(job, id, [inst.symbol], range, prior, identity, out);
    const manifest = this.record(id, req, job, out, sources, candleFeeds);
    let fullHistoryComparison: Record<string, unknown> | undefined;
    if (fullDailyCrypto && req.from !== undefined && req.from > historyStart) {
      try {
        const full = await loadHistory(fetch, inst.symbol, tf, { from: historyStart, to: req.to, prefer: candleFeeds[0]?.venue ?? undefined });
        if (JSON.stringify([...full.sources].sort()) !== JSON.stringify([...sources].sort())) throw new Error(`full-history source ${full.sources.join(', ')} differs from requested-window source ${sources.join(', ')}`);
        if (full.candles.length <= candles.length - warmupUsed) fullHistoryComparison = { available: false, reason: 'The same source returned no additional earlier closed bars.', sources: full.sources };
        else {
          const fullRange: [number, number] = [full.candles[0].time, full.candles.at(-1)!.time];
          const [fullFx, fullFinancing, fullAssets, fullDividends] = await Promise.all([conversionSeries(fetch, [inst.symbol], ...fullRange), req.config?.financing === false ? Promise.resolve(undefined) : this.financing(traded, full.candles), loadStrategyAssets(fetch, strategy, tf, full.candles), req.config?.dividends === false ? Promise.resolve([]) : dividendsFor(inst, fullRange[0], fullRange[1] + 86400)]);
          const fullPrior = priorTrials([inst.symbol], tf, ...fullRange, req.strategy);
          // The diagnostic tests the same configs: replace the main run's ledger contribution
          // in its DSR calculation, rather than counting both windows as independent searches.
          const mainEntry = identity ? repo.trialIdentity(identity.fingerprint) : undefined;
          const fullJob: BacktestJob = { ...job, historyCoverage: researchCoverage(full.candles, tf, { to: req.to }), candles: full.candles, config: { ...job.config, tradeFrom: 0 }, fx: fullFx.fx, financing: fullFinancing, assets: fullAssets, dividends: fullDividends, skipEmbeddedWalkForward: true };
          const fullIdentity = await prepareTrials(fullJob, fullPrior, full.sources, full.feeds, req.excludeNotLoadedTrials, mainEntry?.id);
          const fullOut = await this.spawn(fullJob, `${id}-full-history`);
          // This diagnostic repeats the same configuration search, so it is not added a second time.
          if (!out?.result?.trialStats?.n && fullOut?.result?.trialStats?.n) {
            recordTrials([inst.symbol], tf, req.strategy, 'cpcv-full-history-comparison', ...fullRange, fullOut.result.trialStats, { fingerprint: fullIdentity!.fingerprint, runId: `${id}-full-history` }, fullOut.result.trialConfigurations);
          }
          fullHistoryComparison = { available: true, source: full.sources, candleFeeds: full.feeds, range: fullRange, bars: full.candles.length, paths: fullOut.result.pathSharpes.length, verdict: fullOut.result.headline.verdict, reasons: fullOut.result.headline.reasons, groups: fullOut.result.groups, testGroups: fullOut.result.testGroups, purgeCapped: fullOut.result.purgeCapped, trials: fullOut.result.trialStats.n, fallbackAlpha: fullOut.result.fallbackAlpha, note: 'Actual separate CPCV on available full history, with the same settings; extend the requested start date to use it. The same configuration search is counted once per request; this comparison is diagnostic and adds no trials when the main run recorded them. If the main run tested nothing, eligible comparison trials are recorded.' };
        }
      } catch (e) { fullHistoryComparison = { available: false, reason: `Full-history comparison unavailable: ${(e as Error).message}` }; }
    }
    if (fullDailyCrypto && req.from !== undefined && req.from <= historyStart) fullHistoryComparison = { available: true, source: sources, range, bars: candles.length, paths: out?.result?.pathSharpes?.length ?? 0, groups: out?.result?.groups, testGroups: out?.result?.testGroups, note: 'The requested start already covers the full available history requested from 2017; this is the current run, not an additional search.' };
    const alphaTests = [
      { test: 'requested-window', alpha: out?.result?.fallbackAlpha },
      { test: 'full-history-comparison', alpha: fullHistoryComparison?.fallbackAlpha },
    ].flatMap(({ test, alpha }) => typeof alpha?.pValue === 'number' && typeof alpha.effectiveAdjustedPValue === 'number'
      ? [{ test, rawPValue: alpha.pValue as number, effectiveAdjustedPValue: alpha.effectiveAdjustedPValue as number }] : []);
    const holm = alphaTests.length > 1 ? holmAdjustedPValues(alphaTests.map(a => a.effectiveAdjustedPValue)) : null;
    const fallbackAlphaFamily = holm ? {
      label: 'Supplementary Holm step-down correction across the alpha tests reported together, applied after each test’s effective-N correction. The CPCV verdict still uses desk-ledger DSR and the existing CPCV checks.',
      tests: alphaTests.map((a, i) => ({ ...a, holmAdjustedPValue: holm[i] })),
    } : undefined;
    const warnings = [...historyWarnings, ...costs.warnings];
    if (fullDailyCrypto && !sources.some(s => /binance/i.test(s))) warnings.push(`Binance history unavailable; ${sources.join(', ')} answered instead.`);
    if (fullHistoryComparison?.available === false) warnings.push(String(fullHistoryComparison.reason));
    return { id, manifest, sources, candleFeeds, source: own?.source, costs, warnings, bars: candles.length - warmupUsed, warmup: { bars: warmupUsed, requestedBars: req.from === undefined ? 0 : requestedWarmup, tradingFrom: range[0] }, trials, fullHistoryComparison, fallbackAlphaFamily, history: fullDailyCrypto ? { requestedFrom: req.from ?? null, loadedFrom: range[0], default: req.from === undefined ? 'Full available daily history requested from 2017-01-01.' : 'Requested start preserved.' } : undefined, gridSize: space ? spaceSize(space) : undefined, candles: mode === 'backtest' ? candles : undefined, financingSource: financing?.source, ...out };
  }
}

/** [first, last] bar time across a universe, without spreading huge arrays into Math.min (stack overflow). */
function timeSpan(u: Record<string, Candle[]>): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const cs of Object.values(u)) {
    if (!cs.length) continue;
    lo = Math.min(lo, cs[0].time);
    hi = Math.max(hi, cs[cs.length - 1].time);
  }
  return [lo, hi];
}
