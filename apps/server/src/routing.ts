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
  /** the order carrying our client id, or null if the broker never received it */
  byClientId(clientId: string): Promise<VenueFill | null>;
  cancel(id: string): Promise<void>;
  openOrders(): Promise<VenueOpenOrder[]>;
  /** the venue's own top of book right now */
  quote(symbol: string): Promise<{ bid: number; ask: number }>;
  /** cancel every open order at this venue */
  cancelAll(): Promise<number>;
  /** stream order events; returns a stop function. Reconnects by itself. */
  stream(on: (e: VenueEvent) => void): () => void;
}

export interface VenueOpenOrder {
  id: string;
  clientId?: string;
  symbol: string;
  side: Side;
  qty: number;
  filledQty: number;
  type: string;
  price?: number;
}

/** A normalised order event from a broker stream. */
export interface VenueEvent {
  venue: VenueId;
  env: 'paper' | 'live';
  kind: 'fill' | 'partial_fill' | 'canceled' | 'rejected' | 'new' | 'other' | 'connected' | 'disconnected';
  orderId?: string;
  clientId?: string;
  symbol?: string;
  side?: Side;
  /** this execution's quantity and price (fills) */
  qty?: number;
  price?: number;
  time: number;
  raw?: unknown;
}

/** Keep a stream alive: run `connect` and reconnect with backoff whenever it ends. */
function keepAlive(name: string, connect: (signal: AbortSignal, onUp: () => void) => Promise<void>, notify: (up: boolean, err?: string) => void): () => void {
  const ctl = new AbortController();
  let delay = 1000;
  (async () => {
    while (!ctl.signal.aborted) {
      try {
        await connect(ctl.signal, () => {
          delay = 1000;
          notify(true);
        });
        if (!ctl.signal.aborted) notify(false, `${name} stream ended`);
      } catch (e) {
        if (!ctl.signal.aborted) notify(false, (e as Error).message);
      }
      if (ctl.signal.aborted) break;
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 60000);
    }
  })();
  return () => ctl.abort();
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
    throw Object.assign(new Error(`${r.status} ${msg}`), { status: r.status });
  }
  return (text ? JSON.parse(text) : {}) as T;
}

/**
 * Did the request fail in a way that leaves the order's fate unknown? A 4xx is a definite rejection; a
 * timeout, a dropped connection or a 5xx may have been accepted by the broker before the failure.
 */
