import { type Candle, type Instrument, type Quote, isMarketOpen } from '@trader/shared';
import { getJson, num } from './http.ts';
import { type CandleRange, type MarketDataProvider, ProviderError } from './provider.ts';

const BYBIT_INT: Record<number, string> = { 60: '1', 180: '3', 300: '5', 900: '15', 1800: '30', 3600: '60', 7200: '120', 14400: '240', 21600: '360', 43200: '720', 86400: 'D', 604800: 'W' };

export class BybitProvider implements MarketDataProvider {
  readonly id = 'bybit';
  readonly markets = ['crypto' as const];
  readonly nativeTfs = Object.keys(BYBIT_INT).map(Number);
  private base = 'https://api.bybit.com';

  canServe(inst: Instrument) {
    return inst.market === 'crypto' && !!inst.sources.bybit;
  }

  async fetchCandles(inst: Instrument, tfSec: number, range: CandleRange): Promise<Candle[]> {
    const iv = BYBIT_INT[tfSec];
    if (!iv) throw new ProviderError(`bybit: unsupported tf ${tfSec}`);
    const out = new Map<number, Candle>();
    let remaining = range.limit;
    let end = (range.to ?? Math.floor(Date.now() / 1000)) * 1000;
    const start = range.from !== undefined ? range.from * 1000 : undefined;
    if (start !== undefined) end = Math.min(end, start + tfSec * 1000 * range.limit);
    while (remaining > 0) {
      const lim = Math.min(1000, remaining);
      const j = await getJson<any>(`${this.base}/v5/market/kline?category=spot&symbol=${inst.sources.bybit}&interval=${iv}&limit=${lim}&end=${end}${start !== undefined ? `&start=${start}` : ''}`);
      if (j.retCode !== 0) throw new ProviderError(`bybit: ${j.retMsg}`);
      const rows: any[] = j.result?.list ?? [];
      if (!rows.length) break;
      for (const r of rows) out.set(Math.floor(num(r[0]) / 1000), { time: Math.floor(num(r[0]) / 1000), open: num(r[1]), high: num(r[2]), low: num(r[3]), close: num(r[4]), volume: num(r[5]) });
      remaining -= rows.length;
      end = num(rows[rows.length - 1][0]) - 1;
      if (rows.length < lim) break;
    }
    return [...out.values()].sort((a, b) => a.time - b.time);
  }

  async fetchQuotes(insts: Instrument[]): Promise<Quote[]> {
    const res = await Promise.all(
      insts.filter((i) => this.canServe(i)).map(async (i) => {
        const j = await getJson<any>(`${this.base}/v5/market/tickers?category=spot&symbol=${i.sources.bybit}`);
        const t = j.result?.list?.[0];
        if (!t) return null;
        const last = num(t.lastPrice);
        const prev = num(t.prevPrice24h);
        return { symbol: i.symbol, bid: num(t.bid1Price), ask: num(t.ask1Price), last, time: Date.now() / 1000, prevClose: prev, changePct: prev ? (last - prev) / prev : undefined, source: this.id } as Quote;
      }),
    );
    return res.filter((q): q is Quote => !!q);
  }
}

const OKX_BAR: Record<number, string> = { 60: '1m', 180: '3m', 300: '5m', 900: '15m', 1800: '30m', 3600: '1H', 7200: '2H', 14400: '4H', 21600: '6Hutc', 43200: '12Hutc', 86400: '1Dutc', 604800: '1Wutc' };

export class OkxProvider implements MarketDataProvider {
  readonly id = 'okx';
  readonly markets = ['crypto' as const];
  readonly nativeTfs = Object.keys(OKX_BAR).map(Number);
  private base = 'https://www.okx.com';

  canServe(inst: Instrument) {
    return inst.market === 'crypto' && !!inst.sources.okx;
  }

  async fetchCandles(inst: Instrument, tfSec: number, range: CandleRange): Promise<Candle[]> {
    const bar = OKX_BAR[tfSec];
    if (!bar) throw new ProviderError(`okx: unsupported tf ${tfSec}`);
    const out = new Map<number, Candle>();
    let remaining = range.limit;
    let after = range.to !== undefined ? range.to * 1000 + 1 : undefined;
    if (range.from !== undefined && range.to === undefined) after = (range.from + tfSec * range.limit) * 1000;
    let first = true;
    while (remaining > 0) {
      const lim = Math.min(first ? 300 : 100, remaining);
      const ep = first && after === undefined ? 'candles' : 'history-candles';
      const j = await getJson<any>(`${this.base}/api/v5/market/${ep}?instId=${inst.sources.okx}&bar=${bar}&limit=${lim}${after !== undefined ? `&after=${after}` : ''}`);
      if (j.code !== '0') throw new ProviderError(`okx: ${j.msg}`);
      const rows: any[] = j.data ?? [];
      if (!rows.length) break;
      for (const r of rows) {
        const t = Math.floor(num(r[0]) / 1000);
        if (range.from !== undefined && t < range.from) continue;
        out.set(t, { time: t, open: num(r[1]), high: num(r[2]), low: num(r[3]), close: num(r[4]), volume: num(r[5]) });
      }
      remaining -= rows.length;
      after = num(rows[rows.length - 1][0]);
      first = false;
      if (rows.length < lim) break;
      if (range.from !== undefined && after / 1000 <= range.from) break;
    }
    return [...out.values()].sort((a, b) => a.time - b.time);
  }

