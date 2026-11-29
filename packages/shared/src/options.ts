import { americanPrice, DIVIDEND_TREE_STEPS } from './american.ts';
/**
 * Options: pricing, greeks, implied volatility, contract parsing, smiles / term structure / surface, and a
 * multi-leg payoff builder. Pure functions, no I/O.
 *
 * Pricing uses the generalised Black–Scholes–Merton model with a cost-of-carry `b` (Haug, "The Complete Guide to
 * Option Pricing Formulas", ch. 1):
 *   b = r      Black–Scholes (1973), non-dividend stock
 *   b = r − q  Merton (1973), continuous dividend yield q
 *   b = 0      Black (1976), options on futures / forwards — what Deribit quotes against
 * BSM prices European options; American equity pricing is provided by american.ts.
 */

export type OptionType = 'call' | 'put';
export type OptionStyle = 'crypto' | 'equity';

export interface OptionContract {
  /** venue symbol: BTC-27DEC26-100000-C (Deribit) or SPY261218C00600000 (OCC) */
  symbol: string;
  /** coin or stock root: BTC, ETH, SPY */
  root: string;
  /** tradable underlying in this app's catalog: BTCUSDT, ETHUSDT, SPY */
  underlying: string;
  type: OptionType;
  strike: number;
  /** expiry, unix seconds (Deribit 08:00 UTC; US equity 16:00 New York) */
  expiry: number;
  /** units of underlying per contract (Deribit 1 coin, US equity 100 shares) */
  multiplier: number;
  style: OptionStyle;
  settlement: 'cash' | 'physical';
  exercise: 'european' | 'american';
}

export interface PriceInputs {
  /** spot (Black–Scholes) or forward/futures price (Black-76, b = 0) */
  S: number;
  K: number;
  /** years to expiry */
  T: number;
  /** risk-free rate, continuous */
  r: number;
  /** volatility, annualised fraction */
  sigma: number;
  /** cost of carry; default r (no dividends). Use 0 for Black-76. */
  b?: number;
  type: OptionType;
}

export interface Greeks {
  price: number;
  /** ∂V/∂S */
  delta: number;
  /** ∂²V/∂S² */
  gamma: number;
  /** ∂V/∂σ per 1.00 of vol (divide by 100 for per vol point) */
  vega: number;
  /** ∂V/∂t per year (divide by 365 for per calendar day); negative = time decay */
  theta: number;
  /** ∂V/∂r per 1.00 of rate */
  rho: number;
}

const SQRT2PI = Math.sqrt(2 * Math.PI);
/** standard normal density */
export const normPdf = (x: number) => Math.exp(-0.5 * x * x) / SQRT2PI;

/**
 * Standard normal CDF via the complementary error function (W. J. Cody's rational approximations, as in
 * West 2005 "Better approximations to cumulative normal functions") — accurate to ~1e-15.
 */
export function ncdf(x: number): number {
  const z = Math.abs(x);
  let c: number;
  if (z > 37) c = 0;
  else {
    const e = Math.exp(-z * z / 2);
    if (z < 7.07106781186547) {
      let n = 3.52624965998911e-2 * z + 0.700383064443688;
      n = n * z + 6.37396220353165;
      n = n * z + 33.912866078383;
      n = n * z + 112.079291497871;
      n = n * z + 221.213596169931;
      n = n * z + 220.206867912376;
      let d = 8.83883476483184e-2 * z + 1.75566716318264;
      d = d * z + 16.064177579207;
      d = d * z + 86.7807322029461;
      d = d * z + 296.564248779674;
      d = d * z + 637.333633378831;
      d = d * z + 793.826512519948;
      d = d * z + 440.413735824752;
      c = (e * n) / d;
    } else {
      let d = z + 0.65;
      d = z + 4 / d;
      d = z + 3 / d;
      d = z + 2 / d;
      d = z + 1 / d;
      c = e / d / 2.506628274631;
    }
  }
  return x > 0 ? 1 - c : c;
}

const intrinsic = (type: OptionType, S: number, K: number) => Math.max(0, type === 'call' ? S - K : K - S);

/** Price and greeks under generalised BSM. T ≤ 0 or σ ≤ 0 returns the (discounted forward) intrinsic value. */
export function bsm(p: PriceInputs): Greeks {
  const { S, K, T, r, type } = p;
  const b = p.b ?? r;
  const sigma = p.sigma;
  if (!(S > 0) || !(K > 0)) throw new Error('S and K must be positive');
  const carry = Math.exp((b - r) * Math.max(T, 0));
  const disc = Math.exp(-r * Math.max(T, 0));
  if (T <= 0 || !(sigma > 0)) {
    // at expiry (or zero vol): the payoff on the forward, discounted
    const F = S * Math.exp(b * Math.max(T, 0));
    const v = disc * intrinsic(type, F, K);
    const itm = type === 'call' ? F > K : F < K;
    return { price: v, delta: itm ? (type === 'call' ? carry : -carry) : 0, gamma: 0, vega: 0, theta: 0, rho: 0 };
  }
  const sq = Math.sqrt(T);
  const d1 = (Math.log(S / K) + (b + (sigma * sigma) / 2) * T) / (sigma * sq);
  const d2 = d1 - sigma * sq;
  const nd1 = normPdf(d1);
  let price: number;
  let delta: number;
  let theta: number;
  let rho: number;
  if (type === 'call') {
    price = S * carry * ncdf(d1) - K * disc * ncdf(d2);
    delta = carry * ncdf(d1);
    theta = (-S * carry * nd1 * sigma) / (2 * sq) - (b - r) * S * carry * ncdf(d1) - r * K * disc * ncdf(d2);
    rho = b === 0 ? -T * price : T * K * disc * ncdf(d2);
  } else {
    price = K * disc * ncdf(-d2) - S * carry * ncdf(-d1);
    delta = carry * (ncdf(d1) - 1);
    theta = (-S * carry * nd1 * sigma) / (2 * sq) + (b - r) * S * carry * ncdf(-d1) + r * K * disc * ncdf(-d2);
    rho = b === 0 ? -T * price : -T * K * disc * ncdf(-d2);
  }
  const gamma = (carry * nd1) / (S * sigma * sq);
  const vega = S * carry * nd1 * sq;
  return { price, delta, gamma, vega, theta, rho };
}

