import { CATALOG, type Candle, type Instrument, type Quote, isMarketOpen } from '@trader/shared';
import { getJson, num, UA } from './http.ts';
import { type CandleRange, type MarketDataProvider, type SearchResult, ProviderError } from './provider.ts';

const INTERVAL: Record<number, string> = { 60: '1m', 120: '2m', 300: '5m', 900: '15m', 1800: '30m', 3600: '60m', 86400: '1d', 604800: '1wk' };
const DAY = 86400;
const LOOKBACK: Record<number, number> = { 60: 29 * DAY, 120: 59 * DAY, 300: 59 * DAY, 900: 59 * DAY, 1800: 59 * DAY, 3600: 729 * DAY };
const MAX_SPAN: Record<number, number> = { 60: 7 * DAY };

/**
 * Yahoo Finance (no signup). Real prices for forex, metals (via futures) and stocks.
 * There is no bid/ask, so the spread is synthetic (instrument's typical spread).
 */
export class YahooProvider implements MarketDataProvider {
  readonly id = 'yahoo';
  readonly markets = ['forex' as const, 'stock' as const, 'commodity' as const];
  readonly nativeTfs = Object.keys(INTERVAL).map(Number);
  private base = 'https://query1.finance.yahoo.com';

  canServe(inst: Instrument) {
    return (inst.market === 'forex' || inst.market === 'stock' || inst.market === 'commodity') && !!inst.sources.yahoo;
  }

  maxLookback(tfSec: number) {
    return LOOKBACK[tfSec];
  }

  async fetchCandles(inst: Instrument, tfSec: number, range: CandleRange): Promise<Candle[]> {
    const iv = INTERVAL[tfSec];
    if (!iv) throw new ProviderError(`yahoo: unsupported tf ${tfSec}`);
    const now = Math.floor(Date.now() / 1000);
    const intraday = tfSec < DAY;
    // calendar time needed for `limit` bars, accounting for closed hours
    const factor = inst.market === 'stock' ? (intraday ? 5.6 : 1.5) : 1.45;
    let to = Math.min(range.to ?? now, now);
    let from = range.from ?? Math.floor(to - Math.max(range.limit * tfSec * factor, intraday ? 5 * DAY : 12 * DAY));
    if (range.from !== undefined && range.to === undefined) to = Math.min(now, Math.floor(from + range.limit * tfSec * factor));
    const lb = LOOKBACK[tfSec];
    if (lb) from = Math.max(from, now - lb);
    if (from >= to) return [];
    const span = MAX_SPAN[tfSec];
    const windows: [number, number][] = [];
    if (span) for (let s = from; s < to; s += span) windows.push([s, Math.min(to, s + span)]);
    else windows.push([from, to]);
    const all: Candle[] = [];
    for (const [a, b] of windows) all.push(...(await this.chart(inst.sources.yahoo!, iv, a, b)));
    const dedup = new Map(all.map((c) => [c.time, c]));
    let out = [...dedup.values()].sort((x, y) => x.time - y.time);
    if (range.from !== undefined) out = out.filter((c) => c.time >= range.from!);
    if (range.to !== undefined) out = out.filter((c) => c.time <= range.to!);
    return range.from !== undefined ? out.slice(0, range.limit) : out.slice(-range.limit);
  }

