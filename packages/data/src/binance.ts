import type { Candle, Instrument, Quote } from '@trader/shared';
import { getJson, num } from './http.ts';
import { type CandleRange, type MarketDataProvider, type OrderBook, type SearchResult, ProviderError } from './provider.ts';

const INTERVALS: Record<number, string> = {
  60: '1m', 180: '3m', 300: '5m', 900: '15m', 1800: '30m', 3600: '1h', 7200: '2h', 14400: '4h', 21600: '6h', 28800: '8h', 43200: '12h', 86400: '1d', 259200: '3d', 604800: '1w',
};

const REST_BASES = ['https://api.binance.com', 'https://data-api.binance.vision', 'https://api1.binance.com', 'https://api2.binance.com'];
const WS_BASES = ['wss://stream.binance.com:9443/stream', 'wss://data-stream.binance.vision/stream'];

type Handler = (data: any) => void;

export class BinanceProvider implements MarketDataProvider {
  readonly id = 'binance';
  readonly markets = ['crypto' as const];
  readonly nativeTfs = Object.keys(INTERVALS).map(Number);
  private base = REST_BASES[0];
  private ws: WebSocket | null = null;
  private wsBaseIdx = 0;
  private handlers = new Map<string, Set<Handler>>();
  private subscribed = new Set<string>();
  private reqId = 1;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private quoteSymbols = new Set<string>();
  private onQuoteCb: ((q: Quote) => void) | null = null;
  private lastEmit = new Map<string, number>();
  private dayOpen = new Map<string, number>();
  private symbolList: string[] | null = null;
  lastError = '';

  canServe(inst: Instrument) {
    return inst.market === 'crypto' && !!inst.sources.binance;
  }

  private async rest<T>(path: string): Promise<T> {
    let lastErr: unknown;
    for (let i = 0; i < REST_BASES.length; i++) {
      const base = i === 0 ? this.base : REST_BASES[(REST_BASES.indexOf(this.base) + i) % REST_BASES.length];
      try {
        const r = await getJson<T>(base + path);
        this.base = base;
        return r;
      } catch (e) {
        lastErr = e;
        if (!(e instanceof ProviderError && e.blocked)) throw e;
      }
    }
    this.lastError = String((lastErr as Error)?.message ?? lastErr);
    throw lastErr;
  }

  async fetchCandles(inst: Instrument, tfSec: number, range: CandleRange): Promise<Candle[]> {
    const interval = INTERVALS[tfSec];
    if (!interval) throw new ProviderError(`binance: unsupported tf ${tfSec}`);
    const sym = inst.sources.binance!;
    const out: Candle[] = [];
    let remaining = range.limit;
    if (range.from !== undefined) {
      // paginate forward
      let start = range.from * 1000;
      const end = range.to !== undefined ? range.to * 1000 : Date.now();
      while (remaining > 0 && start <= end) {
        const lim = Math.min(1000, remaining);
        const rows = await this.rest<any[]>(`/api/v3/klines?symbol=${sym}&interval=${interval}&limit=${lim}&startTime=${start}&endTime=${end}`);
        if (!rows.length) break;
        for (const r of rows) out.push(toCandle(r));
        remaining -= rows.length;
        start = rows[rows.length - 1][0] + tfSec * 1000;
        if (rows.length < lim) break;
      }
      return out;
    }
    // paginate backward from `to`
    let end = range.to !== undefined ? range.to * 1000 : undefined;
    const chunks: Candle[][] = [];
    while (remaining > 0) {
      const lim = Math.min(1000, remaining);
      const rows = await this.rest<any[]>(`/api/v3/klines?symbol=${sym}&interval=${interval}&limit=${lim}${end !== undefined ? `&endTime=${end}` : ''}`);
      if (!rows.length) break;
      chunks.unshift(rows.map(toCandle));
      remaining -= rows.length;
      end = rows[0][0] - 1;
      if (rows.length < lim) break;
    }
    return chunks.flat();
  }

  async fetchQuotes(insts: Instrument[]): Promise<Quote[]> {
    const syms = insts.filter((i) => this.canServe(i)).map((i) => i.sources.binance!);
    if (!syms.length) return [];
    const enc = encodeURIComponent(JSON.stringify(syms));
    const [book, day] = await Promise.all([
      this.rest<any[]>(`/api/v3/ticker/bookTicker?symbols=${enc}`),
      this.rest<any[]>(`/api/v3/ticker/24hr?type=MINI&symbols=${enc}`).catch(() => [] as any[]),
    ]);
    const dayMap = new Map(day.map((d) => [d.symbol, d]));
    const now = Date.now() / 1000;
    return book.map((b) => {
      const d = dayMap.get(b.symbol);
      const open = d ? num(d.openPrice) : undefined;
      const last = d ? num(d.lastPrice) : (num(b.bidPrice) + num(b.askPrice)) / 2;
      if (open) this.dayOpen.set(b.symbol, open);
      return {
        symbol: b.symbol,
        bid: num(b.bidPrice),
        ask: num(b.askPrice),
        last,
        time: now,
        prevClose: open,
        changePct: open ? (last - open) / open : undefined,
        source: this.id,
      } satisfies Quote;
    });
  }

  // ------------------------------------------------------------- websocket

