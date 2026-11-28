import type { Candle, Instrument, Quote } from '@trader/shared';
import { getJson, num } from './http.ts';
import { type CandleRange, type MarketDataProvider, ProviderError } from './provider.ts';

const GRAN: Record<number, string> = { 60: 'M1', 300: 'M5', 900: 'M15', 1800: 'M30', 3600: 'H1', 14400: 'H4', 86400: 'D', 604800: 'W' };

/**
 * Names the v20 practice and live catalogs do not list. One unknown name in a pricing
 * request 400s the whole batch and takes the feed down. USD_PKR is always subscribed
 * (PSX marks convert through it) and OANDA has no PKR pair.
 */
export const OANDA_NOT_OFFERED = new Set(['USD_PKR', 'PKR_USD']);

export interface UnavailableInstrument {
  source: 'oanda';
  status: 'unavailable';
  detail: string;
}

/** OANDA v20 (free practice account). Real streaming-grade bid/ask for forex & metals. */
export class OandaProvider implements MarketDataProvider {
  readonly id = 'oanda';
  readonly markets = ['forex' as const];
  readonly nativeTfs = Object.keys(GRAN).map(Number);
  private base: string;
  private accountId: string | null = null;
  /** Account instrument names, once a non-empty catalog has loaded. Null until then, so a failed call is retried. */
  private offered: Set<string> | null = null;
  private instrumentRows: any[] | null = null;

  constructor(private token: string, env: string = 'practice') {
    this.base = env === 'live' ? 'https://api-fxtrade.oanda.com' : 'https://api-fxpractice.oanda.com';
  }

  canServe(inst: Instrument) {
    const name = inst.sources.oanda;
    if (inst.market !== 'forex' || !name) return false;
    if (OANDA_NOT_OFFERED.has(name)) return false;
    if (this.offered && !this.offered.has(name)) return false;
    return true;
  }

  /** Set once the static list or a loaded catalog says this pair is not on the venue. */
  unavailableReason(inst: Instrument): UnavailableInstrument | null {
    const name = inst.sources.oanda;
    if (inst.market !== 'forex' || !name) return null;
    if (OANDA_NOT_OFFERED.has(name) || (this.offered != null && !this.offered.has(name))) {
      return { source: 'oanda', status: 'unavailable', detail: `${inst.symbol} (${name} is not offered)` };
    }
    return null;
  }

  private get<T>(path: string) {
    return getJson<T>(this.base + path, { headers: { Authorization: `Bearer ${this.token}`, 'Accept-Datetime-Format': 'UNIX' } });
  }

  private async ensureAccount(): Promise<string> {
    if (!this.accountId) {
      const a = await this.get<any>('/v3/accounts');
      this.accountId = a.accounts?.[0]?.id ?? null;
      if (!this.accountId) throw new ProviderError('oanda: no account');
    }
    return this.accountId;
  }

  /** Load the account's instrument catalog. A failed or empty response leaves `offered` null so the next call retries. */
  private async loadOffered(): Promise<void> {
    if (this.offered?.size) return;
    try {
      await this.accountInstruments();
    } catch {
      /* static exclusions still apply */
    }
  }

  private async accountInstruments(): Promise<any[]> {
    if (this.instrumentRows) return this.instrumentRows;
    const id = await this.ensureAccount();
    const j = await this.get<any>(`/v3/accounts/${id}/instruments`);
    const rows: any[] = j.instruments ?? [];
    const names = new Set<string>();
    for (const i of rows) if (typeof i?.name === 'string' && i.name) names.add(i.name);
    if (names.size) {
      this.offered = names;
      this.instrumentRows = rows;
    }
    return rows;
  }

  async fetchCandles(inst: Instrument, tfSec: number, range: CandleRange): Promise<Candle[]> {
    if (!this.canServe(inst)) throw new ProviderError(`oanda: ${inst.sources.oanda ?? inst.symbol} is not offered`, false, []);
    const g = GRAN[tfSec];
    if (!g) throw new ProviderError(`oanda: unsupported tf ${tfSec}`);
    const out = new Map<number, Candle>();
    let remaining = range.limit;
    let to = range.to;
    let from = range.from;
    while (remaining > 0) {
      const count = Math.min(5000, remaining);
      let q = `price=M&granularity=${g}&count=${count}&alignmentTimezone=UTC&dailyAlignment=0&weeklyAlignment=Monday`;
      if (from !== undefined) q += `&from=${from}`;
      else if (to !== undefined) q += `&to=${to}`;
      const j = await this.get<any>(`/v3/instruments/${inst.sources.oanda}/candles?${q}`);
      const rows: any[] = j.candles ?? [];
      if (!rows.length) break;
      for (const r of rows) {
        const t = Math.floor(num(r.time));
        out.set(t, { time: t, open: num(r.mid.o), high: num(r.mid.h), low: num(r.mid.l), close: num(r.mid.c), volume: num(r.volume) });
      }
      remaining -= rows.length;
      if (rows.length < count) break;
      if (from !== undefined) from = Math.floor(num(rows[rows.length - 1].time)) + tfSec;
      else to = Math.floor(num(rows[0].time)) - 1;
    }
    return [...out.values()].sort((a, b) => a.time - b.time);
  }

