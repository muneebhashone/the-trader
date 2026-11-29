/**
 * Research-integrity maths: is a backtested edge real, or the best of many tries?
 *
 *  - cpcvSplits: combinatorial purged cross-validation splits (López de Prado, AFML ch. 12). N groups, every
 *    choice of k test groups; train bars within `purge` bars before a test block and `embargo` after it are
 *    dropped, so no label horizon leaks across the boundary.
 *  - cpcvPaths: assembles φ = k/N · C(N,k) full out-of-sample backtest paths from the splits.
 *  - pbo: probability of backtest overfitting by CSCV (Bailey, Borwein, López de Prado, Zhu 2014): how often
 *    the in-sample best configuration ranks below the median out of sample.
 *  - minBacktestLength: the years of data needed before a Sharpe found among N trials means anything
 *    (Bailey, Borwein, López de Prado, Zhu 2014, "Pseudo-mathematics and financial charlatanism").
 *  - hansenSpa: Hansen's (2005) superior predictive ability test, consistent version, stationary bootstrap
 *    (Politis & Romano 1994): can ANY of the M strategies beat the benchmark, after accounting for the search?
 */
import { EULER_GAMMA, normInv, seededRng } from './quant.ts';

export interface CpcvSplit {
  /** indices of the test groups */
  testGroups: number[];
  /** [start, end) bar ranges */
  test: [number, number][];
  train: [number, number][];
}

/** n choose k */
export function choose(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
  return Math.round(r);
}

function combinations(n: number, k: number): number[][] {
  const out: number[][] = [];
  const cur: number[] = [];
  const rec = (start: number) => {
    if (cur.length === k) return void out.push([...cur]);
    for (let i = start; i < n; i++) {
      cur.push(i);
      rec(i + 1);
      cur.pop();
    }
  };
  rec(0);
  return out;
}

/** Group boundaries: N near-equal contiguous blocks of [0, nBars). */
export function groupBounds(nBars: number, groups: number): [number, number][] {
  return Array.from({ length: groups }, (_, g) => [Math.floor((g * nBars) / groups), Math.floor(((g + 1) * nBars) / groups)] as [number, number]);
}

export function cpcvSplits(nBars: number, opts: { groups: number; testGroups: number; purge?: number; embargo?: number }): { splits: CpcvSplit[]; paths: number; bounds: [number, number][] } {
  const { groups: N, testGroups: k } = opts;
  if (!(N >= 2 && k >= 1 && k < N)) throw new Error('need groups ≥ 2 and 1 ≤ testGroups < groups');
  const purge = Math.max(0, Math.floor(opts.purge ?? 0));
  const embargo = Math.max(0, Math.ceil((opts.embargo ?? 0) * nBars));
  const bounds = groupBounds(nBars, N);
  const splits = combinations(N, k).map((tg) => {
    const test = tg.map((g) => bounds[g]);
    const blocked = new Uint8Array(nBars);
    for (const [a, b] of test) for (let i = Math.max(0, a - purge); i < Math.min(nBars, b + embargo); i++) blocked[i] = 1;
    const train: [number, number][] = [];
    let s = -1;
    for (let i = 0; i <= nBars; i++) {
      const free = i < nBars && !blocked[i];
      if (free && s < 0) s = i;
      if (!free && s >= 0) {
        train.push([s, i]);
        s = -1;
      }
    }
    return { testGroups: tg, test, train };
  });
  return { splits, paths: (k / N) * choose(N, k), bounds };
}

/**
 * The φ backtest paths: each group is tested in C(N-1, k-1) splits; path p takes, for every group, the p-th split
 * that tests it. Returns, per path, the split index used for each group.
 */
export function cpcvPaths(splits: CpcvSplit[], groups: number): number[][] {
  const per = Array.from({ length: groups }, () => [] as number[]);
  splits.forEach((s, i) => s.testGroups.forEach((g) => per[g].push(i)));
  const nPaths = Math.min(...per.map((x) => x.length));
  return Array.from({ length: nPaths }, (_, p) => per.map((x) => x[p]));
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const sd = (xs: number[]) => {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1));
};
/** per-bar Sharpe of a return series (0 when flat) */
export const sharpeOf = (xs: number[]) => {
  const s = sd(xs);
  return s > 0 ? mean(xs) / s : 0;
};