/** Black–Scholes price (b = r − q). */
export const blackScholes = (S: number, K: number, T: number, r: number, sigma: number, type: OptionType, q = 0) => bsm({ S, K, T, r, sigma, b: r - q, type }).price;
/** Black-76 price on a futures/forward price F. */
export const black76 = (F: number, K: number, T: number, r: number, sigma: number, type: OptionType) => bsm({ S: F, K, T, r, sigma, b: 0, type }).price;

/**
 * Implied volatility from a price. Newton–Raphson on vega from a Brenner–Subrahmanyam start, falling back to
 * bisection whenever a Newton step leaves the bracket or vega vanishes. Returns null when the price is outside
 * the no-arbitrage bounds (below intrinsic or above the forward/strike bound).
 */
export function impliedVol(price: number, p: Omit<PriceInputs, 'sigma'>, tol = 1e-8): number | null {
  const { S, K, T, r, type } = p;
  const b = p.b ?? r;
  if (!(price > 0) || !(T > 0)) return null;
  const carry = Math.exp((b - r) * T);
  const disc = Math.exp(-r * T);
  const lower = Math.max(0, type === 'call' ? S * carry - K * disc : K * disc - S * carry);
  const upper = type === 'call' ? S * carry : K * disc;
  if (price < lower - 1e-12 || price >= upper) return null;
  if (price - lower < 1e-12) return null; // no time value: vol is not identified
  const f = (s: number) => bsm({ ...p, b, sigma: s }).price - price;
  let lo = 1e-6;
  let hi = 5;
  while (f(hi) < 0 && hi < 100) hi *= 2;
  if (f(hi) < 0) return null;
  let s = Math.min(hi, Math.max(lo, (Math.sqrt((2 * Math.PI) / T) * price) / (S * carry)));
  for (let i = 0; i < 100; i++) {
    const g = bsm({ ...p, b, sigma: s });
    const diff = g.price - price;
    if (Math.abs(diff) < tol * Math.max(1, price)) return s;
    if (diff > 0) hi = s;
    else lo = s;
    let next = g.vega > 1e-12 ? s - diff / g.vega : NaN;
    if (!(next > lo && next < hi)) next = (lo + hi) / 2;
    if (hi - lo < 1e-12) return next;
    s = next;
  }
  return s;
}

// ---------------------------------------------------------------- contracts

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

/** UTC unix seconds of 16:00 in New York on a calendar date (handles DST). */
export function nyCloseUtc(y: number, m: number, d: number): number {
  // New York is UTC−4 (EDT) or UTC−5 (EST): try 20:00 UTC and check the local hour
  const t20 = Date.UTC(y, m - 1, d, 20, 0, 0);
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(new Date(t20)));
  return (hour === 16 ? t20 : Date.UTC(y, m - 1, d, 21, 0, 0)) / 1000;
}

/** Deribit option name: BTC-27DEC26-100000-C, ETH-29NOV26-1750-P, SOL_USDC-27DEC26-150d5-C. */
export function parseDeribit(symbol: string): OptionContract | null {
  const m = /^([A-Z]+)(?:_(USDC|USDT))?-(\d{1,2})([A-Z]{3})(\d{2})-([\dd.]+)-([CP])$/.exec(symbol.trim().toUpperCase().replace(/D(?=\d)/g, 'd'));
  if (!m) return null;
  const [, coin, , dd, mon, yy, k, cp] = m;
  const mi = MONTHS.indexOf(mon);
  if (mi < 0) return null;
  const strike = Number(k.replace('d', '.'));
  if (!(strike > 0)) return null;
  return {
    symbol: symbol.trim().toUpperCase(),
    root: coin,
    underlying: `${coin}USDT`,
    type: cp === 'C' ? 'call' : 'put',
    strike,
    expiry: Date.UTC(2000 + Number(yy), mi, Number(dd), 8, 0, 0) / 1000,
    multiplier: 1,
    style: 'crypto',
    settlement: 'cash',
    exercise: 'european',
  };
}

/** OCC option symbol: SPY261218C00600000 (root, yymmdd, C/P, strike × 1000 in 8 digits). Spaces allowed. */
export function parseOcc(symbol: string): OptionContract | null {
  const s = symbol.replace(/\s+/g, '').toUpperCase();
  const m = /^([A-Z.]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/.exec(s);
  if (!m) return null;
  const [, root, yy, mm, dd, cp, k] = m;
  return {
    symbol: s,
    root,
    underlying: root,
    type: cp === 'C' ? 'call' : 'put',
    strike: Number(k) / 1000,
    expiry: nyCloseUtc(2000 + Number(yy), Number(mm), Number(dd)),
    multiplier: 100,
    style: 'equity',
    settlement: 'physical',
    exercise: 'american',
  };
}

export const parseOption = (symbol: string) => parseDeribit(symbol) ?? parseOcc(symbol);

/** Build a contract name the other way (for UIs that pick strike/expiry). */
export function optionSymbol(c: Pick<OptionContract, 'root' | 'type' | 'strike' | 'expiry' | 'style'>): string {
  const d = new Date(c.expiry * 1000);
  if (c.style === 'crypto') {
    const k = Number.isInteger(c.strike) ? String(c.strike) : String(c.strike).replace('.', 'd');
    return `${c.root}-${d.getUTCDate()}${MONTHS[d.getUTCMonth()]}${String(d.getUTCFullYear()).slice(2)}-${k}-${c.type === 'call' ? 'C' : 'P'}`;
  }
  const ny = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: '2-digit', month: '2-digit', day: '2-digit' }).format(d).replace(/-/g, '');
  return `${c.root}${ny}${c.type === 'call' ? 'C' : 'P'}${String(Math.round(c.strike * 1000)).padStart(8, '0')}`;
}

