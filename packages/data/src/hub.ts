import {
  type Candle,
  type CandleFeed,
  type Instrument,
  type Market,
  type Quote,
  bucketStart,
  CATALOG,
  pickBaseTf,
  resample,
  providerVenue,
  resolveInstrument,
  tfSeconds,
  venueFailover,
  venueOf,
} from '@trader/shared';
import { BinanceProvider } from './binance.ts';
import { BybitProvider, OkxTradfiProvider, OkxProvider } from './bybit-okx.ts';
import { AlpacaProvider, OandaProvider } from './oanda-alpaca.ts';
import { type MarketDataProvider, type OrderBook, ProviderError, type SearchResult } from './provider.ts';
import { type TvCredentials, TradingViewProvider } from './tradingview.ts';
import { YahooProvider } from './yahoo.ts';

export interface CandleCache {
  get(symbol: string, tf: string, range: { from?: number; to?: number; limit: number }): Candle[];
  put(symbol: string, tf: string, source: string, candles: Candle[]): void;
}

export interface HubOptions {
  oandaToken?: string;
  oandaEnv?: string;
  alpacaKey?: string;
  alpacaSecret?: string;
  /** TradingView account cookies (optional; anonymous access already streams real-time FX, metals, stocks, CFDs) */
  tradingview?: TvCredentials;
  /** leave TradingView out entirely */
  noTradingView?: boolean;
  cache?: CandleCache;
  log?: (msg: string) => void;
  /** disable network streaming (tests / CLI) */
  noStreams?: boolean;
}

interface Health {
  ok: boolean;
  lastError?: string;
  downUntil?: number;
  lastOk?: number;
}

interface CandleSub {
  symbol: string;
  tf: string;
  tfSec: number;
  listeners: Set<(c: Candle) => void>;
  current?: Candle;
  stop?: () => void;
  resync?: NodeJS.Timeout;
}

export class MarketHub {
  readonly providers: Record<Market, MarketDataProvider[]>;
  readonly health = new Map<string, Health>();
  private quoteListeners = new Set<(q: Quote) => void>();
  private wanted = new Set<string>();
  private lastQuotes = new Map<string, Quote>();
  private lastQuoteAt = new Map<string, number>();
  private pollTimers: NodeJS.Timeout[] = [];
  private candleSubs = new Map<string, CandleSub>();
  private bookSubs = new Map<string, { listeners: Set<(b: OrderBook) => void>; stop: () => void }>();
  private lastBooks = new Map<string, OrderBook>();
  private binance: BinanceProvider;
  /** Binance websocket, separate from REST health. A silent stream still serves REST bars. */
  private binanceStream: 'live' | 'silent' | 'off' = 'off';
  /** Next attempt to reopen a silent Binance stream. */
  private streamRetryAt = 0;
  private lastBinanceStreamAt = 0;
  /** real-time quotes and bars for forex, metals, stocks and commodities without API keys */
  readonly tv: TradingViewProvider | null;
  private tvDownSince = 0;
  private cryptoStreamProvider: string | null = null;
  private log: (m: string) => void;
  /** Instrument details already written to the log, so a missing pair is reported once per process. */
  private announcedUnavailable = new Set<string>();

  constructor(private opts: HubOptions = {}) {
    this.log = opts.log ?? (() => {});
    this.binance = new BinanceProvider();
    const yahoo = new YahooProvider();
    const tv = opts.noTradingView ? null : new TradingViewProvider({ credentials: opts.tradingview, log: this.log });
    this.tv = tv;
    const tvList = tv ? [tv] : [];
    // Order = preference. Keyed official feeds first, then TradingView (real-time, no keys), then the
    // no-signup fallbacks. When TradingView cannot serve a request (history limit, outage) the next one does.
    const forex: MarketDataProvider[] = [];
    if (opts.oandaToken) forex.push(new OandaProvider(opts.oandaToken, opts.oandaEnv));
    const tradfi = new OkxTradfiProvider();
    forex.push(...tvList, tradfi, yahoo);
    const stock: MarketDataProvider[] = [];
    if (opts.alpacaKey && opts.alpacaSecret) stock.push(new AlpacaProvider(opts.alpacaKey, opts.alpacaSecret));
    stock.push(...tvList, yahoo);
    this.providers = {
      crypto: [this.binance, new BybitProvider(), new OkxProvider(), ...tvList],
      forex,
      stock,
      commodity: [...tvList, tradfi, yahoo],
    };
    for (const list of Object.values(this.providers)) for (const p of list) this.health.set(p.id, { ok: true });
  }