  private async chart(sym: string, interval: string, p1: number, p2: number): Promise<Candle[]> {
    const url = `${this.base}/v8/finance/chart/${encodeURIComponent(sym)}?interval=${interval}&period1=${p1}&period2=${p2}&includePrePost=false&events=div%2Csplit`;
    const j = await getJson<any>(url);
    const r = j.chart?.result?.[0];
    if (!r) throw new ProviderError(`yahoo: ${j.chart?.error?.description ?? 'no data'}`);
    const ts: number[] = r.timestamp ?? [];
    const q = r.indicators?.quote?.[0] ?? {};
    const out: Candle[] = [];
    for (let i = 0; i < ts.length; i++) {
      const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], c = q.close?.[i];
      if (o == null || h == null || l == null || c == null) continue;
      out.push({ time: ts[i], open: o, high: h, low: l, close: c, volume: q.volume?.[i] ?? 0 });
    }
    return out;
  }

  async fetchQuotes(insts: Instrument[]): Promise<Quote[]> {
    const list = insts.filter((i) => this.canServe(i));
    const out: Quote[] = [];
    for (let i = 0; i < list.length; i += 20) {
      const chunk = list.slice(i, i + 20);
      const syms = chunk.map((c) => c.sources.yahoo!).join(',');
      const j = await getJson<any>(`${this.base}/v7/finance/spark?symbols=${encodeURIComponent(syms)}&range=1d&interval=5m`);
      for (const r of j.spark?.result ?? []) {
        const inst = chunk.find((c) => c.sources.yahoo === r.symbol);
        const m = r.response?.[0]?.meta;
        if (!inst || !m || !m.regularMarketPrice) continue;
        const last = num(m.regularMarketPrice);
        const prev = num(m.chartPreviousClose ?? m.previousClose);
        const half = inst.defaultSpread / 2;
        const t = num(m.regularMarketTime) || Date.now() / 1000;
        const lag = Math.round(Date.now() / 1000 - t);
        out.push({
          symbol: inst.symbol,
          bid: last - half,
          ask: last + half,
          last,
          time: t,
          prevClose: prev,
          changePct: prev ? (last - prev) / prev : undefined,
          source: this.id,
          synthSpread: true,
          // only meaningful while the market trades; a closed market's last price is just old, not delayed
          ...(isMarketOpen(inst.session, Date.now() / 1000) && lag > 90 ? { delayedSec: lag } : {}),
        });
      }
    }
    return out;
  }

  async search(query: string): Promise<SearchResult[]> {
    const j = await getJson<any>(`https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(query)}&quotesCount=12&newsCount=0`);
    const out: SearchResult[] = [];
    for (const q of j.quotes ?? []) {
      if (q.quoteType === 'EQUITY' || q.quoteType === 'ETF') out.push({ symbol: q.symbol, name: q.shortname ?? q.longname ?? q.symbol, market: 'stock', exchange: q.exchDisp });
      else if (q.quoteType === 'FUTURE') {
        const hit = CATALOG.find((i) => i.sources.yahoo === q.symbol);
        if (hit) out.push({ symbol: hit.symbol, name: hit.name, market: hit.market, exchange: q.exchDisp });
      } else if (q.quoteType === 'CURRENCY' && /^[A-Z]{6}=X$/.test(q.symbol)) out.push({ symbol: q.symbol.slice(0, 6), name: q.shortname ?? q.symbol, market: 'forex', exchange: 'FX' });
    }
    return out;
  }
}

/**
 * Cash dividends from Yahoo's chart events (free, decades deep). Amounts are per share in the listing
 * currency, on the split-adjusted basis Yahoo's prices use, so they line up with its candles.
 */
export async function yahooDividends(yahooSymbol: string, from: number, to: number = Math.floor(Date.now() / 1000), f?: (url: string, init?: RequestInit) => Promise<Response>): Promise<{ exTime: number; amount: number }[]> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol)}?interval=1d&period1=${Math.floor(from)}&period2=${Math.floor(to)}&events=div`;
  const response = f ? await f(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) }) : undefined;
  if (response && !response.ok) throw new Error(`Yahoo dividends: HTTP ${response.status}`);
  const j = response ? await response.json() as any : await getJson<any>(url);
  if (!j.chart || j.chart.error || !j.chart.result?.[0]) throw new Error('Yahoo dividends: invalid chart response');
  const ev = j.chart?.result?.[0]?.events?.dividends ?? {};
  return Object.values(ev as Record<string, { date: number; amount: number }>)
    .map((d) => ({ exTime: Number(d.date), amount: Number(d.amount) }))
    .filter((d) => d.exTime > 0 && d.amount > 0)
    .sort((a, b) => a.exTime - b.exTime);
}

/** Dividends for an instrument, or [] when it is not a stock/ETF with a Yahoo symbol. Never throws. */
export async function dividendsFor(inst: Instrument, from: number, to?: number): Promise<{ exTime: number; amount: number }[]> {
  if (inst.market !== 'stock' || !inst.sources.yahoo) return [];
  try {
    return await yahooDividends(inst.sources.yahoo, from, to);
  } catch {
    return [];
  }
}
