/** Named, hypothetical factor shocks. These are models, not historical observations. */
import type { Candle } from './types.ts';
import type { RiskPosition } from './portfolio.ts';
import { type OptionRiskLeg, legValue } from './option-risk.ts';
import { resolveInstrument } from './instruments.ts';
import { ols } from './regression.ts';
import { fxAlignedSeries, fxDollarWarning, isFxPair, MAX_ALIGNED_GAP_DAYS, NY_FX_BASIS } from './fx-alignment.ts';
export { isFxPair } from './fx-alignment.ts';

/** Returns are decimal fractions; IV shifts are volatility points (20 means +0.20 IV). */
export const FX_RATE_FACTOR = 'FX-RATE-SPREAD-BP';
export interface FxRateSpread {
  basis: '2y-yield' | 'policy-rate';
  levels: { time: number; value: number }[];
  sources: string[];
  warnings: string[];
}

export interface ScenarioShock {
  name: string;
  moves: Record<string, number>;
  /** Signed change (bp) of base minus quote yield, for FX positions only. */
  rateSpreadBp?: number;
  /** Shift every option's IV by this many volatility points. */
  ivShift?: number;
  /** Per-underlying IV point shift, overriding ivShift for that underlying. */
  ivShifts?: Record<string, number>;
}
export interface ScenarioBook {
  positions: { symbol: string; exposureUsd: number | null }[];
  options?: OptionRiskLeg[];
  unpricedOptions?: { symbol: string; underlying: string }[];
}
export interface ScenarioPosition {
  symbol: string;
  type: 'linear' | 'option';
  underlying?: string;
  exposureUsd?: number | null;
  method: 'direct' | 'beta' | 'unshocked' | 'unknown';
  move: number | null;
  pnl: number | null;
  beta: Record<string, number> | null;
  r2: number | null;
  observations: number | null;
  betaQuality?: 'weak' | 'adequate';
  alignment?: string;
  factorMoves?: Record<string, number>;
  rateSpreadBasis?: FxRateSpread['basis'];
  rateSpreadChanges?: number;
  ivShift?: number;
  spot?: number;
  iv?: number;
  source?: string;
  quoteTime?: number;
  warning?: string;
}
export interface ScenarioResult {
  name: string;
  label: 'modelled shock, not a historical observation';
  moves: Record<string, number>;
  rateSpreadBp?: number;
  pnl: number;
  pnlPctEquity: number | null;
  complete: boolean;
  pnlExcludingWeakFit: number | null;
  pnlPctEquityExcludingWeakFit: number | null;
  weakFit: { count: number; allBetaFitsWeak: boolean; pnl: number; retainedPositions: number; minR2: number; minObservations: number };
  positions: ScenarioPosition[];
  warnings: string[];
}
export interface ScenarioReport { equity: number; scenarios: ScenarioResult[]; warnings: string[] }

export const BUILTIN_SCENARIOS: ScenarioShock[] = [
  // equity selloffs come with a vol spike on every book (modelled: roughly VIX's move in past selloffs, applied to
  // all option IVs, crypto included); the ivShift is in the name so it is never a hidden assumption
  { name: 'equities -5%, IV +3 points', moves: { SPY: -0.05 }, ivShift: 3 },
  { name: 'equities -10%, IV +7 points', moves: { SPY: -0.10 }, ivShift: 7 },
  { name: 'equities -20%, IV +15 points', moves: { SPY: -0.20 }, ivShift: 15 },
  { name: 'rates: TLT -5%', moves: { TLT: -0.05 } },
  { name: 'USD: UUP +3%', moves: { UUP: 0.03 } },
  { name: 'crude +15%', moves: { USOIL: 0.15 } },
  { name: 'crude -15%', moves: { USOIL: -0.15 } },
  { name: 'BTC -20%, IV +20 points', moves: { BTCUSDT: -0.20 }, ivShifts: { BTCUSDT: 20 } },
  { name: 'BTC -40%, IV +20 points', moves: { BTCUSDT: -0.40 }, ivShifts: { BTCUSDT: 20 } },
];

export const FX_RATE_SCENARIO: ScenarioShock = { name: '2y spread -50bp', moves: {}, rateSpreadBp: -50 };

const MIN_BETA_R2 = 0.30;
const MIN_BETA_OBSERVATIONS = 60;
const DAY = 86400;
const EQUITY_PROXIES = ['QQQ', '^NDX', 'NDX'];
function isBtcOrEth(symbol: string) {
  const { base, market } = resolveInstrument(symbol);
  return ['BTC', 'ETH'].includes(symbol.toUpperCase()) || (market === 'crypto' && (base === 'BTC' || base === 'ETH'));
}