  start() {
    if (this.opts.noStreams) return;
    this.pollTimers.push(setInterval(() => this.pollNonStreaming().catch(() => {}), 2000));
    this.pollTimers.push(setInterval(() => this.watchdog(), 5000));
    this.pollTimers.push(setInterval(() => this.refreshCryptoDayStats().catch(() => {}), 60000));
  }

  stop() {
    for (const t of this.pollTimers) clearInterval(t);
    for (const s of this.candleSubs.values()) {
      s.stop?.();
      if (s.resync) clearInterval(s.resync);
    }
    this.binance.close();
    this.tv?.close();
  }

  // ------------------------------------------------------------ provider choice

  private healthy(p: MarketDataProvider) {
    const h = this.health.get(p.id)!;
    return !h.downUntil || Date.now() > h.downUntil;
  }

  private markDown(p: MarketDataProvider, err: unknown, ms = 60000) {
    const h = this.health.get(p.id)!;
    h.ok = false;
    h.lastError = String((err as Error)?.message ?? err);
    h.downUntil = Date.now() + ms;
    this.log(`[data] ${p.id} unavailable: ${h.lastError}`);
  }

  private markOk(p: MarketDataProvider) {
    const h = this.health.get(p.id)!;
    h.ok = true;
    h.downUntil = undefined;
    h.lastOk = Date.now();
  }

  private candidates(inst: Instrument) {
    const list = this.providers[inst.market].filter((p) => p.canServe(inst));
    return [...list.filter((p) => this.healthy(p)), ...list.filter((p) => !this.healthy(p))];
  }

  private candleAttempts(inst: Instrument, prefer?: string) {
    const list = this.candidates(inst);
    const normal = list.map(provider => ({ provider, venue: undefined as string | undefined }));
    if (!prefer) return normal;
    const matching = list.filter(p => p.supportsVenue?.(inst, prefer) || providerVenue(p.id, inst.symbol) === prefer);
    const preferred = matching.sort((a, b) => Number(!!a.supportsVenue) - Number(!!b.supportsVenue))
      .map(provider => ({ provider, venue: provider.supportsVenue ? prefer : undefined }));
    return [...preferred, ...normal.filter(({ provider }) => !matching.includes(provider) || !!provider.supportsVenue)];
  }

  providerFor(inst: Instrument): MarketDataProvider | undefined {
    return this.candidates(inst)[0];
  }

  // ------------------------------------------------------------ candles

