import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-oms-'));
process.env.TRADER_DB = path.join(dir, 'test.db');

const { Router, alpacaEvent, oandaEvent } = await import('../src/routing.ts');
const { Oms } = await import('../src/oms.ts');
const { Alerts } = await import('../src/alerts.ts');
const { MICRO_LIVE_LIMITS, calibrate } = await import('@trader/shared');
const { openDb } = await import('../src/db.ts');
const repo = await import('../src/repo.ts');

/** an in-memory broker */
function fakeVenue() {
  const v: any = {
    id: 'alpaca',
    env: 'paper',
    pos: [] as { symbol: string; qty: number; avgPrice: number; unrealized: number }[],
    open: [] as any[],
    sent: [] as any[],
    configured: () => true,
    supports: () => true,
    status: async () => ({ venue: 'alpaca', env: 'paper', configured: true, ok: true }),
    positions: async () => v.pos,
    submit: async (o: any) => (v.sent.push(o), { venue: 'alpaca', env: 'paper', id: `o${v.sent.length}`, status: 'accepted', symbol: o.symbol, side: o.side, qty: o.qty, filledQty: 0 }),
    order: async () => ({}),
    byClientId: async () => null,
    cancel: async () => {},
    openOrders: async () => v.open,
    cancelAll: async () => {
      const n = v.open.length;
      v.open = [];
      return n;
    },
    stream: () => () => {},
  };
  return v;
}

let now = 1_800_000_000;
function setup() {
  repo.kvSet('route:killed', null);
  repo.kvSet('route:limits', {});
  repo.kvSet('route:ledger', {});
  repo.kvSet('route:baseline', {});
  repo.kvSet('route:gross', {});
  const router = new Router({ get: () => [], set: () => {} });
  const v = fakeVenue();
  router.venues = [v];
  const quotes: Record<string, { bid: number; ask: number; time: number }> = { BTCUSDT: { bid: 59999, ask: 60001, time: now }, AAPL: { bid: 199.9, ask: 200.1, time: now } };
  const sentAlerts: string[] = [];
  const alerts = new Alerts((async (_u: any, init: any) => (sentAlerts.push(String(init.body)), new Response('ok'))) as any);
  const oms = new Oms(router, { quote: (s) => quotes[s], alerts });
  oms.now = () => now;
  return { router, v, oms, quotes, sentAlerts };
}