  async fetchQuotes(insts: Instrument[]): Promise<Quote[]> {
    await this.loadOffered();
    const list = insts.filter((i) => this.canServe(i));
    if (!list.length) return [];
    const id = await this.ensureAccount();
    const j = await this.get<any>(`/v3/accounts/${id}/pricing?instruments=${list.map((i) => i.sources.oanda).join(',')}`);
    const out: Quote[] = [];
    for (const p of j.prices ?? []) {
      const inst = list.find((i) => i.sources.oanda === p.instrument);
      if (!inst) continue;
      const bid = num(p.bids?.[0]?.price);
      const ask = num(p.asks?.[0]?.price);
      out.push({ symbol: inst.symbol, bid, ask, last: (bid + ask) / 2, time: num(p.time), source: this.id });
    }
    return out;
  }

  /**
   * Real financing for every instrument on the account: annual long/short rates and how many days each
   * New York weekday's 17:00 rollover charges (0 = Sun … 6 = Sat). Keyed by OANDA name (EUR_USD).
   */
  async financingRates(): Promise<Map<string, { long: number; short: number; days: number[] }>> {
    const rows = await this.accountInstruments();
    const WD: Record<string, number> = { SUNDAY: 0, MONDAY: 1, TUESDAY: 2, WEDNESDAY: 3, THURSDAY: 4, FRIDAY: 5, SATURDAY: 6 };
    const out = new Map<string, { long: number; short: number; days: number[] }>();
    for (const i of rows) {
      const f = i.financing;
      if (!f) continue;
      const days = [0, 0, 0, 0, 0, 0, 0];
      for (const d of f.financingDaysOfWeek ?? []) if (d.dayOfWeek in WD) days[WD[d.dayOfWeek]] = num(d.daysCharged);
      out.set(i.name, { long: num(f.longRate), short: num(f.shortRate), days });
    }
    return out;
  }
}

const ALP_TF: Record<number, string> = { 60: '1Min', 300: '5Min', 900: '15Min', 1800: '30Min', 3600: '1Hour', 14400: '4Hour', 86400: '1Day', 604800: '1Week' };

/** Alpaca Market Data (free account, IEX feed). */
export class AlpacaProvider implements MarketDataProvider {
  readonly id = 'alpaca';
  readonly markets = ['stock' as const];
  readonly nativeTfs = Object.keys(ALP_TF).map(Number);
  private base = 'https://data.alpaca.markets';

  constructor(private keyId: string, private secret: string) {}

  canServe(inst: Instrument) {
    return inst.market === 'stock' && !!inst.sources.alpaca;
  }

  private get<T>(path: string) {
    return getJson<T>(this.base + path, { headers: { 'APCA-API-KEY-ID': this.keyId, 'APCA-API-SECRET-KEY': this.secret } });
  }

  async fetchCandles(inst: Instrument, tfSec: number, range: CandleRange): Promise<Candle[]> {
    const tf = ALP_TF[tfSec];
    if (!tf) throw new ProviderError(`alpaca: unsupported tf ${tfSec}`);
    const iso = (t: number) => new Date(t * 1000).toISOString();
    const out = new Map<number, Candle>();
    let token: string | undefined;
    let remaining = range.limit;
    const asc = range.from !== undefined;
    const start = range.from ?? Math.floor(Date.now() / 1000) - range.limit * tfSec * 6;
    do {
      let q = `timeframe=${tf}&limit=${Math.min(10000, remaining)}&feed=iex&adjustment=split&sort=${asc ? 'asc' : 'desc'}&start=${iso(start)}`;
      if (range.to !== undefined) q += `&end=${iso(range.to)}`;
      if (token) q += `&page_token=${token}`;
      const j = await this.get<any>(`/v2/stocks/${inst.sources.alpaca}/bars?${q}`);
      const rows: any[] = j.bars ?? [];
      for (const b of rows) {
        const t = Math.floor(Date.parse(b.t) / 1000);
        out.set(t, { time: t, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v });
      }
      remaining -= rows.length;
      token = j.next_page_token ?? undefined;
    } while (token && remaining > 0);
    return [...out.values()].sort((a, b) => a.time - b.time);
  }

  async fetchQuotes(insts: Instrument[]): Promise<Quote[]> {
    const list = insts.filter((i) => this.canServe(i));
    if (!list.length) return [];
    const syms = list.map((i) => i.sources.alpaca).join(',');
    const [qj, tj] = await Promise.all([
      this.get<any>(`/v2/stocks/quotes/latest?symbols=${syms}&feed=iex`),
      this.get<any>(`/v2/stocks/trades/latest?symbols=${syms}&feed=iex`),
    ]);
    const out: Quote[] = [];
    for (const inst of list) {
      const q = qj.quotes?.[inst.sources.alpaca!];
      const t = tj.trades?.[inst.sources.alpaca!];
      const last = t ? num(t.p) : undefined;
      let bid = q ? num(q.bp) : 0;
      let ask = q ? num(q.ap) : 0;
      let synth = false;
      if (!(bid > 0 && ask > 0 && ask >= bid) && last) {
        bid = last - inst.defaultSpread / 2;
        ask = last + inst.defaultSpread / 2;
        synth = true;
      }
      if (!(bid > 0)) continue;
      out.push({ symbol: inst.symbol, bid, ask, last: last ?? (bid + ask) / 2, time: Date.now() / 1000, source: this.id, synthSpread: synth });
    }
    return out;
  }
}
