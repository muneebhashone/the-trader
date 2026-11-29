/**
 * TradingView market data through the community `@mathieuc/tradingview` websocket client.
 *
 * Without an account it streams real-time quotes (with bid/ask) and bars for FX, spot metals, US stocks/ETFs,
 * commodity spot CFDs, indices, yields and crypto. This provider also covers the library's gaps:
 *  - Reconnects. The client never reconnects by itself; we rebuild the connection with backoff and re-subscribe
 *    every quote and bar stream (a silent socket is closed after `inactivityTimeoutMs`).
 *  - Prefers real-time symbols. Each instrument has candidate symbols; the first that streams real time wins.
 *    Delayed feeds (exchange futures, 10 min anonymously) are used only as a last resort and flagged `delayedSec`.
 *  - Bridges history limits. Anonymous intraday history is short (~10 days of 1m, ~5 000 bars on other intraday
 *    timeframes) and past intraday ranges are refused. Those cases return a `partial` ProviderError so the hub
 *    falls back to OANDA/Alpaca/OKX/Yahoo without marking TradingView down.
 *  - Converts units. CFDs quoted in USD are rescaled to instruments quoted in US cents (grains, coffee, sugar).
 *  - Normalizes bar times. Daily/weekly bars open at the session start (22:00 UTC the evening before for FX);
 *    they are labelled by trading day like every other feed.
 *  - Accounts. With TV_SESSION / TV_SIGNATURE cookies, data your plan allows (Pine indicators, longer history).
 */
import {
  type ChartSession,
  type QuoteData,
  type QuoteSession,
  type QuoteSubscription,
  type TechnicalAnalysis,
  TradingViewClient,
  TradingViewError,
  getCandles as tvGetCandles,
  getHotlist,
  getIndicatorData,
  getScreener,
  getTechnicalAnalysis,
  searchMarkets,
} from '@mathieuc/tradingview';
import { type Candle, FX_CURRENCIES, type Instrument, type Market, type Quote, bucketStart, isMarketOpen, venueOf } from '@trader/shared';
import { type CandleRange, type MarketDataProvider, type SearchResult, ProviderError } from './provider.ts';

const DAY = 86400;
/** our timeframe (seconds) → TradingView resolution */
export const TV_TF: Record<number, string> = {
  60: '1', 180: '3', 300: '5', 900: '15', 1800: '30', 2700: '45', 3600: '60', 7200: '120', 10800: '180', 14400: '240', 86400: '1D', 604800: '1W',
};
const MAX_BARS = 50000;
const QUOTE_FIELDS = ['lp', 'lp_time', 'bid', 'ask', 'prev_close_price', 'ch', 'chp', 'update_mode', 'currency_code', 'pro_name', 'type', 'description', 'volume'] as const;
const US_EXCHANGES = new Set(['NASDAQ', 'NYSE', 'AMEX', 'NYSE ARCA', 'ARCA', 'CBOE', 'BATS']);
const SYMBOL_RETRY_MS = 10 * 60000;

export interface TvCredentials {
  /** `sessionid` cookie */
  session: string;
  /** `sessionid_sign` cookie */
  signature?: string;
}

export interface TradingViewOptions {
  credentials?: TvCredentials;
  log?: (m: string) => void;
}

interface Resolved {
  tv: string;
  scale: number;
  currency?: string;
  /** feed delay in seconds when no real-time candidate exists */
  delayedSec?: number;
}

interface KlineSub {
  inst: Instrument;
  tfSec: number;
  cb: (c: Candle) => void;
  chart?: ChartSession;
  retryAt?: number;
}

// ------------------------------------------------------------------ pure helpers (unit-tested)

/** TradingView symbols to try for an instrument, best first. */
export function tvCandidates(inst: Instrument): string[] {
  const out: string[] = [];
  const add = (s?: string | false) => {
    if (s && !out.includes(s)) out.push(s);
  };
  add(inst.sources.tradingview);
  switch (inst.market) {
    case 'crypto':
      add(inst.sources.binance && `BINANCE:${inst.sources.binance}`);
      add(inst.sources.bybit && `BYBIT:${inst.sources.bybit}`);
      add(`OKX:${inst.base}${inst.quote}`);
      break;
    case 'forex':
      add(`FX:${inst.symbol}`);
      add(`OANDA:${inst.symbol}`);
      add(`FX_IDC:${inst.symbol}`);
      break;
    case 'stock':
      // a bare ticker resolves to its primary US listing (AAPL → NASDAQ:AAPL)
      add(inst.symbol);
      for (const ex of ['NASDAQ', 'NYSE', 'AMEX']) add(`${ex}:${inst.symbol}`);
      break;
    case 'commodity':
      break; // explicit mapping only (see COMMODITY_SPECS)
  }
  return out;
}

