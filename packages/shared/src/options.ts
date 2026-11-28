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

/** Smile for one expiry from a chain (OTM options only, as dealers quote it). */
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
  const atmIv = interp(pts.map((p) => p.logMoneyness), pts.map((p) => p.iv), 0);
  // 25Δ wings: interpolate IV against |delta| on each side
  const wing = (type: OptionType) => {
    const side = pts.filter((p) => p.type === type).map((p) => ({ d: Math.abs(p.delta), iv: p.iv })).sort((a, c) => a.d - c.d);
    return interp(side.map((s) => s.d), side.map((s) => s.iv), 0.25);
  };
  const c25 = wing('call');
  const p25 = wing('put');
  const days = T * 365;
  return {
    expiry,
    days,
    forward,
    atmIv,
    rr25: c25 !== null && p25 !== null ? c25 - p25 : null,
    bf25: c25 !== null && p25 !== null && atmIv !== null ? (c25 + p25) / 2 - atmIv : null,
    expectedMove: expectedMove(atmIv, days),
    points: pts,
  };
}

/** ATM IV, skew and curvature by expiry — the term structure. */
export function termStructure(quotes: OptionQuote[], now: number, r = 0): Smile[] {
  const expiries = [...new Set(quotes.map((q) => q.contract.expiry))].filter((e) => e > now).sort((a, b) => a - b);
  return expiries.map((e) => buildSmile(quotes, e, now, r)).filter((s): s is Smile => s !== null);
}

/** Per-expiry summary the chain's `term` and the surface both return: ATM IV, 25Δ RR, 25Δ BF, expected move. */
export function termSummary(quotes: OptionQuote[], now: number, r = 0) {
  return termStructure(quotes, now, r).map(({ points, ...s }) => s);
}

/** IV surface on a fixed log-moneyness grid × expiries (null where the chain has no strikes). */
export function volSurface(quotes: OptionQuote[], now: number, grid = [-0.4, -0.3, -0.2, -0.1, -0.05, 0, 0.05, 0.1, 0.2, 0.3, 0.4], r = 0) {
  const smiles = termStructure(quotes, now, r);
  return {
    moneyness: grid,
    rows: smiles.map((s) => ({
      expiry: s.expiry,
      days: s.days,
      forward: s.forward,
      atmIv: s.atmIv,
      rr25: s.rr25,
      bf25: s.bf25,
      expectedMove: s.expectedMove,
      iv: grid.map((x) => interp(s.points.map((p) => p.logMoneyness), s.points.map((p) => p.iv), x)),
    })),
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
  return { points, greeks, breakevens, maxProfit: maxProfit === null ? null : maxProfit, maxLoss: maxLoss === null ? null : maxLoss, netPremium, expiry };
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
