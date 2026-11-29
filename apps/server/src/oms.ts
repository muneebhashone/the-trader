/**
 * Order management for everything routed to a real broker (paper or live):
 *  - pre-route limits: symbol allow-list, max order / position / daily notional, price collar, fresh quote
 *  - kill switch: cancel every open broker order and refuse new ones until re-armed
 *  - append-only audit log of every request, response and broker event (SQLite triggers forbid edits)
 *  - broker streams (Alpaca trade_updates, OANDA transactions) as the source of truth for fills
 *  - reconciliation: broker positions vs (baseline + our fills), and our open orders vs the broker's
 *  - alerts on fills, rejects, breaks, limit hits, disconnects and kills
 */
import { type Instrument, resolveInstrument } from '@trader/shared';
import type { Alerts } from './alerts.ts';
import type { Bus } from './bus.ts';
import { openDb } from './db.ts';
import * as repo from './repo.ts';
import type { RouteGate, Router, Venue, VenueEvent, VenueFill, VenueOrder } from './routing.ts';

export interface RouteLimits {
  /** empty = every symbol the venue trades */
  allow: string[];
  maxOrderUsd: number;
  maxPositionUsd: number;
  maxDailyUsd: number;
  /** a limit price further than this from the live mid is refused */
  collarBps: number;
  /** refuse when the latest quote is older than this (market closed, feed down) */
  maxQuoteAgeSec: number;
}

export const DEFAULT_LIMITS: RouteLimits = { allow: [], maxOrderUsd: 5000, maxPositionUsd: 20000, maxDailyUsd: 50000, collarBps: 200, maxQuoteAgeSec: 60 };

export interface AuditRow {
  id: number;
  time: number;
  venue: string | null;
  env: string | null;
  action: string;
  symbol: string | null;
  client_id: string | null;
  venue_order_id: string | null;
  ok: number;
  request: string | null;
  response: string | null;
  error: string | null;
}

export interface Break {
  venue: string;
  symbol: string;
  broker: number;
  expected: number;
  diff: number;
  reason?: string;
}

export interface ReconcileReport {
  time: number;
  venues: { venue: string; env: string; ok: boolean; error?: string; positions: number; openOrders: number }[];
  breaks: Break[];
  /** small shortfalls explained by fees taken in the coin itself (Alpaca crypto), not breaks */
  dust: Break[];
  /** broker orders we did not send (manual activity at the broker) */
  foreignOrders: { venue: string; id: string; symbol: string }[];
  ok: boolean;
}

type Quote = { bid: number; ask: number; time: number };

export class Oms implements RouteGate {
  private stops: (() => void)[] = [];
  private seen = new Set<string>();
  private posCache = new Map<string, { at: number; rows: { symbol: string; qty: number }[] }>();
  streamState: Record<string, { up: boolean; since: number; error?: string }> = {};
  now = () => Date.now() / 1000;

  constructor(
    private router: Router,
    private deps: { quote: (symbol: string) => Quote | undefined; alerts: Alerts; bus?: Bus },
  ) {
    router.gate = this;
  }

  // ------------------------------------------------------------ limits and kill switch
  limits(): RouteLimits {
    return { ...DEFAULT_LIMITS, ...repo.kvGet<Partial<RouteLimits>>('route:limits', {}) };
  }
  setLimits(p: Partial<RouteLimits>): RouteLimits {
    const next = { ...this.limits(), ...p };
    for (const k of ['maxOrderUsd', 'maxPositionUsd', 'maxDailyUsd', 'collarBps', 'maxQuoteAgeSec'] as const) {
      if (!(Number(next[k]) >= 0)) throw new Error(`${k} must be a non-negative number`);
      next[k] = Number(next[k]);
    }
    next.allow = (next.allow ?? []).map((s) => resolveInstrument(s).symbol);
    repo.kvSet('route:limits', next);
    this.audit({ action: 'limits', ok: true, request: next });
    return next;
  }
  killed(): { at: number; reason: string } | null {
    return repo.kvGet<{ at: number; reason: string } | null>('route:killed', null);
  }