export function scenarioFactorSymbols(shocks: ScenarioShock[], underlyings: string[]): string[] {
  const factors = shocks.flatMap(s => Object.keys(s.moves).map(symbol => symbol.toUpperCase()));
  if (underlyings.some(isBtcOrEth) && shocks.some(s => {
    const names = Object.keys(s.moves).map(symbol => symbol.toUpperCase());
    return names.includes('SPY') && !EQUITY_PROXIES.some(symbol => names.includes(symbol));
  })) factors.push('QQQ');
  return [...new Set(factors)];
}
const closeMap = (cs: Candle[] = []) => new Map(cs.filter((c) => Number.isFinite(c.close) && c.close > 0).map((c) => [Math.floor(c.time / DAY), c.close]));

/**
 * Joint OLS with an intercept on close-to-close returns between common trading dates. Each regression uses
 * up to the latest 500 common intervals. An unavailable or singular regression is unknown, never a zero beta.
 * Options are repriced at the shocked spot and shifted IV with no time elapsed.
 */
export function scenarioShock(book: ScenarioBook | RiskPosition[], history: Record<string, Candle[]>, equity: number, shocks: ScenarioShock[] = BUILTIN_SCENARIOS, rateSpreads: Record<string, FxRateSpread> = {}, fxCloses: Record<string, Candle[]> = {}): ScenarioReport {
  const positions = Array.isArray(book) ? book : book.positions;
  const options = Array.isArray(book) ? [] : (book.options ?? []);
  const unpricedOptions = Array.isArray(book) ? [] : (book.unpricedOptions ?? []);
  const maps = new Map(Object.entries(history).map(([s, cs]) => [s.toUpperCase(), closeMap(cs)]));
  const overall: string[] = [];
  const scenarios = shocks.map((shock): ScenarioResult => {
    const warnings: string[] = [];
    const moves = Object.fromEntries(Object.entries(shock.moves).map(([s, v]) => [s.toUpperCase(), v]));
    const shockFactors = Object.keys(moves);
    if (!shock.name.trim() || shockFactors.some((s) => !s || !Number.isFinite(moves[s]) || moves[s] < -1) || (shock.rateSpreadBp !== undefined && !Number.isFinite(shock.rateSpreadBp)) || (shock.ivShift !== undefined && !Number.isFinite(shock.ivShift)) || Object.values(shock.ivShifts ?? {}).some((v) => !Number.isFinite(v))) throw new Error(`Invalid scenario ${shock.name || '(unnamed)'}`);
    const ivShifts = Object.fromEntries(Object.entries(shock.ivShifts ?? {}).map(([s, v]) => [s.toUpperCase(), v]));
    const mapping = (symbol: string): Pick<ScenarioPosition, 'method' | 'move' | 'beta' | 'r2' | 'observations' | 'warning' | 'factorMoves' | 'rateSpreadBasis' | 'rateSpreadChanges' | 'alignment'> => {
      const sym = symbol.toUpperCase();
      if (Object.hasOwn(moves, sym)) return { method: 'direct', move: moves[sym], beta: null, r2: null, observations: null };
      const factorMoves = { ...moves };
      if (isBtcOrEth(sym) && Object.hasOwn(factorMoves, 'SPY')) {
        // Treat a generic US equity shock as a Nasdaq-100 shock of equal magnitude for BTC/ETH.
        const proxy = EQUITY_PROXIES.find(s => Object.hasOwn(factorMoves, s)) ?? 'QQQ';
        factorMoves[proxy] ??= factorMoves.SPY;
        delete factorMoves.SPY;
      }
      const useRateSpread = shock.rateSpreadBp !== undefined && isFxPair(sym);
      const rate = useRateSpread ? rateSpreads[sym] : undefined;
      if (useRateSpread) factorMoves[FX_RATE_FACTOR] = shock.rateSpreadBp!;
      const rateMap = rate ? new Map(rate.levels.map(p => [Math.floor(p.time / DAY), p.value])) : undefined;
      const factorNames = Object.keys(factorMoves);
      if (!factorNames.length) return { method: 'unshocked', move: 0, beta: null, r2: null, observations: null };
      const prices = [sym, ...Object.keys(factorMoves).filter(s => s !== FX_RATE_FACTOR)];
      const align = prices.length > 1 && prices.some(isFxPair);
      const alignment = align ? NY_FX_BASIS : useRateSpread ? 'Rates and FX are paired by publication date; the yield series has no intraday close.' : undefined;
      const all = [sym, ...factorNames].map(s => s === FX_RATE_FACTOR ? rateMap : align ? closeMap(fxAlignedSeries(s, history, fxCloses)) : maps.get(s));
      const missing = [sym, ...factorNames].filter((_s, i) => !all[i] || all[i]!.size < 2);
      if (missing.length) return { method: 'unknown', move: null, beta: null, r2: null, observations: null, alignment,
        warning: `Missing ${align ? 'synchronized 16:00 New York' : 'daily'} history: ${[...new Set(missing)].join(', ')}${align ? '. Use UUP for a dollar factor with a US equity session close.' : ''}` };
      const common = [...all[0]!.keys()].filter((d) => all.every((m) => m!.has(d))).sort((a,b) => a-b).slice(-501);
      const steps = common.slice(1).map((b, i) => [common[i], b]).filter(([a, b]) => !align || b - a <= MAX_ALIGNED_GAP_DAYS);
      if (steps.length < Math.max(3, factorNames.length + 2)) return { method: 'unknown', move: null, beta: null, r2: null, observations: steps.length, alignment, warning: 'Insufficient common daily history for regression' };
      const returns = all.map((m, j) => steps.map(([a, b]) => factorNames[j - 1] === FX_RATE_FACTOR
        ? m!.get(b)! - m!.get(a)! : m!.get(b)! / m!.get(a)! - 1));
      const rateSpreadChanges = rate ? returns[factorNames.indexOf(FX_RATE_FACTOR) + 1].filter(x => Math.abs(x) > 1e-8).length : undefined;
      try {
        const fit = ols(returns[0], returns[0].map((_r, i) => returns.slice(1).map((x) => x[i])), { lags: 0 });
        const beta = Object.fromEntries(factorNames.map((s, i) => [s, fit.beta[i + 1]]));
        const raw = factorNames.reduce((sum, s) => sum + beta[s] * factorMoves[s], 0);
        if (!Number.isFinite(raw) || !Number.isFinite(fit.r2)) throw new Error('non-finite beta or modelled return');
        const dollarWarnings = isFxPair(sym) ? Object.entries(beta).map(([s, b]) => fxDollarWarning(sym, s, b, fit.r2)).filter(Boolean) : [];
        if (raw < -1) dollarWarnings.push(`Modelled return ${(raw * 100).toFixed(1)}% capped at -100%`);
        if (fit.n < 60) dollarWarnings.push(`Only ${fit.n} common returns; beta may be unreliable`);
        return { method: 'beta', move: Math.max(-1, raw), factorMoves, rateSpreadBasis: rate?.basis, rateSpreadChanges, alignment, beta, r2: fit.r2, observations: fit.n, warning: dollarWarnings.join(' ') || undefined };
      } catch (e) {
        return { method: 'unknown', move: null, beta: null, r2: null, observations: steps.length, alignment, warning: `Regression unavailable: ${(e as Error).message}` };
      }
    };
    const rows: ScenarioPosition[] = positions.map((p) => {
      const map = mapping(p.symbol);
      if (p.exposureUsd === null || !Number.isFinite(p.exposureUsd)) return { symbol: p.symbol, type: 'linear', exposureUsd: p.exposureUsd, ...map, method: 'unknown', move: null, pnl: null, warning: 'Position could not be priced in USD' };
      const pnl = map.move === null ? null : p.exposureUsd * map.move;
      if (pnl !== null && !Number.isFinite(pnl)) return { symbol: p.symbol, type: 'linear', exposureUsd: p.exposureUsd, ...map, method: 'unknown', pnl: null, warning: 'Position P&L is not finite' };
      return { symbol: p.symbol, type: 'linear', exposureUsd: p.exposureUsd, ...map, pnl };
    });
    for (const leg of options) {
      const map = mapping(leg.underlying);
      const shift = ivShifts[leg.underlying.toUpperCase()] ?? shock.ivShift ?? 0;
      if (![leg.S, leg.strike, leg.T, leg.sigma, leg.r, leg.units].every(Number.isFinite) || leg.S <= 0 || leg.strike <= 0 || leg.T < 0 || leg.sigma <= 0) {
        rows.push({ symbol: leg.symbol, underlying: leg.underlying, type: 'option', method: 'unknown', move: null, pnl: null, beta: null, r2: null, observations: null, warning: 'Option valuation inputs are invalid' });
        continue;
      }
      const shiftedIv = leg.sigma + shift / 100;
      const ivWarning = shiftedIv < 0.0001 ? 'Shifted IV floored at 0.01%' : undefined;
      const pnl = map.move === null ? null : leg.units * (legValue(leg, leg.S * (1 + map.move), leg.T, shiftedIv) - legValue(leg, leg.S, leg.T, leg.sigma));
      const badValue = pnl !== null && !Number.isFinite(pnl);
      rows.push({ symbol: leg.symbol, underlying: leg.underlying, type: 'option', ...map, method: badValue ? 'unknown' : map.method, ivShift: shift, spot: leg.S, iv: leg.sigma, source: leg.source, quoteTime: leg.quoteTime, warning: [map.warning, ivWarning, badValue ? 'Option revaluation is not finite' : undefined].filter(Boolean).join('; ') || undefined, pnl: badValue ? null : pnl });
    }
    for (const leg of unpricedOptions) rows.push({ symbol: leg.symbol, underlying: leg.underlying, type: 'option', method: 'unknown', move: null, pnl: null, beta: null, r2: null, observations: null, warning: 'Option cannot be valued because its underlying spot or observed implied volatility is unavailable' });
    let weakCount = 0, weakPnl = 0, retainedPositions = 0, pnlExcludingWeakFit = 0;
    for (const row of rows) {
      if (row.method === 'beta') {
        row.betaQuality = row.warning?.includes('FX dollar fit') || (row.r2 ?? 0) < MIN_BETA_R2 || (row.observations ?? 0) < MIN_BETA_OBSERVATIONS || (row.rateSpreadChanges !== undefined && row.rateSpreadChanges < 10) ? 'weak' : 'adequate';
      }
      if (row.warning) warnings.push(`${row.symbol}: ${row.warning}`);
      if (row.pnl === null) continue;
      if (row.betaQuality === 'weak') {
        weakCount++;
        weakPnl += row.pnl;
      } else {
        retainedPositions++;
        pnlExcludingWeakFit += row.pnl;
      }
    }
    if (weakCount) warnings.push(`${weakCount} weak beta fit(s) included in the full estimate. The sensitivity excludes their entire P&L${retainedPositions ? '' : ' and has no priced positions left'}.`);
    const allBetaFitsWeak = weakCount > 0 && !rows.some(row => row.betaQuality === 'adequate');
    if (allBetaFitsWeak) warnings.push('All estimated beta fits are weak. Any retained P&L comes from positions that do not rely on an estimated beta.');
    const retainedPnl = weakCount && !retainedPositions ? null : pnlExcludingWeakFit;
    const missing = rows.filter((row) => row.pnl === null).map((row) => row.symbol);
    if (missing.length) warnings.push(`Incomplete scenario; P&L excludes unmapped or unpriced positions: ${missing.join(', ')}`);
    const pnl = rows.reduce((sum, row) => sum + (row.pnl ?? 0), 0);
    return { name: shock.name, label: 'modelled shock, not a historical observation', moves, rateSpreadBp: shock.rateSpreadBp, pnl, pnlPctEquity: equity > 0 ? pnl / equity : null, complete: !missing.length, pnlExcludingWeakFit: retainedPnl,
      pnlPctEquityExcludingWeakFit: equity > 0 && retainedPnl !== null ? retainedPnl / equity : null,
      weakFit: { count: weakCount, allBetaFitsWeak, pnl: weakPnl, retainedPositions, minR2: MIN_BETA_R2, minObservations: MIN_BETA_OBSERVATIONS },
      positions: rows, warnings };
  });
  overall.push('P&L is instantaneous; regression uses at most 500 common daily returns and options retain time to expiry. IV shifts are in volatility points.');
  overall.push('BTC and ETH use QQQ (or an explicitly shocked Nasdaq-100 factor) for generic SPY shocks at the same percentage move. USD shocks use the requested USD factor, UUP for the built-in.');
  if (shocks.some(s => s.rateSpreadBp !== undefined)) overall.push('FX rate shocks move base minus quote yields (or the labelled policy-rate proxy) in basis points. The FX spread beta gives decimal FX return per basis point. Fewer than 10 nonzero spread changes also marks the fit weak.');
  overall.push(`Weak beta fit means R² below ${MIN_BETA_R2} or fewer than ${MIN_BETA_OBSERVATIONS} common returns. Excluding weak positions is a sensitivity, including for option legs.`);
  return { equity, scenarios, warnings: overall };
}
