/**
 * Portfolio risk from history, the way a risk desk looks at a book:
 *  - historical-simulation VaR and expected shortfall (no normality assumption: real fat tails)
 *  - correlation matrix, so "five positions" that are really one bet are visible
 *  - each position's contribution to the book's tail loss (component ES)
 *  - stress replay: the book's P&L on the worst days actually observed
 */
import type { Candle } from './types.ts';
import { captureCandleSource, type CandleInput, type CandleSource } from './feeds.ts';
import { fxAlignedSeries, fxDollarWarning, isFxPair, MAX_ALIGNED_GAP_DAYS, NY_FX_BASIS } from './fx-alignment.ts';
import { ols } from './regression.ts';
import { correlation, quantile } from './quant.ts';
import { fixedQuoteUsd, resolveInstrument } from './instruments.ts';
import { type VarValidation, shortfall, validateVar } from './varbacktest.ts';
import { type OptionRiskLeg, legDelta, legGamma, legPnl, legValue, optionGapRisk, vegaStress } from './option-risk.ts';

export interface RiskPosition {
  symbol: string;
  /** signed USD exposure: + long, - short */
  exposureUsd: number;
}

export interface PortfolioRisk {
  optionGapRisk: ReturnType<typeof optionGapRisk>;
  days: number;
  /** what one scenario step is: 'calendar day' (crypto only), 'trading day' (stocks / mixed: weekend steps span 3 calendar days) */
  sources?: CandleSource[];
  horizon: 'calendar day' | 'trading day';
  from: number;
  to: number;
  equity: number;
  grossExposure: number;
  netExposure: number;
  /**
   * One-trading-day loss not exceeded on 95% / 99% of days, USD (positive = loss). Each scenario is one step of the
   * asset's own history: a calendar day for crypto, a trading day for stocks (Friday to Monday is one step of 3
   * calendar days, and options age 3 days in it). `horizon` says which applied.
   */
  var95: number;
  var99: number;
  /** average loss on the worst 2.5% of days (Basel's ES 97.5) */
  es975: number;
  /** annualised volatility of the book, USD */
  volUsd: number;
  positions: {
    symbol: string;
    exposureUsd: number;
    weight: number; // share of gross exposure
    volAnn: number; // annualised volatility on the basis named in volBasis
    /** what volAnn is a volatility of, and per what: for options it is not the underlying's volatility */
    volBasis: string;
    standaloneVar95: number;
    /** share of the book's ES coming from this position (sums to 1) */
    esContribution: number;
  }[];
  correlations: { a: string; b: string; rho: number; observations?: number; alignment?: string; dollarFit?: { pair: string; factor: string; beta: number; r2: number } }[];
  /** standalone VaRs summed ÷ book VaR: > 1 means the positions diversify each other */
  diversification: number | null;
  worstDays: { time: number; pnl: number; drivers: { symbol: string; pnl: number }[] }[];
  /**
   * Option positions, when the book has any. They enter VaR by full revaluation on each historical day (not by
   * delta). The delta-only VaR is shown beside it (the gap is convexity net of time decay, not gamma alone), and
   * vega as a separate stress. In `positions` each underlying's options appear as "<underlying> options": exposure
   * is net delta dollars; weight uses gross delta dollars (Σ |leg delta|·S, so a short straddle is not "zero");
   * volAnn is the P&L's annualised stdev per gross delta dollar, comparable with the linear rows.
   */
  options: {
    method: string;
    legs: number;
    groups: { underlying: string; legs: number; value: number; delta: number; gamma: number; deltaUsd: number; thetaPerDay: number; ivCoShockDays: number; standaloneVar95: number; standaloneVar95DeltaOnly: number; worst: number }[];
    var95DeltaOnly: number;
    var99DeltaOnly: number;
    vegaStress: { volPoints: number; pnl: number }[];
  } | null;
  /**
   * The VaR model, backtested on this book's hypothetical P&L (rolling 250-day window): Kupiec coverage,
   * Christoffersen clustering and the Basel zone, for historical simulation and EWMA-filtered HS.
   */
  validation: VarValidation | null;
  /** The selected model's VaR and ES. See headline for the validated level. */
  quoted: {
    model: 'FHS' | 'HS';
    var95: number;
    var99: number;
    /** ES 97.5% estimated using the same model and window as the quoted VaRs */
    es975: number;
    /** which levels pass their own backtest on this book (Kupiec and Christoffersen); null = too little history */
    validated: { var95: boolean | null; var99: boolean | null };
    /** Validated VaR level to lead with, or null if neither level passed. */
    headline: 'var95' | 'var99' | null;
    why: string;
  };
  /** FHS (EWMA-filtered) 1-day VaR, which reacts to the current volatility regime */
  var95Fhs: number | null;
  var99Fhs: number | null;
  warnings: string[];
}

