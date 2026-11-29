/**
 * Historical financing for backtests: what holding a position overnight actually cost, back then.
 *
 *  - Crypto perps: the real 8-hourly funding prints from Bybit's public history (Binance's futures API is
 *    geo-blocked in some regions; Bybit's linear perps track it closely).
 *  - FX / metals: rollover modelled from each currency's historical short-term policy rate (FRED) —
 *    long pays/earns (r_base − r_quote) minus a broker markup, the way retail swap is actually set.
 */
import { getJson } from './http.ts';

const fetchJson = <T>(url: string) => getJson<T>(url, { timeoutMs: 20000 });
async function fetchText(url: string): Promise<string> {
  const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return r.text();
}

export interface RatePoint {
  time: number; // unix seconds
  rate: number;
}

/** Bybit funding prints (fraction per interval, + = longs pay) for a USDT linear perp. */
export async function bybitFundingHistory(symbol: string, from: number, to: number): Promise<RatePoint[]> {
  const out: RatePoint[] = [];
  let end = to * 1000;
  for (let page = 0; page < 60; page++) {
    const url = `https://api.bybit.com/v5/market/funding/history?category=linear&symbol=${encodeURIComponent(symbol)}&endTime=${end}&limit=200`;
    const j = await fetchJson<{ retCode: number; retMsg: string; result: { list: { fundingRate: string; fundingRateTimestamp: string }[] } }>(url);
    if (j.retCode !== 0) throw new Error(`Bybit funding history: ${j.retMsg}`);
    const list = j.result.list ?? [];
    if (!list.length) break;
    for (const r of list) out.push({ time: Math.floor(Number(r.fundingRateTimestamp) / 1000), rate: Number(r.fundingRate) });
    const oldest = Math.min(...list.map((r) => Number(r.fundingRateTimestamp)));
    if (oldest <= from * 1000 || list.length < 200) break;
    end = oldest - 1;
  }
  const seen = new Set<number>();
  return out.filter((p) => p.time >= from && p.time <= to && !seen.has(p.time) && seen.add(p.time)).sort((a, b) => a.time - b.time);
}

/**
 * FRED series for each currency's short-term policy / overnight rate (percent per year).
 * Daily where FRED has it (USD, EUR, GBP), otherwise the OECD monthly immediate rate.
 */
export const POLICY_RATE_SERIES: Record<string, string> = {
  USD: 'DFF',
  EUR: 'ECBDFR',
  GBP: 'IUDSOIA',
  JPY: 'IRSTCI01JPM156N',
  CHF: 'IRSTCI01CHM156N',
  AUD: 'IRSTCI01AUM156N',
  CAD: 'IRSTCI01CAM156N',
  NZD: 'IRSTCI01NZM156N',
  NOK: 'IRSTCI01NOM156N',
  SEK: 'IRSTCI01SEM156N',
  MXN: 'IRSTCI01MXM156N',
  ZAR: 'IRSTCI01ZAM156N',
  TRY: 'IRSTCI01TRM156N',
};
/** precious metals earn no deposit rate (lease rates are small and not freely published) */
const ZERO_RATE = new Set(['XAU', 'XAG', 'XPT', 'XPD']);

const rateCache = new Map<string, RatePoint[]>();