  /** Cancel every open order at every configured venue and refuse new orders. Positions are left alone. */
  async kill(reason = 'manual'): Promise<{ cancelled: Record<string, number | string> }> {
    repo.kvSet('route:killed', { at: this.now(), reason });
    const cancelled: Record<string, number | string> = {};
    for (const v of this.router.venues.filter((x) => x.configured())) {
      try {
        cancelled[v.id] = await v.cancelAll();
        this.audit({ venue: v, action: 'cancel_all', ok: true, response: { cancelled: cancelled[v.id] } });
      } catch (e) {
        cancelled[v.id] = (e as Error).message;
        this.audit({ venue: v, action: 'cancel_all', ok: false, error: (e as Error).message });
      }
    }
    this.audit({ action: 'kill', ok: true, request: { reason }, response: cancelled });
    void this.deps.alerts.send('critical', 'Kill switch engaged', `Routing stopped (${reason}). Open broker orders cancelled: ${JSON.stringify(cancelled)}. Positions were left as they are.`);
    this.deps.bus?.broadcast({ t: 'route_killed', reason });
    return { cancelled };
  }
  rearm() {
    repo.kvSet('route:killed', null);
    this.audit({ action: 'rearm', ok: true });
    void this.deps.alerts.send('warn', 'Routing re-armed', 'The kill switch was released; orders can reach the broker again.');
  }

  /** USD notional of qty at price, converting the quote currency through live quotes. */
  usdNotional(inst: Instrument, qty: number, price: number): number | null {
    const q = inst.quote;
    if (q === 'USD' || q === 'USDT' || q === 'USDC') return qty * price;
    if (inst.base === 'USD') return qty;
    const direct = this.deps.quote(`${q}USD`);
    if (direct) return qty * price * ((direct.bid + direct.ask) / 2);
    const inv = this.deps.quote(`USD${q}`);
    if (inv) return (qty * price) / ((inv.bid + inv.ask) / 2);
    return null;
  }

