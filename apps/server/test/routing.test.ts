import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AlpacaVenue, OandaVenue, Router, fromAlpacaSymbol, type ShadowRecord } from '../src/routing.ts';

/** Record every request and answer from a table — no network, no real orders. */
function mockFetch(routes: Record<string, (body: any) => unknown>) {
  const calls: { method: string; url: string; body: any; headers: Record<string, string> }[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body, headers: init.headers as Record<string, string> });
    const key = Object.keys(routes).filter((k) => `${method} ${url}`.includes(k)).sort((a, b) => b.length - a.length)[0];
    if (!key) return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
    return new Response(JSON.stringify(routes[key](body)), { status: 200 });
  });
  return calls;
}

const ENV = ['ALPACA_KEY_ID', 'ALPACA_SECRET', 'ALPACA_ENV', 'OANDA_TOKEN', 'OANDA_ENV', 'OANDA_ACCOUNT_ID', 'TRADER_ROUTE_LIVE'];
let saved: Record<string, string | undefined>;
beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
});
afterEach(() => {
  for (const k of ENV) (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]));
  vi.unstubAllGlobals();
});

describe('broker routing', () => {
  it('maps every Alpaca spelling of a coin to ours', () => {
    expect(fromAlpacaSymbol('BTC/USD')).toBe('BTCUSDT');
    expect(fromAlpacaSymbol('BTCUSD', 'crypto')).toBe('BTCUSDT');
    expect(fromAlpacaSymbol('AAPL', 'us_equity')).toBe('AAPL');
  });

  it('is unconfigured without keys and paper by default', async () => {
    const a = new AlpacaVenue();
    expect(a.configured()).toBe(false);
    expect(a.env).toBe('paper');
    const s = await a.status();
    expect(s.ok).toBe(false);
    expect(s.error).toMatch(/not set/);
  });

  it('never goes live without TRADER_ROUTE_LIVE=1, even if the venue env says live', () => {
    process.env.ALPACA_ENV = 'live';
    process.env.OANDA_ENV = 'live';
    expect(new AlpacaVenue().env).toBe('paper');
    expect(new OandaVenue().env).toBe('paper');
    process.env.TRADER_ROUTE_LIVE = '1';
    expect(new AlpacaVenue().env).toBe('live');
  });

  it('a live OANDA token is not routed to the practice server', () => {
    process.env.OANDA_TOKEN = 'x';
    process.env.OANDA_ENV = 'live';
    expect(new OandaVenue().configured()).toBe(false);
  });

  it('Alpaca: paper endpoint, auth headers, crypto symbol mapping', async () => {
    process.env.ALPACA_KEY_ID = 'k';
    process.env.ALPACA_SECRET = 's';
    const calls = mockFetch({ 'POST https://paper-api.alpaca.markets/v2/orders': (b) => ({ id: 'o1', status: 'accepted', side: b.side, qty: b.qty, filled_qty: '0', symbol: b.symbol }) });
    const v = new AlpacaVenue();
    await v.submit({ symbol: 'BTCUSDT', side: 'buy', qty: 0.01, type: 'market' });
    await v.submit({ symbol: 'AAPL', side: 'sell', qty: 3, type: 'limit', limitPrice: 190.5 });
    expect(calls[0].url).toBe('https://paper-api.alpaca.markets/v2/orders');
    expect(calls[0].headers['APCA-API-KEY-ID']).toBe('k');
    expect(calls[0].body).toMatchObject({ symbol: 'BTC/USD', qty: '0.01', side: 'buy', type: 'market', time_in_force: 'gtc' });
    expect(calls[1].body).toMatchObject({ symbol: 'AAPL', type: 'limit', limit_price: '190.5', time_in_force: 'day' });
    expect(new OandaVenue().supports((await import('@trader/shared')).resolveInstrument('XAUUSD'))).toBe(true);
    expect(new OandaVenue().supports((await import('@trader/shared')).resolveInstrument('USOIL'))).toBe(false);
    await expect(v.submit({ symbol: 'ETHUSDT', side: 'buy', qty: 1, type: 'stop', stopPrice: 4000 })).rejects.toThrow(/no plain stop/);
    await expect(v.submit({ symbol: 'EURUSD', side: 'buy', qty: 1000, type: 'market' })).rejects.toThrow(/does not trade/);
  });

  it('OANDA: practice endpoint, signed units, instrument naming, fill price', async () => {
    process.env.OANDA_TOKEN = 't';
    const calls = mockFetch({
      'GET https://api-fxpractice.oanda.com/v3/accounts': () => ({ accounts: [{ id: '101-1' }] }),
      'POST https://api-fxpractice.oanda.com/v3/accounts/101-1/orders': (b) => ({ orderFillTransaction: { orderID: '55', units: b.order.units, price: '9.99', tradeOpened: { units: b.order.units, price: '1.08512' } } }),
    });
    const f = await new OandaVenue().submit({ symbol: 'EURUSD', side: 'sell', qty: 2500, type: 'market' });
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.headers.Authorization).toBe('Bearer t');
    expect(post.body.order).toMatchObject({ instrument: 'EUR_USD', units: '-2500', type: 'MARKET', timeInForce: 'FOK' });
    expect(f).toMatchObject({ venue: 'oanda', env: 'paper', status: 'filled', filledQty: 2500, avgPrice: 1.08512 });
    expect(post.body.order.clientExtensions.id).toMatch(/^trader-/);
    await expect(new OandaVenue().submit({ symbol: 'EURUSD', side: 'buy', qty: 1.6, type: 'market' })).rejects.toThrow(/whole units/);
    await expect(new OandaVenue().submit({ symbol: 'EURUSD', side: 'buy', qty: 100, type: 'limit', limitPrice: 1.05, tif: 'ioc' })).rejects.toThrow(/gtc or day/);
  });

  it('OANDA: a partial fill with the rest cancelled reports what executed', async () => {
    process.env.OANDA_TOKEN = 't';
    mockFetch({
      'GET https://api-fxpractice.oanda.com/v3/accounts': () => ({ accounts: [{ id: '101-1' }] }),
      'POST https://api-fxpractice.oanda.com/v3/accounts/101-1/orders': () => ({ orderFillTransaction: { orderID: '7', units: '400', tradeOpened: { units: '400', price: '1.2' } }, orderCancelTransaction: { reason: 'INSUFFICIENT_LIQUIDITY' } }),
    });
    const f = await new OandaVenue().submit({ symbol: 'GBPUSD', side: 'buy', qty: 1000, type: 'market', tif: 'ioc' });
    expect(f.filledQty).toBe(400);
    expect(f.status).toMatch(/partially_filled/);
  });

  it('shadow mirrors a fill and measures sim vs broker in bp', async () => {
    process.env.OANDA_TOKEN = 't';
    mockFetch({
      'GET https://api-fxpractice.oanda.com/v3/accounts': () => ({ accounts: [{ id: '101-1' }] }),
      'POST https://api-fxpractice.oanda.com/v3/accounts/101-1/orders': (b) => ({ orderFillTransaction: { orderID: '9', units: b.order.units, tradeOpened: { units: b.order.units, price: '1.1001' } } }),
      // the broker's own book is 1 pip higher than our feed (basis), and it fills at its ask
      'GET https://api-fxpractice.oanda.com/v3/accounts/101-1/pricing': () => ({ prices: [{ bids: [{ price: '1.10005' }], asks: [{ price: '1.10015' }] }] }),
      'GET https://api-fxpractice.oanda.com/v3/accounts/101-1/openPositions': () => ({ positions: [] }),
    });
    let log: ShadowRecord[] = [];
    const r = new Router({ get: () => log, set: (x) => (log = x) });
    r.ungatedPaperForTests = true;
    // sim: mid 1.09995, filled at its ask 1.1 → 0.45 bp of slippage
    const rec = await r.shadow('acc1', { symbol: 'EURUSD', side: 'buy', qty: 1000, price: 1.1, time: 1, simMid: 1.09995 });
    expect(rec.venue).toBe('oanda');
    expect(rec.rawDiffBps).toBeCloseTo(0.909, 2); // raw: 1 pip apart, but that is venue basis
    // broker: mid 1.1001, filled at 1.1001 → 0 bp; execution gap = 0 - 0.45 → the sim was conservative
    expect(rec.venueSlipBps).toBeCloseTo(0, 4);
    expect(rec.diffBps).toBeCloseTo(-0.4545, 3);
    const none = await r.shadow('acc1', { symbol: 'AAPL', side: 'buy', qty: 1, price: 190, time: 2 });
    expect(none.error).toMatch(/no configured broker/);
    const s = r.shadowLog('acc1');
    expect(s.fills).toBe(1);
    expect(s.errors).toBe(1);
    expect(s.verdict).toMatch(/agree within/);
  });

  it('fails closed: a Router with no OMS gate refuses to send', async () => {
    process.env.OANDA_TOKEN = 't';
    let hit = false;
    mockFetch({
      'GET https://api-fxpractice.oanda.com/v3/accounts': () => ({ accounts: [{ id: '101-1' }] }),
      'POST https://api-fxpractice.oanda.com/v3/accounts/101-1/orders': () => {
        hit = true;
        return {};
      },
    });
    const r = new Router({ get: () => [], set: () => {} });
    const rec = await r.shadow('acc1', { symbol: 'EURUSD', side: 'buy', qty: 1000, price: 1.1, time: 1, simMid: 1.1 });
    expect(rec.error).toMatch(/no OMS gate/);
    expect(hit).toBe(false);
  });
});
