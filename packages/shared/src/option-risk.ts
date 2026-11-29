/**
 * Options in the book's VaR by full revaluation, not by delta.
 *
 * Each historical step k gives the underlying a return r_k over a calendar gap g_k (1 day for crypto, 3 over a
 * weekend for a stock). Every option leg is repriced at S·(1+r_k), g_k days closer to expiry, and the change in value
 * is that scenario's P&L (sticky strike). Implied vol in the scenario:
 *   - BTC / ETH: today's IV × that step's ratio in Deribit's 30-day DVOL index (β = 1, the same multiplier on every
 *     strike and expiry: no smile or term-structure dynamics);
 *   - equity, and any day without index data: frozen at today's (no free IV history), so a crash there comes
 *     without its vol spike. The ±5 / ±10-point vega stress is an add-on there and a separate what-if elsewhere;
 *   - delta-only VaR and theta are reported beside it, so the full-minus-delta gap reads as convexity net of decay;
 *   - equity legs carry the same projected dividend schedule the chain solved their IV with (escrowed in the
 *     tree, same step count), and S is spot, not the forward; crypto legs are priced on the forward
 *     with b = 0, r = 0, the same as the book's own marks.
 */
import { DIVIDEND_TREE_STEPS, baw, binomialAmerican } from './american.ts';
import type { Candle } from './types.ts';
import { bsm } from './options.ts';

/** `BTC-25DEC26-50000-P:1,SPY261218C00600000:-2` → proposed option trades (qty in contracts, negative = sell). */
export function parseOptionAdds(q: unknown): { symbol: string; qty: number }[] {
  if (Array.isArray(q)) return q.filter((x) => x && typeof x.symbol === 'string' && Number.isFinite(Number(x.qty))).map((x) => ({ symbol: String(x.symbol).toUpperCase(), qty: Number(x.qty) }));
  return String(q ?? '')
    .split(',')
    .filter(Boolean)
    .map((x) => {
      const i = x.lastIndexOf(':');
      return { symbol: x.slice(0, i).toUpperCase(), qty: Number(x.slice(i + 1)) };
    })
    .filter((x) => x.symbol && Number.isFinite(x.qty) && x.qty !== 0);
}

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
  /** Option quote provenance, when available. */
  source?: string;
  quoteTime?: number;
}

const DAY_T = 1 / 365;
const DAY_SECONDS = 86400;
const ATR_PERIOD = 14;
const ASSUMED_IV_POINTS = 5;

export function optionGapRisk(legs: OptionRiskLeg[], history: Record<string, Candle[]>, volIndex: Record<string, Map<number, number>>) {
  const underlyings = [...new Set(legs.filter(leg => leg.units !== 0).map(leg => leg.underlying))];
  return underlyings.map(underlying => {
    const book = legs.filter(leg => leg.underlying === underlying && leg.units !== 0);
    const today = Math.floor(Date.now() / 1000 / DAY_SECONDS);
    const byDay = new Map((history[underlying] ?? []).filter(bar =>
      Math.floor(bar.time / DAY_SECONDS) < today && [bar.high, bar.low, bar.close].every(Number.isFinite) &&
      bar.low > 0 && bar.high >= bar.low && bar.close > 0).map(bar => [Math.floor(bar.time / DAY_SECONDS), bar]));
    const bars = [...byDay.values()].sort((a, b) => a.time - b.time);
    const recent = bars.slice(-(ATR_PERIOD + 1));
    if (recent.length <= ATR_PERIOD) return { underlying, atr: null, scenarios: [], warning: 'Daily ATR needs 15 completed daily bars.' };
    const last = recent.at(-1)!;
    const atr = recent.slice(1).reduce((sum, bar, i) =>
      sum + Math.max(bar.high - bar.low, Math.abs(bar.high - recent[i].close), Math.abs(bar.low - recent[i].close)), 0) / ATR_PERIOD;
    const index = volIndex[underlying];
    const inverseMoves: number[] = [];
    for (let i = 1; i < bars.length; i++) {
      const from = Math.floor(bars[i - 1].time / DAY_SECONDS);
      const to = Math.floor(bars[i].time / DAY_SECONDS);
      const before = index?.get(from);
      const after = index?.get(to);
      if (to !== from + 1 || !before || !after || !(before > 0 && after > 0)) continue;
      const change = after / before - 1;
      if (Number.isFinite(change) && change * (bars[i].close - bars[i - 1].close) < 0) inverseMoves.push(Math.abs(change));
    }
    inverseMoves.sort((a, b) => a - b);
    const mid = Math.floor(inverseMoves.length / 2);
    const dvolPerAtr = inverseMoves.length >= 10 ? (inverseMoves[mid] + inverseMoves[Math.floor((inverseMoves.length - 1) / 2)]) / 2 : null;
    return {
      underlying, atr, referenceClose: last.close, referenceTime: last.time, period: ATR_PERIOD,
      label: 'Instantaneous option-only full revaluation in USD. ATR is the mean of 14 completed daily true ranges. Time to expiry is unchanged.',
      ivModel: dvolPerAtr === null ? 'Assumed ±5 IV points per ATR (fewer than 10 paired inverse spot/DVOL daily moves).' :
        'Compound the median absolute relative DVOL change on inverse spot/DVOL days once per ATR, up for spot declines and down for advances.',
      ...(dvolPerAtr === null ? {} : { source: 'Deribit DVOL' }),
      dvolDailyObservations: inverseMoves.length, dvolRelativeMovePerAtr: dvolPerAtr,
      scenarios: [-3, -2, -1, 1, 2, 3].map(atrMultiple => {
        const spotReturn = Math.max(-1, atrMultiple * atr / last.close);
        const ivMultiplier = dvolPerAtr === null ? null : (1 + dvolPerAtr) ** -atrMultiple;
        const ivShiftPoints = ivMultiplier === null ? -atrMultiple * ASSUMED_IV_POINTS : null;
        const pnl = book.reduce((sum, leg) => sum + legPnl(leg, spotReturn,
          ivMultiplier === null ? ivShiftPoints! / 100 : leg.sigma * (ivMultiplier - 1), 0), 0);
        return { atrMultiple, spotReturn, spotFloored: atrMultiple * atr < -last.close, ivMultiplier, ivShiftPoints, pnl, loss: Math.max(0, -pnl) };
      }),
    };
  });
}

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
