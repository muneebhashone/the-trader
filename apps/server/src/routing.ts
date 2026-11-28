/**
 * Broker bridge: route orders to a real broker's API — Alpaca (US stocks, crypto) and OANDA (FX, metals).
 *
 * Safety first: paper / practice endpoints are the default. Live endpoints are only used when the
 * environment says so explicitly (TRADER_ROUTE_LIVE=1 and, for OANDA, OANDA_ENV=live). Nothing routes
 * unless an account turns routing on.
 *
 * Two uses:
 *  - shadow: every fill on a paper account is mirrored to the broker's paper account as a market order,
 *    and the two fill prices are logged side by side. That is a running audit of the simulator: if the
 *    sim's fills are systematically better than the broker's, the sim is flattering you.
 *  - direct: send an order straight to the broker (CLI `trader route order`, POST /api/route/orders).
 */
import { type Instrument, type Side, resolveInstrument } from '@trader/shared';

export type VenueId = 'alpaca' | 'oanda';

export interface VenueOrder {
  symbol: string;
  side: Side;
  qty: number;
  type: 'market' | 'limit' | 'stop';
  limitPrice?: number;
  stopPrice?: number;
  tif?: 'day' | 'gtc' | 'ioc' | 'fok';
  clientId?: string;
}

export interface VenueFill {
  venue: VenueId;
  env: 'paper' | 'live';
  id: string;
  status: string;
  symbol: string;
  side: Side;
  qty: number;
  filledQty: number;
  avgPrice?: number;
  raw?: unknown;
}

export interface VenueStatus {
  venue: VenueId;
  env: 'paper' | 'live';
  configured: boolean;
  ok: boolean;
  error?: string;
  account?: { id: string; currency: string; cash: number; equity: number; buyingPower?: number };
}

export interface Venue {
  id: VenueId;
  env: 'paper' | 'live';
  configured(): boolean;
  supports(inst: Instrument): boolean;
  status(): Promise<VenueStatus>;
  positions(): Promise<{ symbol: string; qty: number; avgPrice: number; unrealized: number }[]>;
  submit(o: VenueOrder): Promise<VenueFill>;
  order(id: string): Promise<VenueFill>;
  cancel(id: string): Promise<void>;
}

const liveAllowed = () => process.env.TRADER_ROUTE_LIVE === '1';

async function http<T>(url: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<T> {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? 15000) });
  const text = await r.text();
  if (!r.ok) {
    let msg = text.slice(0, 300);
    try {
      const j = JSON.parse(text);
      msg = j.message ?? j.errorMessage ?? j.rejectReason ?? msg;
    } catch {
      /* not json */
    }
    throw new Error(`${r.status} ${msg}`);
  }
  return (text ? JSON.parse(text) : {}) as T;
}

/** Reject quantities a broker would silently round, and give every order a client id for reconciliation. */
function prepare(o: VenueOrder, integerUnits: boolean): VenueOrder {
  if (!Number.isFinite(o.qty) || o.qty <= 0) throw new Error(`quantity must be a positive number (got ${o.qty})`);
  if (integerUnits && !Number.isInteger(o.qty)) throw new Error(`this venue trades whole units: ${o.qty} is not an integer`);
  if (o.type === 'limit' && !(Number(o.limitPrice) > 0)) throw new Error('a limit order needs limitPrice');
  if (o.type === 'stop' && !(Number(o.stopPrice) > 0)) throw new Error('a stop order needs stopPrice');
  // a stable id lets you find the order at the broker if the request times out after it was accepted:
  // never retry a submit blindly, look the id up instead
  return { ...o, clientId: o.clientId ?? `trader-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}` };
}

// ---------------------------------------------------------------- Alpaca

/** BTCUSDT → BTC/USD (Alpaca crypto trades against USD) */
function alpacaSymbol(inst: Instrument): string {
  if (inst.market === 'crypto') return `${inst.base}/USD`;
  return inst.symbol;
}