  private connect() {
    if (this.ws || this.closed) return;
    const url = WS_BASES[this.wsBaseIdx % WS_BASES.length];
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.onopen = () => {
      const streams = [...this.handlers.keys()];
      this.subscribed = new Set();
      if (streams.length) this.send('SUBSCRIBE', streams);
    };
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
        if (msg.stream) for (const h of this.handlers.get(msg.stream) ?? []) h(msg.data);
      } catch {
        /* ignore */
      }
    };
    ws.onerror = () => {
      this.lastError = `ws error (${url})`;
    };
    ws.onclose = () => {
      this.ws = null;
      if (this.closed) return;
      this.wsBaseIdx++;
      if (!this.reconnectTimer)
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          if (this.handlers.size) this.connect();
        }, 3000);
    };
  }

  private send(method: 'SUBSCRIBE' | 'UNSUBSCRIBE', params: string[]) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !params.length) return;
    // binance limits params per message; chunk
    for (let i = 0; i < params.length; i += 100) {
      this.ws.send(JSON.stringify({ method, params: params.slice(i, i + 100), id: this.reqId++ }));
    }
    for (const p of params) method === 'SUBSCRIBE' ? this.subscribed.add(p) : this.subscribed.delete(p);
  }

  private sub(stream: string, h: Handler): () => void {
    let set = this.handlers.get(stream);
    if (!set) {
      set = new Set();
      this.handlers.set(stream, set);
      this.connect();
      this.send('SUBSCRIBE', [stream]);
    }
    set.add(h);
    return () => {
      const s = this.handlers.get(stream);
      if (!s) return;
      s.delete(h);
      if (!s.size) {
        this.handlers.delete(stream);
        this.send('UNSUBSCRIBE', [stream]);
      }
    };
  }

  private quoteUnsubs = new Map<string, () => void>();

  streamQuotes(insts: Instrument[], onQuote: (q: Quote) => void) {
    this.onQuoteCb = onQuote;
    const want = new Set(insts.filter((i) => this.canServe(i)).map((i) => i.sources.binance!.toLowerCase()));
    for (const [s, un] of this.quoteUnsubs) {
      if (!want.has(s)) {
        un();
        this.quoteUnsubs.delete(s);
      }
    }
    for (const s of want) {
      if (this.quoteUnsubs.has(s)) continue;
      const SYM = s.toUpperCase();
      let last = NaN;
      const u1 = this.sub(`${s}@bookTicker`, (d) => {
        const now = Date.now();
        if (now - (this.lastEmit.get(SYM) ?? 0) < 250) return;
        this.lastEmit.set(SYM, now);
        const bid = num(d.b);
        const ask = num(d.a);
        const open = this.dayOpen.get(SYM);
        const lp = Number.isFinite(last) ? last : (bid + ask) / 2;
        this.onQuoteCb?.({ symbol: SYM, bid, ask, last: lp, time: now / 1000, prevClose: open, changePct: open ? (lp - open) / open : undefined, source: this.id });
      });
      const u2 = this.sub(`${s}@miniTicker`, (d) => {
        last = num(d.c);
        this.dayOpen.set(SYM, num(d.o));
      });
      this.quoteUnsubs.set(s, () => {
        u1();
        u2();
      });
    }
    this.quoteSymbols = want;
  }

  streamKline(inst: Instrument, tfSec: number, onCandle: (c: Candle) => void) {
    const interval = INTERVALS[tfSec];
    if (!interval) return () => {};
    return this.sub(`${inst.sources.binance!.toLowerCase()}@kline_${interval}`, (d) => {
      const k = d.k;
      onCandle({ time: Math.floor(k.t / 1000), open: num(k.o), high: num(k.h), low: num(k.l), close: num(k.c), volume: num(k.v) });
    });
  }

  streamBook(inst: Instrument, onBook: (b: OrderBook) => void) {
    return this.sub(`${inst.sources.binance!.toLowerCase()}@depth20@500ms`, (d) => {
      onBook({
        symbol: inst.symbol,
        bids: (d.bids ?? []).map((l: string[]) => ({ price: num(l[0]), qty: num(l[1]) })),
        asks: (d.asks ?? []).map((l: string[]) => ({ price: num(l[0]), qty: num(l[1]) })),
        time: Date.now() / 1000,
      });
    });
  }

  async search(query: string): Promise<SearchResult[]> {
    if (!this.symbolList) {
      const all = await this.rest<{ symbol: string }[]>('/api/v3/ticker/price');
      this.symbolList = all.map((a) => a.symbol).filter((s) => /USDT$|USDC$/.test(s));
    }
    const q = query.toUpperCase().replace(/[^A-Z0-9]/g, '');
    return this.symbolList
      .filter((s) => s.startsWith(q) || s.includes(q))
      .sort((a, b) => (a.startsWith(q) ? 0 : 1) - (b.startsWith(q) ? 0 : 1) || a.length - b.length)
      .slice(0, 15)
      .map((s) => ({ symbol: s, name: s.replace(/(USDT|USDC)$/, '') + ' / ' + s.slice(-4), market: 'crypto' as const, exchange: 'Binance' }));
  }

  get wsConnected() {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  close() {
    this.closed = true;
    this.ws?.close();
  }
}

function toCandle(r: any[]): Candle {
  return { time: Math.floor(r[0] / 1000), open: num(r[1]), high: num(r[2]), low: num(r[3]), close: num(r[4]), volume: num(r[5]) };
}
