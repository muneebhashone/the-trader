/**
 * Portfolio risk from history, the way a risk desk looks at a book:
 *  - historical-simulation VaR and expected shortfall (no normality assumption: real fat tails)
 *  - correlation matrix, so "five positions" that are really one bet are visible
 *  - each position's contribution to the book's tail loss (component ES)
 *  - stress replay: the book's P&L on the worst days actually observed
 */
import type { Candle } from './types.ts';
import { correlation, quantile } from './quant.ts';
import { fixedQuoteUsd, resolveInstrument } from './instruments.ts';
import { type VarValidation, validateVar } from './varbacktest.ts';

export interface RiskPosition {
  symbol: string;
  /** signed USD exposure: + long, - short */
  exposureUsd: number;
}

export interface PortfolioRisk {
  days: number;
  from: number;
  to: number;
  equity: number;
  grossExposure: number;
  netExposure: number;
  /** 1-day loss not exceeded on 95% / 99% of days, USD (positive = loss) */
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
    volAnn: number; // the instrument's own annualised volatility
    standaloneVar95: number;
    /** share of the book's ES coming from this position (sums to 1) */
    esContribution: number;
  }[];
  correlations: { a: string; b: string; rho: number }[];
  /** standalone VaRs summed ÷ book VaR: > 1 means the positions diversify each other */
  diversification: number | null;
  worstDays: { time: number; pnl: number; drivers: { symbol: string; pnl: number }[] }[];
  /**
   * The VaR model, backtested on this book's hypothetical P&L (rolling 250-day window): Kupiec coverage,
   * Christoffersen clustering and the Basel zone, for historical simulation and EWMA-filtered HS.
   */
  validation: VarValidation | null;
  /** FHS (EWMA-filtered) 1-day VaR, which reacts to the current volatility regime */
  var95Fhs: number | null;
  var99Fhs: number | null;
  warnings: string[];
}

const DAY = 86400;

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