export class AlpacaVenue implements Venue {
  id = 'alpaca' as const;
  env: 'paper' | 'live' = liveAllowed() && process.env.ALPACA_ENV === 'live' ? 'live' : 'paper';
  private get base() {
    return this.env === 'live' ? 'https://api.alpaca.markets' : 'https://paper-api.alpaca.markets';
  }
  private get headers() {
    return { 'APCA-API-KEY-ID': process.env.ALPACA_KEY_ID ?? '', 'APCA-API-SECRET-KEY': process.env.ALPACA_SECRET ?? '', 'Content-Type': 'application/json' };
  }
  configured() {
    return !!process.env.ALPACA_KEY_ID && !!process.env.ALPACA_SECRET;
  }
  supports(inst: Instrument) {
    return (inst.market === 'stock' && inst.session === 'us_equity') || inst.market === 'crypto';
  }
  async status(): Promise<VenueStatus> {
    const s: VenueStatus = { venue: 'alpaca', env: this.env, configured: this.configured(), ok: false };
    if (!s.configured) return { ...s, error: 'ALPACA_KEY_ID / ALPACA_SECRET not set' };
    try {
      const a = await http<any>(`${this.base}/v2/account`, { headers: this.headers });
      return { ...s, ok: a.status === 'ACTIVE', error: a.status !== 'ACTIVE' ? `account ${a.status}` : undefined, account: { id: a.account_number ?? a.id, currency: a.currency, cash: Number(a.cash), equity: Number(a.equity), buyingPower: Number(a.buying_power) } };
    } catch (e) {
      return { ...s, error: (e as Error).message };
    }
  }
  async positions() {
    const ps = await http<any[]>(`${this.base}/v2/positions`, { headers: this.headers });
    return ps.map((p) => ({ symbol: String(p.symbol).replace('/', ''), qty: Number(p.qty) * (p.side === 'short' ? -1 : 1), avgPrice: Number(p.avg_entry_price), unrealized: Number(p.unrealized_pl) }));
  }
  private toFill(o: any, inst: Instrument): VenueFill {
    return { venue: 'alpaca', env: this.env, id: o.id, status: o.status, symbol: inst.symbol, side: o.side, qty: Number(o.qty ?? o.notional ?? 0), filledQty: Number(o.filled_qty ?? 0), avgPrice: o.filled_avg_price ? Number(o.filled_avg_price) : undefined, raw: o };
  }
  async submit(req: VenueOrder): Promise<VenueFill> {
    const inst = resolveInstrument(req.symbol);
    if (!this.supports(inst)) throw new Error(`Alpaca does not trade ${inst.display}`);
    const o = prepare(req, false);
    if (inst.market === 'crypto') {
      // Alpaca crypto: market / limit / stop_limit only, time in force gtc or ioc
      if (o.type === 'stop') throw new Error('Alpaca crypto has no plain stop orders (use a limit, or a stop-limit in the Alpaca app)');
      if (o.tif && o.tif !== 'gtc' && o.tif !== 'ioc') throw new Error(`Alpaca crypto supports time in force gtc or ioc, not ${o.tif}`);
    }
    const body: Record<string, unknown> = {
      symbol: alpacaSymbol(inst),
      qty: String(o.qty),
      side: o.side,
      type: o.type,
      time_in_force: o.tif ?? (inst.market === 'crypto' ? 'gtc' : 'day'),
      client_order_id: o.clientId,
    };
    if (o.type === 'limit') body.limit_price = String(o.limitPrice);
    if (o.type === 'stop') body.stop_price = String(o.stopPrice);
    const r = await http<any>(`${this.base}/v2/orders`, { method: 'POST', headers: this.headers, body: JSON.stringify(body) });
    return this.toFill(r, inst);
  }
  async order(id: string): Promise<VenueFill> {
    const r = await http<any>(`${this.base}/v2/orders/${encodeURIComponent(id)}`, { headers: this.headers });
    return this.toFill(r, resolveInstrument(String(r.symbol).replace('/', '') + (String(r.symbol).includes('/') ? 'T' : '')));
  }
  async cancel(id: string) {
    await http(`${this.base}/v2/orders/${encodeURIComponent(id)}`, { method: 'DELETE', headers: this.headers });
  }
}

// ---------------------------------------------------------------- OANDA

const oandaInstrument = (inst: Instrument) => `${inst.base}_${inst.quote}`;