/** Multiplier from a TradingView price to the instrument's quote unit (USX = US cents). */
export function tvScale(instQuote: string, tvCurrency?: string): number {
  if (instQuote === 'USX' && tvCurrency === 'USD') return 100;
  if (instQuote === 'USD' && tvCurrency === 'USX') return 0.01;
  return 1;
}

/** Daily and weekly bars start at the session open (FX: 22:00 UTC the day before); label them by trading day. */
export function normalizeBarTime(t: number, tfSec: number): number {
  return tfSec >= DAY ? bucketStart(t + 6 * 3600, DAY) : t;
}

/** `delayed_streaming_600` → 600 */
export function parseDelay(mode: unknown): number | undefined {
  const m = /delayed_streaming_(\d+)/.exec(String(mode ?? ''));
  return m ? Number(m[1]) : undefined;
}

/** TradingView rating on its native −1…1 scale → words (thresholds from the TradingView UI). */
export function ratingLabel(v: number): string {
  return v > 0.5 ? 'strong buy' : v > 0.1 ? 'buy' : v >= -0.1 ? 'neutral' : v >= -0.5 ? 'sell' : 'strong sell';
}

const clean = (x: number) => Number(x.toFixed(8));

function errCode(e: unknown): string | undefined {
  return e instanceof TradingViewError ? e.code : (e as any)?.code;
}

function msg(e: unknown): string {
  return String((e as Error)?.message ?? e);
}

// ------------------------------------------------------------------ provider

export class TradingViewProvider implements MarketDataProvider {
  readonly id = 'tradingview';
  readonly markets: Market[] = ['crypto', 'forex', 'stock', 'commodity'];
  readonly nativeTfs = Object.keys(TV_TF).map(Number);

  private client?: TradingViewClient;
  private qs?: QuoteSession;
  private closed = false;
  private reconnectTimer?: NodeJS.Timeout;
  private backoff = 1000;
  private log: (m: string) => void;

  private resolved = new Map<string, Resolved>();
  private resolving = new Map<string, Promise<Resolved>>();
  private failed = new Map<string, number>();

  private wantedQuotes = new Map<string, Instrument>();
  private quoteSubs = new Map<string, QuoteSubscription>();
  private latest = new Map<string, Quote>();
  private onQuoteCb: ((q: Quote) => void) | null = null;

  /** oldest bar TradingView would serve per `symbol|tf` (learned when history runs out), for fast hand-off */
  private reach = new Map<string, { start: number; at: number }>();

  private klines = new Map<number, KlineSub>();
  private klineSeq = 0;

  connected = false;
  lastError = '';
  reconnects = 0;
  lastDataAt = 0;
  disconnectedSince?: number;

  constructor(private opts: TradingViewOptions = {}) {
    this.log = opts.log ?? (() => {});
  }

  get authenticated() {
    return !!this.opts.credentials?.session;
  }

  canServe(inst: Instrument) {
    if (!this.markets.includes(inst.market)) return false;
    if ((this.failed.get(inst.symbol) ?? 0) > Date.now()) return false;
    return this.resolved.has(inst.symbol) || tvCandidates(inst).length > 0;
  }

  // ---------------------------------------------------------------- connection

  private conn(): TradingViewClient {
    if (this.closed) throw new ProviderError('tradingview: closed');
    if (this.client && !this.client.isClosed) return this.client;
    const c = new TradingViewClient({
      ...(this.opts.credentials ? { credentials: this.opts.credentials } : {}),
      inactivityTimeoutMs: 45000,
    });
    this.client = c;
    this.qs = undefined;
    this.quoteSubs.clear();
    for (const k of this.klines.values()) k.chart = undefined;
    c.on('ready', () => {
      if (c !== this.client) return;
      if (this.disconnectedSince) this.log(`[data] tradingview reconnected after ${Math.round((Date.now() - this.disconnectedSince) / 1000)}s`);
      this.connected = true;
      this.backoff = 1000;
      this.disconnectedSince = undefined;
    });
    c.on('close', () => this.dropped(c, 'connection closed'));
    c.on('error', (e) => {
      this.lastError = e.message;
      if (['DISCONNECTED', 'CONNECTION_ERROR', 'TIMEOUT', 'AUTH_ERROR', 'PROTOCOL_ERROR'].includes(e.code)) this.dropped(c, e.message);
    });
    c.ready.catch((e) => this.dropped(c, msg(e)));
    return c;
  }

