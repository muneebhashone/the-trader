/**
 * Page an option chain for the MCP tool. The web panel omits these query params and still gets every strike.
 * Compact rows are the fields a desk reads first; `full` is the quote as stored.
 */
import { americanPrice, bsm, yearsTo, type OptionQuote } from '@trader/shared';

export interface CompactQuote {
  strike: number;
  type: OptionQuote['contract']['type'];
  bid: number | null;
  ask: number | null;
  mark: number | null;
  markIv: number | null;
  delta: number | null;
  oi: number;
}

export interface ChainPage {
  /** Strikes within ± this percent of spot. 0 keeps every strike. */
  pct: number;
  page: number;
  limit: number;
  fields: 'compact' | 'full';
}

export function chainPageAsked(q: Record<string, unknown>): boolean {
  return q.pct !== undefined || q.page !== undefined || q.limit !== undefined || q.fields !== undefined;
}

const num = (v: unknown, d: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};

export function readChainPage(q: Record<string, unknown>): ChainPage {
  return {
    pct: Math.max(0, q.pct === undefined || q.pct === '' ? 25 : num(q.pct, 25)),
    page: Math.max(1, Math.floor(num(q.page, 1))),
    limit: Math.min(500, Math.max(1, Math.floor(num(q.limit, 40)))),
    fields: q.fields === 'full' ? 'full' : 'compact',
  };
}

/** Chain delta: Black-76 off the forward for crypto, American (BAW) off spot for equity. Same split the chain command uses. */
export function quoteDelta(q: OptionQuote, spot: number, rate: number, dividendYield: number, now: number): number | null {
  if (q.markIv === null || !(q.markIv > 0)) return null;
  const T = yearsTo(q.contract.expiry, now);
  if (!(T > 0)) return null;
  if (q.contract.style === 'crypto' || q.source === 'deribit') {
    const F = q.underlyingPrice > 0 ? q.underlyingPrice : spot;
    if (!(F > 0)) return null;
    return bsm({ S: F, K: q.contract.strike, T, r: rate, b: 0, sigma: q.markIv, type: q.contract.type }).delta;
  }
  const S = spot > 0 ? spot : q.underlyingPrice;
  if (!(S > 0)) return null;
  const b = rate - (q.dividendYield ?? dividendYield ?? 0);
  return americanPrice(q.contract, { S, T, r: rate, b, sigma: q.markIv }).delta;
}

type Paged<Q, F extends ChainPage['fields']> = { quotes: Q; total: number; page: number; limit: number; bandPct: number; fields: F };

export function pageChainQuotes(quotes: OptionQuote[], spot: number, rate: number, dividendYield: number, now: number, page: ChainPage & { fields: 'compact' }): Paged<CompactQuote[], 'compact'>;
export function pageChainQuotes(quotes: OptionQuote[], spot: number, rate: number, dividendYield: number, now: number, page: ChainPage & { fields: 'full' }): Paged<OptionQuote[], 'full'>;
export function pageChainQuotes(quotes: OptionQuote[], spot: number, rate: number, dividendYield: number, now: number, page: ChainPage): Paged<CompactQuote[] | OptionQuote[], ChainPage['fields']>;
export function pageChainQuotes(quotes: OptionQuote[], spot: number, rate: number, dividendYield: number, now: number, page: ChainPage) {
  const pct = page.pct > 0 && spot > 0 ? page.pct : 0;
  const lo = pct > 0 ? spot * (1 - pct / 100) : -Infinity;
  const hi = pct > 0 ? spot * (1 + pct / 100) : Infinity;
  const filtered = quotes
    .filter((q) => q.contract.strike >= lo && q.contract.strike <= hi)
    .sort((a, b) => a.contract.strike - b.contract.strike || a.contract.type.localeCompare(b.contract.type));
  const total = filtered.length;
  const slice = filtered.slice((page.page - 1) * page.limit, page.page * page.limit);
  const rows: OptionQuote[] | CompactQuote[] = page.fields === 'full'
    ? slice
    : slice.map((q) => ({
        strike: q.contract.strike,
        type: q.contract.type,
        bid: q.bid,
        ask: q.ask,
        mark: q.mark,
        markIv: q.markIv,
        delta: quoteDelta(q, spot, rate, dividendYield, now),
        oi: q.openInterest,
      }));
  return { quotes: rows, total, page: page.page, limit: page.limit, bandPct: pct, fields: page.fields };
}
