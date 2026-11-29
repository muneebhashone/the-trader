/**
 * Backtesting a VaR model: does it break as often as it says it will, and are its breaks independent?
 *
 *  - Kupiec (1995) proportion-of-failures: is the exception rate consistent with 1 − α?
 *  - Christoffersen (1998) independence: do exceptions cluster (a break today makes one tomorrow likelier)?
 *    Conditional coverage = both at once (χ² with 2 df).
 *  - Basel traffic light, generalised to any sample size: green while P(X ≤ x) < 95% under the model's own
 *    exception probability, yellow below 99.99%, red beyond.
 *
 * Two models are compared on the same P&L: plain historical simulation (HS) and filtered historical simulation
 * (FHS, Barone-Adesi et al. 1999 / Hull–White 1998) with EWMA volatility (RiskMetrics λ = 0.94): past P&L is
 * rescaled by today's volatility over the volatility at the time, so a calm window doesn't understate risk
 * after a shock.
 *
 * The test runs on the current book's hypothetical P&L (today's positions × past returns), as banks do
 * for model validation. It tests the model, not the trader's past decisions.
 */
import { normCdf, quantile } from './quant.ts';

const ln = (x: number) => (x > 0 ? Math.log(x) : 0);
/** x·ln(p) with the 0·ln 0 = 0 convention */
const xlog = (x: number, p: number) => (x === 0 ? 0 : x * Math.log(p));

/** Survival function of χ² with 1 or 2 degrees of freedom. */
export function chi2Sf(x: number, df: 1 | 2): number {
  if (!(x > 0)) return 1;
  return df === 1 ? 2 * (1 - normCdf(Math.sqrt(x))) : Math.exp(-x / 2);
}

export interface Kupiec {
  n: number;
  exceptions: number;
  expected: number;
  rate: number;
  lr: number;
  pValue: number;
}

/** Kupiec POF test for `x` exceptions in `n` days of a VaR with exception probability `p` (0.05 for VaR95). */
export function kupiec(x: number, n: number, p: number): Kupiec {
  const phat = n > 0 ? x / n : 0;
  const lr = n > 0 ? -2 * (xlog(n - x, 1 - p) + xlog(x, p) - xlog(n - x, 1 - phat) - xlog(x, phat)) : 0;
  return { n, exceptions: x, expected: n * p, rate: phat, lr: Math.max(0, lr), pValue: chi2Sf(Math.max(0, lr), 1) };
}

export interface Christoffersen {
  n00: number;
  n01: number;
  n10: number;
  n11: number;
  /** P(exception | no exception yesterday), P(exception | exception yesterday) */
  pi0: number;
  pi1: number;
  lrInd: number;
  pValueInd: number;
  lrCc: number;
  pValueCc: number;
}

/** Christoffersen independence and conditional-coverage tests on a sequence of exception flags. */
export function christoffersen(hits: boolean[], p: number): Christoffersen {
  let n00 = 0, n01 = 0, n10 = 0, n11 = 0;
  for (let i = 1; i < hits.length; i++) {
    if (!hits[i - 1]) hits[i] ? n01++ : n00++;
    else hits[i] ? n11++ : n10++;
  }
  const pi0 = n00 + n01 > 0 ? n01 / (n00 + n01) : 0;
  const pi1 = n10 + n11 > 0 ? n11 / (n10 + n11) : 0;
  const pi = n00 + n01 + n10 + n11 > 0 ? (n01 + n11) / (n00 + n01 + n10 + n11) : 0;
  const l0 = xlog(n00 + n10, 1 - pi) + xlog(n01 + n11, pi);
  const l1 = xlog(n00, 1 - pi0) + xlog(n01, pi0) + xlog(n10, 1 - pi1) + xlog(n11, pi1);
  const lrInd = Math.max(0, -2 * (l0 - l1));
  const x = hits.filter(Boolean).length;
  const lrCc = kupiec(x, hits.length, p).lr + lrInd;
  return { n00, n01, n10, n11, pi0, pi1, lrInd, pValueInd: chi2Sf(lrInd, 1), lrCc, pValueCc: chi2Sf(lrCc, 2) };
}

