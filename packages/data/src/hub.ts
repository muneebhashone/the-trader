import {
  type Candle,
  type Instrument,
  type Market,
  type Quote,
  bucketStart,
  CATALOG,
  pickBaseTf,
  resample,
  resolveInstrument,
  tfSeconds,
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

  providerFor(inst: Instrument): MarketDataProvider | undefined {
    return this.candidates(inst)[0];
  }

  // ------------------------------------------------------------ candles

  async getCandles(symbol: string, tf: string, range: { from?: number; to?: number; limit?: number }): Promise<{ candles: Candle[]; source: string }> {
    const inst = resolveInstrument(symbol);
    const tfSec = tfSeconds(tf);
    const limit = Math.min(range.limit ?? 500, 20000);
    let lastErr: unknown;
    // best incomplete answer so far (a provider that is up but hit a history/access limit)
    let partial: { candles: Candle[]; source: string } | undefined;
    const finish = (raw: Candle[], base: number) => {
      const k = tfSec / base;
      if (base >= 86400 || k > 1) raw = raw.map((c) => ({ ...c, time: base >= 86400 ? bucketStart(c.time, 86400) : c.time }));
      const candles = k > 1 || base >= 86400 ? resample(raw, tfSec) : raw;
      return range.from !== undefined ? candles.slice(0, limit) : candles.slice(-limit);
    };
    const done = (r: { candles: Candle[]; source: string }) => {
      if (r.candles.length) this.opts.cache?.put(inst.symbol, tf, r.source, r.candles);
      return r;
    };
    for (const p of this.candidates(inst)) {
      const base = pickBaseTf(tfSec, p.nativeTfs);
      if (!base) continue;
      const k = tfSec / base;
      try {
        const raw = await p.fetchCandles(inst, base, {
          from: range.from !== undefined ? bucketStart(range.from, tfSec) : undefined,
          to: range.to,
          limit: Math.min(limit * k + k, 50000),
        });
        const candles = finish(raw, base);
        this.markOk(p);
        // A feed that answers but starts well after the requested date has hit its own history limit
        // (Alpaca's free plan, TradingView without an account). Treat it as partial and let the next feed
        // try: a backtest must never silently lose years because a keyed feed was preferred.
        const late = range.from !== undefined && candles.length > 0 && candles[0].time - range.from > Math.max(7 * 86400, 10 * tfSec);
        if (late) {
          if (candles.length > (partial?.candles.length ?? 0)) partial = { candles, source: p.id };
          continue;
        }
        // a fallback that returns less than the partial answer we already have does not win
        if (partial && partial.candles.length > candles.length) return done(partial);
        return done({ candles, source: p.id });
      } catch (e) {
        lastErr = e;
        if (e instanceof ProviderError && e.partial) {
          const candles = finish(e.partial, base);
          if (candles.length > (partial?.candles.length ?? 0)) partial = { candles, source: p.id };
          continue; // the provider is up; do not mark it down
        }
        this.markDown(p, e);
      }
    }
    if (partial) return done(partial);
    const cached = this.opts.cache?.get(inst.symbol, tf, { ...range, limit });
    if (cached?.length) return { candles: cached, source: 'cache' };
    throw lastErr ?? new Error(`No data provider for ${symbol} ${tf}`);
  }

  // ------------------------------------------------------------ quotes

  onQuote(fn: (q: Quote) => void) {
    this.quoteListeners.add(fn);
    return () => this.quoteListeners.delete(fn);
  }

  private emitQuote(q: Quote) {
    const prev = this.lastQuotes.get(q.symbol);
    if (prev && q.prevClose === undefined) {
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

  private restartCryptoStream() {
    const crypto = this.wantedInsts('crypto');
    if (this.healthy(this.binance)) {
      this.cryptoStreamProvider = 'binance';
      this.binance.streamQuotes(crypto, (q) => {
        this.markOk(this.binance);
        this.emitQuote(q);
      });
      // seed with a REST snapshot (also detects region blocks fast)
      this.binance
        .fetchQuotes(crypto)
        .then((qs) => qs.forEach((q) => this.emitQuote(q)))
        .catch((e) => {
          this.markDown(this.binance, e, 5 * 60000);
          this.cryptoStreamProvider = null;
        });
    } else {
      this.binance.streamQuotes([], () => {});
      this.cryptoStreamProvider = null;
    }
  }

  /**
   * One TradingView stream for every wanted non-crypto instrument it can serve, even where a keyed feed ranks
   * higher, so failover is instant. Ticks are only forwarded while TradingView is that instrument's top healthy
   * provider (no mixing of sources on one chart).
   */
  private restartTvStream() {
    if (!this.tv) return;
    const tv = this.tv;
    const insts = this.wantedInsts().filter((i) => i.market !== 'crypto');
    tv.streamQuotes(insts, (q) => {
      this.markOk(tv);
      if (this.providerFor(resolveInstrument(q.symbol))?.id !== tv.id) return;
      this.emitQuote(q);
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
        if (inst.market === 'crypto' && this.cryptoStreamProvider === 'binance' && this.healthy(this.binance)) continue;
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
              if (prev && prev.bid === q.bid && prev.ask === q.ask && Date.now() - (this.lastQuoteAt.get(q.symbol) ?? 0) < 15000) continue;
              this.emitQuote(q);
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
    // if binance stream went silent for crypto, fail over to REST polling of the backups
    const crypto = this.wantedInsts('crypto');
    if (!crypto.length) return;
    if (this.cryptoStreamProvider === 'binance') {
      const stale = crypto.every((i) => Date.now() - (this.lastQuoteAt.get(i.symbol) ?? 0) > 20000);
      if (stale && !this.binance.wsConnected) {
        this.markDown(this.binance, new Error('stream silent'), 5 * 60000);
        this.cryptoStreamProvider = null;
        this.binance.streamQuotes([], () => {});
      }
    } else if (this.healthy(this.binance)) {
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
    for (const q of qs) {
      const prev = this.lastQuotes.get(q.symbol);
      if (prev) {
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
    const out: Record<string, { ok: boolean; lastError?: string; active: boolean }> = {};
    for (const [market, list] of Object.entries(this.providers)) {
      const active = list.find((p) => this.healthy(p))?.id;
      for (const p of list) {
        const h = this.health.get(p.id)!;
        out[p.id] = { ok: this.healthy(p), lastError: h.lastError, active: out[p.id]?.active || p.id === active };
      }
      void market;
    }
    const unavailable = this.unavailableInstruments();
    return {
      providers: out,
      cryptoStream: this.cryptoStreamProvider,
      binanceWs: this.binance.wsConnected,
      tradingview: this.tv?.status(),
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