export const YEAR_SEC = 365 * 86400;
export const yearsTo = (expiry: number, now: number) => Math.max(0, (expiry - now) / YEAR_SEC);

// ---------------------------------------------------------------- market rows

/** One option quote, prices in USD per 1 unit of underlying (multiply by `multiplier` for a contract). */
export interface OptionQuote {
  contract: OptionContract;
  bid: number | null;
  ask: number | null;
  mark: number | null;
  /** implied vols, annualised fractions */
  markIv: number | null;
  bidIv: number | null;
  askIv: number | null;
  /** the price the option is struck against: the matching future (Deribit) or spot (equity) */
  underlyingPrice: number;
  /** spot / index price */
  indexPrice: number;
  /** equity without a dividend schedule: the continuous yield its IVs were solved with (b = r − q) */
  dividendYield?: number;
  /** equity: the projected cash dividends (unix s, $/share) inside this option's life that its IVs were solved with */
  dividends?: { time: number; amount: number }[];
  openInterest: number;
  volume: number;
  source: 'deribit' | 'yahoo';
  time: number;
}

export interface FuturesQuote {
  symbol: string;
  root: string;
  /** null = perpetual */
  expiry: number | null;
  mark: number;
  index: number;
  bid: number | null;
  ask: number | null;
  openInterest: number;
  volume: number;
  /** mark ÷ index − 1 */
  basis: number;
  /** annualised carry implied by the basis: (mark/index)^(1/T) − 1; null for the perp */
  annualized: number | null;
  days: number | null;
  source: 'deribit' | 'yahoo';
  /** set when the print looks stale (far off its neighbours on a thin contract) */
  suspect?: string;
}

/** Basis and annualised carry of a dated future against spot. */
export function futuresCarry(mark: number, index: number, expiry: number | null, now: number) {
  const basis = mark / index - 1;
  if (expiry === null) return { basis, annualized: null, days: null };
  const T = yearsTo(expiry, now);
  const days = T * 365;
  return { basis, annualized: T > 1 / 365 ? Math.pow(mark / index, 1 / T) - 1 : null, days };
}

// ---------------------------------------------------------------- smile / term structure / surface

export interface SmilePoint {
  strike: number;
  /** ln(K / F) */
  logMoneyness: number;
  /** IV of the out-of-the-money option at this strike (calls above F, puts below) */
  iv: number;
  bidIv: number | null;
  askIv: number | null;
  type: OptionType;
  delta: number;
  /** Set when the point is left out of ATM, 25Δ and the expected move. The point stays on the smile. */
  suspect?: true;
  /** Why `suspect` was set. */
  reason?: string;
}

export interface Smile {
  expiry: number;
  days: number;
  forward: number;
  atmIv: number | null;
  /** 25-delta risk reversal: IV(25Δ call) − IV(25Δ put); negative = puts richer (crash fear) */
  rr25: number | null;
  /** 25-delta butterfly: mean(25Δ call, 25Δ put) − ATM; the smile's curvature */
  bf25: number | null;
  /** 1σ move to expiry as a fraction of the forward: ATM IV × √(days/365). Null when ATM IV is missing. */
  expectedMove: number | null;
  /** Suspect points left out of ATM, 25Δ RR, 25Δ BF and the expected move. Zero on a clean smile. */
  excluded: number;
  /** Set when the quoted ATM point was suspect and `atmIv` is the total-variance fit at k = 0. */
  atmSource?: 'atmFromFit';
  qualityWarnings?: string[];
  /** Observed ATM before exclusion for a calendar-variance inconsistency. */
  excludedAtmIv?: number;
  /** Set on an expiry under one day: the quotes are thin. */
  note?: string;
  points: SmilePoint[];
}

/** 1σ move to expiry as a fraction of the forward. The chain term and the vol surface both use this. */
export function expectedMove(atmIv: number | null, days: number): number | null {
  if (atmIv === null || !(days > 0)) return null;
  return atmIv * Math.sqrt(days / 365);
}

/** Linear interpolation of y at x over points sorted by x; null outside the range. */
function interp(xs: number[], ys: number[], x: number): number | null {
  if (!xs.length) return null;
  if (x < xs[0] || x > xs[xs.length - 1]) return null;
  for (let i = 1; i < xs.length; i++) {
    if (x <= xs[i]) {
      const w = (x - xs[i - 1]) / (xs[i] - xs[i - 1] || 1);
      return ys[i - 1] + w * (ys[i] - ys[i - 1]);
    }
  }
  return ys[ys.length - 1];
}

/** Least squares line w = a + b x. A vertical cloud returns the mean. */
function fitLine(xs: number[], ys: number[]): ((x: number) => number) | null {
  const n = xs.length;
  if (!n) return null;
  if (n === 1) return () => ys[0];
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (let i = 0; i < n; i++) {
    sx += xs[i];
    sy += ys[i];
    sxx += xs[i] * xs[i];
    sxy += xs[i] * ys[i];
  }
  const den = n * sxx - sx * sx;
  if (Math.abs(den) < 1e-18) return () => sy / n;
  const b = (n * sxy - sx * sy) / den;
  const a = (sy - b * sx) / n;
  return (x) => a + b * x;
}

/** 3×3 Gaussian elimination. Null when a pivot vanishes. */
function solve3(a: number[][], b: number[]): number[] | null {
  const m = a.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < 3; col++) {
    let pivot = col;
    for (let r = col + 1; r < 3; r++) if (Math.abs(m[r][col]) > Math.abs(m[pivot][col])) pivot = r;
    if (Math.abs(m[pivot][col]) < 1e-18) return null;
    [m[col], m[pivot]] = [m[pivot], m[col]];
    const div = m[col][col];
    for (let c = col; c <= 3; c++) m[col][c] /= div;
    for (let r = 0; r < 3; r++) {
      if (r === col) continue;
      const f = m[r][col];
      for (let c = col; c <= 3; c++) m[r][c] -= f * m[col][c];
    }
  }
  return [m[0][3], m[1][3], m[2][3]];
}