const DAY = 86400;

/** Calendar days since the previous bar, keyed like dailyReturns (3 for a Monday stock bar, 1 for crypto). */
export function dailyGaps(candles: Candle[]): Map<number, number> {
  const out = new Map<number, number>();
  for (let i = 1; i < candles.length; i++) out.set(Math.floor(candles[i].time / DAY), Math.max(1, Math.round((candles[i].time - candles[i - 1].time) / DAY)));
  return out;
}

/** Daily simple returns keyed by UTC day. */
export function dailyReturns(candles: Candle[]): Map<number, number> {
  const out = new Map<number, number>();
  for (let i = 1; i < candles.length; i++) {
    const a = candles[i - 1].close;
    const b = candles[i].close;
    if (a > 0) out.set(Math.floor(candles[i].time / DAY), b / a - 1);
  }
  return out;
}

export function portfolioRisk(positions: RiskPosition[], history: Record<string, Candle[]>, equity: number, options: OptionRiskLeg[] = [], volIndex: Record<string, Map<number, number>> = {}): PortfolioRisk {
  const warnings: string[] = [];
  const live = positions.filter((p) => p.exposureUsd !== 0 && history[p.symbol]?.length);
  for (const p of positions) if (!history[p.symbol]?.length) warnings.push(`${p.symbol}: no daily history, left out`);
  const legs = options.filter((l) => l.units !== 0 && history[l.underlying]?.length);
  for (const l of options) if (!history[l.underlying]?.length) warnings.push(`${l.symbol}: no daily history for ${l.underlying}, option left out`);
  const optUnders = [...new Set(legs.map((l) => l.underlying))];
  const factors = [...new Set([...live.map((p) => p.symbol), ...optUnders])];
  // align on days where every instrument has a close (stocks skip weekends; crypto does not). Each step's return is
  // close-to-close between consecutive common days, so a crypto weekend compounds into Monday instead of vanishing
  const closeByDay = new Map(factors.map((s) => [s, new Map(history[s].map((c) => [Math.floor(c.time / DAY), c.close]))]));
  let common: number[] = [];
  if (factors.length) common = [...closeByDay.get(factors[0])!.keys()].filter((d) => factors.every((s) => (closeByDay.get(s)!.get(d) ?? 0) > 0)).sort((x, y) => x - y);
  const days = common.slice(1);
  const stepGap = new Map(days.map((d, i) => [d, d - common[i]]));
  if (factors.length && days.length < 60) warnings.push(`only ${days.length} common trading days — the tail estimates are unreliable`);
  const series = new Map(factors.map((s) => [s, days.map((d, i) => closeByDay.get(s)!.get(d)! / closeByDay.get(s)!.get(common[i])! - 1)]));

  // components of the book's P&L: each linear position, then one options group per underlying (full revaluation)
  interface Comp {
    symbol: string;
    exposureUsd: number;
    /** gross delta dollars (options): sum of |leg delta| x S */
    grossUsd?: number;
    /** what correlations use: the asset's returns for a linear position, the group's own P&L for options */
    ret: number[];
    pnl: number[];
    /** direction for "held the same way": the exposure's sign for linear, +1 for options (their P&L is the series) */
    sgn: number;
  }
  const comps: Comp[] = live.map((p) => ({ symbol: p.symbol, exposureUsd: p.exposureUsd, ret: series.get(p.symbol)!, pnl: series.get(p.symbol)!.map((r) => p.exposureUsd * r), sgn: Math.sign(p.exposureUsd) }));
  const groups = optUnders.map((u) => {
    const ls = legs.filter((l) => l.underlying === u);
    const r = series.get(u)!;
    // options age by the calendar days the step spans (3 over a stock weekend, 1 for crypto alone)
    const dts = days.map((d) => (stepGap.get(d) ?? 1) / 365);
    const S = ls[0].S;
    const delta = ls.reduce((x, l) => x + legDelta(l), 0);
    const gamma = ls.reduce((x, l) => x + legGamma(l), 0);
    const value = ls.reduce((x, l) => x + l.units * legValue(l, l.S, l.T, l.sigma), 0);
    // IV co-shock: when an implied-vol index has history for this underlying (Deribit DVOL), each scenario scales
    // every leg's IV by that day's index change; otherwise IV is frozen at today's
    const vi = volIndex[u];
    // over the same step as the price move: index level today ÷ level on the previous common day
    const ratio = days.map((d, k) => {
      const a = vi?.get(d);
      const b = vi?.get(common[k]);
      return a && b ? a / b : null;
    });
    const coShocked = ratio.filter((x) => x !== null).length;
    const legPnls = ls.map((l) => r.map((x, k) => legPnl(l, x, ratio[k] !== null ? l.sigma * (ratio[k]! - 1) : 0, dts[k])));
    const pnl = r.map((_, k) => legPnls.reduce((acc, lp) => acc + lp[k], 0));
    const theta = ls.reduce((acc, l) => acc + legPnl(l, 0, 0, 1 / 365), 0);
    return { u, ls, S, delta, gamma, value, theta, pnl, legPnls, deltaPnl: r.map((x) => delta * S * x), r, coShocked };
  });
  for (const g of groups) {
    const grossUsd = g.ls.reduce((a, l) => a + Math.abs(legDelta(l)) * l.S, 0);
    comps.push({ symbol: `${g.u} options`, exposureUsd: g.delta * g.S, grossUsd, ret: g.pnl.map((x) => (grossUsd > 0 ? x / grossUsd : 0)), pnl: g.pnl, sgn: 1 });
  }

  const pnl = days.map((_, k) => comps.reduce((a, c) => a + c.pnl[k], 0));
  const tailVar = (xs: number[], q: number) => (xs.length ? Math.max(0, quantile(xs.map((x) => -x).sort((x, y) => x - y), q)) : 0);
  const losses = pnl.map((x) => -x).sort((x, y) => x - y);
  const var95 = losses.length ? Math.max(0, quantile(losses, 0.95)) : 0;
  const var99 = losses.length ? Math.max(0, quantile(losses, 0.99)) : 0;
  const cut = losses.length ? quantile(losses, 0.975) : 0;
  const tailIdx = pnl.map((x, k) => ({ x, k })).filter((o) => -o.x >= cut - 1e-12).map((o) => o.k);
  const es975 = tailIdx.length ? -tailIdx.reduce((a, k) => a + pnl[k], 0) / tailIdx.length : 0;
  const mean = pnl.length ? pnl.reduce((a, x) => a + x, 0) / pnl.length : 0;
  const sd = pnl.length > 1 ? Math.sqrt(pnl.reduce((a, x) => a + (x - mean) ** 2, 0) / (pnl.length - 1)) : 0;
  const grossOf = (c: Comp) => c.grossUsd ?? Math.abs(c.exposureUsd);
  const gross = comps.reduce((a, c) => a + grossOf(c), 0);
  const net = comps.reduce((a, c) => a + c.exposureUsd, 0);
  const annFactor = Math.sqrt(252);

  const posOut = comps.map((c) => {
    const r = c.ret;
    const m = r.reduce((a, x) => a + x, 0) / Math.max(1, r.length);
    const s = r.length > 1 ? Math.sqrt(r.reduce((a, x) => a + (x - m) ** 2, 0) / (r.length - 1)) : 0;
    const tailShare = tailIdx.length && es975 !== 0 ? -tailIdx.reduce((a, k) => a + c.pnl[k], 0) / tailIdx.length / es975 : 0;
    return {
      symbol: c.symbol,
      exposureUsd: c.exposureUsd,
      weight: gross > 0 ? grossOf(c) / gross : 0,
      volAnn: s * annFactor,
      volBasis: / options$/.test(c.symbol) ? "annualised stdev of the options' daily P&L per gross delta dollar (not the underlying's volatility)" : "annualised stdev of the position's daily P&L per dollar of exposure (the instrument's own volatility)",
      standaloneVar95: tailVar(c.pnl, 0.95),
      esContribution: tailShare,
    };
  });
  const corr: PortfolioRisk['correlations'] = [];
  for (let i = 0; i < comps.length; i++)
    for (let j = i + 1; j < comps.length; j++) corr.push({ a: comps[i].symbol, b: comps[j].symbol, rho: correlation(comps[i].ret, comps[j].ret) });
  const sgnOf = new Map(comps.map((c) => [c.symbol, c.sgn]));
  corr.sort((x, y) => Math.abs(y.rho) - Math.abs(x.rho));
  const sumStandalone = posOut.reduce((a, p) => a + p.standaloneVar95, 0);
  const worst = pnl
    .map((x, k) => ({ x, k }))
    .sort((a, b) => a.x - b.x)
    .slice(0, 5)
    .map(({ x, k }) => ({
      time: days[k] * DAY,
      pnl: x,
      drivers: comps.map((c) => ({ symbol: c.symbol, pnl: c.pnl[k] })).sort((a, b) => a.pnl - b.pnl),
    }));

  let optionsOut: PortfolioRisk['options'] = null;
  if (groups.length) {
    const linear = comps.filter((c) => !c.symbol.endsWith(' options'));
    const deltaBook = days.map((_, k) => linear.reduce((a, c) => a + c.pnl[k], 0) + groups.reduce((a, g) => a + g.deltaPnl[k], 0));
    const var99DeltaOnly = tailVar(deltaBook, 0.99);
    optionsOut = {
      method: groups.every((g) => g.coShocked > 0)
        ? `full revaluation: each leg repriced at S(1+r) after that scenario's calendar gap, with every leg's implied vol multiplied by that day's ratio in Deribit's 30-day DVOL index (β = 1, the same multiplier on every strike and expiry: no skew or term-structure dynamics) on ${groups.map((g) => `${g.coShocked}/${days.length} days for ${g.u}`).join(', ')}, frozen on the rest; BSM on the forward`
        : `full revaluation: each leg repriced at S(1+r) after that scenario's calendar gap (BSM on the forward for crypto; BAW or a dividend tree for equity); implied vol ${groups.some((g) => g.coShocked > 0) ? `moves with Deribit DVOL for ${groups.filter((g) => g.coShocked > 0).map((g) => g.u).join(', ')} and is` : 'is'} frozen at today's for ${groups.filter((g) => !g.coShocked).map((g) => g.u).join(', ')} (no free IV history), so a crash there comes without its vol spike: see vegaStress`,
      legs: legs.length,
      groups: groups.map((g) => ({
        underlying: g.u,
        legs: g.ls.length,
        value: g.value,
        delta: g.delta,
        gamma: g.gamma,
        deltaUsd: g.delta * g.S,
        thetaPerDay: g.theta,
        ivCoShockDays: g.coShocked,
        standaloneVar95: tailVar(g.pnl, 0.95),
        standaloneVar95DeltaOnly: tailVar(g.deltaPnl, 0.95),
        worst: g.pnl.length ? Math.min(...g.pnl) : 0,
        // each leg's share of the book's ES 97.5 (same tail days as the positions; the legs of all rows sum to 1)
        // and its own P&L averaged over those days: the leg to cut first is the most negative
        legsTail: g.ls
          .map((l, i) => ({
            symbol: l.symbol,
            units: l.units,
            esContribution: tailIdx.length && es975 !== 0 ? -tailIdx.reduce((a, k) => a + g.legPnls[i][k], 0) / tailIdx.length / es975 : 0,
            tailPnlUsd: tailIdx.length ? tailIdx.reduce((a, k) => a + g.legPnls[i][k], 0) / tailIdx.length : 0,
          }))
          .sort((a, b) => b.esContribution - a.esContribution),
      })),
      var95DeltaOnly: tailVar(deltaBook, 0.95),
      var99DeltaOnly,
      vegaStress: [-0.1, -0.05, 0.05, 0.1].map((dVol) => ({ volPoints: Math.round(dVol * 100), pnl: vegaStress(legs, dVol) })),
    };
    if (var99 > 0 && Math.abs(var99 - var99DeltaOnly) / var99 > 0.2)
      warnings.push(`options make the tail ${var99 > var99DeltaOnly ? 'fatter' : 'thinner'} than delta says: full-revaluation 99% VaR ${var99.toFixed(0)} vs ${var99DeltaOnly.toFixed(0)} delta-only (convexity, net of ${groups.reduce((a, g) => a + g.theta, 0).toFixed(0)}/day of theta)`);
    // a 10-point vol move, per underlying: an add-on where VaR froze IV, a separate what-if where it moved with DVOL
    const vegaBy = groups.map((g) => ({ u: g.u, frozen: !g.coShocked, cost: -Math.min(vegaStress(g.ls, -0.1), vegaStress(g.ls, 0.1)) }));
    const addOn = vegaBy.filter((v) => v.frozen && v.cost > 0);
    const whatIf = vegaBy.filter((v) => !v.frozen && v.cost > 0);
    const pct = (x: number) => `${((x / equity) * 100).toFixed(1)}% of equity`;
    const sum = (vs: typeof vegaBy) => vs.reduce((a, v) => a + v.cost, 0);
    if (equity > 0 && sum(addOn) / equity > 0.02)
      warnings.push(`a 10-point move in implied vol costs ${sum(addOn).toFixed(0)} (${pct(sum(addOn))}) on ${addOn.map((v) => `${v.u} ${v.cost.toFixed(0)}`).join(', ')}; VaR holds their vol fixed, so this is on top of it`);
    if (equity > 0 && sum(whatIf) / equity > 0.02)
      warnings.push(`what-if: a 10-point move in implied vol from today costs ${sum(whatIf).toFixed(0)} (${pct(sum(whatIf))}) on ${whatIf.map((v) => `${v.u} ${v.cost.toFixed(0)}`).join(', ')}; VaR already moves their vol with DVOL history, so this is a separate scenario, not an add-on`);
    (optionsOut as any).vegaStressByUnderlying = vegaBy.map((v) => ({ underlying: v.u, tenPointCost: v.cost, inVar: v.frozen ? 'no (frozen IV): add on' : 'yes (DVOL): separate what-if' }));
  }

  const validation = validateVar(pnl);
  if (validation && validation.recommended === 'fhs' && validation.fhs99 && validation.hs99 && validation.fhs99.varNow > var99 * 1.2)
    warnings.push(`volatility is running above its 2-year average: the filtered (FHS) 99% VaR is ${validation.fhs99.varNow.toFixed(0)} vs ${var99.toFixed(0)} from plain history, and FHS ${validation.fhs99.pass ? 'passes' : 'also fails'} its 99% backtest${validation.fhs95 && !validation.fhs95.pass ? ' (and fails at 95%)' : ''}`);
  if (validation && validation.hs99 && !validation.hs99.pass) warnings.push(`plain historical VaR fails its own backtest on this book (${validation.hs99.kupiec.exceptions} breaks of the 99% level in ${validation.hs99.kupiec.n} days, ${validation.hs99.zone}${validation.hs99.christoffersen.pValueInd <= 0.05 ? ', clustered' : ''})`);
  if (equity > 0 && es975 / equity > 0.05) warnings.push(`a bad day (plain-historical ES 97.5%, full sample) costs ${((es975 / equity) * 100).toFixed(1)}% of equity — more than most risk desks allow (2–3%)`);
  for (const c of corr) if (!isFxPair(c.a) && !isFxPair(c.b) && Math.abs(c.rho) >= 0.8 && sgnOf.get(c.a)! * sgnOf.get(c.b)! * Math.sign(c.rho) > 0) warnings.push(`${c.a} and ${c.b} move together (ρ ${c.rho.toFixed(2)}) and are held the same way — that is one bet, sized twice`);
  const top = posOut.reduce((m, p) => (p.esContribution > (m?.esContribution ?? -Infinity) ? p : m), undefined as (typeof posOut)[number] | undefined);
  if (top && comps.length > 1 && top.esContribution > 0.6) warnings.push(`${top.symbol} drives ${(top.esContribution * 100).toFixed(0)}% of the tail risk`);
  return {
    days: days.length,
    from: days.length ? days[0] * DAY : 0,
    to: days.length ? days[days.length - 1] * DAY : 0,
    equity,
    horizon: days.some((d, i) => i > 0 && d - days[i - 1] > 1.5) ? 'trading day' : 'calendar day',
    grossExposure: gross,
    netExposure: net,
    var95,
    var99,
    es975,
    volUsd: sd * annFactor,
    positions: posOut,
    correlations: corr,
    diversification: var95 > 0 ? sumStandalone / var95 : null,
    worstDays: worst,
    options: optionsOut,
    optionGapRisk: optionGapRisk(options, history, volIndex),
    validation,
    // the number to quote everywhere (risk_book, previews, the brief): the backtest-recommended model's
    quoted: (() => {
      const fhs = validation?.recommended === 'fhs' && validation.fhs99 && validation.fhs95;
      const m95 = fhs ? validation!.fhs95 : validation?.hs95;
      const m99 = fhs ? validation!.fhs99 : validation?.hs99;
      // the quoted numbers come from the estimator the backtest validated (the last 250 days), for HS as for FHS
      const es = fhs ? shortfall(pnl, { model: 'fhs' }) ?? es975 : validation ? shortfall(pnl, { model: 'hs' }) ?? es975 : es975;
      const validated = {
        var95: m95 ? m95.pass && m95.zone !== 'red' : null,
        var99: m99 ? m99.pass && m99.zone !== 'red' : null,
      };
      return {
        model: fhs ? 'FHS' : 'HS',
        var95: fhs ? validation!.fhs95!.varNow : validation?.hs95 ? validation.hs95.varNow : var95,
        var99: fhs ? validation!.fhs99!.varNow : validation?.hs99 ? validation.hs99.varNow : var99,
        es975: es,
        validated,
        headline: validated.var95 ? 'var95' : validated.var99 ? 'var99' : null,
        why: validation ? validation.summary : 'too little history to backtest the VaR: plain historical simulation, unvalidated',
      };
    })(),
    var95Fhs: validation?.fhs95?.varNow ?? null,
    var99Fhs: validation?.fhs99?.varNow ?? null,
    warnings,
  };
}