export function portfolioRisk(positions: RiskPosition[], history: Record<string, Candle[]>, equity: number): PortfolioRisk {
  const warnings: string[] = [];
  const live = positions.filter((p) => p.exposureUsd !== 0 && history[p.symbol]?.length);
  for (const p of positions) if (!history[p.symbol]?.length) warnings.push(`${p.symbol}: no daily history, left out`);
  const rets = new Map(live.map((p) => [p.symbol, dailyReturns(history[p.symbol])]));
  // align on days where every instrument traded (stocks skip weekends; crypto does not)
  let days: number[] = [];
  if (live.length) {
    days = [...rets.get(live[0].symbol)!.keys()].filter((d) => live.every((p) => rets.get(p.symbol)!.has(d))).sort((a, b) => a - b);
  }
  if (live.length && days.length < 60) warnings.push(`only ${days.length} common trading days — the tail estimates are unreliable`);
  const series = new Map(live.map((p) => [p.symbol, days.map((d) => rets.get(p.symbol)!.get(d)!)]));
  const pnl = days.map((_, k) => live.reduce((a, p) => a + p.exposureUsd * series.get(p.symbol)![k], 0));
  const losses = pnl.map((x) => -x).sort((a, b) => a - b);
  const var95 = losses.length ? Math.max(0, quantile(losses, 0.95)) : 0;
  const var99 = losses.length ? Math.max(0, quantile(losses, 0.99)) : 0;
  const cut = losses.length ? quantile(losses, 0.975) : 0;
  const tailIdx = pnl.map((x, k) => ({ x, k })).filter((o) => -o.x >= cut - 1e-12).map((o) => o.k);
  const es975 = tailIdx.length ? -tailIdx.reduce((a, k) => a + pnl[k], 0) / tailIdx.length : 0;
  const mean = pnl.length ? pnl.reduce((a, b) => a + b, 0) / pnl.length : 0;
  const sd = pnl.length > 1 ? Math.sqrt(pnl.reduce((a, x) => a + (x - mean) ** 2, 0) / (pnl.length - 1)) : 0;
  const gross = live.reduce((a, p) => a + Math.abs(p.exposureUsd), 0);
  const net = live.reduce((a, p) => a + p.exposureUsd, 0);
  const annFactor = Math.sqrt(252);

  const posOut = live.map((p) => {
    const r = series.get(p.symbol)!;
    const m = r.reduce((a, b) => a + b, 0) / Math.max(1, r.length);
    const s = r.length > 1 ? Math.sqrt(r.reduce((a, x) => a + (x - m) ** 2, 0) / (r.length - 1)) : 0;
    const own = r.map((x) => -p.exposureUsd * x).sort((a, b) => a - b);
    const tailShare = tailIdx.length && es975 !== 0 ? -tailIdx.reduce((a, k) => a + p.exposureUsd * r[k], 0) / tailIdx.length / es975 : 0;
    return {
      symbol: p.symbol,
      exposureUsd: p.exposureUsd,
      weight: gross > 0 ? Math.abs(p.exposureUsd) / gross : 0,
      volAnn: s * annFactor,
      standaloneVar95: own.length ? Math.max(0, quantile(own, 0.95)) : 0,
      esContribution: tailShare,
    };
  });
  const corr: PortfolioRisk['correlations'] = [];
  for (let i = 0; i < live.length; i++)
    for (let j = i + 1; j < live.length; j++) corr.push({ a: live[i].symbol, b: live[j].symbol, rho: correlation(series.get(live[i].symbol)!, series.get(live[j].symbol)!) });
  corr.sort((x, y) => Math.abs(y.rho) - Math.abs(x.rho));
  const sumStandalone = posOut.reduce((a, p) => a + p.standaloneVar95, 0);
  const worst = pnl
    .map((x, k) => ({ x, k }))
    .sort((a, b) => a.x - b.x)
    .slice(0, 5)
    .map(({ x, k }) => ({
      time: days[k] * DAY,
      pnl: x,
      drivers: live.map((p) => ({ symbol: p.symbol, pnl: p.exposureUsd * series.get(p.symbol)![k] })).sort((a, b) => a.pnl - b.pnl),
    }));
  const validation = validateVar(pnl);
  if (validation && validation.recommended === 'fhs' && validation.fhs99 && validation.hs99 && validation.fhs99.varNow > var99 * 1.2)
    warnings.push(`volatility is running above its 2-year average: the filtered (FHS) 99% VaR is ${validation.fhs99.varNow.toFixed(0)} vs ${var99.toFixed(0)} from plain history, and FHS is the model that passes its backtest`);
  if (validation && validation.hs99 && !validation.hs99.pass) warnings.push(`plain historical VaR fails its own backtest on this book (${validation.hs99.kupiec.exceptions} breaks of the 99% level in ${validation.hs99.kupiec.n} days, ${validation.hs99.zone}${validation.hs99.christoffersen.pValueInd <= 0.05 ? ', clustered' : ''})`);
  if (equity > 0 && es975 / equity > 0.05) warnings.push(`a bad day (ES 97.5%) costs ${((es975 / equity) * 100).toFixed(1)}% of equity — more than most risk desks allow (2–3%)`);
  for (const c of corr) if (Math.abs(c.rho) >= 0.8 && Math.sign(posOut.find((p) => p.symbol === c.a)!.exposureUsd) * Math.sign(posOut.find((p) => p.symbol === c.b)!.exposureUsd) * Math.sign(c.rho) > 0) warnings.push(`${c.a} and ${c.b} move together (ρ ${c.rho.toFixed(2)}) and are held the same way — that is one bet, sized twice`);
  const top = posOut.reduce((m, p) => (p.esContribution > (m?.esContribution ?? -Infinity) ? p : m), undefined as (typeof posOut)[number] | undefined);
  if (top && live.length > 1 && top.esContribution > 0.6) warnings.push(`${top.symbol} drives ${(top.esContribution * 100).toFixed(0)}% of the tail risk`);
  return {
    days: days.length,
    from: days.length ? days[0] * DAY : 0,
    to: days.length ? days[days.length - 1] * DAY : 0,
    equity,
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
    validation,
    var95Fhs: validation?.fhs95?.varNow ?? null,
    var99Fhs: validation?.fhs99?.varNow ?? null,
    warnings,
  };
}

// ------------------------------------------------------------------ building a book from positions

const USD_LIKE = new Set(['USD', 'USDT', 'USDC', 'FDUSD', 'BUSD']);
type Fetch = (symbol: string, tf: string, range: { limit?: number }) => Promise<{ candles: Candle[] }>;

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

export async function bookRisk(positions: { symbol: string; qty: number }[], extra: RiskPosition[], equity: number, fetch: Fetch, days = 500): Promise<PortfolioRisk> {
  const history: Record<string, Candle[]> = {};
  const book: RiskPosition[] = [];
  for (const p of positions) {
    const inst = resolveInstrument(p.symbol);
    const c = (await fetch(inst.symbol, '1d', { limit: days + 1 })).candles;
    history[inst.symbol] = c;
    const px = c.at(-1)?.close ?? 0;
    book.push({ symbol: inst.symbol, exposureUsd: p.qty * px * (await usdPer(inst.quote, fetch)) });
  }
  for (const x of extra) {
    const inst = resolveInstrument(x.symbol);
    history[inst.symbol] ??= (await fetch(inst.symbol, '1d', { limit: days + 1 })).candles;
    const have = book.find((b) => b.symbol === inst.symbol);
    if (have) have.exposureUsd += x.exposureUsd;
    else book.push({ symbol: inst.symbol, exposureUsd: x.exposureUsd });
  }
  return portfolioRisk(book, history, equity);
}