  routedTodayUsd(): number {
    const d = new Date(this.now() * 1000);
    const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) / 1000;
    const rows = openDb().prepare("SELECT request FROM route_audit WHERE action = 'submit' AND ok = 1 AND time >= ?").all(midnight) as { request: string }[];
    let usd = 0;
    for (const r of rows) {
      try {
        usd += Number(JSON.parse(r.request).usd) || 0;
      } catch {
        /* skip */
      }
    }
    return usd;
  }

  private async venuePositions(v: Venue) {
    const c = this.posCache.get(v.id);
    if (c && this.now() - c.at < 10) return c.rows;
    const rows = await v.positions();
    this.posCache.set(v.id, { at: this.now(), rows });
    return rows;
  }

  /** RouteGate: refuse anything outside the limits. */
  async before(o: VenueOrder, v: Venue, source: 'direct' | 'shadow') {
    const refuse = (why: string): never => {
      this.audit({ venue: v, action: 'refused', ok: false, symbol: o.symbol, clientId: o.clientId, request: { ...o, source }, error: why });
      void this.deps.alerts.send('warn', 'Order refused by risk limits', `${o.side} ${o.qty} ${o.symbol} at ${v.id}: ${why}`);
      throw new Error(`refused: ${why}`);
    };
    const k = this.killed();
    if (k) refuse(`kill switch is engaged (${k.reason}); re-arm with \`trader route rearm\``);
    const L = this.limits();
    const inst = resolveInstrument(o.symbol);
    if (L.allow.length && !L.allow.includes(inst.symbol)) refuse(`${inst.symbol} is not on the allow-list`);
    const q = this.deps.quote(inst.symbol);
    if (!q) refuse(`no live quote for ${inst.symbol} — subscribe to it first`);
    const age = this.now() - q!.time;
    if (age > L.maxQuoteAgeSec) refuse(`the last quote is ${Math.round(age)} s old (max ${L.maxQuoteAgeSec} s): market closed or feed down`);
    const mid = (q!.bid + q!.ask) / 2;
    if (o.type !== 'market') {
      const px = o.type === 'limit' ? o.limitPrice! : o.stopPrice!;
      const off = (Math.abs(px - mid) / mid) * 1e4;
      // only a limit on the wrong side of the market (a marketable limit far through it) is dangerous
      const through = o.type === 'limit' && (o.side === 'buy' ? px > mid : px < mid);
      if (through && off > L.collarBps) refuse(`limit ${px} is ${off.toFixed(0)} bp through the market (collar ${L.collarBps} bp)`);
    }
    const px = o.type === 'limit' ? o.limitPrice! : mid;
    const usd = this.usdNotional(inst, o.qty, px);
    if (usd === null) refuse(`cannot value ${inst.quote} in USD (no ${inst.quote}USD quote)`);
    if (usd! > L.maxOrderUsd) refuse(`order notional $${usd!.toFixed(0)} > max $${L.maxOrderUsd}`);
    const today = this.routedTodayUsd();
    if (today + usd! > L.maxDailyUsd) refuse(`would route $${(today + usd!).toFixed(0)} today > daily max $${L.maxDailyUsd}`);
    let held = 0;
    try {
      held = (await this.venuePositions(v)).find((p) => p.symbol === inst.symbol)?.qty ?? 0;
    } catch (e) {
      refuse(`could not read ${v.id} positions to check the position limit: ${(e as Error).message}`);
    }
    const after = held + (o.side === 'buy' ? o.qty : -o.qty);
    const afterUsd = this.usdNotional(inst, Math.abs(after), mid) ?? 0;
    if (Math.abs(after) > Math.abs(held) && afterUsd > L.maxPositionUsd) refuse(`position would be $${afterUsd.toFixed(0)} > max $${L.maxPositionUsd}`);
    (o as VenueOrder & { usd?: number }).usd = usd!;
    // Record an executable top-of-book proxy for the simulator immediately before live market orders.
    // Missing quotes exclude an execution from calibration; they never block an otherwise valid order.
    if (source === 'direct' && v.env === 'live' && o.type === 'market' && o.clientId) {
      try {
        const quote = await v.quote(inst.symbol);
        if (quote.bid > 0 && quote.ask >= quote.bid) {
          const refs = repo.kvGet<Record<string, { bid: number; ask: number }>>('route:live-reference', {});
          refs[o.clientId] = quote;
          repo.kvSet('route:live-reference', refs);
        }
      } catch { /* no defensible comparison */ }
    }
  }

  /** RouteGate: audit every outcome. */
  after(o: VenueOrder, v: Venue, source: 'direct' | 'shadow', r: { fill?: VenueFill; error?: string; note?: string }) {
    this.posCache.delete(v.id);
    this.audit({ venue: v, action: 'submit', ok: !r.error, symbol: o.symbol, clientId: o.clientId, venueOrderId: r.fill?.id, request: { ...o, source }, response: r.fill ? { ...r.fill, raw: undefined, ...(r.note ? { note: r.note } : {}) } : undefined, error: r.error });
    if (r.error) void this.deps.alerts.send('warn', `${v.id} rejected an order`, `${o.side} ${o.qty} ${o.symbol}: ${r.error}`);
  }

  // ------------------------------------------------------------ audit
  audit(e: { venue?: Venue | { id: string; env: string }; action: string; ok: boolean; symbol?: string; clientId?: string; venueOrderId?: string; request?: unknown; response?: unknown; error?: string }) {
    openDb()
      .prepare('INSERT INTO route_audit(time, venue, env, action, symbol, client_id, venue_order_id, ok, request, response, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(this.now(), e.venue?.id ?? null, e.venue?.env ?? null, e.action, e.symbol ?? null, e.clientId ?? null, e.venueOrderId ?? null, e.ok ? 1 : 0, e.request === undefined ? null : JSON.stringify(e.request), e.response === undefined ? null : JSON.stringify(e.response), e.error ?? null);
  }
  auditLog(q: { limit?: number; action?: string; since?: number } = {}): AuditRow[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (q.action) (where.push('action = ?'), args.push(q.action));
    if (q.since) (where.push('time >= ?'), args.push(q.since));
    return openDb()
      .prepare(`SELECT * FROM route_audit ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`)
      .all(...args, Math.min(q.limit ?? 200, 5000)) as unknown as AuditRow[];
  }

  // ------------------------------------------------------------ streams
  startStreams() {
    for (const v of this.router.venues.filter((x) => x.configured())) this.stops.push(v.stream((e) => this.onEvent(e)));
  }
  stopStreams() {
    for (const s of this.stops) s();
    this.stops = [];
  }

  /** Our fills by venue and symbol, from broker events only (the broker is the source of truth). */
  ledger(): Record<string, Record<string, number>> {
    return repo.kvGet<Record<string, Record<string, number>>>('route:ledger', {});
  }

  onEvent(e: VenueEvent) {
    if (e.kind === 'connected' || e.kind === 'disconnected') {
      const was = this.streamState[e.venue]?.up;
      this.streamState[e.venue] = { up: e.kind === 'connected', since: e.time, error: e.kind === 'disconnected' ? String(e.raw ?? '') : undefined };
      if (e.kind === 'disconnected' && was) void this.deps.alerts.send('warn', `${e.venue} order stream disconnected`, `Reconnecting automatically. ${e.raw ?? ''}`);
      return;
    }
    // de-duplicate (reconnects can replay)
    const raw = e.raw as any;
    const key = `${e.venue}:${raw?.execution_id ?? raw?.id ?? ''}:${e.orderId}:${e.kind}:${e.qty ?? ''}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    if (this.seen.size > 20000) this.seen = new Set([...this.seen].slice(-10000));
    this.audit({ venue: { id: e.venue, env: e.env }, action: `event:${e.kind}`, ok: e.kind !== 'rejected', symbol: e.symbol, clientId: e.clientId, venueOrderId: e.orderId, response: { ...e, raw: undefined } });
    const ours = !!e.clientId?.startsWith('trader-');
    if ((e.kind === 'fill' || e.kind === 'partial_fill') && ours && e.symbol && e.qty) {
      if (e.env === 'live' && e.price && e.side && e.clientId) {
        const ref = repo.kvGet<Record<string, { bid: number; ask: number }>>('route:live-reference', {})[e.clientId];
        const records = repo.kvGet<{ key: string; market: string; symbol: string; env: 'live'; diffBps: number; time: number }[]>('route:live-calibration', []);
        if (ref && !records.some(r => r.key === key)) {
          const mid = (ref.bid + ref.ask) / 2;
          const proxy = e.side === 'buy' ? ref.ask : ref.bid;
          records.push({ key, market: resolveInstrument(e.symbol).market, symbol: e.symbol, env: 'live', diffBps: (e.side === 'buy' ? 1 : -1) * (e.price - proxy) / mid * 1e4, time: e.time });
          repo.kvSet('route:live-calibration', records.slice(-10000));
        }
      }
      const led = this.ledger();
      const v = (led[e.venue] ??= {});
      const inst = resolveInstrument(e.symbol);
      const reportedFee = Number(raw?.fee ?? raw?.commission);
      const feeAsset = String(raw?.fee_asset ?? raw?.fee_currency ?? '').toUpperCase();
      const fee = Number.isFinite(reportedFee) && feeAsset === inst.base ? reportedFee :
        e.venue === 'alpaca' && inst.market === 'crypto' && e.side === 'buy' ? e.qty * 0.0025 : 0;
      v[e.symbol] = Number(((v[e.symbol] ?? 0) + (e.side === 'buy' ? e.qty : -e.qty) - fee).toFixed(10));
      repo.kvSet('route:ledger', led);
      // gross quantity traded: fees taken in the coin accumulate with every fill, not with the net position
      const gross = repo.kvGet<Record<string, Record<string, number>>>('route:gross', {});
      (gross[e.venue] ??= {})[e.symbol] = (gross[e.venue][e.symbol] ?? 0) + e.qty;
      repo.kvSet('route:gross', gross);
      void this.deps.alerts.send('info', `${e.venue} fill`, `${e.side} ${e.qty} ${e.symbol} at ${e.price}`);
    }
    if (e.kind === 'rejected') void this.deps.alerts.send('warn', `${e.venue} rejected an order`, JSON.stringify(raw?.reason ?? raw?.rejectReason ?? '').slice(0, 300));
    this.deps.bus?.broadcast({ t: 'route_event', e: { ...e, raw: undefined } });
  }

  // ------------------------------------------------------------ reconciliation
  /** Take the broker's current positions as the starting point (what was there before we routed anything). */
  async adoptBaseline() {
    const base: Record<string, Record<string, number>> = {};
    for (const v of this.router.venues.filter((x) => x.configured())) {
      base[v.id] = {};
      for (const p of await v.positions()) base[v.id][p.symbol] = p.qty;
    }
    repo.kvSet('route:baseline', base);
    repo.kvSet('route:ledger', {});
    repo.kvSet('route:gross', {});
    this.audit({ action: 'adopt_baseline', ok: true, response: base });
    return base;
  }

  async reconcile(tolerance = 1e-6): Promise<ReconcileReport> {
    const base = repo.kvGet<Record<string, Record<string, number>>>('route:baseline', {});
    const led = this.ledger();
    const gross = repo.kvGet<Record<string, Record<string, number>>>('route:gross', {});
    const rep: ReconcileReport = { time: this.now(), venues: [], breaks: [], dust: [], foreignOrders: [], ok: true };
    for (const v of this.router.venues.filter((x) => x.configured())) {
      try {
        const [pos, open] = await Promise.all([v.positions(), v.openOrders()]);
        rep.venues.push({ venue: v.id, env: v.env, ok: true, positions: pos.length, openOrders: open.length });
        const syms = new Set([...pos.map((p) => p.symbol), ...Object.keys(base[v.id] ?? {}), ...Object.keys(led[v.id] ?? {})]);
        for (const s of syms) {
          const broker = pos.find((p) => p.symbol === s)?.qty ?? 0;
          const expected = (base[v.id]?.[s] ?? 0) + (led[v.id]?.[s] ?? 0);
          const diff = broker - expected;
          if (Math.abs(diff) <= tolerance) continue;
          const quote = this.deps.quote(s);
          const price = quote ? (quote.bid + quote.ask) / 2 : 0;
          const value = price > 0 ? this.usdNotional(resolveInstrument(s), Math.abs(diff), price) : null;
          const grossValue = price > 0 ? this.usdNotional(resolveInstrument(s), gross[v.id]?.[s] ?? 0, price) : null;
          const threshold = Math.max(1, 0.005 * (grossValue ?? 0));
          if (value !== null && value < threshold) rep.dust.push({ venue: v.id, symbol: s, broker, expected, diff, reason: `Residual $${value.toFixed(4)} is below $${threshold.toFixed(4)} dust threshold` });
          else rep.breaks.push({ venue: v.id, symbol: s, broker, expected, diff });
        }
        for (const o of open) if (!o.clientId?.startsWith('trader-')) rep.foreignOrders.push({ venue: v.id, id: o.id, symbol: o.symbol });
      } catch (e) {
        rep.venues.push({ venue: v.id, env: v.env, ok: false, error: (e as Error).message, positions: 0, openOrders: 0 });
      }
    }
    rep.ok = !rep.breaks.length && rep.venues.every((v) => v.ok);
    this.audit({ action: 'reconcile', ok: rep.ok, response: rep });
    if (rep.breaks.length)
      void this.deps.alerts.send('critical', 'Position break at the broker', rep.breaks.map((b) => `${b.venue} ${b.symbol}: broker ${b.broker}, expected ${b.expected}`).join('\n'));
    return rep;
  }
}