/**
 * Quantity-weighted execution price from the trades a fill opened, reduced or closed. The transaction-level
 * `price` field is deprecated in v20 and only used as a fallback.
 */
function oandaFillPrice(fill: any): number | undefined {
  const legs: { units: string; price: string }[] = [fill.tradeOpened, fill.tradeReduced, ...(fill.tradesClosed ?? [])].filter((x) => x && x.price !== undefined);
  let u = 0;
  let pu = 0;
  for (const l of legs) {
    const n = Math.abs(Number(l.units));
    if (!Number.isFinite(n) || !Number.isFinite(Number(l.price))) continue;
    u += n;
    pu += n * Number(l.price);
  }
  if (u > 0) return pu / u;
  const p = Number(fill.price);
  return Number.isFinite(p) ? p : undefined;
}

export class OandaVenue implements Venue {
  id = 'oanda' as const;
  env: 'paper' | 'live' = liveAllowed() && process.env.OANDA_ENV === 'live' ? 'live' : 'paper';
  private accountId?: string;
  private get base() {
    return this.env === 'live' ? 'https://api-fxtrade.oanda.com' : 'https://api-fxpractice.oanda.com';
  }
  private get headers() {
    return { Authorization: `Bearer ${process.env.OANDA_TOKEN ?? ''}`, 'Content-Type': 'application/json' };
  }
  configured() {
    // a live token cannot reach the practice server: only route when the token matches the env
    return !!process.env.OANDA_TOKEN && (this.env === 'live' || (process.env.OANDA_ENV ?? 'practice') !== 'live');
  }
  supports(inst: Instrument) {
    // FX pairs plus the spot metals OANDA lists as XAU_USD / XAG_USD (other commodities are CFDs with odd names)
    return inst.market === 'forex' || (inst.market === 'commodity' && /^(XAU|XAG|XPT|XPD)$/.test(inst.base) && inst.quote === 'USD');
  }
  private async account(): Promise<string> {
    if (this.accountId) return this.accountId;
    const r = await http<{ accounts: { id: string }[] }>(`${this.base}/v3/accounts`, { headers: this.headers });
    if (!r.accounts?.length) throw new Error('no OANDA accounts for this token');
    this.accountId = process.env.OANDA_ACCOUNT_ID ?? r.accounts[0].id;
    return this.accountId;
  }
  async status(): Promise<VenueStatus> {
    const s: VenueStatus = { venue: 'oanda', env: this.env, configured: this.configured(), ok: false };
    if (!s.configured) return { ...s, error: process.env.OANDA_TOKEN ? 'the OANDA token is a live token; set TRADER_ROUTE_LIVE=1 to route to live, or use a practice token' : 'OANDA_TOKEN not set' };
    try {
      const id = await this.account();
      const a = (await http<any>(`${this.base}/v3/accounts/${id}/summary`, { headers: this.headers })).account;
      return { ...s, ok: true, account: { id, currency: a.currency, cash: Number(a.balance), equity: Number(a.NAV), buyingPower: Number(a.marginAvailable) } };
    } catch (e) {
      return { ...s, error: (e as Error).message };
    }
  }
  /** Net position per instrument. US (FIFO) accounts cannot hedge, so long and short never both exist there. */
  async positions() {
    const id = await this.account();
    const r = await http<any>(`${this.base}/v3/accounts/${id}/openPositions`, { headers: this.headers });
    return (r.positions ?? []).map((p: any) => {
      const long = Number(p.long?.units ?? 0);
      const short = Number(p.short?.units ?? 0);
      const qty = long + short;
      return { symbol: String(p.instrument).replace('_', ''), qty, avgPrice: Number((qty >= 0 ? p.long : p.short)?.averagePrice ?? 0), unrealized: Number(p.unrealizedPL ?? 0) };
    });
  }
  async submit(req: VenueOrder): Promise<VenueFill> {
    const inst = resolveInstrument(req.symbol);
    if (!this.supports(inst)) throw new Error(`OANDA does not trade ${inst.display}`);
    const o = prepare(req, true);
    const id = await this.account();
    const units = String(o.qty * (o.side === 'buy' ? 1 : -1));
    // OANDA time in force: market FOK|IOC; pending orders GTC|GFD|GTD
    const pendingTif = (t?: string) => {
      if (!t || t === 'gtc') return 'GTC';
      if (t === 'day') return 'GFD';
      throw new Error(`OANDA ${o.type} orders support time in force gtc or day, not ${t}`);
    };
    const marketTif = (t?: string) => {
      if (!t || t === 'fok') return 'FOK';
      if (t === 'ioc') return 'IOC';
      throw new Error(`OANDA market orders support time in force fok or ioc, not ${t}`);
    };
    const order: Record<string, unknown> = { instrument: oandaInstrument(inst), units, positionFill: 'DEFAULT' };
    if (o.clientId) order.clientExtensions = { id: o.clientId.slice(0, 120) };
    if (o.type === 'market') Object.assign(order, { type: 'MARKET', timeInForce: marketTif(o.tif) });
    else if (o.type === 'limit') Object.assign(order, { type: 'LIMIT', price: String(o.limitPrice), timeInForce: pendingTif(o.tif) });
    else Object.assign(order, { type: 'STOP', price: String(o.stopPrice), timeInForce: pendingTif(o.tif) });
    const r = await http<any>(`${this.base}/v3/accounts/${id}/orders`, { method: 'POST', headers: this.headers, body: JSON.stringify({ order }) });
    const fill = r.orderFillTransaction;
    const created = r.orderCreateTransaction;
    const cancel = r.orderCancelTransaction;
    const filledQty = fill ? Math.abs(Number(fill.units)) : 0;
    // a response can carry a fill AND a cancel of the remainder: report what executed, never throw it away
    if (cancel && !filledQty) throw new Error(`OANDA cancelled the order: ${cancel.reason}`);
    return {
      venue: 'oanda',
      env: this.env,
      id: String(fill?.orderID ?? created?.id ?? ''),
      status: !fill ? 'accepted' : cancel || filledQty < o.qty ? `partially_filled (rest cancelled: ${cancel?.reason ?? 'unknown'})` : 'filled',
      symbol: inst.symbol,
      side: o.side,
      qty: o.qty,
      filledQty,
      avgPrice: fill ? oandaFillPrice(fill) : undefined,
      raw: r,
    };
  }
  async order(oid: string): Promise<VenueFill> {
    const id = await this.account();
    const r = (await http<any>(`${this.base}/v3/accounts/${id}/orders/${encodeURIComponent(oid)}`, { headers: this.headers })).order;
    const inst = resolveInstrument(String(r.instrument).replace('_', ''));
    let filledQty = 0;
    let avgPrice: number | undefined;
    if (r.state === 'FILLED' && r.fillingTransactionID) {
      // the order record has no execution price: read the fill transaction itself
      const t = (await http<any>(`${this.base}/v3/accounts/${id}/transactions/${encodeURIComponent(r.fillingTransactionID)}`, { headers: this.headers })).transaction;
      filledQty = Math.abs(Number(t?.units ?? 0));
      avgPrice = t ? oandaFillPrice(t) : undefined;
    }
    return { venue: 'oanda', env: this.env, id: oid, status: String(r.state).toLowerCase(), symbol: inst.symbol, side: Number(r.units) >= 0 ? 'buy' : 'sell', qty: Math.abs(Number(r.units)), filledQty, avgPrice, raw: r };
  }
  async cancel(oid: string) {
    const id = await this.account();
    await http(`${this.base}/v3/accounts/${id}/orders/${encodeURIComponent(oid)}/cancel`, { method: 'PUT', headers: this.headers });
  }
}