/** P(X ≤ x) for X ~ Binomial(n, p), summed in log space. */
export function binomCdf(x: number, n: number, p: number): number {
  if (x < 0) return 0;
  if (x >= n) return 1;
  let logC = 0; // ln C(n, 0)
  let s = 0;
  for (let k = 0; k <= x; k++) {
    if (k > 0) logC += ln(n - k + 1) - ln(k);
    s += Math.exp(logC + xlog(k, p) + xlog(n - k, 1 - p));
  }
  return Math.min(1, s);
}

export type Zone = 'green' | 'yellow' | 'red';
/** The Basel traffic light, for any n: the zone the exception count falls in under the model's own p. */
export function baselZone(x: number, n: number, p: number): Zone {
  const c = binomCdf(x, n, p);
  return c < 0.95 ? 'green' : c < 0.9999 ? 'yellow' : 'red';
}

export interface ModelBacktest {
  model: 'hs' | 'fhs';
  level: number;
  window: number;
  kupiec: Kupiec;
  christoffersen: Christoffersen;
  zone: Zone;
  /** passes both coverage and independence at the 5% level */
  pass: boolean;
  /** the latest VaR this model gives (USD, positive = loss) */
  varNow: number;
}

/** EWMA variance series: σ²[t] uses data up to t−1 only (causal). */
export function ewmaVariance(x: number[], lambda = 0.94, seedN = 30): number[] {
  const out = new Array<number>(x.length + 1);
  const n0 = Math.min(seedN, x.length);
  let v = n0 > 1 ? x.slice(0, n0).reduce((a, b) => a + b * b, 0) / n0 : (x[0] ?? 0) ** 2;
  for (let t = 0; t <= x.length; t++) {
    out[t] = v;
    if (t < x.length) v = lambda * v + (1 - lambda) * x[t] * x[t];
  }
  return out; // out[x.length] is the forecast for the next, unseen day
}

/**
 * Expected shortfall from the same model as a VaR: the mean loss beyond the `level` quantile of the last `window`
 * days, each rescaled to today's EWMA volatility for FHS (as backtestVar's varNow) or as observed for HS.
 */
export function shortfall(pnl: number[], opts: { level?: number; window?: number; model?: 'hs' | 'fhs'; lambda?: number } = {}): number | null {
  const level = opts.level ?? 0.975;
  const window = Math.min(opts.window ?? 250, pnl.length);
  if (window < 30) return null;
  const end = pnl.length;
  const sig = opts.model === 'fhs' ? ewmaVariance(pnl, opts.lambda).map(Math.sqrt) : [];
  const slice = pnl.slice(end - window, end);
  const losses = (opts.model === 'fhs' ? slice.map((x, j) => (sig[end - window + j] > 0 ? (-x / sig[end - window + j]) * sig[end] : -x)) : slice.map((x) => -x)).sort((a, b) => a - b);
  const cut = quantile(losses, level);
  const tail = losses.filter((x) => x >= cut - 1e-12);
  return tail.length ? Math.max(0, tail.reduce((a, b) => a + b, 0) / tail.length) : null;
}

/**
 * Roll a VaR model over a P&L series: at each day t ≥ window, estimate VaR from the `window` days before it and
 * record whether that day's loss exceeded it.
 */