  async getCandles(symbol: string, tf: string, range: { from?: number; to?: number; limit?: number; prefer?: string } = {}): Promise<{ candles: Candle[] } & CandleFeed> {
    const inst = resolveInstrument(symbol);
    const tfSec = tfSeconds(tf);
    const limit = Math.min(range.limit ?? 500, 20000);
    const preferred = range.prefer ? venueOf(range.prefer) ?? providerVenue(range.prefer, inst.symbol) : null;
    let lastErr: unknown;
    // best incomplete answer so far (a provider that is up but hit a history/access limit)
    let partial: ({ candles: Candle[] } & CandleFeed) | undefined;
    let empty: ({ candles: Candle[] } & CandleFeed) | undefined;
    const finish = (raw: Candle[], base: number) => {
      const k = tfSec / base;
      if (base >= 86400 || k > 1) raw = raw.map((c) => ({ ...c, time: base >= 86400 ? bucketStart(c.time, 86400) : c.time }));
      const candles = k > 1 || base >= 86400 ? resample(raw, tfSec) : raw;
      return range.from !== undefined ? candles.slice(0, limit) : candles.slice(-limit);
    };
    const done = (r: { candles: Candle[] } & CandleFeed) => {
      if (r.source !== 'cache' && r.candles.length) this.opts.cache?.put(inst.symbol, tf, r.source, r.candles);
      return preferred && r.venue !== preferred ? { ...r, failover: venueFailover(preferred, r.venue, r.source) } : r;
    };
    for (const { provider: p, venue: requestedVenue } of this.candleAttempts(inst, preferred ?? undefined)) {
      let venue = providerVenue(p.id, inst.symbol);
      const result = (candles: Candle[]) => ({ candles, source: p.id, venue, transport: p.id === 'tradingview' ? 'websocket' as const : 'rest' as const });
      const base = pickBaseTf(tfSec, p.nativeTfs);
      if (!base) continue;
      const k = tfSec / base;
      try {
        const raw = await p.fetchCandles(inst, base, {
          from: range.from !== undefined ? bucketStart(range.from, tfSec) : undefined,
          to: range.to,
          limit: Math.min(limit * k + k, 50000),
          ...(requestedVenue ? { prefer: requestedVenue } : {}),
          ...(p.id === 'tradingview' ? { onVenue: (value: string | null) => { venue = value; } } : {}),
        });
        const candles = finish(raw, base);
        this.markOk(p);
        // A feed that answers but starts well after the requested date has hit its own history limit
        // (Alpaca's free plan, TradingView without an account). Treat it as partial and let the next feed
        // try: a backtest must never silently lose years because a keyed feed was preferred.
        const late = range.from !== undefined && candles.length > 0 && candles[0].time - range.from > Math.max(7 * 86400, 10 * tfSec);
        if (late) {
          if (candles.length > (partial?.candles.length ?? 0)) partial = result(candles);
          continue;
        }
        // a fallback that returns less than the partial answer we already have does not win
        if (requestedVenue && venue !== requestedVenue && candles.length) {
          // A TradingView substitute is a fallback. Give other preferred attempts a chance first.
          if (candles.length > (partial?.candles.length ?? 0)) partial = result(candles);
          continue;
        }
        if (preferred && !candles.length) {
          empty ??= result(candles);
          continue;
        }
        if (partial && partial.candles.length > candles.length) return done(partial);
        return done(result(candles));
      } catch (e) {
        lastErr = e;
        if (e instanceof ProviderError && e.partial) {
          const candles = finish(e.partial, base);
          if (candles.length > (partial?.candles.length ?? 0)) partial = result(candles);
          continue; // the provider is up; do not mark it down
        }
        this.markDown(p, e);
      }
    }
    if (partial) return done(partial);
    const cached = this.opts.cache?.get(inst.symbol, tf, { ...range, limit });
    if (cached?.length) return done({ candles: cached, source: 'cache', venue: null, transport: 'cache' });
    if (empty) return done(empty);
    throw lastErr ?? new Error(`No data provider for ${symbol} ${tf}`);
  }

  // ------------------------------------------------------------ quotes

  onQuote(fn: (q: Quote) => void) {
    this.quoteListeners.add(fn);
    return () => this.quoteListeners.delete(fn);
  }

  private emitQuote(q: Quote) {
    if (!q.venue && q.source) {
      const venue = providerVenue(q.source, q.symbol);
      if (venue) q.venue = venue;
    }
    const prev = this.lastQuotes.get(q.symbol);
    if (prev && prev.venue === q.venue && q.prevClose === undefined) {
      q.prevClose = prev.prevClose;
      if (q.prevClose) q.changePct = (q.last - q.prevClose) / q.prevClose;
    }
    this.lastQuotes.set(q.symbol, q);
    this.lastQuoteAt.set(q.symbol, Date.now());
    for (const l of this.quoteListeners) l(q);
    // live candle aggregation for non-native subscriptions
    for (const sub of this.candleSubs.values()) {
      if (sub.symbol === q.symbol && !sub.stop) this.aggregate(sub, q.last);
    }
  }

  lastQuote(symbol: string) {
    return this.lastQuotes.get(symbol);
  }

  allQuotes() {
    return [...this.lastQuotes.values()];
  }

  setWanted(symbols: string[]) {
    const next = new Set(symbols.map((s) => resolveInstrument(s).symbol));
    const changed = next.size !== this.wanted.size || [...next].some((s) => !this.wanted.has(s));
    this.wanted = next;
    if (!changed || this.opts.noStreams) return;
    this.restartCryptoStream();
    this.restartTvStream();
    this.pollNonStreaming(true).catch(() => {});
  }

  wantedSymbols(): string[] {
    return [...this.wanted];
  }

  private wantedInsts(market?: Market) {
    return [...this.wanted].map((s) => resolveInstrument(s)).filter((i) => !market || i.market === market);
  }

  private tagQuote(q: Quote, providerId: string, transport: 'stream' | 'rest'): Quote {
    const venue = q.venue ?? providerVenue(providerId, q.symbol) ?? undefined;
    const inst = resolveInstrument(q.symbol);
    const fallback = inst.market === 'crypto' && this.binanceStream === 'silent' && providerId !== 'binance';
    return { ...q, source: q.source ?? providerId, transport: q.transport ?? transport, ...(venue ? { venue } : {}), ...(fallback ? { failover: venueFailover('binance', venue ?? null, providerId) + ' (stream silent)' } : {}) };
  }

