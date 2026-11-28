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
 * One simplification, stated: positions are simulated over the whole sample, so a trade can open in a train
 * block and close in a test block. The purge (default: the strategy's longest lookback, capped) keeps that from
 * leaking into the selection; the per-bar returns of the test blocks are what they would have been live.
 */
import { type Candle, cpcvPaths, cpcvSplits, deflatedSharpe, expectedMaxSharpe, hansenSpa, minBacktestLength, moments, pbo, sharpeOf } from '@trader/shared';
import { runBacktest } from './engine.ts';
import { type OptimizeOptions, type SearchSpace, gridFromSpecs, product, spaceSize } from './optimize.ts';
import { mergeStats, statsOf, statsVariance, type TrialStats } from './trials.ts';
import type { Params, Strategy } from './types.ts';

export interface CpcvOptions extends Pick<OptimizeOptions, 'symbol' | 'tf' | 'config' | 'params' | 'priorTrials' | 'seed'> {
  space?: SearchSpace;
  /** N groups (default 6) */
  groups?: number;
  /** k test groups per split (default 2) */
  testGroups?: number;
  /** bars dropped before each test block (default 20) */
  purge?: number;
  /** fraction of all bars dropped after each test block (default 0.01) */
  embargo?: number;
  /** configs with fewer trades than this over the whole sample are left out (default 10) */
  minTrades?: number;
  /** cap on configs; a bigger grid is sampled (seeded). Default 200 */
  maxTrials?: number;
  onProgress?: (done: number, total: number) => void;
}

export type CpcvVerdict = 'likely-real' | 'inconclusive' | 'likely-overfit';

export interface CpcvResult {
  configs: number;
  gridSize: number;
  bars: number;
  barsPerYear: number;
  groups: number;
  testGroups: number;
  splits: number;
  /** annualised OOS Sharpe of each complete CPCV path */
  pathSharpes: number[];
  oosSharpe: { mean: number; p5: number; p50: number; p95: number };
  /** how often each config was the train-set winner */
  chosen: { params: Params; times: number }[];
  pbo: { pbo: number; degradationSlope: number; probLoss: number; combinations: number } | null;
  best: { params: Params; sharpe: number; trades: number } | null;
  deflatedSharpe: number | null;
  /** annualised Sharpe the best of N worthless configs reaches by luck */
  luckSharpe: number;
  minBtl: { years: number; haveYears: number; ok: boolean } | null;
  spa: { pValue: number; pLower: number; pUpper: number } | null;
  /**
   * The same questions against buy-and-hold instead of cash: beating cash on a rising market can be beta. A long
   * strategy that doesn't beat holding has not shown skill, whatever its Sharpe. `beats`: more return than holding
   * (SPA vs hold, p < 0.1), or a better Sharpe than holding on every CPCV path (the 5% path).
   */
  vsHold: { holdSharpe: number; spaPValue: number | null; beats: boolean } | null;
  trialStats: TrialStats;
  cumulativeTrials: number;
  headline: { oosSharpeMedian: number; dsr: number | null; pbo: number | null; verdict: CpcvVerdict; reasons: string[] };
}

const q = (xs: number[], p: number) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const i = (s.length - 1) * p;
  const lo = Math.floor(i);
  return s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (i - lo);
};

