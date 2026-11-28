/**
 * Options in the book's VaR by full revaluation, not by delta.
 *
 * Each historical day k gives the underlying a return r_k. Every option leg is repriced at S·(1+r_k), one day
 * closer to expiry, at today's implied vol (sticky-strike), and the change in value is that day's P&L. A
 * delta-only number is reported next to it so the convexity is visible: a short straddle looks flat by delta
 * and is not.
 *
 * What is held fixed, and said: implied vol (free historical IV surfaces don't exist for most of the book), so
 * vega risk is shown as a separate stress (±5 / ±10 vol points, all legs at once), and rates.
 */
import { americanPrice } from './american.ts';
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
  /** crypto (European on the forward, b = 0) or equity (American, BAW) */
  style: 'crypto' | 'equity';
}

const DAY_T = 1 / 365;

export function legValue(leg: OptionRiskLeg, S: number, T: number, sigma: number): number {
  if (!(S > 0)) return leg.type === 'put' ? leg.strike : 0;
  const s = Math.max(sigma, 1e-4);
  if (leg.style === 'crypto') return bsm({ S, K: leg.strike, T: Math.max(T, 0), r: 0, b: 0, sigma: s, type: leg.type }).price;
  if (T <= 0) return Math.max(0, leg.type === 'call' ? S - leg.strike : leg.strike - S);
  return americanPrice({ type: leg.type, strike: leg.strike }, { S, T, r: leg.r, sigma: s }).price;
}

/** One-day P&L of a leg (USD) when the underlying returns `ret`, vol shifted by `dVol` (absolute, 0.05 = 5 points). */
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