  private restartCryptoStream() {
    const crypto = this.wantedInsts('crypto');
    if (!crypto.length || !this.healthy(this.binance)) {
      this.binance.streamQuotes([], () => {});
      this.cryptoStreamProvider = null;
      this.binanceStream = 'off';
      return;
    }
    this.cryptoStreamProvider = 'binance';
    this.lastBinanceStreamAt = Date.now();
    this.binance.streamQuotes(crypto, (q) => {
      this.lastBinanceStreamAt = Date.now();
      this.binanceStream = 'live';
      this.emitQuote(this.tagQuote(q, 'binance', 'stream'));
    });
    this.binance.fetchQuotes(crypto).then((qs) => {
      if (!qs.length) return;
      this.markOk(this.binance);
      if (this.cryptoStreamProvider !== 'binance') return;
      for (const q of qs) {
        if (this.binanceStream !== 'live') this.emitQuote(this.tagQuote(q, 'binance', 'rest'));
        else {
          const live = this.lastQuotes.get(q.symbol);
          if (live?.venue === 'binance' && q.prevClose) {
            live.prevClose = q.prevClose;
            live.changePct = (live.last - q.prevClose) / q.prevClose;
          }
        }
      }
    }).catch(e => this.markDown(this.binance, e, 5 * 60000));
  }

  private restartTvStream() {
    if (!this.tv) return;
    const tv = this.tv;
    const insts = this.wantedInsts().filter((i) => i.market !== 'crypto');
    tv.streamQuotes(insts, (q) => {
      this.markOk(tv);
      if (this.providerFor(resolveInstrument(q.symbol))?.id !== tv.id) return;
      this.emitQuote(this.tagQuote(q, 'tradingview', 'stream'));
    });
  }

  private polling = false;
  private lastPoll = new Map<string, number>();

  private async pollNonStreaming(force = false) {
    if (this.polling) return;
    this.polling = true;
    try {
      const groups = new Map<MarketDataProvider, Instrument[]>();
      for (const inst of this.wantedInsts()) {
        if (inst.market === 'crypto' && this.cryptoStreamProvider === 'binance' && this.binanceStream !== 'silent' && (this.binanceStream === 'live' || this.healthy(this.binance))) continue;
        const p = this.candidates(inst).find((x) => x.id !== 'binance' || inst.market !== 'crypto') ?? this.providerFor(inst);
        if (!p) continue;
        if (p === this.tv && this.tv.isStreaming(inst.symbol) && !force) continue; // pushed by the stream
        if (!groups.has(p)) groups.set(p, []);
        groups.get(p)!.push(inst);
      }
      await Promise.all(
        [...groups.entries()].map(async ([p, insts]) => {
          const every = p.id === 'yahoo' ? 4000 : 1500;
          if (!force && Date.now() - (this.lastPoll.get(p.id) ?? 0) < every) return;
          this.lastPoll.set(p.id, Date.now());
          try {
            const qs = await p.fetchQuotes(insts);
            this.markOk(p);
            for (const q of qs) {
              const prev = this.lastQuotes.get(q.symbol);
              if (prev && prev.source === (q.source ?? p.id) && prev.bid === q.bid && prev.ask === q.ask && Date.now() - (this.lastQuoteAt.get(q.symbol) ?? 0) < 15000) continue;
              this.emitQuote(this.tagQuote(q, p.id, 'rest'));
            }
          } catch (e) {
            this.markDown(p, e, 30000);
          }
        }),
      );
    } finally {
      this.polling = false;
    }
  }

  private watchdog() {
    this.tvWatchdog();
    if (!this.wantedInsts('crypto').length) return;
    const now = Date.now();
    if (this.cryptoStreamProvider === 'binance') {
      // Socket status alone misses a connection that is open but no longer delivers quotes.
      if (now - this.lastBinanceStreamAt > 20_000) {
        this.binanceStream = 'silent';
        this.cryptoStreamProvider = null;
        this.streamRetryAt = now + 5 * 60_000;
        this.binance.streamQuotes([], () => {});
      }
    } else if (this.healthy(this.binance) && now >= this.streamRetryAt) {
      this.restartCryptoStream();
    }
  }

