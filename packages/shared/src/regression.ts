/**
 * Ordinary least squares with Newey–West (HAC) standard errors, dependency-free.
 * Daily strategy returns are autocorrelated and heteroskedastic; plain OLS t-stats overstate significance.
 */

export interface OlsResult {
  n: number;
  k: number;
  /** coefficients; index 0 is the intercept when `intercept` was true */
  beta: number[];
  /** standard errors (Newey–West if lags > 0, else classical) */
  se: number[];
  t: number[];
  r2: number;
  adjR2: number;
  residualStd: number;
  lags: number;
}

/** Solve A x = b by Gaussian elimination with partial pivoting. Throws if singular. */
export function solve(A: number[][], b: number[]): number[] {
  const n = A.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-14) throw new Error('singular matrix (collinear regressors or too little data)');
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      if (f) for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

export function invert(A: number[][]): number[][] {
  const n = A.length;
  const cols = Array.from({ length: n }, (_, j) => solve(A, Array.from({ length: n }, (_, i) => (i === j ? 1 : 0))));
  return Array.from({ length: n }, (_, i) => cols.map((c) => c[i]));
}

/** Newey–West (1994) automatic lag: floor(4 · (n/100)^(2/9)). */
export const neweyWestLags = (n: number) => Math.floor(4 * Math.pow(n / 100, 2 / 9));

/**
 * y = X β + ε. `X` rows are observations (without the constant column if intercept = true).
 * lags: Newey–West bandwidth (Bartlett kernel); 'auto' uses the rule of thumb; 0 gives classical SEs.
 */
export function ols(y: number[], X: number[][], opts: { intercept?: boolean; lags?: number | 'auto' } = {}): OlsResult {
  const intercept = opts.intercept ?? true;
  const n = y.length;
  if (X.length !== n) throw new Error('X and y differ in length');
  const Z = intercept ? X.map((r) => [1, ...r]) : X.map((r) => [...r]);
  const k = Z[0]?.length ?? 0;
  if (n <= k) throw new Error(`need more observations (${n}) than coefficients (${k})`);
  const XtX = Array.from({ length: k }, () => new Array(k).fill(0));
  const Xty = new Array(k).fill(0);
  for (let i = 0; i < n; i++)
    for (let a = 0; a < k; a++) {
      Xty[a] += Z[i][a] * y[i];
      for (let b = 0; b < k; b++) XtX[a][b] += Z[i][a] * Z[i][b];
    }
  const beta = solve(XtX, Xty);
  const inv = invert(XtX);
  const e = y.map((yi, i) => yi - Z[i].reduce((s, z, j) => s + z * beta[j], 0));
  const ssr = e.reduce((s, x) => s + x * x, 0);
  const ym = y.reduce((s, x) => s + x, 0) / n;
  const sst = y.reduce((s, x) => s + (x - ym) ** 2, 0);
  const r2 = sst > 0 ? 1 - ssr / sst : 0;
  const L = opts.lags === 'auto' || opts.lags === undefined ? neweyWestLags(n) : opts.lags;
  let cov: number[][];
  if (L <= 0) {
    const s2 = ssr / (n - k);
    cov = inv.map((r) => r.map((v) => v * s2));
  } else {
    // S = Σ e_t² z_t z_tᵀ + Σ_l w_l Σ_t e_t e_{t-l} (z_t z_{t-l}ᵀ + z_{t-l} z_tᵀ)
    const S = Array.from({ length: k }, () => new Array(k).fill(0));
    for (let t = 0; t < n; t++) for (let a = 0; a < k; a++) for (let b = 0; b < k; b++) S[a][b] += e[t] * e[t] * Z[t][a] * Z[t][b];
    for (let l = 1; l <= L; l++) {
      const w = 1 - l / (L + 1);
      for (let t = l; t < n; t++) {
        const ee = e[t] * e[t - l] * w;
        for (let a = 0; a < k; a++) for (let b = 0; b < k; b++) S[a][b] += ee * (Z[t][a] * Z[t - l][b] + Z[t - l][a] * Z[t][b]);
      }
    }
    // small-sample correction n / (n - k)
    const c = n / (n - k);
    const tmp = inv.map((r) => S[0].map((_, j) => r.reduce((s, v, m) => s + v * S[m][j], 0)));
    cov = tmp.map((r) => inv[0].map((_, j) => c * r.reduce((s, v, m) => s + v * inv[m][j], 0)));
  }
  const se = cov.map((r, i) => Math.sqrt(Math.max(0, r[i])));
  return { n, k, beta, se, t: beta.map((b, i) => (se[i] > 0 ? b / se[i] : 0)), r2, adjR2: 1 - ((1 - r2) * (n - 1)) / (n - k), residualStd: Math.sqrt(ssr / (n - k)), lags: L };
}