export function cpcv(candles: Candle[], strategy: Strategy<any>, opts: CpcvOptions): CpcvResult {
  const N = opts.groups ?? 6;
  const k = opts.testGroups ?? 2;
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
  const T = candles.length;
  const at = new Map(candles.map((c, i) => [c.time, i]));
  const cols: { params: Params; rets: Float64Array; trades: number; sharpe: number; srBar: number }[] = [];
  let barsPerYear = 0;
  sets.forEach((p, n) => {
    let r;
    try {
      r = runBacktest(candles, strategy, { ...opts, params: p, config: { ...opts.config, fast: true } } as any);
    } catch {
      return;
    }
    barsPerYear ||= r.metrics.barsPerYear;
    const rets = new Float64Array(T);
    let prev: number | null = null;
    for (const e of r.equity) {
      const i = at.get(e.time);
      if (i !== undefined && prev !== null && prev > 0) rets[i] = e.equity / prev - 1;
      prev = e.equity;
    }
    if (r.metrics.trades >= (opts.minTrades ?? 10)) cols.push({ params: p, rets, trades: r.metrics.trades, sharpe: r.metrics.sharpe, srBar: r.metrics.barsPerYear > 0 ? r.metrics.sharpe / Math.sqrt(r.metrics.barsPerYear) : 0 });
    opts.onProgress?.(n + 1, sets.length);
  });
  const ann = Math.sqrt(barsPerYear || 252);
  const trialStats = statsOf(cols.map((c) => c.srBar));
  const prior = opts.priorTrials && opts.priorTrials.n > 0 ? opts.priorTrials : undefined;
  const Ntr = sets.length + (prior?.n ?? 0);
  const reasons: string[] = [];

  const empty = (why: string): CpcvResult => ({
    configs: cols.length, gridSize, bars: T, barsPerYear, groups: N, testGroups: k, splits: 0, pathSharpes: [], oosSharpe: { mean: 0, p5: 0, p50: 0, p95: 0 }, chosen: [], pbo: null, best: null,
    deflatedSharpe: null, luckSharpe: 0, minBtl: null, spa: null, vsHold: null, trialStats, cumulativeTrials: Ntr, headline: { oosSharpeMedian: 0, dsr: null, pbo: null, verdict: 'inconclusive', reasons: [why] },
  });
  if (!cols.length) return empty(`no configuration made ${opts.minTrades ?? 10}+ trades`);

  // ---- CPCV paths
  const { splits, bounds } = cpcvSplits(T, { groups: N, testGroups: k, purge: opts.purge ?? 20, embargo: opts.embargo ?? 0.01 });
  const sliceRets = (c: (typeof cols)[number], ranges: [number, number][]) => ranges.flatMap(([a, b]) => Array.from(c.rets.subarray(a, b)));
  const pick = splits.map((s) => {
    let best = 0;
    let bestSr = -Infinity;
    cols.forEach((c, j) => {
      const sr = sharpeOf(sliceRets(c, s.train));
      if (sr > bestSr) [best, bestSr] = [j, sr];
    });
    return best;
  });
  const paths = cpcvPaths(splits, N);
  const pathSharpes = paths.map((use) => sharpeOf(use.flatMap((split, g) => Array.from(cols[pick[split]].rets.subarray(bounds[g][0], bounds[g][1])))) * ann);
  const tally = new Map<number, number>();
  for (const j of pick) tally.set(j, (tally.get(j) ?? 0) + 1);
  const chosen = [...tally].sort((a, b) => b[1] - a[1]).map(([j, times]) => ({ params: cols[j].params, times }));

  // ---- PBO, DSR, MinBTL, SPA on the matrix
  const matrix = Array.from({ length: T }, (_, t) => cols.map((c) => c.rets[t]));
  let pboOut: CpcvResult['pbo'] = null;
  if (cols.length >= 2 && T >= 64) {
    const r = pbo(matrix, 16);
    pboOut = { pbo: r.pbo, degradationSlope: r.degradationSlope, probLoss: r.probLoss, combinations: r.combinations };
  }
  const bestCol = cols.reduce((a, c) => (c.sharpe > a.sharpe ? c : a), cols[0]);
  const srVar = (prior ? statsVariance(mergeStats(prior, trialStats)) : null) ?? moments(cols.map((c) => c.srBar)).std ** 2;
  const dsr = deflatedSharpe(Array.from(bestCol.rets.subarray(1)), Ntr, srVar);
  const luckSharpe = expectedMaxSharpe(Ntr, srVar) * ann;
  const haveYears = barsPerYear > 0 ? T / barsPerYear : 0;
  const minBtl = bestCol.sharpe > 0 ? { years: minBacktestLength(Ntr, bestCol.sharpe), haveYears, ok: haveYears >= minBacktestLength(Ntr, bestCol.sharpe) } : null;
  let spa: CpcvResult['spa'] = null;
  try {
    const r = hansenSpa(matrix, { B: 500, seed: opts.seed ?? 7 });
    spa = { pValue: r.pValue, pLower: r.pLower, pUpper: r.pUpper };
  } catch {
    /* too short */
  }

  // ---- vs buy-and-hold
  const hold = candles.map((c, i) => (i > 0 && candles[i - 1].close > 0 ? c.close / candles[i - 1].close - 1 : 0));
  const holdSharpe = sharpeOf(hold.slice(1)) * ann;
  let vsHold: CpcvResult['vsHold'] = null;
  try {
    const r = hansenSpa(matrix.map((row, t) => row.map((x) => x - hold[t])), { B: 500, seed: (opts.seed ?? 7) + 1 });
    vsHold = { holdSharpe, spaPValue: r.pValue, beats: r.pValue < 0.1 || q(pathSharpes, 0.05) > holdSharpe };
  } catch {
    vsHold = { holdSharpe, spaPValue: null, beats: q(pathSharpes, 0.05) > holdSharpe };
  }

  // ---- headline
  const med = q(pathSharpes, 0.5);
  const P = pboOut?.pbo ?? null;
  if (P !== null) reasons.push(`PBO ${(P * 100).toFixed(0)}%: the in-sample winner ranks below median out of sample in ${(P * 100).toFixed(0)}% of ${pboOut!.combinations} splits`);
  if (dsr !== null) reasons.push(`Deflated Sharpe ${(dsr * 100).toFixed(0)}% against ${Ntr} trials (luck alone reaches SR ${luckSharpe.toFixed(2)})`);
  reasons.push(`CPCV: median OOS Sharpe ${med.toFixed(2)} over ${paths.length} paths (5–95%: ${q(pathSharpes, 0.05).toFixed(2)} to ${q(pathSharpes, 0.95).toFixed(2)})`);
  if (minBtl && !minBtl.ok) reasons.push(`MinBTL: ${Ntr} trials need ${minBtl.years.toFixed(1)} years of data for SR ${bestCol.sharpe.toFixed(2)} to mean anything; this sample has ${haveYears.toFixed(1)}`);
  if (spa) reasons.push(`Hansen SPA p = ${spa.pValue.toFixed(2)} for "some config beats cash"`);
  if (vsHold) reasons.push(`buy & hold Sharpe ${holdSharpe.toFixed(2)} on the same bars${vsHold.spaPValue !== null ? `; SPA vs hold p = ${vsHold.spaPValue.toFixed(2)}` : ''}${vsHold.beats ? '' : `: neither more return than holding nor a better Sharpe on every path (worst-5% path ${q(pathSharpes, 0.05).toFixed(2)}), so this may be beta`}`);
  let verdict: CpcvVerdict = 'inconclusive';
  if ((P !== null && P > 0.5) || (dsr !== null && dsr < 0.5) || med <= 0) verdict = 'likely-overfit';
  else if (P !== null && P < 0.2 && dsr !== null && dsr > 0.95 && med > 0 && (minBtl?.ok ?? false) && (vsHold?.beats ?? true)) verdict = 'likely-real';
  if (cols.length < 2) reasons.push('only one configuration traded: PBO needs a search to judge');

  return {
    configs: cols.length,
    gridSize,
    bars: T,
    barsPerYear,
    groups: N,
    testGroups: k,
    splits: splits.length,
    pathSharpes,
    oosSharpe: { mean: pathSharpes.reduce((a, b) => a + b, 0) / Math.max(1, pathSharpes.length), p5: q(pathSharpes, 0.05), p50: med, p95: q(pathSharpes, 0.95) },
    chosen,
    pbo: pboOut,
    best: { params: bestCol.params, sharpe: bestCol.sharpe, trades: bestCol.trades },
    deflatedSharpe: dsr,
    luckSharpe,
    minBtl,
    spa,
    vsHold,
    trialStats,
    cumulativeTrials: Ntr,
    headline: { oosSharpeMedian: med, dsr, pbo: P, verdict, reasons },
  };
}