  /** TradingView reconnects on its own; while it is down, route its instruments to the fallback feeds. */
  private tvWatchdog() {
    const tv = this.tv;
    if (!tv) return;
    tv.maintain();
    const needed = this.wantedInsts().some((i) => i.market !== 'crypto' && tv.canServe(i));
    if (!needed || tv.connected) {
      this.tvDownSince = 0;
      return;
    }
    this.tvDownSince ||= Date.now();
    if (Date.now() - this.tvDownSince > 15000 && this.healthy(tv)) this.markDown(tv, new Error(`stream disconnected (${tv.lastError || 'reconnecting'})`), 30000);
  }

  private async refreshCryptoDayStats() {
    const crypto = this.wantedInsts('crypto');
    if (!crypto.length || this.cryptoStreamProvider !== 'binance') return;
    const qs = await this.binance.fetchQuotes(crypto);
    if (qs.length) this.markOk(this.binance);
    for (const q of qs) {
      const prev = this.lastQuotes.get(q.symbol);
      if (prev?.venue === 'binance') {
        prev.prevClose = q.prevClose;
        prev.changePct = q.changePct;
      }
    }
  }

  // ------------------------------------------------------------ live candles

  subscribeCandles(symbol: string, tf: string, cb: (c: Candle) => void): () => void {
    const inst = resolveInstrument(symbol);
    const key = `${inst.symbol}|${tf}`;
    let sub = this.candleSubs.get(key);
    if (!sub) {
      const tfSec = tfSeconds(tf);
      const s: CandleSub = { symbol: inst.symbol, tf, tfSec, listeners: new Set() };
      sub = s;
      this.candleSubs.set(key, s);
      if (!this.opts.noStreams) {
        const p = this.providerFor(inst);
        if (p?.streamKline && p.nativeTfs.includes(tfSec) && this.healthy(p)) {
          s.stop = p.streamKline(inst, tfSec, (c) => {
            s.current = c;
            for (const l of s.listeners) l(c);
          });
        }
        const resync = async () => {
          try {
            const { candles } = await this.getCandles(inst.symbol, tf, { limit: 2 });
            const last = candles[candles.length - 1];
            if (last && (!s.current || last.time >= s.current.time)) {
              s.current = { ...last };
              for (const l of s.listeners) l(s.current);
            }
          } catch {
            /* ignore */
          }
        };
        resync();
        s.resync = setInterval(resync, s.stop ? 300000 : 60000);
      }
    }
    sub.listeners.add(cb);
    if (sub.current) cb(sub.current);
    return () => {
      const s = this.candleSubs.get(key);
      if (!s) return;
      s.listeners.delete(cb);
      if (!s.listeners.size) {
        s.stop?.();
        if (s.resync) clearInterval(s.resync);
        this.candleSubs.delete(key);
      }
    };
  }

  private aggregate(sub: CandleSub, price: number) {
    const b = bucketStart(Date.now() / 1000, sub.tfSec);
    const b0 = Math.floor(b);
    if (!sub.current) return; // wait for resync to seed the bar
    if (b0 > sub.current.time && sub.tfSec < 86400) {
      sub.current = { time: b0, open: price, high: price, low: price, close: price, volume: 0 };
    } else {
      sub.current.high = Math.max(sub.current.high, price);
      sub.current.low = Math.min(sub.current.low, price);
      sub.current.close = price;
    }
    for (const l of sub.listeners) l({ ...sub.current });
  }

  // ------------------------------------------------------------ order book

  subscribeBook(symbol: string, cb: (b: OrderBook) => void): () => void {
    const inst = resolveInstrument(symbol);
    let s = this.bookSubs.get(inst.symbol);
    if (!s) {
      const listeners = new Set<(b: OrderBook) => void>();
      let stop = () => {};
      if (!this.opts.noStreams && inst.market === 'crypto' && this.healthy(this.binance)) {
        stop = this.binance.streamBook(inst, (b) => {
          this.lastBooks.set(inst.symbol, { ...b, time: Date.now() });
          listeners.forEach((l) => l(b));
        });
      } else if (!this.opts.noStreams && inst.market === 'crypto') {
        // backup: synthesize top of book from quotes
      }
      s = { listeners, stop };
      this.bookSubs.set(inst.symbol, s);
    }
    s.listeners.add(cb);
    return () => {
      const x = this.bookSubs.get(inst.symbol);
      if (!x) return;
      x.listeners.delete(cb);
      if (!x.listeners.size) {
        x.stop();
        this.bookSubs.delete(inst.symbol);
        this.lastBooks.delete(inst.symbol);
      }
    };
  }