/** A currency's policy rate history as fractions per year. */
export async function policyRateHistory(ccy: string): Promise<RatePoint[] | null> {
  if (ZERO_RATE.has(ccy)) return [{ time: 0, rate: 0 }];
  const id = POLICY_RATE_SERIES[ccy];
  if (!id) return null;
  const hit = rateCache.get(id);
  if (hit) return hit;
  const csv = await fetchText(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}`);
  const pts: RatePoint[] = [];
  for (const line of csv.split('\n').slice(1)) {
    const [d, v] = line.trim().split(',');
    const n = Number(v);
    if (!d || v === '.' || !Number.isFinite(n)) continue;
    pts.push({ time: Math.floor(Date.parse(`${d}T00:00:00Z`) / 1000), rate: n / 100 });
  }
  rateCache.set(id, pts);
  return pts;
}

/** Value of a step series at time t (last point at or before t; the first point before the series starts). */
export function stepAt(series: RatePoint[], t: number): number {
  if (!series.length) return 0;
  let lo = 0;
  let hi = series.length - 1;
  if (t < series[0].time) return series[0].rate;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (series[mid].time <= t) lo = mid;
    else hi = mid - 1;
  }
  return series[lo].rate;
}

export interface CarryModel {
  base: RatePoint[];
  quote: RatePoint[];
  /** annual broker markup charged on each side (default 0.5%) */
  markup: number;
  /** last date each series has data for (forward-filled after that) */
  staleAfter: { base: number; quote: number };
}

export async function carryModel(base: string, quote: string, markup = 0.005): Promise<CarryModel | null> {
  const [b, q] = await Promise.all([policyRateHistory(base), policyRateHistory(quote)]);
  if (!b || !q) return null;
  return { base: b, quote: q, markup, staleAfter: { base: b[b.length - 1].time, quote: q[q.length - 1].time } };
}

/** Annual swap rates at time t: long earns base − quote, short earns quote − base, both minus markup. */
export function carryAt(m: CarryModel, t: number): { long: number; short: number } {
  const diff = stepAt(m.base, t) - stepAt(m.quote, t);
  return { long: diff - m.markup, short: -diff - m.markup };
}

/** serialisable form (crosses worker threads / JSON) */
export type FinancingData =
  | { kind: 'funding'; points: RatePoint[] }
  | { kind: 'carry'; base: RatePoint[]; quote: RatePoint[]; markup: number }
  | { kind: 'margin'; ff: RatePoint[]; spread: number };

export interface HistoricalFinancing {
  /** rate applying at settlement time t; see BrokerOptions.financing */
  at: (t: number) => { fundingRate?: number; fundingBeforeFirst?: boolean; swapLong?: number; swapShort?: number } | undefined;
  source: string;
  note?: string;
  data: FinancingData;
}

/** Rebuild the lookup from its serialisable data. */
export function financingFrom(data: FinancingData, source: string, note?: string): HistoricalFinancing {
  let at: HistoricalFinancing['at'];
  if (data.kind === 'funding') at = (t) => ({ fundingRate: stepAt(data.points, t), fundingBeforeFirst: data.points.length > 0 && t < data.points[0].time });
  else if (data.kind === 'carry') {
    const m: CarryModel = { base: data.base, quote: data.quote, markup: data.markup, staleAfter: { base: 0, quote: 0 } };
    at = (t) => {
      const c = carryAt(m, t);
      return { swapLong: c.long, swapShort: c.short };
    };
  } else at = (t) => ({ swapLong: -Math.max(0, stepAt(data.ff, t) + data.spread) });
  return { at, source, note, data };
}

interface FinInstrument {
  symbol: string;
  base: string;
  quote: string;
  market: string;
  financing?: string;
  swapLong: number;
  swapShort: number;
}

/**
 * Historical financing for one instrument over [from, to] (unix seconds), or null when there is no
 * free history for it (the backtest then warns and uses the catalog's current rate or none).
 */
export async function historicalFinancing(inst: FinInstrument, from: number, to: number): Promise<HistoricalFinancing | null> {
  const model = inst.financing ?? 'none';
  if (model === 'funding' && inst.market === 'crypto') {
    const sym = /USDT$/.test(inst.symbol) ? inst.symbol : `${inst.base}USDT`;
    const pts = await bybitFundingHistory(sym, from - 86400, to + 86400).catch(() => []);
    if (!pts.length) return null;
    const first = pts[0].time;
    return financingFrom(
      { kind: 'funding', points: pts },
      `Bybit ${sym} funding history (${pts.length} prints)`,
      first > from + 7 * 86400 ? `funding history starts ${new Date(first * 1000).toISOString().slice(0, 10)}; earlier settlements use the first print` : undefined,
    );
  }
  if (model === 'swap') {
    const m = await carryModel(inst.base, inst.quote).catch(() => null);
    if (!m) return null;
    const stale = Math.min(m.staleAfter.base, m.staleAfter.quote);
    // keep only the part of the series the backtest needs (plus the point before it)
    const cut = (xs: RatePoint[]) => {
      const i = Math.max(0, xs.findIndex((p) => p.time >= from) - 1);
      return xs.slice(i).filter((p) => p.time <= to + 86400);
    };
    return financingFrom(
      { kind: 'carry', base: cut(m.base), quote: cut(m.quote), markup: m.markup },
      `FRED policy rates ${inst.base} ${POLICY_RATE_SERIES[inst.base] ?? '0%'} vs ${inst.quote} ${POLICY_RATE_SERIES[inst.quote] ?? '0%'}, 0.5% broker markup`,
      stale < to - 45 * 86400 ? `a policy-rate series ends ${new Date(stale * 1000).toISOString().slice(0, 10)}; later carry is forward-filled` : undefined,
    );
  }
  if (model === 'margin' && inst.market === 'stock' && inst.quote === 'USD') {
    // The catalog stores a signed cash flow. A long borrow charge is negative in the broker.
    const borrow = -inst.swapLong;
    if (!Number.isFinite(borrow) || borrow <= 0 || borrow >= 1) return null;
    // Keep the catalog rate's spread over today's Fed funds rate fixed through the sample.
    const ff = await policyRateHistory('USD').catch(() => null);
    if (!ff?.length) return null;
    const spread = borrow - ff[ff.length - 1].rate;
    const term = `${spread < 0 ? '-' : '+'} ${(Math.abs(spread) * 100).toFixed(2)} percentage points`;
    const i = Math.max(0, ff.findIndex((p) => p.time >= from) - 1);
    return financingFrom({ kind: 'margin', ff: ff.slice(i), spread }, `USD margin charge = Fed funds (FRED DFF) ${term}, floored at zero (catalog annual borrow rate ${(borrow * 100).toFixed(2)}%)`);
  }
  return null;
}
