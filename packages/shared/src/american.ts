import { bsm, ncdf, type Greeks, type OptionContract, type PriceInputs } from './options.ts';

export interface CashDividend { t: number; amount: number }
/** Leisen–Reimer steps used wherever a dividend tree prices an option: chain IVs, marks, payoff and VaR agree. */
export const DIVIDEND_TREE_STEPS = 101;

export interface TreeOptions { steps?: number; dividends?: CashDividend[]; /** record the early-exercise boundary (slower) */ boundary?: boolean }
const payoff = (p: PriceInputs, S: number) => Math.max(0, p.type === 'call' ? S - p.K : p.K - S);

/** Barone-Adesi–Whaley quadratic approximation. */
export function baw(p: PriceInputs): number {
  const { S, K, T, r, sigma, type } = p;
  const b = p.b ?? r;
  if (!(S > 0) || !(K > 0)) throw new Error('S and K must be positive');
  if (T <= 0) return payoff(p, S);
  if (sigma <= 0) {
    // Deterministic exercise value, maximised over the remaining life.
    let best = payoff(p, S);
    for (let i = 1; i <= 256; i++) {
      const t = T * i / 256;
      best = Math.max(best, Math.exp(-r * t) * payoff(p, S * Math.exp(b * t)));
    }
    return best;
  }
  if (type === 'call' && b >= r && r >= 0) return bsm(p).price;
  const v2 = sigma * sigma;
  const n = 2 * b / v2;
  const k = Math.abs(r) < 1e-10 ? 2 / (v2 * T) : 2 * r / (v2 * -Math.expm1(-r * T));
  const root = Math.sqrt((n - 1) ** 2 + 4 * k);
  const q = (-(n - 1) + (type === 'call' ? root : -root)) / 2;
  const carry = Math.exp((b - r) * T);
  const premium = (x: number) => {
    const d1 = (Math.log(x / K) + (b + v2 / 2) * T) / (sigma * Math.sqrt(T));
    return type === 'call' ? x * (1 - carry * ncdf(d1)) / q : -x * (1 - carry * ncdf(-d1)) / q;
  };
  const f = (x: number) => bsm({ ...p, S: x }).price + premium(x) - payoff(p, x);
  // Find the nontrivial critical root, then use bracketed Newton iteration.
  let lo = type === 'call' ? K : K * 1e-8;
  let hi = type === 'call' ? K * 2 : K;
  if (type === 'call') for (let i = 0; i < 80 && f(hi) > 0; i++) hi *= 2;
  let x = (lo + hi) / 2;
  for (let i = 0; i < 100; i++) {
    const y = f(x);
    if (Math.abs(y) < 1e-11) break;
    if ((type === 'call' && y > 0) || (type === 'put' && y < 0)) lo = x; else hi = x;
    const h = x * 1e-5;
    const derivative = (f(x + h) - f(x - h)) / (2 * h);
    const next = x - y / derivative;
    x = next > lo && next < hi ? next : (lo + hi) / 2;
  }
  if ((type === 'call' && S >= x) || (type === 'put' && S <= x)) return payoff(p, S);
  return Math.max(payoff(p, S), bsm(p).price + premium(x) * (S / x) ** q);
}