  /** latest streamed depth for a symbol (only while someone is subscribed) */
  latestBook(symbol: string): OrderBook | undefined {
    return this.lastBooks.get(resolveInstrument(symbol).symbol);
  }

  // ------------------------------------------------------------ search & status

  async search(query: string): Promise<SearchResult[]> {
    const q = query.trim().toUpperCase();
    if (!q) return CATALOG.map((i) => ({ symbol: i.symbol, name: i.name, market: i.market }));
    const local = CATALOG.filter((i) => i.symbol.includes(q.replace(/[^A-Z0-9]/g, '')) || i.name.toUpperCase().includes(q) || i.display.includes(q)).map((i) => ({
      symbol: i.symbol,
      name: i.name,
      market: i.market,
    }));
    const remote = await Promise.all([
      this.binance.search(q).catch(() => [] as SearchResult[]),
      this.tv ? this.tv.search(query).catch(() => [] as SearchResult[]) : Promise.resolve([] as SearchResult[]),
      new YahooProvider().search(query).catch(() => [] as SearchResult[]),
    ]);
    const seen = new Set<string>();
    return [...local, ...remote.flat()].filter((r) => (seen.has(r.symbol) ? false : (seen.add(r.symbol), true))).slice(0, 40);
  }

  status() {
    const out: Record<string, { ok: boolean; lastError?: string; active: boolean; stream?: string; rest?: string; detail?: string }> = {};
    for (const [market, list] of Object.entries(this.providers)) {
      const active = list.find((p) => this.healthy(p))?.id;
      for (const p of list) {
        const h = this.health.get(p.id)!;
        out[p.id] = { ok: this.healthy(p), lastError: h.lastError, active: out[p.id]?.active || p.id === active };
      }
      void market;
    }
    const unavailable = this.unavailableInstruments();
    const binanceHealth = this.health.get('binance');
    const rest = binanceHealth?.ok === false ? 'down' : binanceHealth?.lastOk !== undefined ? 'up' : 'unknown';
    const warnings: string[] = [];
    const detail = rest === 'down' ? (this.binanceStream === 'live' ? 'REST down (stream live)' : 'venue down (REST unavailable)')
      : this.binanceStream === 'silent' ? (rest === 'up' ? 'stream silent (REST bars still served)' : 'stream silent (REST unverified)') : undefined;
    if (out.binance) Object.assign(out.binance, { stream: this.binanceStream, rest, ...(detail ? { detail } : {}) });
    if (detail) warnings.push(`binance: ${detail}`);
    const backups = this.binanceStream === 'silent' ? this.allQuotes().filter(q => q.failover && q.source && (Date.now() - (this.lastQuoteAt.get(q.symbol) ?? 0) < 20_000)) : [];
    const streamFailover = backups.length ? { from: 'binance', quotes: backups.map(q => ({ symbol: q.symbol, venue: q.venue, source: q.source, transport: q.transport, failover: q.failover })) } : undefined;
    return {
      providers: out,
      cryptoStream: this.binanceStream === 'live' ? this.cryptoStreamProvider : null,
      binanceWs: this.binance.wsConnected,
      tradingview: this.tv?.status(),
      ...(streamFailover ? { streamFailover } : {}),
      ...(warnings.length ? { warnings } : {}),
      ...(unavailable.length ? { unavailable } : {}),
    };
  }

  /**
   * Forex the book wants that a keyed venue does not list. Objects, not strings: provenance then
   * says "unavailable (detail)" and does not append "no data" while another feed can still quote it.
   * Each detail is logged once. The provider is not marked down.
   */
  private unavailableInstruments(): { source: string; status: 'unavailable'; detail: string }[] {
    const out: { source: string; status: 'unavailable'; detail: string }[] = [];
    const seen = new Set<string>();
    for (const inst of this.wantedInsts('forex')) {
      for (const p of this.providers.forex) {
        if (!(p instanceof OandaProvider)) continue;
        const reason = p.unavailableReason(inst);
        if (!reason || seen.has(reason.detail)) continue;
        seen.add(reason.detail);
        out.push(reason);
        if (!this.announcedUnavailable.has(reason.detail)) {
          this.announcedUnavailable.add(reason.detail);
          this.log(`[data] ${reason.source} unavailable: ${reason.detail}`);
        }
      }
    }
    return out;
  }
}