export function backtestVar(pnl: number[], opts: { level?: number; window?: number; model?: 'hs' | 'fhs'; lambda?: number } = {}): ModelBacktest | null {
  const level = opts.level ?? 0.99;
  const window = opts.window ?? 250;
  const model = opts.model ?? 'hs';
  if (pnl.length < window + 30) return null;
  const sig = model === 'fhs' ? ewmaVariance(pnl, opts.lambda).map(Math.sqrt) : [];
  const estimate = (end: number) => {
    // VaR from pnl[end-window .. end-1], forecast for day `end`
    const slice = pnl.slice(end - window, end);
    const losses =
      model === 'fhs'
        ? slice.map((x, j) => (sig[end - window + j] > 0 ? (-x / sig[end - window + j]) * sig[end] : -x))
        : slice.map((x) => -x);
    return Math.max(0, quantile(losses.sort((a, b) => a - b), level));
  };
  const hits: boolean[] = [];
  for (let t = window; t < pnl.length; t++) hits.push(-pnl[t] > estimate(t));
  const p = 1 - level;
  const k = kupiec(hits.filter(Boolean).length, hits.length, p);
  const c = christoffersen(hits, p);
  return { model, level, window, kupiec: k, christoffersen: c, zone: baselZone(k.exceptions, k.n, p), pass: k.pValue > 0.05 && c.pValueInd > 0.05, varNow: estimate(pnl.length) };
}

export interface VarValidation {
  hs95: ModelBacktest | null;
  hs99: ModelBacktest | null;
  fhs95: ModelBacktest | null;
  fhs99: ModelBacktest | null;
  /** the model to quote: prefer validated 99% VaR, then validated 95% VaR, then diagnostic HS */
  recommended: 'hs' | 'fhs';
  summary: string;
}

/** Backtest HS and FHS at 95% and 99% on the same P&L and say which model the desk should quote. */
export function validateVar(pnl: number[], window = 250): VarValidation | null {
  if (pnl.length < window + 30) return null;
  const hs95 = backtestVar(pnl, { level: 0.95, window, model: 'hs' });
  const hs99 = backtestVar(pnl, { level: 0.99, window, model: 'hs' });
  const fhs95 = backtestVar(pnl, { level: 0.95, window, model: 'fhs' });
  const fhs99 = backtestVar(pnl, { level: 0.99, window, model: 'fhs' });
  const ok = (m: ModelBacktest | null) => !!m && m.pass && m.zone !== 'red';
  const recommended: 'hs' | 'fhs' = ok(fhs99) || (!ok(hs99) && !ok(hs95) && ok(fhs95)) ? 'fhs' : 'hs';
  // say which way a failure goes: Basel's traffic light only punishes too many breaks, so a model with too few is
  // 'green' and still fails Kupiec (it is too conservative); clustering is a third, separate way to fail
  const why = (m: ModelBacktest) => {
    if (m.pass) return 'passes';
    const out: string[] = [];
    if (m.kupiec.pValue <= 0.05) out.push(m.kupiec.exceptions < m.kupiec.expected ? 'too few breaks (too conservative; Basel zones only punish too many, so the zone can be green)' : 'too many breaks');
    if (m.christoffersen.pValueInd <= 0.05) out.push('breaks cluster');
    return `fails: ${out.join(' and ')}`;
  };
  const line = (m: ModelBacktest | null) =>
    m ? `${m.model.toUpperCase()} ${Math.round(m.level * 100)}%: ${m.kupiec.exceptions}/${m.kupiec.n} breaks (expected ${m.kupiec.expected.toFixed(1)}), Kupiec p ${m.kupiec.pValue.toFixed(2)}, clustering p ${m.christoffersen.pValueInd.toFixed(2)}${m.level >= 0.99 ? `, Basel ${m.zone}` : ''}, ${why(m)}` : '';
  const both95Fail = !!hs95 && !!fhs95 && !hs95.pass && !fhs95.pass;
  const summary =
    [line(hs99), line(fhs99), line(hs95), line(fhs95)].filter(Boolean).join('; ') +
    `. Quote ${recommended.toUpperCase()}${!ok(hs99) && !ok(fhs99) ? ' (neither 99% model passes; quote a validated 95% level if available)' : ''}${both95Fail ? '. Both models fail at 95%: the 95% number is not validated on this book' : ''}.`;
  return { hs95, hs99, fhs95, fhs99, recommended, summary };
}