/** Leisen–Reimer tree with an escrowed cash-dividend stock process. */
export function binomialAmerican(p: PriceInputs, options: TreeOptions = {}) {
  let n = Math.max(3, Math.floor(options.steps ?? 201));
  if (n % 2 === 0) n++;
  const { S, K, T, r, sigma } = p;
  const b = p.b ?? r;
  const dividends = (options.dividends ?? []).filter((d) => d.t > 0 && d.t <= T && d.amount > 0);
  const pv = (t: number) => dividends.reduce((a, d) => a + (d.t > t + 1e-12 ? d.amount * Math.exp(-r * (d.t - t)) : 0), 0);
  const x = S - pv(0);
  if (!(x > 0)) throw new Error('Present value of dividends must be below spot');
  if (T <= 0 || sigma <= 0) return { price: baw(p), delta: 0, gamma: 0, theta: 0, boundary: [] as { t: number; S: number }[] };
  const dt = T / n;
  const d1 = (Math.log(x / K) + (b + sigma ** 2 / 2) * T) / (sigma * Math.sqrt(T));
  const d2 = d1 - sigma * Math.sqrt(T);
  const pp = (z: number) => 0.5 + Math.sign(z) * Math.sqrt(Math.max(0, 0.25 - 0.25 * Math.exp(-((z / (n + 1 / 3 + 0.1 / (n + 1))) ** 2) * (n + 1 / 6))));
  const prob = pp(d2);
  const prob1 = pp(d1);
  const u = Math.exp(b * dt) * prob1 / prob;
  const d = (Math.exp(b * dt) - prob * u) / (1 - prob);
  const disc = Math.exp(-r * dt);
  // precomputed per level / power: the backward pass is O(n²) multiplications, not O(n²) pow + dividend sums
  const pvAt = Array.from({ length: n + 1 }, (_, i) => pv(i * dt));
  const uPow = new Float64Array(n + 1);
  const dPow = new Float64Array(n + 1);
  uPow[0] = dPow[0] = 1;
  for (let i = 1; i <= n; i++) {
    uPow[i] = uPow[i - 1] * u;
    dPow[i] = dPow[i - 1] * d;
  }
  const stock = (i: number, j: number) => x * uPow[j] * dPow[i - j] + pvAt[i];
  const values = new Float64Array(n + 1);
  for (let j = 0; j <= n; j++) values[j] = payoff(p, stock(n, j));
  const boundary: { t: number; S: number }[] = [];
  const level1 = [0, 0];
  const level2 = [0, 0, 0];
  const call = p.type === 'call';
  const q1 = 1 - prob;
  // backward induction in place: values[j] at level i only needs values[j] and values[j + 1] from level i + 1
  for (let i = n - 1; i >= 0; i--) {
    let edge = call ? Infinity : -Infinity;
    let hit = false;
    for (let j = 0; j <= i; j++) {
      const st = stock(i, j);
      const continuation = disc * (prob * values[j + 1] + q1 * values[j]);
      const exercise = call ? st - K : K - st;
      if (exercise > 0 && exercise > continuation + 1e-12) {
        values[j] = exercise;
        if (options.boundary) {
          hit = true;
          edge = call ? Math.min(edge, st) : Math.max(edge, st);
        }
      } else values[j] = continuation;
    }
    if (hit) boundary.push({ t: i * dt, S: edge });
    if (i === 2) [level2[0], level2[1], level2[2]] = [values[0], values[1], values[2]];
    if (i === 1) [level1[0], level1[1]] = [values[0], values[1]];
  }
  const delta = (level1[1] - level1[0]) / (stock(1, 1) - stock(1, 0));
  const du = (level2[2] - level2[1]) / (stock(2, 2) - stock(2, 1));
  const dd = (level2[1] - level2[0]) / (stock(2, 1) - stock(2, 0));
  const gamma = (du - dd) / ((stock(2, 2) - stock(2, 0)) / 2);
  // In a Leisen–Reimer tree u·d ≠ 1, so the middle node two steps on is not at today's spot: remove the part of
  // the value change that is a spot move (Δ·ΔS + ½Γ·ΔS²) before calling the rest time decay.
  const dS = stock(2, 1) - stock(0, 0);
  const theta = (level2[1] - values[0] - delta * dS - 0.5 * gamma * dS * dS) / (2 * dt);
  return { price: values[0], delta, gamma, theta, boundary: boundary.reverse() };
}