export function ambiguousFailure(e: unknown): boolean {
  const status = (e as { status?: number })?.status;
  if (typeof status === 'number') return status >= 500;
  return true;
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

/**
 * Alpaca symbol → ours. Alpaca writes crypto as "BTC/USD" in orders and streams but "BTCUSD" in positions;
 * both are our BTCUSDT (the app quotes crypto against USDT). Stocks are unchanged.
 */
export function fromAlpacaSymbol(sym: string, assetClass?: string): string {
  const s = String(sym);
  if (s.includes('/')) return s.replace('/', '').replace(/USD$/, 'USDT');
  if (assetClass === 'crypto' && /USD$/.test(s)) return s.replace(/USD$/, 'USDT');
  return s;
}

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
    return ps.map((p) => ({ symbol: fromAlpacaSymbol(p.symbol, p.asset_class), qty: Number(p.qty) * (p.side === 'short' ? -1 : 1), avgPrice: Number(p.avg_entry_price), unrealized: Number(p.unrealized_pl) }));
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
  async byClientId(clientId: string): Promise<VenueFill | null> {
    try {
      const r = await http<any>(`${this.base}/v2/orders:by_client_order_id?client_order_id=${encodeURIComponent(clientId)}`, { headers: this.headers });
      return this.toFill(r, resolveInstrument(fromAlpacaSymbol(r.symbol, r.asset_class)));
    } catch (e) {
      if ((e as { status?: number }).status === 404) return null;
      throw e;
    }
  }
  async order(id: string): Promise<VenueFill> {
    const r = await http<any>(`${this.base}/v2/orders/${encodeURIComponent(id)}`, { headers: this.headers });
    return this.toFill(r, resolveInstrument(fromAlpacaSymbol(r.symbol, r.asset_class)));
  }
  async cancel(id: string) {
    await http(`${this.base}/v2/orders/${encodeURIComponent(id)}`, { method: 'DELETE', headers: this.headers });
  }
  async quote(symbol: string): Promise<{ bid: number; ask: number }> {
    const inst = resolveInstrument(symbol);
    const data = 'https://data.alpaca.markets';
    if (inst.market === 'crypto') {
      const s = alpacaSymbol(inst);
      const r = await http<any>(`${data}/v1beta3/crypto/us/latest/quotes?symbols=${encodeURIComponent(s)}`, { headers: this.headers });
      const q = r.quotes?.[s];
      return { bid: Number(q?.bp), ask: Number(q?.ap) };
    }
    const r = await http<any>(`${data}/v2/stocks/${encodeURIComponent(inst.symbol)}/quotes/latest`, { headers: this.headers });
    return { bid: Number(r.quote?.bp), ask: Number(r.quote?.ap) };
  }
  async openOrders(): Promise<VenueOpenOrder[]> {
    const os = await http<any[]>(`${this.base}/v2/orders?status=open&limit=500`, { headers: this.headers });
    return os.map((o) => ({ id: o.id, clientId: o.client_order_id, symbol: fromAlpacaSymbol(o.symbol, o.asset_class), side: o.side, qty: Number(o.qty), filledQty: Number(o.filled_qty ?? 0), type: o.type, price: o.limit_price ? Number(o.limit_price) : undefined }));
  }
  async cancelAll(): Promise<number> {
    const r = await http<any[]>(`${this.base}/v2/orders`, { method: 'DELETE', headers: this.headers });
    return Array.isArray(r) ? r.length : 0;
  }
  stream(on: (e: VenueEvent) => void): () => void {
    const env = this.env;
    const url = this.base.replace('https://', 'wss://') + '/stream';
    return keepAlive(
      'alpaca',
      (signal, up) =>
        new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(url);
          signal.addEventListener('abort', () => ws.close());
          ws.onopen = () => ws.send(JSON.stringify({ action: 'auth', key: process.env.ALPACA_KEY_ID, secret: process.env.ALPACA_SECRET }));
          ws.onerror = () => reject(new Error('alpaca stream error'));
          ws.onclose = () => resolve();
          ws.onmessage = async (m) => {
            const text = typeof m.data === 'string' ? m.data : m.data instanceof Blob ? await m.data.text() : Buffer.from(m.data as ArrayBuffer).toString('utf8');
            let msg: any;
            try {
              msg = JSON.parse(text);
            } catch {
              return;
            }
            if (msg.stream === 'authorization') {
              if (msg.data?.status === 'authorized') {
                ws.send(JSON.stringify({ action: 'listen', data: { streams: ['trade_updates'] } }));
                up();
                on({ venue: 'alpaca', env, kind: 'connected', time: Date.now() / 1000 });
              } else reject(new Error(`alpaca stream auth: ${msg.data?.status}`));
              return;
            }
            if (msg.stream !== 'trade_updates') return;
            on(alpacaEvent(msg.data, env));
          };
        }),
      (isUp, err) => !isUp && on({ venue: 'alpaca', env, kind: 'disconnected', time: Date.now() / 1000, raw: err }),
    );
  }
}

/** trade_updates payload → VenueEvent */
export function alpacaEvent(d: any, env: 'paper' | 'live'): VenueEvent {
  const o = d?.order ?? {};
  const k = String(d?.event ?? '');
  const kind: VenueEvent['kind'] = k === 'fill' ? 'fill' : k === 'partial_fill' ? 'partial_fill' : k === 'canceled' || k === 'expired' ? 'canceled' : k === 'rejected' ? 'rejected' : k === 'new' || k === 'accepted' ? 'new' : 'other';
  const sym = String(o.symbol ?? '');
  return {
    venue: 'alpaca',
    env,
    kind,
    orderId: o.id,
    clientId: o.client_order_id,
    symbol: fromAlpacaSymbol(sym, o.asset_class),
    side: o.side,
    qty: d?.qty !== undefined ? Number(d.qty) : undefined,
    price: d?.price !== undefined ? Number(d.price) : undefined,
    time: d?.timestamp ? Date.parse(d.timestamp) / 1000 : Date.now() / 1000,
    raw: d,
  };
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
  async byClientId(clientId: string): Promise<VenueFill | null> {
    try {
      // OANDA addresses an order by its client id with an '@' prefix
      return await this.order(`@${clientId.slice(0, 120)}`);
    } catch (e) {
      if ((e as { status?: number }).status === 404) return null;
      throw e;
    }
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
  async quote(symbol: string): Promise<{ bid: number; ask: number }> {
    const id = await this.account();
    const r = await http<any>(`${this.base}/v3/accounts/${id}/pricing?instruments=${oandaInstrument(resolveInstrument(symbol))}`, { headers: this.headers });
    const p = r.prices?.[0];
    return { bid: Number(p?.bids?.[0]?.price), ask: Number(p?.asks?.[0]?.price) };
  }
  async openOrders(): Promise<VenueOpenOrder[]> {
    const id = await this.account();
    const r = await http<any>(`${this.base}/v3/accounts/${id}/pendingOrders`, { headers: this.headers });
    // dependent orders (TAKE_PROFIT / STOP_LOSS on a trade) have no instrument of their own
    return (r.orders ?? [])
      .filter((o: any) => o.instrument)
      .map((o: any) => ({ id: String(o.id), clientId: o.clientExtensions?.id, symbol: String(o.instrument).replace('_', ''), side: Number(o.units) >= 0 ? 'buy' : 'sell', qty: Math.abs(Number(o.units)), filledQty: 0, type: String(o.type).toLowerCase(), price: o.price ? Number(o.price) : undefined }));
  }
  async cancelAll(): Promise<number> {
    const os = await this.openOrders();
    let n = 0;
    for (const o of os) {
      try {
        await this.cancel(o.id);
        n++;
      } catch {
        /* already gone */
      }
    }
    return n;
  }
  stream(on: (e: VenueEvent) => void): () => void {
    const env = this.env;
    const host = this.env === 'live' ? 'https://stream-fxtrade.oanda.com' : 'https://stream-fxpractice.oanda.com';
    return keepAlive(
      'oanda',
      async (signal, up) => {
        const id = await this.account();
        const r = await fetch(`${host}/v3/accounts/${id}/transactions/stream`, { headers: this.headers, signal });
        if (!r.ok || !r.body) throw new Error(`oanda stream ${r.status}`);
        up();
        on({ venue: 'oanda', env, kind: 'connected', time: Date.now() / 1000 });
        const reader = r.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        let lastBeat = Date.now();
        // OANDA sends a heartbeat every 5 s; silence for 30 s means the connection is dead
        const watchdog = setInterval(() => Date.now() - lastBeat > 30000 && reader.cancel().catch(() => {}), 5000);
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let nl: number;
            while ((nl = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (!line) continue;
              lastBeat = Date.now();
              let t: any;
              try {
                t = JSON.parse(line);
              } catch {
                continue;
              }
              const e = oandaEvent(t, env);
              if (e) on(e);
            }
          }
        } finally {
          clearInterval(watchdog);
        }
      },
      (isUp, err) => !isUp && on({ venue: 'oanda', env, kind: 'disconnected', time: Date.now() / 1000, raw: err }),
    );
  }
}