  async fetchQuotes(insts: Instrument[]): Promise<Quote[]> {
    const res = await Promise.all(
      insts.filter((i) => this.canServe(i)).map(async (i) => {
        const j = await getJson<any>(`${this.base}/api/v5/market/ticker?instId=${i.sources.okx}`);
        const t = j.data?.[0];
        if (!t) return null;
        const last = num(t.last);
        const open = num(t.open24h);
        return { symbol: i.symbol, bid: num(t.bidPx), ask: num(t.askPx), last, time: Date.now() / 1000, prevClose: open, changePct: open ? (last - open) / open : undefined, source: this.id } as Quote;
      }),
    );
    return res.filter((q): q is Quote => !!q);
  }
}

/**
 * Real-time "TradFi" perps on OKX (USDT-margined): metals (XAU, XAG, XPT, XPD, XCU) and energy (CL, BZ, NG).
 * Real bid/ask, real traded volume, live funding, no API key. Bars outside the underlying market's session
 * (the perps trade 24/7) are dropped so structure matches the real market. Yahoo stays as fallback and serves
 * daily history from before each perp listed.
 */
export class OkxTradfiProvider extends OkxProvider {
  // @ts-expect-error distinct id for health tracking
  readonly id = 'okx-tradfi';
  // @ts-expect-error serves non-crypto markets
  readonly markets = ['forex' as const, 'commodity' as const];
  private listed = new Map<string, number>();

  canServe(inst: Instrument) {
    return (inst.market === 'forex' || inst.market === 'commodity') && !!inst.sources.okx;
  }

  private async listTime(instId: string): Promise<number> {
    const hit = this.listed.get(instId);
    if (hit !== undefined) return hit;
    const j = await getJson<any>(`https://www.okx.com/api/v5/public/instruments?instType=SWAP&instId=${instId}`);
    const t = Math.floor(num(j.data?.[0]?.listTime ?? 0) / 1000);
    this.listed.set(instId, t);
    return t;
  }

  async fetchCandles(inst: Instrument, tfSec: number, range: CandleRange): Promise<Candle[]> {
    const listed = await this.listTime(inst.sources.okx!);
    if ((range.to ?? Infinity) < listed + 30 * 86400) throw new ProviderError('okx-tradfi: range is before the perp listed');
    if (range.from !== undefined && range.from < listed) {
      if (tfSec >= 86400) throw new ProviderError('okx-tradfi: daily history before listing -> fallback');
      range = { ...range, from: listed };
    }
    return (await super.fetchCandles(inst, tfSec, range)).filter((c) => inSession(inst, c.time, tfSec));
  }

  async fetchQuotes(insts: Instrument[]): Promise<Quote[]> {
    const now = Date.now() / 1000;
    return super.fetchQuotes(insts.filter((i) => isMarketOpen(i.session, now)));
  }

  /** live funding for the perp: rate per period and next funding time */
  async fundingRate(inst: Instrument): Promise<{ rate: number; nextTime: number; intervalSec: number } | null> {
    const j = await getJson<any>(`https://www.okx.com/api/v5/public/funding-rate?instId=${inst.sources.okx}`);
    const d = j.data?.[0];
    if (!d) return null;
    const t = Math.floor(num(d.fundingTime) / 1000);
    const n = Math.floor(num(d.nextFundingTime) / 1000);
    return { rate: num(d.fundingRate), nextTime: t, intervalSec: n > t ? n - t : 8 * 3600 };
  }
}

/** keep a bar if the underlying market is open at its start (daily bars: drop weekends) */
function inSession(inst: Instrument, t: number, tfSec: number): boolean {
  if (tfSec >= 86400) {
    const day = new Date(t * 1000).getUTCDay();
    return day !== 0 && day !== 6;
  }
  // an intraday bar counts if the market is open at any point inside it (check start, middle, end)
  return [0, 0.5, 0.999].some((f) => isMarketOpen(inst.session, t + f * tfSec));
}