/** Least squares w = a + b x + c x². Falls back to a line when the quadratic is singular. */
function fitQuad(xs: number[], ys: number[]): ((x: number) => number) | null {
  if (xs.length < 3) return fitLine(xs, ys);
  let s0 = xs.length, s1 = 0, s2 = 0, s3 = 0, s4 = 0, t0 = 0, t1 = 0, t2 = 0;
  for (let i = 0; i < xs.length; i++) {
    const x = xs[i];
    const x2 = x * x;
    s1 += x;
    s2 += x2;
    s3 += x2 * x;
    s4 += x2 * x2;
    t0 += ys[i];
    t1 += x * ys[i];
    t2 += x2 * ys[i];
  }
  const coef = solve3([[s0, s1, s2], [s1, s2, s3], [s2, s3, s4]], [t0, t1, t2]);
  if (!coef) return fitLine(xs, ys);
  const [a, b, c] = coef;
  return (x) => a + b * x + c * x * x;
}

function ivFromW(totalVar: number, T: number): number | null {
  if (!(totalVar > 0) || !(T > 0)) return null;
  return Math.sqrt(totalVar / T);
}

/**
 * Total variance at `xq` from a robust fit of (x, w).
 * Four or more points get a quadratic; fewer get a line. One bad print can sit on a 4-point quadratic,
 * so the point furthest from the fit in IV is dropped and the curve refit, until every remaining point
 * is within max(0.15, 25% of its fit) or only a line is left.
 */
function robustPredict(xs: number[], ws: number[], xq: number, T: number): number | null {
  if (!xs.length) return null;
  const idx = xs.map((_, i) => i);
  const fitOf = (ids: number[]) => {
    const x = ids.map((i) => xs[i]);
    const y = ids.map((i) => ws[i]);
    if (ids.length >= 4) return fitQuad(x, y) ?? fitLine(x, y);
    if (ids.length >= 2) return fitLine(x, y);
    return () => y[0];
  };
  while (idx.length >= 3) {
    const fit = fitOf(idx);
    if (!fit) break;
    let worst = 0;
    let worstGap = -1;
    let worstIv = 0;
    for (let k = 0; k < idx.length; k++) {
      const ivHat = ivFromW(fit(xs[idx[k]]), T);
      const iv = ivFromW(ws[idx[k]], T);
      if (ivHat == null || iv == null) continue;
      const gap = Math.abs(iv - ivHat);
      if (gap > worstGap) { worstGap = gap; worst = k; worstIv = ivHat; }
    }
    if (!(worstGap > Math.max(0.15, 0.25 * worstIv))) break;
    idx.splice(worst, 1);
  }
  const fit = fitOf(idx);
  return fit ? fit(xq) : null;
}

/**
 * Flag a quote that cannot sit on a smooth smile in total variance, w = iv² × T, against log-moneyness.
 * A normal short-dated wing is steep in IV and smooth in w, so it stays. A point more than max(0.15, 25% of the fit)
 * away from a robust local fit (quadratic with MAD, or a line / median when the window is short) is suspect.
 * Wing endpoints are left alone. The point nearest k = 0 is always checked, even when it is an endpoint:
 * a V whose bottom is the outlier is the case the neighbour-band test misses.
 * Call prices (Black-76, b = 0) must still be convex in strike. A 1-vol-point bump stays.
 * Returns the fitted ATM IV when the ATM point itself was suspect.
 */
function markSuspectPoints(pts: SmilePoint[], forward: number, T: number, r: number): { excluded: number; atmIvFromFit: number | null } {
  const n = pts.length;
  if (n < 2 || !(T > 0) || !(forward > 0)) return { excluded: 0, atmIvFromFit: null };
  const x = pts.map((p) => p.logMoneyness);
  const w = pts.map((p) => p.iv * p.iv * T);
  let atm = 0;
  for (let i = 1; i < n; i++) if (Math.abs(x[i]) < Math.abs(x[atm])) atm = i;
  const reasons: (string | undefined)[] = new Array(n);
  const bad = new Array<boolean>(n).fill(false);
  const varianceReason = (i: number): string | null => {
    if (i !== atm && (i === 0 || i === n - 1)) return null;
    const ids: number[] = [];
    for (let j = 0; j < n; j++) if (j !== i && !bad[j]) ids.push(j);
    if (!ids.length) return null;
    const hat = robustPredict(ids.map((j) => x[j]), ids.map((j) => w[j]), x[i], T);
    if (hat == null || !(hat > 0)) return null;
    const ivHat = Math.sqrt(hat / T);
    const gap = Math.abs(pts[i].iv - ivHat);
    if (!(gap > Math.max(0.15, 0.25 * ivHat))) return null;
    return `IV ${(pts[i].iv * 100).toFixed(1)}% is ${gap.toFixed(3)} from the local fit ${(ivHat * 100).toFixed(1)}% (total variance)`;
  };
  // The ATM point first. A hole there would otherwise bend the fit and flag a good neighbour.
  const order = [atm];
  for (let i = 0; i < n; i++) if (i !== atm) order.push(i);
  let changed = true;
  while (changed) {
    changed = false;
    for (const i of order) {
      if (bad[i]) continue;
      const msg = varianceReason(i);
      if (msg) { bad[i] = true; reasons[i] = msg; changed = true; }
    }
  }
  const floor = -Math.max(1e-6, 1e-4 * forward);
  for (let i = 1; i < n - 1; i++) {
    // A spike next door makes a good quote look non-convex. Check the triple only when both neighbours are still clean.
    if (bad[i - 1] || bad[i + 1]) continue;
    const k0 = pts[i - 1].strike, k1 = pts[i].strike, k2 = pts[i + 1].strike;
    if (!(k2 > k1 && k1 > k0)) continue;
    const lambda = (k2 - k1) / (k2 - k0);
    let residual: number;
    try {
      const price = (p: SmilePoint) => bsm({ S: forward, K: p.strike, T, r, b: 0, sigma: p.iv, type: 'call' }).price;
      residual = lambda * price(pts[i - 1]) + (1 - lambda) * price(pts[i + 1]) - price(pts[i]);
    } catch { continue; }
    if (residual < floor) {
      const msg = `call prices are not convex in strike (butterfly ${residual.toExponential(2)}, floor ${floor.toExponential(2)})`;
      bad[i] = true;
      reasons[i] = reasons[i] ? `${reasons[i]}; ${msg}` : msg;
    }
  }
  let atmIvFromFit: number | null = null;
  if (bad[atm]) {
    const ids: number[] = [];
    for (let j = 0; j < n; j++) if (!bad[j]) ids.push(j);
    const hat = ids.length ? robustPredict(ids.map((j) => x[j]), ids.map((j) => w[j]), 0, T) : null;
    if (hat != null && hat > 0) atmIvFromFit = Math.sqrt(hat / T);
  }
  let excluded = 0;
  for (let i = 0; i < n; i++) {
    if (!bad[i]) continue;
    pts[i].suspect = true;
    pts[i].reason = reasons[i];
    excluded++;
  }
  return { excluded, atmIvFromFit };
}