/** transaction stream line → VenueEvent (heartbeats and account-only transactions are dropped) */
export function oandaEvent(t: any, env: 'paper' | 'live'): VenueEvent | null {
  if (!t || t.type === 'HEARTBEAT') return null;
  const time = t.time ? Number(String(t.time).split('.')[0]) || Date.parse(t.time) / 1000 : Date.now() / 1000;
  const sym = t.instrument ? String(t.instrument).replace('_', '') : undefined;
  if (t.type === 'ORDER_FILL') {
    const units = Number(t.units);
    return { venue: 'oanda', env, kind: 'fill', orderId: String(t.orderID), clientId: t.clientOrderID, symbol: sym, side: units >= 0 ? 'buy' : 'sell', qty: Math.abs(units), price: oandaFillPrice(t), time, raw: t };
  }
  if (t.type === 'ORDER_CANCEL') return { venue: 'oanda', env, kind: 'canceled', orderId: String(t.orderID), clientId: t.clientOrderID, time, raw: t };
  if (/_ORDER_REJECT$/.test(t.type)) return { venue: 'oanda', env, kind: 'rejected', symbol: sym, time, raw: t };
  if (/_ORDER$/.test(t.type)) return { venue: 'oanda', env, kind: 'new', orderId: String(t.id), clientId: t.clientExtensions?.id, symbol: sym, time, raw: t };
  return null;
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
  env: 'paper' | 'practice' | 'live';
  venueOrderId?: string;
  venuePrice?: number;
  /** each venue's own mid when the order went out: sim (our feed) and the broker */
  simMid?: number;
  venueMid?: number;
  /** slippage vs own mid, bp, adverse positive */
  simSlipBps?: number;
  venueSlipBps?: number;
  /**
   * How much worse the broker's execution was than the simulator's, in bp (positive = the sim flattered you).
   * Measured as slippage against each venue's OWN mid, so a price difference between venues (BTC/USDT on
   * Binance vs BTC/USD on Alpaca, a different FX feed) is basis, not execution, and is excluded.
   */
  diffBps?: number;
  /** the raw fill-price gap, basis included (for reference only) */
  rawDiffBps?: number;
  error?: string;
}

/** Pre-route checks and the audit trail; implemented by the OMS (oms.ts). */
export interface RouteGate {
  /** throw to refuse the order (limits, kill switch) */
  before(o: VenueOrder, v: Venue, source: 'direct' | 'shadow'): Promise<void>;
  after(o: VenueOrder, v: Venue, source: 'direct' | 'shadow', result: { fill?: VenueFill; error?: string; note?: string }): void;
}