/** American price and greeks; carry is held fixed for rate bumps unless b defaults to r. */
export function americanPrice(contract: Pick<OptionContract, 'type' | 'strike'>, inputs: Omit<PriceInputs, 'type' | 'K'> & TreeOptions): Greeks {
  const { steps, dividends, ...rest } = inputs;
  const p: PriceInputs = { ...rest, K: contract.strike, type: contract.type };
  const tree = dividends?.some((d) => d.t > 0 && d.t <= p.T && d.amount > 0);
  // `shift` years of time passing moves every dividend that much closer (paid ones drop out)
  const price = (v: PriceInputs, shift = 0) => tree ? binomialAmerican(v, { steps, dividends: shift ? dividends!.map((d) => ({ t: d.t - shift, amount: d.amount })).filter((d) => d.t > 0) : dividends }).price : baw(v);
  const value = price(p);
  const h = Math.max(p.S * 1e-3, 1e-4), v = Math.max(1e-5, Math.min(1e-4, p.sigma / 2)), rate = 1e-4;
  const up = price({ ...p, S: p.S + h }), down = price({ ...p, S: p.S - h });
  const dt = Math.min(1 / 3650, p.T / 2);
  const greeks = tree ? binomialAmerican(p, { steps, dividends }) : null;
  const bumpedRate = (dr: number) => ({ ...p, r: p.r + dr, b: p.b === undefined ? undefined : p.b });
  return { price: value, delta: greeks?.delta ?? (up - down) / (2 * h), gamma: greeks?.gamma ?? (up - 2 * value + down) / h ** 2,
    // theta by bump-and-reprice for both pricers: one consistent definition (value change per year of time passing)
    theta: dt > 0 ? (price({ ...p, T: p.T - dt }, dt) - value) / dt : 0,
    vega: p.sigma > v ? (price({ ...p, sigma: p.sigma + v }) - price({ ...p, sigma: p.sigma - v })) / (2 * v) : 0,
    rho: (price(bumpedRate(rate)) - price(bumpedRate(-rate))) / (2 * rate) };
}

/** American value only (no greeks): BAW, or the Leisen–Reimer tree when a cash dividend falls before expiry. */
export function americanValue(contract: Pick<OptionContract, 'type' | 'strike'>, inputs: Omit<PriceInputs, 'type' | 'K'> & TreeOptions): number {
  const { steps, dividends, ...rest } = inputs;
  const p: PriceInputs = { ...rest, K: contract.strike, type: contract.type };
  return dividends?.some((d) => d.t > 0 && d.t <= p.T && d.amount > 0) ? binomialAmerican(p, { steps, dividends }).price : baw(p);
}

/** Implied American volatility using a bracketed Newton solver. */
export function impliedVolAmerican(target: number, contract: Pick<OptionContract, 'type' | 'strike'>, inputs: Omit<PriceInputs, 'type' | 'K' | 'sigma'> & TreeOptions): number | null {
  if (target < Math.max(0, contract.type === 'call' ? inputs.S - contract.strike : contract.strike - inputs.S) - 1e-10 || inputs.T <= 0) return null;
  const f = (sigma: number) => americanValue(contract, { ...inputs, sigma }) - target;
  let lo = 1e-6, hi = 5;
  if (f(lo) > 1e-8) return null;
  while (f(hi) < 0 && hi < 100) hi *= 2;
  if (f(hi) < 0) return null;
  let x = (lo + hi) / 2;
  for (let i = 0; i < 80; i++) {
    const y = f(x);
    if (Math.abs(y) < 1e-8 * Math.max(1, target)) return x;
    if (y > 0) hi = x; else lo = x;
    const h = Math.min(1e-4, x / 2);
    const slope = (f(x + h) - f(x - h)) / (2 * h);
    const next = x - y / slope;
    x = next > lo && next < hi ? next : (lo + hi) / 2;
  }
  return x;
}

/** Exercise signal. Dividend time is measured in years from valuation. */
export function earlyExerciseOptimal(contract: Pick<OptionContract, 'type' | 'strike'>, S: number, T: number, r: number, q: number, sigma: number, nextExDiv?: CashDividend): { optimal: boolean; reason: string } {
  const p: PriceInputs = { S, K: contract.strike, T, r, b: r - q, sigma, type: contract.type };
  const intrinsic = payoff(p, S);
  if (intrinsic <= 0 || T <= 0) return { optimal: false, reason: 'not in the money' };
  if (contract.type === 'call') {
    if (!nextExDiv || nextExDiv.t <= 0 || nextExDiv.t > T) return { optimal: false, reason: 'no upcoming dividend' };
    const timeValue = Math.max(0, bsm(p).price - intrinsic);
    return nextExDiv.amount > timeValue ? { optimal: true, reason: 'early: ex-div' } : { optimal: false, reason: 'dividend does not exceed time value' };
  }
  const optimal = baw(p) <= intrinsic + 1e-8;
  return { optimal, reason: optimal ? 'early: put exercise' : 'continuation value exceeds intrinsic' };
}