/** Smile for one expiry from a chain (OTM options only, as dealers quote it). Suspect points stay listed and are left out of the summary. */
export function buildSmile(quotes: OptionQuote[], expiry: number, now: number, r = 0): Smile | null {
  const qs = quotes.filter((q) => q.contract.expiry === expiry && q.markIv !== null && q.markIv > 0);
  if (!qs.length) return null;
  const forward = median(qs.map((q) => q.underlyingPrice));
  const T = yearsTo(expiry, now);
  const b = 0; // deltas off the forward (Black-76): the dealer convention for smile wings
  const pts: SmilePoint[] = [];
  for (const q of qs) {
    const otm = q.contract.type === 'call' ? q.contract.strike >= forward : q.contract.strike < forward;
    if (!otm) continue;
    const g = T > 0 ? bsm({ S: forward, K: q.contract.strike, T, r, b, sigma: q.markIv!, type: q.contract.type }) : null;
    pts.push({ strike: q.contract.strike, logMoneyness: Math.log(q.contract.strike / forward), iv: q.markIv!, bidIv: q.bidIv, askIv: q.askIv, type: q.contract.type, delta: g?.delta ?? 0 });
  }
  pts.sort((a, c) => a.strike - c.strike);
  const { excluded, atmIvFromFit } = markSuspectPoints(pts, forward, T, r);
  const clean = pts.filter((p) => !p.suspect);
  const atmIv = atmIvFromFit ?? interp(clean.map((p) => p.logMoneyness), clean.map((p) => p.iv), 0);
  const days = T * 365;
  // 25Δ wings: interpolate IV against |delta| on each side, suspect points omitted
  const wing = (type: OptionType) => {
    const side = clean.filter((p) => p.type === type).map((p) => ({ d: Math.abs(p.delta), iv: p.iv })).sort((a, c) => a.d - c.d);
    return interp(side.map((s) => s.d), side.map((s) => s.iv), 0.25);
  };
  const c25 = wing('call');
  const p25 = wing('put');
  const bf25 = c25 !== null && p25 !== null && atmIv !== null ? (c25 + p25) / 2 - atmIv : null;
  const qualityWarnings: string[] = [];
  if (bf25 !== null && bf25 < -1e-6) qualityWarnings.push('Negative 25-delta IV butterfly: the ATM estimate is above the mean of the wings. Treat the smile as suspect.');
  if (pts.some(p => p.reason?.includes('not convex in strike'))) qualityWarnings.push('Negative strike-price butterfly detected. The suspect strike was excluded.');
  return {
    expiry,
    days,
    forward,
    atmIv,
    rr25: c25 !== null && p25 !== null ? c25 - p25 : null,
    bf25,
    ...(qualityWarnings.length ? { qualityWarnings } : {}),
    expectedMove: expectedMove(atmIv, days),
    excluded,
    ...(atmIvFromFit != null ? { atmSource: 'atmFromFit' as const } : {}),
    ...(days < 1 ? { note: '0DTE quotes are thin' } : {}),
    points: pts,
  };
}

/** A downward total-variance step is suspect at fixed forward moneyness. Screen from the back
 * so adjacent high spikes are both caught. The longer expiry is the comparator, not a fitted repair. */
function calendarDrops(rows: { days: number; iv: number | null }[]): Map<number, number> {
  const out = new Map<number, number>();
  let later: number | undefined;
  for (let i = rows.length - 1; i >= 0; i--) {
    const iv = rows[i].iv;
    if (iv === null || !(iv > 0)) continue;
    const variance = iv * iv * rows[i].days / 365;
    const ref = later === undefined ? undefined : rows[later];
    const next = ref ? ref.iv! ** 2 * ref.days / 365 : undefined;
    // Ignore minute crossed readings: a variance difference below 1% or 0.0001 is quote noise.
    if (next !== undefined && variance - next > Math.max(0.0001, next * 0.01)) out.set(i, later!);
    else later = i;
  }
  return out;
}

/** ATM IV, skew and curvature by expiry — the term structure. */
export function termStructure(quotes: OptionQuote[], now: number, r = 0): Smile[] {
  const expiries = [...new Set(quotes.map((q) => q.contract.expiry))].filter((e) => e > now).sort((a, b) => a - b);
  const smiles = expiries.map(e => buildSmile(quotes, e, now, r)).filter((s): s is Smile => s !== null);
  for (const [index, later] of calendarDrops(smiles.map(s => ({ days: s.days, iv: s.atmIv })))) {
    const s = smiles[index];
    s.qualityWarnings = [...(s.qualityWarnings ?? []), `ATM total variance exceeds the later ${Math.round(smiles[later].days)}-day expiry. ATM and ATM-dependent summaries excluded.`];
    s.excludedAtmIv = s.atmIv!;
    s.atmIv = s.bf25 = s.expectedMove = null;
  }
  return smiles;
}