describe('OMS', () => {
  beforeEach(() => {
    now += 86400 * 2; // a fresh UTC day for the daily limit
  });

  it('installs the micro-live preset through OMS and enforces its order cap', async () => {
    const { router, oms } = setup();
    const limits = oms.setLimits({ ...MICRO_LIVE_LIMITS, allow: [...MICRO_LIVE_LIMITS.allow] });
    expect(limits).toEqual(MICRO_LIVE_LIMITS);
    await expect(router.submit({ symbol: 'AAPL', side: 'buy', qty: 1, type: 'market' })).rejects.toThrow(/order notional/);
    await expect(router.submit({ symbol: 'BTCUSDT', side: 'buy', qty: 0.0001, type: 'market' })).rejects.toThrow(/allow-list/);
  });

  it('records a live adapter execution against its pre-order executable quote', async () => {
    const { router, v, oms } = setup();
    repo.kvSet('route:live-reference', {});
    repo.kvSet('route:live-calibration', []);
    v.env = 'live';
    v.quote = async () => ({ bid: 199.9, ask: 200.1 });
    await router.submit({ symbol: 'AAPL', side: 'buy', qty: 1, type: 'market' });
    const event = { venue: 'alpaca' as const, env: 'live' as const, kind: 'fill' as const, orderId: 'o1', clientId: v.sent[0].clientId, symbol: 'AAPL', side: 'buy' as const, qty: 1, price: 200.2, time: now, raw: { execution_id: 'live-1' } };
    oms.onEvent(event);
    oms.onEvent(event);
    const samples = repo.kvGet<any[]>('route:live-calibration', []);
    expect(samples).toHaveLength(1);
    expect(samples[0].env).toBe('live');
    expect(samples[0].diffBps).toBeCloseTo(5);
    expect(calibrate(samples).markets[0].evidence).toBe('validated: live-execution');
  });

  it('routes an order inside the limits and audits it with a client id', async () => {
    const { router, v, oms } = setup();
    await router.submit({ symbol: 'AAPL', side: 'buy', qty: 5, type: 'market' });
    expect(v.sent).toHaveLength(1);
    expect(v.sent[0].clientId).toMatch(/^trader-/);
    const row = oms.auditLog({ action: 'submit', limit: 1 })[0];
    expect(row.ok).toBe(1);
    expect(JSON.parse(row.request!).usd).toBeCloseTo(1000, 0);
  });

  it('audits direct and shadow requests and responses at full precision', async () => {
    const { router, v, oms } = setup();
    oms.now = () => now + 0.123;
    v.submit = async (o: any) => ({ id: 'broker-order', status: 'filled', symbol: o.symbol, side: o.side, qty: o.qty, filledQty: o.qty, avgPrice: 200 });
    await router.submit({ symbol: 'AAPL', side: 'buy', qty: 1, type: 'market' });
    await router.shadow('paper', { symbol: 'AAPL', side: 'buy', qty: 1, price: 200, time: now });
    const rows = oms.auditLog({ action: 'submit', limit: 2 });
    expect(rows.map(r => JSON.parse(r.request!).source)).toEqual(['shadow', 'direct']);
    for (const row of rows) {
      expect(row.time).toBe(now + 0.123);
      expect(JSON.parse(row.response!).id).toBe('broker-order');
      expect(row.client_id).toMatch(/^trader-/);
    }
  });

  it('refuses orders outside each limit, with the reason', async () => {
    const { router, v, oms, quotes } = setup();
    oms.setLimits({ maxOrderUsd: 2000, maxPositionUsd: 5000, maxDailyUsd: 3000, allow: ['AAPL', 'BTCUSDT'], collarBps: 100 });
    await expect(router.submit({ symbol: 'TSLA', side: 'buy', qty: 1, type: 'market' })).rejects.toThrow(/allow-list/);
    await expect(router.submit({ symbol: 'AAPL', side: 'buy', qty: 20, type: 'market' })).rejects.toThrow(/order notional/);
    await expect(router.submit({ symbol: 'AAPL', side: 'buy', qty: 1, type: 'limit', limitPrice: 210 })).rejects.toThrow(/collar/);
    // a passive limit far from the market is fine
    await router.submit({ symbol: 'AAPL', side: 'buy', qty: 1, type: 'limit', limitPrice: 150 });
    await router.submit({ symbol: 'AAPL', side: 'buy', qty: 9, type: 'market' });
    await expect(router.submit({ symbol: 'AAPL', side: 'buy', qty: 9, type: 'market' })).rejects.toThrow(/daily max/);
    v.pos = [{ symbol: 'BTCUSDT', qty: 0.08, avgPrice: 60000, unrealized: 0 }];
    await expect(router.submit({ symbol: 'BTCUSDT', side: 'buy', qty: 0.01, type: 'market' })).rejects.toThrow(/daily max|position would be/);
    quotes.AAPL.time = now - 3600;
    await expect(router.submit({ symbol: 'AAPL', side: 'sell', qty: 1, type: 'market' })).rejects.toThrow(/old/);
    expect(oms.auditLog({ action: 'refused' }).length).toBeGreaterThanOrEqual(5);
    expect(v.sent).toHaveLength(2);
  });

  it('position limit counts what is already held at the broker', async () => {
    const { router, v, oms } = setup();
    oms.setLimits({ maxOrderUsd: 1e6, maxDailyUsd: 1e6, maxPositionUsd: 10000 });
    v.pos = [{ symbol: 'BTCUSDT', qty: 0.15, avgPrice: 60000, unrealized: 0 }];
    await expect(router.submit({ symbol: 'BTCUSDT', side: 'buy', qty: 0.05, type: 'market' })).rejects.toThrow(/position would be/);
    // reducing is always allowed
    await router.submit({ symbol: 'BTCUSDT', side: 'sell', qty: 0.05, type: 'market' });
  });

  it('kill switch cancels every open order, blocks new ones, and alerts', async () => {
    process.env.TRADER_ALERT_WEBHOOK = 'https://example.test/hook';
    try {
      const { router, v, oms, sentAlerts } = setup();
      v.open = [{ id: 'a' }, { id: 'b' }];
      const r = await oms.kill('test');
      expect(r.cancelled.alpaca).toBe(2);
      expect(v.open).toHaveLength(0);
      await expect(router.submit({ symbol: 'AAPL', side: 'buy', qty: 1, type: 'market' })).rejects.toThrow(/kill switch/);
      expect(sentAlerts.some((b) => b.includes('Kill switch'))).toBe(true);
      oms.rearm();
      await router.submit({ symbol: 'AAPL', side: 'buy', qty: 1, type: 'market' });
    } finally {
      delete process.env.TRADER_ALERT_WEBHOOK;
    }
  });

  it('the audit log is append-only', () => {
    setup().oms.audit({ action: 'test', ok: true });
    expect(() => openDb().prepare('UPDATE route_audit SET ok = 0').run()).toThrow(/append-only/);
    expect(() => openDb().prepare('DELETE FROM route_audit').run()).toThrow(/append-only/);
  });

  it('reconciles broker positions against baseline + our streamed fills, and flags breaks', async () => {
    const { v, oms } = setup();
    v.pos = [{ symbol: 'AAPL', qty: 3, avgPrice: 190, unrealized: 0 }]; // held before we started
    await oms.adoptBaseline();
    // our fill arrives on the stream (twice: a reconnect replays it)
    const ev = alpacaEvent({ event: 'fill', qty: '2', price: '200', execution_id: 'x1', order: { id: 'o1', client_order_id: 'trader-abc', symbol: 'AAPL', side: 'buy' } }, 'paper');
    oms.onEvent(ev);
    oms.onEvent(ev);
    expect(oms.ledger().alpaca.AAPL).toBe(2);
    v.pos = [{ symbol: 'AAPL', qty: 5, avgPrice: 194, unrealized: 0 }];
    expect((await oms.reconcile()).ok).toBe(true);
    // someone sold 1 share at the broker by hand
    v.pos = [{ symbol: 'AAPL', qty: 4, avgPrice: 194, unrealized: 0 }];
    v.open = [{ id: 'm1', clientId: 'manual-1', symbol: 'AAPL' }];
    const r = await oms.reconcile();
    expect(r.ok).toBe(false);
    expect(r.breaks[0]).toMatchObject({ symbol: 'AAPL', broker: 4, expected: 5, diff: -1 });
    expect(r.foreignOrders).toHaveLength(1);
  });

  it('fee taken in the coin is dust, not a break', async () => {
    const { v, oms } = setup();
    v.pos = [];
    await oms.adoptBaseline();
    oms.onEvent(alpacaEvent({ event: 'fill', qty: '0.001', price: '60000', execution_id: 'e9', order: { id: 'o9', client_order_id: 'trader-z', symbol: 'BTC/USD', side: 'buy' } }, 'paper'));
    v.pos = [{ symbol: 'BTCUSDT', qty: 0.0009975, avgPrice: 60000, unrealized: 0 }];
    const r = await oms.reconcile();
    expect(r.ok).toBe(true);
    expect(r.dust).toHaveLength(0);
    expect(oms.ledger().alpaca.BTCUSDT).toBe(0.0009975);
    v.pos = [{ symbol: 'BTCUSDT', qty: 0.0009925, avgPrice: 60000, unrealized: 0 }];
    expect((await oms.reconcile()).dust[0].reason).toContain('dust threshold');
    v.pos = [{ symbol: 'BTCUSDT', qty: 0.0009, avgPrice: 60000, unrealized: 0 }];
    expect((await oms.reconcile()).breaks).toHaveLength(1);
  });

  it('parses OANDA transaction-stream lines', () => {
    expect(oandaEvent({ type: 'HEARTBEAT' }, 'paper')).toBeNull();
    const f = oandaEvent({ type: 'ORDER_FILL', id: '9', orderID: '8', clientOrderID: 'trader-x', instrument: 'EUR_USD', units: '-1000', time: '1800000000.123', tradeOpened: { units: '-1000', price: '1.0850' } }, 'paper')!;
    expect(f).toMatchObject({ kind: 'fill', symbol: 'EURUSD', side: 'sell', qty: 1000, price: 1.085, clientId: 'trader-x' });
    expect(oandaEvent({ type: 'MARKET_ORDER_REJECT', instrument: 'EUR_USD' }, 'paper')!.kind).toBe('rejected');
  });
});

