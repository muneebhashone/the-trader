import { type BookCostCurve, parseDeribit, resolveInstrument } from '@trader/shared';
import { getJson } from './http.ts';

export type BookVenue = 'binance' | 'bybit' | 'deribit';
export type BookProduct = 'spot' | 'usdt-perp' | 'option';
export interface BookMarket {
  symbol: string;
  product: BookProduct;
  venues: BookVenue[];
}
export interface PublicBookObservation extends BookCostCurve {
  venue: BookVenue;
  asOf: number;
  id: string;
  sourceUrl: string;
  buyDepthUsd: number;
  sellDepthUsd: number;
}

const NOTIONALS = [10, 50, 100, 500, 1000, 5000, 10000, 25000, 50000, 100000, 250000, 1000000];

export function publicBookMarket(symbol: string, perp = false): BookMarket {
  const option = parseDeribit(symbol);
  if (option) return { symbol: option.symbol.replace(/(\d)D(?=\d+-[CP]$)/, '$1d'), product: 'option', venues: ['deribit'] };
  const inst = resolveInstrument(symbol);
  const supported = inst.market === 'crypto' && (perp ? inst.quote === 'USDT' : ['USDT', 'USDC', 'FDUSD'].includes(inst.quote));
  return { symbol: inst.symbol, product: perp ? 'usdt-perp' : 'spot', venues: supported ? ['binance', 'bybit'] : [] };
}

interface DepthResponse {
  bids?: unknown;
  asks?: unknown;
  timestamp?: number;
  T?: number;
  lastUpdateId?: number;
  change_id?: number;
  underlying_price?: number;
  index_price?: number;
  state?: string;
}
type Level = { price: number; amount: number };
const positive = (x: unknown): number | null => {
  const n = typeof x === 'number' || typeof x === 'string' ? Number(x) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
};
function levels(raw: unknown, descending: boolean): Level[] {
  if (!Array.isArray(raw)) return [];
  const out: Level[] = [];
  for (const row of raw) {
    if (!Array.isArray(row)) continue;
    const price = positive(row[0]), amount = positive(row[1]);
    if (price !== null && amount !== null) out.push({ price, amount });
  }
  return out.sort((a, b) => descending ? b.price - a.price : a.price - b.price);
}

function impact(levels: Level[], qty: number, mid: number): number | null {
  let left = qty;
  let deviation = 0;
  const best = levels[0].price;
  for (const { price, amount } of levels) {
    const take = Math.min(left, amount);
    deviation += take * Math.abs(price - best);
    left -= take;
    if (left <= qty * 1e-12) return deviation / (qty * mid) * 10000;
  }
  return null;
}

/** Public REST observations. A single fetch contributes at most one snapshot. */
export async function fetchPublicBook(market: BookMarket, venue: BookVenue, now = Date.now): Promise<PublicBookObservation> {
  if (!market.venues.includes(venue)) throw new Error('Unsupported product on this public depth feed');
  const symbol = encodeURIComponent(market.symbol);
  const timeoutMs = 2500;
  let sourceUrl: string, raw: DepthResponse;
  if (venue === 'binance') {
    sourceUrl = market.product === 'usdt-perp'
      ? `https://fapi.binance.com/fapi/v1/depth?symbol=${symbol}&limit=100`
      : `https://api.binance.com/api/v3/depth?symbol=${symbol}&limit=100`;
    try {
      raw = await getJson<DepthResponse>(sourceUrl, { timeoutMs });
    } catch (e) {
      if (market.product !== 'spot') throw e;
      sourceUrl = sourceUrl.replace('api.binance.com', 'data-api.binance.vision');
      raw = await getJson<DepthResponse>(sourceUrl, { timeoutMs });
    }
  } else if (venue === 'bybit') {
    const category = market.product === 'usdt-perp' ? 'linear' : 'spot';
    sourceUrl = `https://api.bybit.com/v5/market/orderbook?category=${category}&symbol=${symbol}&limit=100`;
    const data = await getJson<{ retCode: number; retMsg?: string; result?: { b: unknown; a: unknown; ts: number; u?: number } }>(sourceUrl, { timeoutMs });
    if (data.retCode !== 0 || !data.result) throw new Error(data.retMsg || 'Bybit depth unavailable');
    raw = { bids: data.result.b, asks: data.result.a, timestamp: data.result.ts, lastUpdateId: data.result.u };
  } else {
    sourceUrl = `https://www.deribit.com/api/v2/public/get_order_book?instrument_name=${symbol}&depth=100`;
    const data = await getJson<{ result?: DepthResponse; error?: { message?: string } }>(sourceUrl, { timeoutMs });
    if (!data.result) throw new Error(data.error?.message || 'Deribit depth unavailable');
    raw = data.result;
    if (raw.state && raw.state !== 'open') throw new Error(`Deribit order book is ${raw.state}`);
  }

  const bids = levels(raw.bids, true), asks = levels(raw.asks, false);
  if (!bids.length || !asks.length || bids[0].price >= asks[0].price) throw new Error('Empty, locked or crossed depth snapshot');
  const mid = (bids[0].price + asks[0].price) / 2;
  // Stablecoin quote is treated as USD. Options use underlying USD notional, with impact in premium bps.
  const unitUsd = market.product === 'option' ? positive(raw.underlying_price) ?? positive(raw.index_price) : mid;
  if (!unitUsd) throw new Error('Option depth missing underlying USD price');
  const depth = (side: Level[]) => side.reduce((n, l) => n + l.amount, 0) * unitUsd;
  const asOf = Math.min(now(), positive(raw.timestamp) ?? positive(raw.T) ?? now()) / 1000;
  return {
    venue, asOf, id: String(raw.lastUpdateId ?? raw.change_id ?? asOf), sourceUrl,
    buyDepthUsd: depth(asks), sellDepthUsd: depth(bids),
    halfSpreadBps: (asks[0].price - bids[0].price) / (2 * mid) * 10000,
    ladder: NOTIONALS.map(notionalUsd => ({
      notionalUsd,
      buyImpactBps: impact(asks, notionalUsd / unitUsd, mid),
      sellImpactBps: impact(bids, notionalUsd / unitUsd, mid),
    })),
  };
}