/** Per-expiry summary the chain's `term` and the surface both return: ATM IV, 25Δ RR, 25Δ BF, expected move. */
export function termSummary(quotes: OptionQuote[], now: number, r = 0) {
  return termStructure(quotes, now, r).map(({ points, ...s }) => s);
}

/** IV surface on a fixed log-moneyness grid × expiries (null where the chain has no strikes). Suspect points are not interpolated. */
export function volSurface(quotes: OptionQuote[], now: number, grid = [-0.4, -0.3, -0.2, -0.1, -0.05, 0, 0.05, 0.1, 0.2, 0.3, 0.4], r = 0) {
  const smiles = termStructure(quotes, now, r);
  const rows = smiles.map((s) => {
      const { points, ...rest } = s;
      const clean = points.filter((p) => !p.suspect);
      const xs = clean.map((p) => p.logMoneyness);
      const ys = clean.map((p) => p.iv);
      return {
        ...rest,
        iv: grid.map(x => x === 0 ? s.atmIv : interp(xs, ys, x)),
        excludedCalendarCells: undefined as number | undefined,
      };
  });
  for (let column = 0; column < grid.length; column++) {
    if (grid[column] === 0) continue; // already checked with the same ATM used in term summaries
    for (const index of calendarDrops(rows.map(row => ({ days: row.days, iv: row.iv[column] }))).keys()) {
      rows[index].iv[column] = null;
      rows[index].excludedCalendarCells = (rows[index].excludedCalendarCells ?? 0) + 1;
    }
  }
  for (const row of rows) {
    if (row.excludedCalendarCells) row.qualityWarnings = [...(row.qualityWarnings ?? []), `${row.excludedCalendarCells} non-ATM cells excluded for decreasing total variance at fixed moneyness.`];
  }
  return { moneyness: grid, rows };
}

export interface RealizedVol {
  /** Close-to-close, zero-mean, annualised. Null when there are not enough closes. */
  rv10: number | null;
  rv20: number | null;
  rv60: number | null;
  /** Parkinson (high/low) over the last 20 bars. */
  parkinson20: number | null;
  /** ATM IV at 30 calendar days, interpolated in total variance. Null when 30 days is more than about 7 days outside the listed expiries. */
  atm30: number | null;
  /** ATM 30-day IV minus RV20, both as fractions. Null when either is null. */
  ivRv: number | null;
  /** 365 for crypto (daily bars include weekends), 252 for equities. */
  annualization: 365 | 252;
  /** Provider id of the daily bars. */
  source: string | null;
  /** ISO time of the last bar used. */
  asOf: string | null;
  bars: number;
  /** Set when the bars could not be read. The RV fields stay null. */
  unavailable?: string;
}

/** Close-to-close RV: sqrt((annualization / N) × Σ ln(C_i / C_{i−1})²) over the last N returns. Not a sample standard deviation. */
function closeToCloseRv(closes: number[], n: number, annualization: number): number | null {
  if (closes.length < n + 1) return null;
  const slice = closes.slice(-(n + 1));
  let sum = 0;
  for (let i = 1; i < slice.length; i++) {
    const ret = Math.log(slice[i] / slice[i - 1]);
    if (!Number.isFinite(ret)) return null;
    sum += ret * ret;
  }
  return Math.sqrt((annualization / n) * sum);
}

function parkinsonRv(bars: { high: number; low: number }[], n: number, annualization: number): number | null {
  if (bars.length < n) return null;
  let sum = 0;
  for (const b of bars.slice(-n)) {
    if (!(b.high > 0) || !(b.low > 0) || b.high < b.low) return null;
    const x = Math.log(b.high / b.low);
    sum += x * x;
  }
  return Math.sqrt((annualization / (4 * n * Math.LN2)) * sum);
}

/** Linear total-variance interpolation. Outside the listed range, the nearest expiry is used only within 7 days. */
function atmIvAtDays(smiles: { days: number; atmIv: number | null }[], target: number): number | null {
  const pts = smiles.filter((s) => s.atmIv != null && s.atmIv > 0 && s.days > 0).sort((a, b) => a.days - b.days);
  if (!pts.length || !(target > 0)) return null;
  const first = pts[0];
  const last = pts[pts.length - 1];
  if (target <= first.days) return first.days - target <= 7 ? first.atmIv : null;
  if (target >= last.days) return target - last.days <= 7 ? last.atmIv : null;
  for (let i = 1; i < pts.length; i++) {
    if (target > pts[i].days) continue;
    const a = pts[i - 1];
    const b = pts[i];
    const w = (target - a.days) / (b.days - a.days);
    const variance = a.atmIv! ** 2 * a.days * (1 - w) + b.atmIv! ** 2 * b.days * w;
    return Math.sqrt(Math.max(variance, 0) / target);
  }
  return null;
}