export class Router {
  venues: Venue[] = [new AlpacaVenue(), new OandaVenue()];
  gate?: RouteGate;
  /** tests only: allow sends to paper venues without the OMS gate */
  ungatedPaperForTests = false;
  /** tests: cap the wait between client-id lookups (ms) */
  lookupDelay?: number;
  constructor(private store: { get: () => ShadowRecord[]; set: (r: ShadowRecord[]) => void }) {}

  /** every order to a broker goes through here: limits, kill switch, audit */
  private async send(v: Venue, o: VenueOrder, source: 'direct' | 'shadow'): Promise<VenueFill> {
    const ready = prepare(o, v.id === 'oanda');
    // fail closed: an order may only leave through the OMS gate (limits, kill switch, audit). A Router without one
    // can only talk to paper venues, and only when a test asks for it explicitly.
    if (!this.gate && !(this.ungatedPaperForTests && v.env === 'paper')) throw new Error('order refused: no OMS gate attached (limits, kill switch and audit are required)');
    await this.gate?.before(ready, v, source);
    try {
      const fill = await v.submit(ready);
      this.gate?.after(ready, v, source, { fill });
      return fill;
    } catch (e) {
      // Never resubmit blindly: if the broker may have accepted the order, look it up by our client id.
      if (ambiguousFailure(e) && ready.clientId) {
        for (const wait of [500, 2000, 5000]) {
          await new Promise((r) => setTimeout(r, this.lookupDelay ? Math.min(wait, this.lookupDelay) : wait));
          const found = await v.byClientId(ready.clientId).catch(() => undefined);
          if (found) {
            this.gate?.after(ready, v, source, { fill: found, note: `recovered by client id after: ${(e as Error).message}` });
            return found;
          }
          if (found === null) break; // the broker answered: it never received the order
        }
      }
      this.gate?.after(ready, v, source, { error: (e as Error).message });
      throw e;
    }
  }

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
    return this.send(v, o, 'direct');
  }

  /** Mirror one paper fill to the broker's paper account and log both prices. */
  async shadow(accountId: string, fill: { symbol: string; side: Side; qty: number; price: number; time: number; simMid?: number }): Promise<ShadowRecord> {
    const inst = resolveInstrument(fill.symbol);
    const v = this.venueFor(inst);
    const rec: ShadowRecord = { time: fill.time, accountId, symbol: inst.symbol, side: fill.side, qty: fill.qty, simPrice: fill.price, simMid: fill.simMid, venue: v?.id ?? 'alpaca', env: v?.id === 'oanda' && v.env === 'paper' ? 'practice' : v?.env ?? 'paper' };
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
      // the broker's own mid right before the order, to separate execution from venue basis
      try {
        const q = await v.quote(inst.symbol);
        if (q.bid > 0 && q.ask > 0) rec.venueMid = (q.bid + q.ask) / 2;
      } catch {
        /* no quote: only the raw gap is recorded */
      }
      // a reducing fill closes at most what the broker holds: brokers that take fees in the coin (Alpaca
      // crypto) leave slightly less than was bought, and selling the full amount would be rejected
      let qty = fill.qty;
      try {
        const held = (await v.positions()).find((p) => p.symbol === inst.symbol)?.qty ?? 0;
        const reduces = (fill.side === 'sell' && held > 0) || (fill.side === 'buy' && held < 0);
        if (reduces && qty > Math.abs(held)) qty = Math.abs(held);
      } catch {
        /* positions unavailable: send as is */
      }
      rec.qty = qty;
      let f = await this.send(v, { symbol: inst.symbol, side: fill.side, qty, type: 'market' }, 'shadow');
      // Alpaca acknowledges first and fills a moment later
      for (let i = 0; i < 6 && f.avgPrice === undefined && f.status !== 'rejected' && f.status !== 'canceled'; i++) {
        await new Promise((r) => setTimeout(r, 500));
        f = await v.order(f.id).catch(() => f);
      }
      rec.venueOrderId = f.id;
      rec.venuePrice = f.avgPrice;
      if (f.avgPrice !== undefined) {
        const sgn = fill.side === 'buy' ? 1 : -1;
        rec.rawDiffBps = (sgn * (f.avgPrice - fill.price) / fill.price) * 1e4;
        if (rec.venueMid && rec.simMid) {
          rec.simSlipBps = (sgn * (fill.price - rec.simMid) / rec.simMid) * 1e4;
          rec.venueSlipBps = (sgn * (f.avgPrice - rec.venueMid) / rec.venueMid) * 1e4;
          rec.diffBps = rec.venueSlipBps - rec.simSlipBps;
        } else rec.error = 'no venue quote: execution gap not separable from basis (raw gap logged, excluded from calibration)';
      } else rec.error = `not filled (${f.status})`;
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

  /** every mirrored fill (the shadow log keeps the latest 1000) */
  shadowRows(): ShadowRecord[] {
    return this.store.get();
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
