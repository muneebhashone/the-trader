/** Two-variable Engle–Granger regression with a one-lag augmented residual Dickey–Fuller test.
 * The 5% asymptotic critical value is approximately -3.34 for a regression with intercept.
 * A single lag of the residual difference controls first-order serial correlation.
 */
export function cointegration(y: number[], x: number[]): { alpha: number; beta: number; residuals: number[]; adf: number; rejects: boolean } | null {
  const n = y.length;
  if (n !== x.length || n < 10 || [...x, ...y].some(v => !Number.isFinite(v))) return null;
  const mx = x.reduce((a, b) => a + b, 0) / n;
  const my = y.reduce((a, b) => a + b, 0) / n;
  const xx = x.reduce((a, v) => a + (v - mx) ** 2, 0);
  if (xx < 1e-20) return null;
  const beta = x.reduce((a, v, i) => a + (v - mx) * (y[i] - my), 0) / xx;
  const alpha = my - beta * mx;
  const residuals = y.map((v, i) => v - alpha - beta * x[i]);
  // Δe[t] = gamma * e[t-1] + phi * Δe[t-1] + innovation (no intercept).
  let s11 = 0, s12 = 0, s22 = 0, t1 = 0, t2 = 0;
  for (let i = 2; i < n; i++) {
    const level = residuals[i - 1], lag = residuals[i - 1] - residuals[i - 2], dy = residuals[i] - residuals[i - 1];
    s11 += level * level; s12 += level * lag; s22 += lag * lag; t1 += level * dy; t2 += lag * dy;
  }
  const det = s11 * s22 - s12 * s12;
  if (det <= 1e-25) return null;
  const gamma = (t1 * s22 - t2 * s12) / det;
  const phi = (t2 * s11 - t1 * s12) / det;
  let sse = 0;
  for (let i = 2; i < n; i++) sse += (residuals[i] - residuals[i - 1] - gamma * residuals[i - 1] - phi * (residuals[i - 1] - residuals[i - 2])) ** 2;
  const se = Math.sqrt(sse / (n - 4) * s22 / det);
  if (!(se > 0)) return null;
  const adf = gamma / se;
  return { alpha, beta, residuals, adf, rejects: adf < -3.34 };
}