export interface PboResult {
  pbo: number;
  /** logits λ = ln(ω / (1 - ω)), ω = relative OOS rank of the IS-best configuration, one per combination */
  logits: number[];
  /** slope of OOS Sharpe on IS Sharpe of the chosen config: < 0 means the harder you optimise, the worse it gets */
  degradationSlope: number;
  /** share of combinations where the IS-best configuration lost money out of sample */
  probLoss: number;
  combinations: number;
}

/**
 * CSCV. `matrix` is T × M (rows = bars, columns = configurations, values = per-bar returns). The rows are cut
 * into S blocks; every half-and-half recombination is one IS/OOS split.
 */
export function pbo(matrix: number[][], S = 16): PboResult {
  const T = matrix.length;
  const M = matrix[0]?.length ?? 0;
  if (M < 2 || T < S * 2) throw new Error(`PBO needs ≥ 2 configurations and ≥ ${S * 2} bars`);
  if (S % 2) S -= 1;
  const bounds = groupBounds(T, S);
  // per block, per config: n, Σx, Σx² — a block set's Sharpe is then O(S) instead of a pass over the rows
  const n = bounds.map(([a, b]) => b - a);
  const sum = bounds.map(([a, b]) => Array.from({ length: M }, (_, c) => { let x = 0; for (let t = a; t < b; t++) x += matrix[t][c]; return x; }));
  const sq = bounds.map(([a, b]) => Array.from({ length: M }, (_, c) => { let x = 0; for (let t = a; t < b; t++) x += matrix[t][c] ** 2; return x; }));
  const stat = (c: number, blocks: number[]) => {
    let N = 0, s1 = 0, s2 = 0;
    for (const b of blocks) { N += n[b]; s1 += sum[b][c]; s2 += sq[b][c]; }
    const m = s1 / N;
    const v = N > 1 ? (s2 - N * m * m) / (N - 1) : 0;
    return { mean: m, sr: v > 1e-30 ? m / Math.sqrt(v) : 0 };
  };
  const logits: number[] = [];
  const isSr: number[] = [];
  const oosSr: number[] = [];
  let losses = 0;
  for (const is of combinations(S, S / 2)) {
    const set = new Set(is);
    const oos = [...Array(S).keys()].filter((b) => !set.has(b));
    const srIs = Array.from({ length: M }, (_, c) => stat(c, is).sr);
    const srOos = Array.from({ length: M }, (_, c) => stat(c, oos).sr);
    let best = 0;
    for (let c = 1; c < M; c++) if (srIs[c] > srIs[best]) best = c;
    // relative rank of the IS winner among OOS performances, in (0, 1)
    const below = srOos.filter((x) => x < srOos[best]).length;
    const ties = srOos.filter((x) => x === srOos[best]).length;
    const w = (below + (ties + 1) / 2) / (M + 1);
    logits.push(Math.log(w / (1 - w)));
    isSr.push(srIs[best]);
    oosSr.push(srOos[best]);
    if (stat(best, oos).mean < 0) losses++;
  }
  const mx = mean(isSr);
  const my = mean(oosSr);
  const cov = isSr.reduce((a, x, i) => a + (x - mx) * (oosSr[i] - my), 0);
  const varx = isSr.reduce((a, x) => a + (x - mx) ** 2, 0);
  return { pbo: logits.filter((l) => l <= 0).length / logits.length, logits, degradationSlope: varx > 0 ? cov / varx : 0, probLoss: losses / logits.length, combinations: logits.length };
}

/**
 * MinBTL: years of data needed so that the best of `trials` independent zero-skill tries is not expected to show
 * an annualised Sharpe of `targetSharpe` (Bailey et al. 2014, eq. 4).
 */
export function minBacktestLength(trials: number, targetSharpe: number): number {
  if (trials <= 1 || !(targetSharpe > 0)) return 0;
  const e = (1 - EULER_GAMMA) * normInv(1 - 1 / trials) + EULER_GAMMA * normInv(1 - 1 / (trials * Math.E));
  return (e / targetSharpe) ** 2;
}