describe('idempotent submission', () => {
  it('a timeout after the broker accepted is recovered by client id, never resubmitted', async () => {
    now += 86400 * 2;
    const { router, v, oms } = setup();
    router.lookupDelay = 1;
    let accepted: any;
    v.submit = async (o: any) => {
      v.sent.push(o);
      accepted = { venue: 'alpaca', env: 'paper', id: 'late1', status: 'filled', symbol: o.symbol, side: o.side, qty: o.qty, filledQty: o.qty, avgPrice: 200 };
      throw new Error('The operation was aborted due to timeout');
    };
    v.byClientId = async (cid: string) => (accepted && v.sent[0].clientId === cid ? accepted : null);
    const f = await router.submit({ symbol: 'AAPL', side: 'buy', qty: 1, type: 'market' });
    expect(f.id).toBe('late1');
    expect(v.sent).toHaveLength(1);
    const row = oms.auditLog({ action: 'submit', limit: 1 })[0];
    expect(row.ok).toBe(1);
    expect(JSON.parse(row.response!).note).toMatch(/recovered by client id/);
  });
  it('a definite rejection (4xx) is not looked up; an order the broker never saw fails cleanly', async () => {
    now += 86400 * 2;
    const { router, v } = setup();
    router.lookupDelay = 1;
    let lookups = 0;
    v.byClientId = async () => (lookups++, null);
    v.submit = async () => {
      throw Object.assign(new Error('403 insufficient buying power'), { status: 403 });
    };
    await expect(router.submit({ symbol: 'AAPL', side: 'buy', qty: 1, type: 'market' })).rejects.toThrow(/403/);
    expect(lookups).toBe(0);
    v.submit = async () => {
      throw new Error('fetch failed');
    };
    await expect(router.submit({ symbol: 'AAPL', side: 'buy', qty: 1, type: 'market' })).rejects.toThrow(/fetch failed/);
    expect(lookups).toBe(1);
  });
});