// ------------------------------------------------------------------ building a book from positions

const USD_LIKE = new Set(['USD', 'USDT', 'USDC', 'FDUSD', 'BUSD']);
type Fetch = (symbol: string, tf: string, range: { limit?: number }) => Promise<CandleInput>;

/** USD value of one unit of `ccy` from the latest daily close (EURUSD, or 1 / USDJPY). */
export async function usdPer(ccy: string, fetch: Fetch): Promise<number> {
  if (USD_LIKE.has(ccy)) return 1;
  const fixed = fixedQuoteUsd(ccy);
  if (fixed !== undefined) return fixed;
  for (const [sym, inv] of [[`${ccy}USD`, false], [`USD${ccy}`, true]] as const) {
    try {
      const c = (await fetch(sym, '1d', { limit: 3 })).candles.at(-1);
      if (c && c.close > 0) return inv ? 1 / c.close : c.close;
    } catch {
      /* try the other way round */
    }
  }
  throw new Error(`no USD rate for ${ccy}`);
}

export type FxCloseLoader = (symbol: string, from: number, to: number) => Promise<CandleInput & { warnings?: string[] }>;

export async function bookRisk(positions: { symbol: string; qty: number }[], extra: RiskPosition[], equity: number, fetch: Fetch, days = 500, options: OptionRiskLeg[] = [], volIndex: Record<string, Map<number, number>> = {}, fxLoad?: FxCloseLoader): Promise<PortfolioRisk> {
  const sources: CandleSource[] = [];
  const tracked: Fetch = async (symbol, tf, range) => {
    const result = await fetch(symbol, tf, range);
    captureCandleSource(sources, symbol, result);
    return result;
  };
  const history: Record<string, Candle[]> = {};
  const book: RiskPosition[] = [];
  for (const p of positions) {
    const inst = resolveInstrument(p.symbol);
    const c = (await tracked(inst.symbol, '1d', { limit: days + 1 })).candles;
    history[inst.symbol] = c;
    const px = c.at(-1)?.close ?? 0;
    book.push({ symbol: inst.symbol, exposureUsd: p.qty * px * (await usdPer(inst.quote, tracked)) });
  }
  for (const x of extra) {
    const inst = resolveInstrument(x.symbol);
    history[inst.symbol] ??= (await tracked(inst.symbol, '1d', { limit: days + 1 })).candles;
    const have = book.find((b) => b.symbol === inst.symbol);
    if (have) have.exposureUsd += x.exposureUsd;
    else book.push({ symbol: inst.symbol, exposureUsd: x.exposureUsd });
  }
  for (const l of options) {
    try {
      history[l.underlying] ??= (await tracked(l.underlying, '1d', { limit: days + 1 })).candles;
    } catch {
      /* reported as "no daily history" */
    }
  }
  const report = portfolioRisk(book, history, equity, options, volIndex);
  const fxRows = report.correlations.filter(row => isFxPair(row.a) || isFxPair(row.b));
  if (fxRows.length) {
    const fx = [...new Set(fxRows.flatMap(row => [row.a, row.b]).filter(isFxPair))];
    const ny: Record<string, Candle[]> = {};
    const now = Math.floor(Date.now() / 1000);
    await Promise.all(fx.map(async symbol => {
      if (!fxLoad) return;
      try {
        const result = await fxLoad(symbol, history[symbol]?.[0]?.time ?? now - (days + 1) * 86400, now);
        ny[symbol] = result.candles;
        report.warnings.push(...(result.warnings ?? []));
        captureCandleSource(sources, symbol, result);
      } catch (e) { report.warnings.push(`${symbol} 16:00 New York close unavailable: ${(e as Error).message}`); }
    }));
    const held = new Map(book.map(p => [p.symbol, Math.sign(p.exposureUsd)]));
    report.correlations = report.correlations.flatMap(row => {
      if (!isFxPair(row.a) && !isFxPair(row.b)) return [row];
      const omit = (why: string) => { report.warnings.push(`${row.a} / ${row.b} correlation omitted: ${why}.`); return []; };
      const a = fxAlignedSeries(row.a, history, ny), b = fxAlignedSeries(row.b, history, ny);
      if (!a?.length || !b?.length) return omit('synchronized 16:00 New York closes unavailable for both instruments');
      const key = (c: Candle) => Math.floor(c.time / DAY);
      const priced = (c: Candle) => Number.isFinite(c.close) && c.close > 0;
      const right = new Map(b.filter(priced).map(c => [key(c), c.close]));
      const common = a.filter(c => priced(c) && right.has(key(c))).slice(-(days + 1));
      const steps = common.slice(1).map((end, i) => [common[i], end]).filter(([start, end]) => key(end) - key(start) <= MAX_ALIGNED_GAP_DAYS);
      if (steps.length < 3) return omit('fewer than three aligned returns');
      const ra = steps.map(([start, end]) => end.close / start.close - 1);
      const rb = steps.map(([start, end]) => right.get(key(end))! / right.get(key(start))! - 1);
      if (ra.every(x => x === ra[0]) || rb.every(x => x === rb[0])) return omit('one aligned series has no return variation');
      const aligned: PortfolioRisk['correlations'][number] = { ...row, rho: correlation(ra, rb), observations: ra.length, alignment: NY_FX_BASIS };
      const dollar = row.a === 'UUP' ? row.a : row.b === 'UUP' ? row.b : undefined;
      if (dollar) {
        const [pair, y, x] = dollar === row.a ? [row.b, rb, ra] as const : [row.a, ra, rb] as const;
        const fit = ols(y, x.map(r => [r]), { lags: 0 });
        aligned.dollarFit = { pair, factor: dollar, beta: fit.beta[1], r2: fit.r2 };
        const warning = fxDollarWarning(pair, dollar, fit.beta[1], fit.r2);
        if (warning) report.warnings.push(`${pair}: ${warning}`);
      }
      if (Math.abs(aligned.rho) >= 0.8 && (held.get(row.a) ?? 0) * (held.get(row.b) ?? 0) * Math.sign(aligned.rho) > 0) {
        report.warnings.push(`${row.a} and ${row.b} move together (ρ ${aligned.rho.toFixed(2)}) and are held the same way — that is one bet, sized twice`);
      }
      if (ra.length < 60) report.warnings.push(`${row.a} / ${row.b}: only ${ra.length} aligned returns.`);
      return [aligned];
    }).sort((x, y) => Math.abs(y.rho) - Math.abs(x.rho));
    report.warnings.push('FX clock alignment applies to the pairwise correlation and dollar fit shown here. Historical VaR and ES use the book’s existing daily scenario bars.');
  }
  return { ...report, sources };
}