export interface SpaResult {
  /** consistent SPA p-value: small = at least one strategy truly beats the benchmark */
  pValue: number;
  /** lower (liberal) and upper (conservative) bounds Hansen also reports */
  pLower: number;
  pUpper: number;
  stat: number;
  best: number;
}

/**
 * Holm step-down adjusted p-values, returned in input order. Accepts p-values
 * already adjusted within each hypothesis, for an additional family correction.
 */
export function holmAdjustedPValues(pValues: number[]): number[] {
  const sorted = pValues.map((p, index) => ({ p, index })).sort((a, b) => a.p - b.p);
  const adjusted = new Array<number>(sorted.length);
  let previous = 0;
  for (const [rank, { p, index }] of sorted.entries()) {
    previous = Math.max(previous, Math.min(1, p * (sorted.length - rank)));
    adjusted[index] = previous;
  }
  return adjusted;
}

/** Stationary-bootstrap indices (Politis & Romano): blocks of geometric length with mean `blockLen`, wrapping. */
function stationaryIndices(T: number, blockLen: number, rnd: () => number): Int32Array {
  const idx = new Int32Array(T);
  const q = 1 / Math.max(1, blockLen);
  let cur = Math.floor(rnd() * T);
  for (let t = 0; t < T; t++) {
    if (t > 0) cur = rnd() < q ? Math.floor(rnd() * T) : (cur + 1) % T;
    idx[t] = cur;
  }
  return idx;
}

/**
 * Paired daily stationary bootstrap for the OLS intercept against buy-and-hold.
 * Refit beta in every draw and center the draw's alpha under the zero-alpha null.
 */
export function betaMatchedAlphaBootstrap(strategy: number[], hold: number[], blockLength: number, seed = 7, samples = 1999) {
  const n = strategy.length;
  if (hold.length !== n || !Number.isFinite(blockLength) || blockLength < 1 || n < Math.max(30, 2 * blockLength) ||
      !strategy.every(Number.isFinite) || !hold.every(Number.isFinite)) return null;
  const fit = (indices: Int32Array) => {
    let x = 0, y = 0, xx = 0, xy = 0;
    for (const i of indices) {
      x += hold[i]; y += strategy[i]; xx += hold[i] ** 2; xy += hold[i] * strategy[i];
    }
    const variance = xx - x * x / n;
    if (!(variance > 0)) return null;
    const beta = (xy - x * y / n) / variance;
    return { beta, dailyAlpha: (y - beta * x) / n };
  };
  const observed = fit(Int32Array.from({ length: n }, (_, i) => i));
  if (!observed) return null;
  const rnd = seededRng(seed);
  let valid = 0, extreme = 0;
  for (let i = 0; i < samples; i++) {
    const draw = fit(stationaryIndices(n, blockLength, rnd));
    if (!draw) continue;
    valid++;
    if (draw.dailyAlpha - observed.dailyAlpha >= observed.dailyAlpha) extreme++;
  }
  if (valid < samples * 0.9) return null;
  return { ...observed, pValue: (extreme + 1) / (valid + 1), samples: valid };
}

/**
 * Hansen SPA. `diffs` is T × M: strategy m's per-bar performance minus the benchmark's (e.g. returns minus 0 for
 * "beats cash", or minus buy-and-hold). H0: no strategy beats the benchmark in expectation.
 * With `regressor` (a T-long benchmark return series), `diffs` are raw returns and each model's statistic is its
 * OLS alpha against the regressor, α = r̄ − β̂·h̄, with β̂ re-estimated on every bootstrap draw, so the p-value
 * carries the uncertainty in β instead of treating it as known.
 */