/** RV10/20/60, Parkinson RV20 and IV−RV from daily bars plus the smile term. Bars are sorted by time. A short history leaves the longer windows null. */
export function realizedVol(input: {
  candles: { time: number; high: number; low: number; close: number }[];
  smiles: { days: number; atmIv: number | null }[];
  annualization?: 365 | 252;
  source?: string | null;
  unavailable?: string;
}): RealizedVol {
  const annualization = input.annualization ?? 365;
  const byTime = new Map<number, { time: number; high: number; low: number; close: number }>();
  for (const c of input.candles) {
    if (!Number.isFinite(c.time) || !(c.close > 0)) continue;
    const time = c.time > 1e12 ? c.time / 1000 : c.time;
    byTime.set(time, { time, high: c.high, low: c.low, close: c.close });
  }
  const bars = [...byTime.values()].sort((a, b) => a.time - b.time);
  const closes = bars.map((b) => b.close);
  const rv10 = closeToCloseRv(closes, 10, annualization);
  const rv20 = closeToCloseRv(closes, 20, annualization);
  const rv60 = closeToCloseRv(closes, 60, annualization);
  const parkinson20 = parkinsonRv(bars, 20, annualization);
  const atm30 = atmIvAtDays(input.smiles, 30);
  const ivRv = atm30 != null && rv20 != null ? atm30 - rv20 : null;
  const last = bars[bars.length - 1];
  return {
    rv10, rv20, rv60, parkinson20, atm30, ivRv, annualization,
    source: input.source ?? null,
    asOf: last ? new Date(last.time * 1000).toISOString() : null,
    bars: bars.length,
    ...(input.unavailable ? { unavailable: input.unavailable } : {}),
  };
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// ---------------------------------------------------------------- payoff builder

export interface OptionLeg {
  kind: 'option';
  contract: Pick<OptionContract, 'type' | 'strike' | 'expiry' | 'multiplier'> & Partial<OptionContract>;
  /** signed contracts: + long, − short */
  qty: number;
  /** entry premium per unit of underlying */
  price: number;
  /** vol used to value the leg before expiry (default: the strategy-level vol) */
  iv?: number;
}
export interface UnderlyingLeg {
  kind: 'underlying';
  /** signed units of underlying */
  qty: number;
  price: number;
}
export type Leg = OptionLeg | UnderlyingLeg;

export interface PayoffOptions {
  /** current underlying (spot or forward) */
  spot: number;
  /** valuation time for the "today" curve (unix s) */
  now: number;
  /** evaluate the curve at this time instead of now (e.g. halfway to expiry) */
  at?: number;
  r?: number;
  /** cost of carry; 0 for crypto/futures options (Black-76) */
  b?: number;
  /** default vol for legs without their own */
  iv?: number;
  /** price range as a fraction of spot (default ±50%) */
  range?: number;
  steps?: number;
  /** equity: projected cash dividends (unix s, $/share). When given, American legs use the dividend tree and b should be r */
  dividends?: { time: number; amount: number }[];
}

export interface PayoffResult {
  points: { price: number; atExpiry: number; atDate: number }[];
  /**
   * At the current spot and valuation date.
   * `value` is the structure's mark in USD (signed: long premium is positive).
   * `pnl` is that mark minus entry, in USD, for every leg including the underlying.
   * `valuePerUnit` is each leg's model price per share or coin, before the contract multiplier, in leg order.
   */
  greeks: { delta: number; gamma: number; vega: number; theta: number; value: number; pnl: number; valuePerUnit: number[] };
  /** delta and gamma per 1% move in the underlying */
  per1pct: { deltaUsd: number; gammaDelta: number; gammaUsd: number; note: string };
  /** the payoff at S = 0 and at 3× spot, beyond the grid */
  ends: { atZero: { price: number; atExpiry: number | null; atDate: number | null }; atTripleSpot: { price: number; atExpiry: number | null; atDate: number | null }; note: string };
  breakevens: number[];
  maxProfit: number | null;
  maxLoss: number | null;
  /** net premium: positive = paid (debit), negative = received (credit) */
  netPremium: number;
  /** first expiry among the legs: the curve labelled "at expiry" is valued there */
  expiry: number | null;
}

/** P&L of a multi-leg position at the first expiry and at any date, with aggregate greeks. */
export function payoff(legs: Leg[], o: PayoffOptions): PayoffResult {
  const r = o.r ?? 0;
  const b = o.b ?? r;
  const sigma = o.iv ?? 0.5;
  const optionLegs = legs.filter((l): l is OptionLeg => l.kind === 'option');
  const expiry = optionLegs.length ? Math.min(...optionLegs.map((l) => l.contract.expiry)) : null;
  const at = o.at ?? o.now;
  const units = (l: Leg) => (l.kind === 'option' ? l.qty * l.contract.multiplier : l.qty);
  // cash dividends still to come at valuation time t, inside a life of T years (the same schedule the chain's IVs used)
  const divs = (t: number, T: number) => {
    const ds = (o.dividends ?? []).map((d) => ({ t: yearsTo(d.time, t), amount: d.amount })).filter((d) => d.t > 0 && d.t <= T);
    return ds.length ? { dividends: ds, steps: DIVIDEND_TREE_STEPS } : {};
  };
  const netPremium = legs.reduce((a, l) => a + (l.kind === 'option' ? units(l) * l.price : 0), 0);

  const legValue = (l: Leg, S: number, t: number): number => {
    if (l.kind === 'underlying') return l.qty * (S - l.price);
    const T = yearsTo(l.contract.expiry, t);
    const inputs = { S: Math.max(S, 1e-9), T, r, b, sigma: l.iv ?? sigma, ...divs(t, T) };
    const v = T > 0 ? (l.contract.style === 'equity' ? americanPrice(l.contract, inputs).price : bsm({ ...inputs, K: l.contract.strike, type: l.contract.type }).price) : intrinsic(l.contract.type, S, l.contract.strike);
    return units(l) * (v - l.price);
  };
  const total = (S: number, t: number) => legs.reduce((a, l) => a + legValue(l, S, t), 0);

  const range = o.range ?? 0.5;
  const steps = o.steps ?? 120;
  const lo = Math.max(o.spot * (1 - range), 1e-9);
  const hi = o.spot * (1 + range);
  const strikes = optionLegs.map((l) => l.contract.strike).filter((k) => k > lo && k < hi);
  const raw = [...Array.from({ length: steps + 1 }, (_, i) => lo + ((hi - lo) * i) / steps), ...strikes, o.spot].sort((a, c) => a - c);
  const prices = raw.filter((x, i) => i === 0 || x - raw[i - 1] > (hi - lo) * 1e-9);
  const tExp = expiry ?? o.now;
  const points = prices.map((price) => ({ price, atExpiry: total(price, tExp), atDate: total(price, at) }));

  // breakevens on the expiry curve
  const breakevens: number[] = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const c = points[i];
    if (a.atExpiry === 0) breakevens.push(a.price);
    else if (Math.sign(a.atExpiry) !== Math.sign(c.atExpiry) && c.atExpiry !== 0) breakevens.push(a.price + ((c.price - a.price) * -a.atExpiry) / (c.atExpiry - a.atExpiry));
  }

  // bounds: at expiry the payoff is piecewise linear, so the extremes are at 0, the strikes or the slope at ∞
  const slopeUp = legs.reduce((a, l) => a + (l.kind === 'underlying' ? l.qty : l.contract.type === 'call' && l.contract.expiry === expiry ? units(l) : 0), 0);
  const kinks = [0, ...optionLegs.map((l) => l.contract.strike)];
  const atKinks = kinks.map((k) => total(k, tExp));
  const laterLegs = optionLegs.some((l) => l.contract.expiry !== expiry);
  const maxProfit = laterLegs ? null : slopeUp > 1e-12 ? null : Math.max(...atKinks);
  const maxLoss = laterLegs ? null : slopeUp < -1e-12 ? null : Math.min(...atKinks);

  // aggregate greeks at spot and valuation date. value is the USD mark; pnl is mark minus entry.
  const greeks = { delta: 0, gamma: 0, vega: 0, theta: 0, value: 0, pnl: 0, valuePerUnit: [] as number[] };
  for (const l of legs) {
    if (l.kind === 'underlying') {
      greeks.delta += l.qty;
      greeks.value += l.qty * o.spot;
      greeks.pnl += l.qty * (o.spot - l.price);
      greeks.valuePerUnit.push(o.spot);
      continue;
    }
    const T = yearsTo(l.contract.expiry, at);
    const inputs = { S: o.spot, T, r, b, sigma: l.iv ?? sigma, ...divs(at, T) };
    const g = l.contract.style === 'equity' ? americanPrice(l.contract, inputs) : bsm({ ...inputs, K: l.contract.strike, type: l.contract.type });
    const u = units(l);
    greeks.delta += u * g.delta;
    greeks.gamma += u * g.gamma;
    greeks.vega += (u * g.vega) / 100;
    greeks.theta += (u * g.theta) / 365;
    greeks.value += u * g.price;
    greeks.pnl += u * (g.price - l.price);
    greeks.valuePerUnit.push(g.price);
  }
  // the same numbers per 1% move in the underlying, the way a desk reads them
  const onePct = o.spot * 0.01;
  const per1pct = {
    deltaUsd: greeks.delta * onePct,
    gammaDelta: greeks.gamma * onePct,
    gammaUsd: 0.5 * greeks.gamma * onePct * onePct,
    note: 'deltaUsd: P&L of a +1% move from delta; gammaDelta: change in delta (units) per 1% move; gammaUsd: convexity P&L of a 1% move either way (½·Γ·(1%·S)²)',
  };
  // the ends the grid does not reach: the underlying at zero (where a short put's max loss sits) and at 3× spot
  // a model can refuse a price near zero (an American tree with cash dividends larger than S): null, not a throw
  const safe = (S: number, t: number) => {
    try {
      return total(S, t);
    } catch {
      return null;
    }
  };
  const ends = {
    atZero: { price: 0, atExpiry: safe(1e-6, tExp), atDate: safe(1e-6, at) },
    atTripleSpot: { price: 3 * o.spot, atExpiry: safe(3 * o.spot, tExp), atDate: safe(3 * o.spot, at) },
    note: `the curve covers ${((1 - range) * 100).toFixed(0)}%–${((1 + range) * 100).toFixed(0)}% of spot; maxLoss and maxProfit are over all prices from 0 up`,
  };
  return { points, greeks, per1pct, ends, breakevens, maxProfit: maxProfit === null ? null : maxProfit, maxLoss: maxLoss === null ? null : maxLoss, netPremium, expiry };
}

