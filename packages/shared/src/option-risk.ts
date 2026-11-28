/**
 * Options in the book's VaR by full revaluation, not by delta.
 *
 * Each historical day k gives the underlying a return r_k over a calendar gap g_k (1 day for crypto, 3 over a
 * weekend for a stock). Every option leg is repriced at S·(1+r_k), g_k days closer to expiry, at today's implied
 * vol (sticky strike), and the change in value is that scenario's P&L. This is frozen-IV spot-and-time VaR:
 *   - delta-only VaR is reported beside it, and the time-only P&L (theta over one day) separately, so the gap
 *     between full and delta-only is not all gamma;
 *   - implied vol does not move with spot in the scenarios (no free history of IV surfaces for most of the book),
 *     so a crash comes without its vol spike. Vega is shown as a separate stress (±5 / ±10 vol points);
 *   - equity legs carry the same projected dividend schedule the chain solved their IV with (escrowed in the
 *     tree, same step count), and S is spot, not the forward; crypto legs are priced on the forward
 *     with b = 0, r = 0, the same as the book's own marks.
 */
import { DIVIDEND_TREE_STEPS, baw, binomialAmerican } from './american.ts';
import { bsm } from './options.ts';

export interface OptionRiskLeg {
  symbol: string;
  /** the linear instrument whose history drives it: BTCUSDT, SPY */
  underlying: string;
  type: 'call' | 'put';
  strike: number;
  /** years to expiry now */
  T: number;
  /** signed units of underlying: contracts × multiplier (negative = short) */
  units: number;
  S: number;
  sigma: number;
  r: number;
  /** crypto (European on the forward, b = 0) or equity (American, BAW / tree with dividends) */
  style: 'crypto' | 'equity';
  /** equity: cash dividends before expiry, years from now */
  dividends?: { t: number; amount: number }[];
  /** equity without a schedule: continuous dividend yield (b = r − q), the same one its IV was solved with */
  q?: number;
}

const DAY_T = 1 / 365;

export function legValue(leg: OptionRiskLeg, S: number, T: number, sigma: number): number {
  if (!(S > 0)) return leg.type === 'put' ? leg.strike : 0;
  const s = Math.max(sigma, 1e-4);
  if (leg.style === 'crypto') return bsm({ S, K: leg.strike, T: Math.max(T, 0), r: 0, b: 0, sigma: s, type: leg.type }).price;
  if (T <= 0) return Math.max(0, leg.type === 'call' ? S - leg.strike : leg.strike - S);
  // time passes by (leg.T − T): dividends move closer by the same amount; paid ones drop out
  const shift = leg.T - T;
  const dividends = leg.dividends?.map((d) => ({ t: d.t - shift, amount: d.amount })).filter((d) => d.t > 0 && d.t <= T);
  const p = { S, K: leg.strike, T, r: leg.r, b: dividends?.length ? leg.r : leg.r - (leg.q ?? 0), sigma: s, type: leg.type };
  // value only (revaluation runs this hundreds of times): BAW, or the Leisen–Reimer tree when a dividend falls before expiry
  return dividends?.length ? binomialAmerican(p, { steps: DIVIDEND_TREE_STEPS, dividends }).price : baw(p);
}

/** P&L of a leg (USD) when the underlying returns `ret` over `dt` years, vol shifted by `dVol` (0.05 = 5 points). */
export function legPnl(leg: OptionRiskLeg, ret: number, dVol = 0, dt = DAY_T): number {
  const v0 = legValue(leg, leg.S, leg.T, leg.sigma);
  const v1 = legValue(leg, leg.S * (1 + ret), leg.T - dt, leg.sigma + dVol);
  return leg.units * (v1 - v0);
}

/** Delta (units of underlying) of a leg, by central difference on the same pricer the revaluation uses. */
export function legDelta(leg: OptionRiskLeg): number {
  const h = leg.S * 1e-3;
  return (leg.units * (legValue(leg, leg.S + h, leg.T, leg.sigma) - legValue(leg, leg.S - h, leg.T, leg.sigma))) / (2 * h);
}

export function legGamma(leg: OptionRiskLeg): number {
  const h = leg.S * 1e-3;
  return (leg.units * (legValue(leg, leg.S + h, leg.T, leg.sigma) - 2 * legValue(leg, leg.S, leg.T, leg.sigma) + legValue(leg, leg.S - h, leg.T, leg.sigma))) / h ** 2;
}

/** Book P&L of all legs when every implied vol moves by dVol, spot unchanged, no time passing. */
export function vegaStress(legs: OptionRiskLeg[], dVol: number): number {
  return legs.reduce((a, l) => a + l.units * (legValue(l, l.S, l.T, l.sigma + dVol) - legValue(l, l.S, l.T, l.sigma)), 0);
}