// ---------------------------------------------------------------- router

export interface ShadowRecord {
  time: number;
  accountId: string;
  symbol: string;
  side: Side;
  qty: number;
  simPrice: number;
  venue: VenueId;
  env: 'paper' | 'live';
  venueOrderId?: string;
  venuePrice?: number;
  /** venue price worse than sim price, in basis points (positive = the sim flattered you) */
  diffBps?: number;
  error?: string;
}

export class Router {
  venues: Venue[] = [new AlpacaVenue(), new OandaVenue()];
  constructor(private store: { get: () => ShadowRecord[]; set: (r: ShadowRecord[]) => void }) {}

  venueFor(inst: Instrument): Venue | undefined {
    return this.venues.find((v) => v.configured() && v.supports(inst));
  }

  async status() {
    return { liveAllowed: liveAllowed(), venues: await Promise.all(this.venues.map((v) => v.status())) };
  }

  async submit(o: VenueOrder, venueId?: VenueId): Promise<VenueFill> {
    const inst = resolveInstrument(o.symbol);
    const v = venueId ? this.venues.find((x) => x.id === venueId) : this.venueFor(inst);
    if (!v) throw new Error(`no configured broker trades ${inst.display} (Alpaca: US stocks and crypto; OANDA: FX and metals)`);
    if (!v.configured()) throw new Error(`${v.id} is not configured`);
    return v.submit(o);
  }