/**
 * Parse a strategy: "long 1 BTC-27DEC26-100000-C @0.05, short 2 BTC-27DEC26-110000-C, long 0.5 BTC @60000".
 * A price after @ is per unit of underlying (USD); for Deribit names a price below 1 is read as BTC and
 * converted at `coinPrice`. Legs without a price get it from `priceOf`.
 */
export function parseLegs(text: string, priceOf?: (c: OptionContract) => number | undefined, coinPrice?: number): Leg[] {
  return text
    .split(/[,;\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((part) => {
      const m = /^(long|short|buy|sell|\+|-)?\s*([\d.]+)?\s*x?\s*([A-Z0-9_.\-]+)\s*(?:@\s*([\d.]+))?$/i.exec(part);
      if (!m) throw new Error(`cannot read leg "${part}" (try: long 1 BTC-27DEC26-100000-C @0.05)`);
      const sign = /^(short|sell|-)$/i.test(m[1] ?? '') ? -1 : 1;
      const qty = sign * Number(m[2] ?? 1);
      const c = parseOption(m[3]);
      let price = m[4] !== undefined ? Number(m[4]) : undefined;
      if (!c) {
        if (price === undefined) throw new Error(`${m[3]}: an underlying leg needs a price (@)`);
        return { kind: 'underlying', qty, price } satisfies UnderlyingLeg;
      }
      if (price !== undefined && c.style === 'crypto' && price < 1 && coinPrice) price *= coinPrice;
      price ??= priceOf?.(c);
      if (price === undefined) throw new Error(`${c.symbol}: no price (add @price)`);
      return { kind: 'option', contract: c, qty, price } satisfies OptionLeg;
    });
}

// ---------------------------------------------------------------- margin

/**
 * Initial margin for ONE short option, USD per unit of underlying (multiply by multiplier × contracts).
 * equity — CBOE/FINRA naked: max(20%·S − OTM, 10%·S [call] or 10%·K [put]) + premium.
 * crypto — Deribit-style: max(15% − OTM/S, 10%)·S + mark premium.
 */
export function nakedMargin(c: Pick<OptionContract, 'type' | 'strike' | 'style'>, S: number, mark: number): number {
  const otm = Math.max(0, c.type === 'call' ? c.strike - S : S - c.strike);
  if (c.style === 'equity') return Math.max(0.2 * S - otm, 0.1 * (c.type === 'call' ? S : c.strike)) + mark;
  return Math.max(0.15 - otm / S, 0.1) * S + mark;
}