  private dropped(c: TradingViewClient, reason: string) {
    if (c !== this.client) return;
    this.client = undefined;
    this.qs = undefined;
    this.connected = false;
    this.quoteSubs.clear();
    for (const k of this.klines.values()) k.chart = undefined;
    this.disconnectedSince ??= Date.now();
    this.lastError = reason;
    c.close().catch(() => {});
    if (!this.closed && (this.wantedQuotes.size || this.klines.size)) this.scheduleReconnect();
  }

  private scheduleReconnect() {
    if (this.reconnectTimer || this.closed) return;
    const wait = this.backoff;
    this.backoff = Math.min(this.backoff * 2, 30000);
    this.log(`[data] tradingview: ${this.lastError}; reconnecting in ${wait / 1000}s`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.reconnects++;
      this.maintain();
    }, wait);
    this.reconnectTimer.unref?.();
  }

  /** Re-create missing quote / bar subscriptions. The hub calls this every few seconds. */
  maintain() {
    if (this.closed || this.reconnectTimer) return;
    for (const inst of this.wantedQuotes.values()) {
      if (!this.quoteSubs.has(inst.symbol) && !this.resolving.has(inst.symbol) && this.canServe(inst)) void this.subscribeQuote(inst);
    }
    for (const [id, k] of this.klines) if (!k.chart && (k.retryAt ?? 0) <= Date.now()) void this.startKline(id);
  }

  private session(): QuoteSession {
    const c = this.conn();
    if (!this.qs || this.qs.isDeleted) {
      this.qs = c.createQuoteSession({ fields: QUOTE_FIELDS });
      this.qs.on('error', (e) => (this.lastError = e.message));
    }
    return this.qs;
  }

  /** One quote snapshot for a TradingView symbol (shares the live subscription if there is one). */
  private probe(tv: string, timeoutMs = 10000): Promise<QuoteData> {
    return new Promise((resolve, reject) => {
      let sub: QuoteSubscription;
      try {
        sub = this.session().subscribe(tv);
      } catch (e) {
        reject(e);
        return;
      }
      const finish = (fn: () => void) => {
        clearTimeout(timer);
        sub.close();
        fn();
      };
      const timer = setTimeout(() => finish(() => reject(new TradingViewError('TIMEOUT', `quote ${tv} timed out`))), timeoutMs);
      sub.on('loaded', () => finish(() => resolve({ ...sub.data })));
      sub.on('error', (e) => finish(() => reject(e)));
    });
  }

  /** Pick the TradingView symbol for an instrument: first real-time candidate, else the first delayed one. */
  supportsVenue(inst: Instrument, venue: string) {
    return tvCandidates(inst).some(tv => venueOf(tv) === venue);
  }

  resolve(inst: Instrument, venue?: string): Promise<Resolved> {
    const key = venue ? `${inst.symbol}|${venue}` : inst.symbol;
    const hit = this.resolved.get(key);
    if (hit) return Promise.resolve(hit);
    const pending = this.resolving.get(key);
    if (pending) return pending;
    const p = (async () => {
      let delayed: Resolved | undefined;
      let transport: unknown;
      let lastErr = 'no candidate symbols';
      for (const tv of tvCandidates(inst)) {
        if (venue && venueOf(tv) !== venue) continue;
        try {
          const d = await this.probe(tv);
          const r: Resolved = { tv, scale: tvScale(inst.quote, d.currency_code as string | undefined), currency: d.currency_code as string | undefined, delayedSec: parseDelay(d.update_mode) };
          if (!r.delayedSec) {
            this.resolved.set(key, r);
            return r;
          }
          delayed ??= r;
        } catch (e) {
          lastErr = msg(e);
          if (errCode(e) !== 'QUOTE_ERROR' && errCode(e) !== 'SYMBOL_ERROR') transport = e;
        }
      }
      if (delayed) {
        this.resolved.set(key, delayed);
        return delayed;
      }
      if (transport) throw new ProviderError(`tradingview: ${msg(transport)}`);
      if (!venue) this.failed.set(inst.symbol, Date.now() + SYMBOL_RETRY_MS);
      throw new ProviderError(`tradingview: no symbol for ${inst.symbol} (${lastErr})`, false, []);
    })().finally(() => this.resolving.delete(key));
    this.resolving.set(key, p);
    return p;
  }

  /** The TradingView symbol an instrument trades on (resolving it if needed). */
  async tvSymbol(inst: Instrument): Promise<string> {
    return (await this.resolve(inst)).tv;
  }

  // ---------------------------------------------------------------- quotes

  private toQuote(inst: Instrument, r: Resolved, d: QuoteData): Quote | undefined {
    const s = r.scale;
    const lp = Number(d.lp);
    if (!Number.isFinite(lp)) return undefined;
    const last = clean(lp * s);
    let bid = clean(Number(d.bid) * s);
    let ask = clean(Number(d.ask) * s);
    let synth = false;
    if (!(bid > 0 && ask > 0 && ask >= bid)) {
      bid = clean(last - inst.defaultSpread / 2);
      ask = clean(last + inst.defaultSpread / 2);
      synth = true;
    }
    const prev = Number(d.prev_close_price) * s;
    const now = Date.now() / 1000;
    const delay = parseDelay(d.update_mode);
    return {
      symbol: inst.symbol,
      bid,
      ask,
      last,
      time: Number(d.lp_time) || now,
      ...(prev > 0 ? { prevClose: clean(prev), changePct: (last - prev) / prev } : {}),
      source: this.id,
      venue: (typeof d.full_name === 'string' ? venueOf(d.full_name) : null) ?? venueOf(d.exchange) ?? venueOf(r.tv) ?? undefined,
      transport: 'stream',
      ...(synth ? { synthSpread: true } : {}),
      ...(delay && isMarketOpen(inst.session, now) ? { delayedSec: delay } : {}),
    };
  }

  private async subscribeQuote(inst: Instrument) {
    let r: Resolved;
    try {
      r = await this.resolve(inst);
    } catch {
      return; // maintain() retries transport failures; unknown symbols wait SYMBOL_RETRY_MS
    }
    if (!this.wantedQuotes.has(inst.symbol) || this.quoteSubs.has(inst.symbol) || this.closed) return;
    let sub: QuoteSubscription;
    try {
      sub = this.session().subscribe(r.tv);
    } catch {
      return;
    }
    this.quoteSubs.set(inst.symbol, sub);
    sub.on('data', () => {
      const q = this.toQuote(inst, r, sub.data);
      if (!q) return;
      this.lastDataAt = Date.now();
      this.latest.set(inst.symbol, q);
      this.onQuoteCb?.(q);
    });
    sub.on('error', (e) => {
      this.lastError = `${inst.symbol}: ${e.message}`;
      if (this.quoteSubs.get(inst.symbol) === sub) this.quoteSubs.delete(inst.symbol);
      if (errCode(e) === 'QUOTE_ERROR') {
        this.resolved.delete(inst.symbol); // re-resolve to another candidate on the next maintain()
        this.failed.set(inst.symbol, Date.now() + 30000);
      }
    });
  }

  /** Stream real-time quotes for exactly these instruments (replaces the previous set). */
  streamQuotes(insts: Instrument[], onQuote: (q: Quote) => void) {
    this.onQuoteCb = onQuote;
    const next = new Map(insts.filter((i) => this.canServe(i)).map((i) => [i.symbol, i]));
    for (const [sym, sub] of this.quoteSubs) {
      if (!next.has(sym)) {
        sub.close();
        this.quoteSubs.delete(sym);
        this.latest.delete(sym);
      }
    }
    this.wantedQuotes = next;
    for (const inst of next.values()) void this.subscribeQuote(inst);
  }

  /** true while a live quote stream is delivering this symbol */
  isStreaming(symbol: string) {
    return this.connected && this.quoteSubs.has(symbol) && this.latest.has(symbol);
  }

  async fetchQuotes(insts: Instrument[]): Promise<Quote[]> {
    const list = insts.filter((i) => this.canServe(i));
    const out: Quote[] = [];
    let lastErr: unknown;
    await Promise.all(
      list.map(async (inst) => {
        const live = this.latest.get(inst.symbol);
        if (live && this.isStreaming(inst.symbol)) return void out.push(live);
        try {
          const r = await this.resolve(inst);
          const q = this.toQuote(inst, r, await this.probe(r.tv));
          if (q) out.push({ ...q, transport: 'websocket' });
        } catch (e) {
          lastErr = e;
        }
      }),
    );
    if (list.length && !out.length && lastErr) throw lastErr instanceof ProviderError ? lastErr : new ProviderError(`tradingview: ${msg(lastErr)}`);
    return out;
  }

  /** Raw quotes for arbitrary TradingView symbols (macro dashboard). Failed symbols are left out. */
  async snapshot(tvSymbols: string[]): Promise<Record<string, QuoteData>> {
    const out: Record<string, QuoteData> = {};
    await Promise.all(tvSymbols.map((s) => this.probe(s).then((d) => (out[s] = d)).catch(() => {})));
    return out;
  }

  // ---------------------------------------------------------------- candles

  private toCandle(c: { time: number; open: number; high: number; low: number; close: number; volume?: number }, scale: number, tfSec: number): Candle {
    return {
      time: normalizeBarTime(c.time, tfSec),
      open: clean(c.open * scale),
      high: clean(c.high * scale),
      low: clean(c.low * scale),
      close: clean(c.close * scale),
      volume: c.volume ?? 0,
    };
  }

  async fetchCandles(inst: Instrument, tfSec: number, range: CandleRange): Promise<Candle[]> {
    const tf = TV_TF[tfSec];
    if (!tf) throw new ProviderError(`tradingview: unsupported tf ${tfSec}`);
    const r = await this.resolve(inst, range.prefer);
    range.onVenue?.(venueOf(r.tv));
    const now = Math.floor(Date.now() / 1000);
    const reachKey = `${r.tv}|${tf}`;
    const known = this.reach.get(reachKey);
    if (known && Date.now() - known.at < 3600000 && (range.from !== undefined || range.to !== undefined)) {
      // latest the requested window can end (closed hours stretch a bar count over more calendar time)
      const windowEnd = range.to ?? range.from! + range.limit * tfSec * (inst.market === 'stock' ? 5.6 : 1.6);
      if (windowEnd < known.start) throw new ProviderError(`tradingview: range is older than its ${tf} history (${new Date(known.start * 1000).toISOString().slice(0, 10)})`, false, []);
    }
    // Always load backwards from now: TradingView refuses past reference times on anonymous intraday charts.
    const reach = range.from !== undefined ? now - range.from : now - Math.min(range.to ?? now, now);
    const count = Math.max(2, Math.min(MAX_BARS, Math.ceil(reach / tfSec) + (range.from !== undefined ? 2 : range.limit)));
    let raw: Awaited<ReturnType<typeof tvGetCandles>>;
    try {
      const client = this.conn();
      // Capture the served chart symbol without changing the library's request or deep-history paging.
      // TradingView may substitute a venue on anonymous connections.
      const withVenue = range.onVenue ? new Proxy(client, {
        get(target, key) {
          if (key === 'createChart') return () => {
            const chart = target.createChart();
            chart.on('symbolLoaded', info => range.onVenue?.(venueOf(info.full_name) ?? venueOf(info.exchange)));
            return chart;
          };
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) : client;
      raw = await tvGetCandles({ symbol: r.tv, timeframe: tf as any, count, client: withVenue, timeoutMs: 60000 });
    } catch (e) {
      const code = errCode(e);
      if (code === 'NO_DATA' || code === 'SERIES_ERROR') throw new ProviderError(`tradingview: ${msg(e)}`, false, []);
      if (code === 'SYMBOL_ERROR') {
        this.resolved.delete(range.prefer ? `${inst.symbol}|${range.prefer}` : inst.symbol);
        if (!range.prefer) this.failed.set(inst.symbol, Date.now() + SYMBOL_RETRY_MS);
        throw new ProviderError(`tradingview: ${msg(e)}`, false, []);
      }
      throw new ProviderError(`tradingview: ${msg(e)}`);
    }
    if (raw.length && raw.length < count) this.reach.set(reachKey, { start: raw[0].time, at: Date.now() });
    const byTime = new Map<number, Candle>();
    for (const c of raw) {
      const n = this.toCandle(c, r.scale, tfSec);
      const prev = byTime.get(n.time);
      byTime.set(n.time, prev ? { ...prev, high: Math.max(prev.high, n.high), low: Math.min(prev.low, n.low), close: n.close, volume: prev.volume + n.volume } : n);
    }
    let out = [...byTime.values()].sort((a, b) => a.time - b.time);
    if (range.to !== undefined) out = out.filter((c) => c.time <= range.to!);
    if (range.from !== undefined) out = out.filter((c) => c.time >= range.from!);
    out = range.from !== undefined ? out.slice(0, range.limit) : out.slice(-range.limit);
    const slack = tfSec >= DAY ? 6 * DAY : Math.max(4 * DAY, 3 * tfSec); // weekends and holidays
    const covered = range.from !== undefined ? out.length > 0 && out[0].time <= range.from + slack : out.length >= range.limit;
    if (!covered) throw new ProviderError(`tradingview: history limit (${out.length} bars of ${range.limit} for ${r.tv} ${tf})`, false, out);
    return out;
  }

  streamKline(inst: Instrument, tfSec: number, onCandle: (c: Candle) => void): () => void {
    if (!TV_TF[tfSec]) return () => {};
    const id = ++this.klineSeq;
    this.klines.set(id, { inst, tfSec, cb: onCandle });
    void this.startKline(id);
    return () => {
      const k = this.klines.get(id);
      this.klines.delete(id);
      k?.chart?.delete();
    };
  }

  private async startKline(id: number) {
    const k = this.klines.get(id);
    if (!k || k.chart || this.closed) return;
    let r: Resolved;
    try {
      r = await this.resolve(k.inst);
    } catch {
      k.retryAt = Date.now() + 30000;
      return;
    }
    if (!this.klines.has(id) || k.chart) return;
    let chart: ChartSession;
    try {
      chart = this.conn().createChart();
    } catch {
      return;
    }
    k.chart = chart;
    chart.on('update', () => {
      const c = chart.lastCandle;
      if (!c || k.chart !== chart) return;
      this.lastDataAt = Date.now();
      k.cb(this.toCandle(c, r.scale, k.tfSec));
    });
    chart.on('error', (e) => {
      this.lastError = `${k.inst.symbol} bars: ${e.message}`;
      if (k.chart === chart) k.chart = undefined;
      if (errCode(e) !== 'DISCONNECTED') {
        chart.delete();
        k.retryAt = Date.now() + 60000;
      }
    });
    chart.setMarket(r.tv, { timeframe: TV_TF[k.tfSec] as any, count: 2 });
  }

  // ---------------------------------------------------------------- search & coach tools

  async search(query: string): Promise<SearchResult[]> {
    const rows = await searchMarkets(query);
    const out: SearchResult[] = [];
    for (const r of rows) {
      const sym = r.symbol.replace(/<\/?em>/g, '').toUpperCase();
      const ex = r.exchange.toUpperCase();
      if ((r.type === 'stock' || r.type === 'fund' || r.type === 'dr') && US_EXCHANGES.has(ex) && /^[A-Z][A-Z0-9.]{0,6}$/.test(sym)) {
        out.push({ symbol: sym, name: r.description, market: 'stock', exchange: r.exchange });
      } else if (r.type === 'forex' && sym.length === 6 && FX_CURRENCIES.includes(sym.slice(0, 3)) && FX_CURRENCIES.includes(sym.slice(3))) {
        out.push({ symbol: sym, name: r.description, market: 'forex', exchange: r.exchange });
      }
    }
    return out;
  }

  /** TradingView technical ratings for every period, on the native −1…1 scale with labels. */
  async technicals(inst: Instrument) {
    const tv = await this.tvSymbol(inst);
    const raw: TechnicalAnalysis | null = await getTechnicalAnalysis(tv);
    if (!raw) throw new Error(`no technical ratings for ${tv}`);
    const periods: Record<string, { summary: number; ma: number; oscillators: number; label: string }> = {};
    for (const [period, v] of Object.entries(raw)) {
      const all = (v as any).All / 2;
      periods[period] = { summary: all, ma: (v as any).MA / 2, oscillators: (v as any).Other / 2, label: ratingLabel(all) };
    }
    return { symbol: inst.symbol, tv, periods };
  }

  /** Any TradingView indicator: built-in studies anonymously, Pine scripts (STD;/PUB;/USER;) with an account. */
  async indicator(inst: Instrument, tfSec: number, indicator: string, inputs: Record<string, unknown> = {}, count = 300) {
    const tf = TV_TF[tfSec];
    if (!tf) throw new Error(`unsupported timeframe ${tfSec}s`);
    const r = await this.resolve(inst);
    let res: Awaited<ReturnType<typeof getIndicatorData>>;
    try {
      res = await getIndicatorData({ symbol: r.tv, timeframe: tf as any, count, indicator, inputs: inputs as any, client: this.conn(), timeoutMs: 60000 });
    } catch (e) {
      if (errCode(e) === 'STUDY_ERROR' && !this.authenticated && /;/.test(indicator)) {
        throw new Error(
          `${msg(e)}. Pine indicators (${indicator}) need a TradingView account: set TV_SESSION and TV_SIGNATURE (sessionid / sessionid_sign cookies) in .env. Built-in studies such as Volume@tv-basicstudies-241 or VbPFixed@tv-basicstudies-241! work without one, and the 'indicators' command computes RSI/EMA/MACD/ATR/BB locally.`,
        );
      }
      throw e;
    }
    return { symbol: inst.symbol, tv: r.tv, priceScale: r.scale, result: res };
  }

  screener(query: Parameters<typeof getScreener>[0]) {
    return getScreener(query, this.opts.credentials ? { credentials: this.opts.credentials } : {});
  }

  hotlist(query: Parameters<typeof getHotlist>[0]) {
    return getHotlist(query);
  }

  status() {
    return {
      connected: this.connected,
      authenticated: this.authenticated,
      lastError: this.lastError || undefined,
      reconnects: this.reconnects,
      quoteStreams: this.quoteSubs.size,
      barStreams: [...this.klines.values()].filter((k) => k.chart).length,
      lastDataAgoSec: this.lastDataAt ? Math.round((Date.now() - this.lastDataAt) / 1000) : undefined,
      symbols: Object.fromEntries([...this.resolved].map(([s, r]) => [s, r.delayedSec ? `${r.tv} (delayed ${r.delayedSec}s)` : r.tv])),
    };
  }

  close() {
    this.closed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    const c = this.client;
    this.client = undefined;
    this.connected = false;
    c?.close().catch(() => {});
  }
}

// ------------------------------------------------------------------ coach tools: macro board & screener

/** Cross-asset gauges, chosen so every one streams in real time anonymously (index CFDs instead of the delayed cash indices). */
export const MACRO_SYMBOLS: { key: string; name: string; tv: string; unit?: string }[] = [
  { key: 'DXY', name: 'US Dollar Index', tv: 'TVC:DXY' },
  { key: 'US10Y', name: 'US 10Y yield', tv: 'TVC:US10Y', unit: '%' },
  { key: 'US02Y', name: 'US 2Y yield', tv: 'TVC:US02Y', unit: '%' },
  { key: 'VIX', name: 'Volatility index', tv: 'TVC:VIX' },
  { key: 'SPX500', name: 'S&P 500 (CFD)', tv: 'OANDA:SPX500USD' },
  { key: 'NAS100', name: 'Nasdaq 100 (CFD)', tv: 'OANDA:NAS100USD' },
  { key: 'XAUUSD', name: 'Gold', tv: 'OANDA:XAUUSD' },
  { key: 'USOIL', name: 'WTI crude', tv: 'TVC:USOIL' },
  { key: 'USDJPY', name: 'USD/JPY', tv: 'FX:USDJPY' },
  { key: 'BTCUSDT', name: 'Bitcoin', tv: 'BINANCE:BTCUSDT' },
  { key: 'BTC.D', name: 'Bitcoin dominance', tv: 'CRYPTOCAP:BTC.D', unit: '%' },
];

export interface MacroRow {
  key: string;
  name: string;
  tv: string;
  /** Exchange prefix of `tv`. TradingView is the transport; this is the venue. */
  venue: string;
  transport: 'websocket';
  source: 'tradingview';
  last: number | null;
  prevClose: number | null;
  changePct: number | null;
  changeBps?: number | null;
  /** feed delay when TradingView only has a delayed source */
  delayedSec?: number;
  ageSec: number | null;
  unit?: string;
}

export async function macroSnapshot(tv: TradingViewProvider): Promise<{ time: number; rows: MacroRow[]; curve2s10s: number | null }> {
  const data = await tv.snapshot(MACRO_SYMBOLS.map((m) => m.tv));
  const now = Date.now() / 1000;
  const rows = MACRO_SYMBOLS.map((m): MacroRow => {
    const d = data[m.tv];
    const last = d?.lp != null && String(d.lp) !== '' && Number.isFinite(Number(d.lp)) ? Number(d.lp) : null;
    const prev = d?.prev_close_price != null && String(d.prev_close_price) !== '' && Number.isFinite(Number(d.prev_close_price)) ? Number(d.prev_close_price) : null;
    const yieldRow = m.key === 'US10Y' || m.key === 'US02Y';
    return {
      key: m.key,
      name: m.name,
      tv: m.tv,
      venue: (typeof d?.full_name === 'string' ? venueOf(d.full_name) : null) ?? venueOf(d?.exchange) ?? venueOf(m.tv) ?? 'tradingview',
      transport: 'websocket',
      source: 'tradingview',
      last,
      prevClose: prev,
      changePct: !yieldRow && last !== null && prev ? (last - prev) / prev : null,
      ...(yieldRow ? { changeBps: last !== null && prev !== null ? clean((last - prev) * 100) : null } : {}),
      ...(parseDelay(d?.update_mode) ? { delayedSec: parseDelay(d?.update_mode) } : {}),
      ageSec: d?.lp_time ? Math.round(now - Number(d.lp_time)) : null,
      ...(m.unit ? { unit: m.unit } : {}),
    };
  });
  const y10 = rows.find((r) => r.key === 'US10Y')?.last;
  const y2 = rows.find((r) => r.key === 'US02Y')?.last;
  return { time: Math.floor(now), rows, curve2s10s: y10 != null && y2 != null ? clean(y10 - y2) : null };
}

export type MoverKind = 'gainers' | 'losers' | 'active' | 'volume';

/**
 * Top movers, limited to liquid names you can open in the app: US-listed stocks/ETFs above $2 with over $20M
 * traded, Binance USDT spot pairs with over $2M traded, and forex pairs of currencies the app knows.
 */
export async function movers(tv: TradingViewProvider, market: 'stocks' | 'crypto' | 'forex', kind: MoverKind, limit = 15) {
  const columns = ['name', 'description', 'close', 'change', 'volume', 'relative_volume_10d_calc'];
  const sortBy = kind === 'gainers' || kind === 'losers' ? 'change' : kind === 'volume' ? 'relative_volume_10d_calc' : market === 'stocks' ? 'Value.Traded' : 'volume';
  const sort = { sortBy, sortOrder: kind === 'losers' ? 'asc' : 'desc' };
  const filter =
    market === 'stocks'
      ? [
          { left: 'exchange', operation: 'in_range', right: ['NASDAQ', 'NYSE', 'AMEX'] },
          { left: 'type', operation: 'in_range', right: ['stock', 'fund'] },
          { left: 'close', operation: 'greater', right: 2 },
          { left: 'Value.Traded', operation: 'greater', right: 20_000_000 },
        ]
      : market === 'crypto'
        ? [
            { left: 'exchange', operation: 'equal', right: 'BINANCE' },
            { left: 'type', operation: 'equal', right: 'spot' },
            { left: 'currency', operation: 'equal', right: 'USDT' },
          ]
        : [{ left: 'exchange', operation: 'equal', right: 'FX' }];
  const page = await tv.screener({ market: market === 'stocks' ? 'america' : market, columns, filter, sort, range: [0, market === 'stocks' ? limit : 250] } as any);
  let rows = page.rows.map((r: any) => ({ symbol: String(r.symbol.split(':')[1] ?? r.values.name), tv: r.symbol as string, ...pick(r.values) }));
  if (market === 'crypto') rows = rows.filter((r) => r.symbol.endsWith('USDT') && (r.last ?? 0) * (r.volume ?? 0) >= 2_000_000);
  if (market === 'forex') rows = rows.filter((r) => r.symbol.length === 6 && FX_CURRENCIES.includes(r.symbol.slice(0, 3)) && FX_CURRENCIES.includes(r.symbol.slice(3)));
  return rows.slice(0, limit);
}

function pick(v: Record<string, unknown>) {
  return {
    name: (v.description as string) ?? null,
    last: typeof v.close === 'number' ? clean(v.close) : null,
    changePct: typeof v.change === 'number' ? v.change / 100 : null,
    volume: (v.volume as number) ?? null,
    relativeVolume: (v.relative_volume_10d_calc as number) ?? null,
  };
}