  /** Mirror one paper fill to the broker's paper account and log both prices. */
  async shadow(accountId: string, fill: { symbol: string; side: Side; qty: number; price: number; time: number }): Promise<ShadowRecord> {
    const inst = resolveInstrument(fill.symbol);
    const v = this.venueFor(inst);
    const rec: ShadowRecord = { time: fill.time, accountId, symbol: inst.symbol, side: fill.side, qty: fill.qty, simPrice: fill.price, venue: v?.id ?? 'alpaca', env: v?.env ?? 'paper' };
    if (!v) {
      rec.error = `no configured broker trades ${inst.display}`;
      return this.log(rec);
    }
    if (v.env === 'live') {
      rec.error = 'shadow mode never routes to a live account';
      return this.log(rec);
    }
    if (v.id === 'oanda' && !Number.isInteger(fill.qty)) {
      rec.error = `OANDA trades whole units; ${fill.qty} was not mirrored`;
      return this.log(rec);
    }
    try {
      let f = await v.submit({ symbol: inst.symbol, side: fill.side, qty: fill.qty, type: 'market' });
      // Alpaca acknowledges first and fills a moment later
      for (let i = 0; i < 6 && f.avgPrice === undefined && f.status !== 'rejected' && f.status !== 'canceled'; i++) {
        await new Promise((r) => setTimeout(r, 500));
        f = await v.order(f.id).catch(() => f);
      }
      rec.venueOrderId = f.id;
      rec.venuePrice = f.avgPrice;
      if (f.avgPrice !== undefined) rec.diffBps = ((fill.side === 'buy' ? f.avgPrice - fill.price : fill.price - f.avgPrice) / fill.price) * 1e4;
      else rec.error = `not filled (${f.status})`;
    } catch (e) {
      rec.error = (e as Error).message;
    }
    return this.log(rec);
  }

  private log(r: ShadowRecord): ShadowRecord {
    const all = this.store.get();
    all.push(r);
    this.store.set(all.slice(-1000));
    return r;
  }

  shadowLog(accountId?: string) {
    const rows = this.store.get().filter((r) => !accountId || r.accountId === accountId);
    const ok = rows.filter((r) => r.diffBps !== undefined);
    const mean = ok.length ? ok.reduce((a, r) => a + r.diffBps!, 0) / ok.length : null;
    const bySymbol = new Map<string, number[]>();
    for (const r of ok) bySymbol.set(r.symbol, [...(bySymbol.get(r.symbol) ?? []), r.diffBps!]);
    return {
      rows: rows.slice(-200).reverse(),
      fills: ok.length,
      errors: rows.length - ok.length,
      meanDiffBps: mean,
      bySymbol: [...bySymbol].map(([symbol, xs]) => ({ symbol, n: xs.length, meanDiffBps: xs.reduce((a, b) => a + b, 0) / xs.length })),
      verdict:
        mean === null
          ? 'No mirrored fills yet.'
          : mean > 2
            ? `The simulator filled you ${mean.toFixed(1)} bp better than the real broker on average — its fills are flattering. Use slippage "harsh" to compensate.`
            : mean < -2
              ? `The simulator filled ${(-mean).toFixed(1)} bp worse than the real broker on average — it is conservative.`
              : `Sim and broker fills agree within ${Math.abs(mean).toFixed(1)} bp on average.`,
    };
  }
}