export function hansenSpa(diffs: number[][], opts: { B?: number; blockLen?: number; seed?: number; regressor?: number[] } = {}): SpaResult {
  const T = diffs.length;
  const M = diffs[0]?.length ?? 0;
  if (T < 10 || M < 1) throw new Error('SPA needs ≥ 10 observations and ≥ 1 strategy');
  const B = opts.B ?? 1000;
  const L = opts.blockLen ?? Math.max(1, Math.round(T ** (1 / 3)));
  const rnd = seededRng(opts.seed ?? 7);
  const h = opts.regressor;
  if (h && h.length !== T) throw new Error('SPA regressor must have one value per observation');
  // per-model statistic on a sample given by indices: the mean, or the OLS alpha on the regressor
  const stats = (at: (t: number) => number): number[] => {
    if (!h) {
      return Array.from({ length: M }, (_, m) => {
        let s = 0;
        for (let t = 0; t < T; t++) s += diffs[at(t)][m];
        return s / T;
      });
    }
    let sh = 0, shh = 0;
    for (let t = 0; t < T; t++) {
      const x = h[at(t)];
      sh += x;
      shh += x * x;
    }
    const hm = sh / T;
    const vh = shh / T - hm * hm;
    return Array.from({ length: M }, (_, m) => {
      let sr = 0, srh = 0;
      for (let t = 0; t < T; t++) {
        const i = at(t);
        sr += diffs[i][m];
        srh += diffs[i][m] * h[i];
      }
      const rm = sr / T;
      const beta = vh > 1e-30 ? (srh / T - rm * hm) / vh : 0;
      return rm - beta * hm;
    });
  };
  const dbar = stats((t) => t);
  const boots = Array.from({ length: B }, () => {
    const idx = stationaryIndices(T, L, rnd);
    return stats((t) => idx[t]);
  });
  // full-sample β per model (alpha mode): the studentising series is the residual r − β̂h
  const fullBeta = h
    ? Array.from({ length: M }, (_, m) => {
        const hm = h.reduce((a, x) => a + x, 0) / T;
        const rm = diffs.reduce((a, r) => a + r[m], 0) / T;
        let c = 0, v = 0;
        for (let t = 0; t < T; t++) {
          c += (diffs[t][m] - rm) * (h[t] - hm);
          v += (h[t] - hm) ** 2;
        }
        return v > 1e-30 ? c / v : 0;
      })
    : null;
  // ω_m² = Var(√T·d̄_m), estimated once on the original series with the stationary-bootstrap kernel
  // (Politis & Romano 1994): γ(0) + 2 Σ_i [(1 − i/T)(1 − q)^i + (i/T)(1 − q)^(T−i)] γ(i), q = 1 / blockLen
  const q = 1 / L;
  const omega = Array.from({ length: M }, (_, m) => {
    const raw = diffs.map((r, t) => (fullBeta ? r[m] - fullBeta[m] * h![t] : r[m]));
    const mu = raw.reduce((a, x) => a + x, 0) / T;
    const x = raw.map((v) => v - mu);
    const gamma = (i: number) => {
      let s = 0;
      for (let t = i; t < T; t++) s += x[t] * x[t - i];
      return s / T;
    };
    let v = gamma(0);
    for (let i = 1; i < T; i++) {
      const w = (1 - i / T) * (1 - q) ** i + (i / T) * (1 - q) ** (T - i);
      if (w < 1e-6) break;
      v += 2 * w * gamma(i);
    }
    return Math.sqrt(Math.max(v, 1e-24));
  });
  const tStat = (xs: number[]) => Math.max(0, ...xs.map((x, m) => (Math.sqrt(T) * x) / omega[m]));
  const stat = tStat(dbar);
  // Hansen's threshold: keep a model in the null only if √T·d̄/ω ≥ −√(2 ln ln T)
  const thresh = -Math.sqrt(2 * Math.log(Math.log(T)));
  const centres = {
    lower: dbar.map((d) => Math.max(d, 0)),
    consistent: dbar.map((d, m) => ((Math.sqrt(T) * d) / omega[m] >= thresh ? d : 0)),
    // g_u(x) = x: every model recentred on its own mean — White's reality check, the conservative bound
    upper: dbar.slice(),
  };
  const p = (mu: number[]) => boots.filter((b) => tStat(b.map((x, m) => x - mu[m])) >= stat).length / B;
  let best = 0;
  for (let m = 1; m < M; m++) if (dbar[m] / omega[m] > dbar[best] / omega[best]) best = m;
  return { pValue: p(centres.consistent), pLower: p(centres.lower), pUpper: p(centres.upper), stat, best };
}
