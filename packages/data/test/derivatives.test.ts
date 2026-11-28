import { afterEach, describe, expect, it } from 'vitest';
import { americanPrice, black76, buildSmile, parseOcc, yearsTo } from '@trader/shared';
import { _resetYahooSession, deribitSettlement, estimatedNextDividend, deribitFutureExpiry, deribitFutures, deribitOptions, isDeribitRoot, yahooFuturesCurve, yahooOptionChain } from '../src/derivatives.ts';

/** Route table → fake fetch. No network. */
function fake(routes: Record<string, (url: string) => { status?: number; body: unknown; headers?: Record<string, string> }>) {
  const calls: string[] = [];
  const f = async (url: string) => {
    calls.push(url);
    const key = Object.keys(routes).find((k) => url.includes(k));
    if (!key) return new Response('not found', { status: 404 });
    const r = routes[key](url);
    return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body), { status: r.status ?? 200, headers: r.headers });
  };
  return { f: f as unknown as typeof fetch, calls };
}

const T0 = Date.UTC(2026, 10, 28, 12) / 1000; // 2026-11-28 12:00 UTC
const F = 60414.39;

/** A Deribit row whose mark is exactly Black-76 at the mark IV (as Deribit computes it). */
function row(name: string, strike: number, type: 'call' | 'put', expiryIso: string, iv: number) {
  const T = (Date.parse(expiryIso) / 1000 - T0) / (365 * 86400);
  const usd = black76(F, strike, T, 0, iv, type);
  return {
    instrument_name: name, bid_price: (usd * 0.98) / F, ask_price: (usd * 1.02) / F, mark_price: usd / F, mark_iv: iv * 100,
    underlying_price: F, estimated_delivery_price: 59516.36, open_interest: 104.1, volume: 3, creation_timestamp: T0 * 1000, quote_currency: 'BTC',
  };
}

describe('Deribit', () => {
  it('converts coin premiums to USD at the forward and re-solves bid/ask IVs', async () => {
    const rows = [
      row('BTC-26MAR27-40000-C', 40000, 'call', '2027-03-26T08:00:00Z', 0.6266),
      row('BTC-26MAR27-60000-C', 60000, 'call', '2027-03-26T08:00:00Z', 0.5),
      row('BTC-26MAR27-60000-P', 60000, 'put', '2027-03-26T08:00:00Z', 0.5),
      row('BTC-26MAR27-50000-P', 50000, 'put', '2027-03-26T08:00:00Z', 0.58),
      { ...row('BTC-26MAR27-90000-C', 90000, 'call', '2027-03-26T08:00:00Z', 0.55), bid_price: 0, ask_price: null },
      { instrument_name: 'BTC-garbage', mark_price: 1 },
    ];
    const { f, calls } = fake({ 'kind=option': () => ({ body: { result: rows } }) });
    const q = await deribitOptions('btc', f);
    expect(calls[0]).toContain('currency=BTC&kind=option');
    expect(q).toHaveLength(5);
    const atm = q.find((x) => x.contract.symbol === 'BTC-26MAR27-60000-C')!;
    expect(atm.mark).toBeCloseTo(black76(F, 60000, (Date.parse('2027-03-26T08:00:00Z') / 1000 - T0) / (365 * 86400), 0, 0.5, 'call'), 6);
    expect(atm.markIv).toBeCloseTo(0.5, 10);
    expect(atm.bidIv!).toBeLessThan(0.5);
    expect(atm.askIv!).toBeGreaterThan(0.5);
    expect(atm.indexPrice).toBe(59516.36);
    const dead = q.find((x) => x.contract.strike === 90000)!;
    expect(dead.bid).toBeNull();
    expect(dead.ask).toBeNull();
    const smile = buildSmile(q, q[0].contract.expiry, T0)!;
    expect(smile.forward).toBe(F);
    expect(smile.atmIv!).toBeGreaterThan(0.49);
  });

  it('builds the futures curve with basis and annualised carry; the perp has none', async () => {
    const { f } = fake({
      'kind=future': () => ({
        body: {
          result: [
            { instrument_name: 'BTC-PERPETUAL', mark_price: 59503.14, estimated_delivery_price: 59516.36, bid_price: 59503, ask_price: 59503.5, open_interest: 1, volume_usd: 9 },
            { instrument_name: 'BTC-26MAR27', mark_price: 60414.39, estimated_delivery_price: 59516.36, bid_price: 60410, ask_price: 60415, open_interest: 1, volume_usd: 9 },
            { instrument_name: 'BTC-24SEP27', mark_price: 62151.93, estimated_delivery_price: 59516.36, open_interest: 1, volume: 1 },
            { instrument_name: 'BTC_USDC-PERPETUAL', mark_price: 1, estimated_delivery_price: 1 },
          ],
        },
      }),
    });
    const c = await deribitFutures('BTC', f, T0);
    expect(c.map((x) => x.symbol)).toEqual(['BTC-PERPETUAL', 'BTC-26MAR27', 'BTC-24SEP27']);
    expect(c[0].annualized).toBeNull();
    expect(c[1].basis).toBeCloseTo(60414.39 / 59516.36 - 1, 10);
    expect(c[1].annualized!).toBeGreaterThan(0.04);
    expect(c[1].annualized!).toBeLessThan(0.06);
    expect(c[2].days!).toBeGreaterThan(c[1].days!);
  });

  it('parses future expiries and roots', () => {
    expect(new Date(deribitFutureExpiry('BTC-29JAN27')! * 1000).toISOString()).toBe('2027-01-29T08:00:00.000Z');
    expect(deribitFutureExpiry('BTC-PERPETUAL')).toBeNull();
    expect(isDeribitRoot('BTCUSDT')).toBe(true);
    expect(isDeribitRoot('SPY')).toBe(false);
  });
});

describe('Yahoo equity chain', () => {
  afterEach(() => _resetYahooSession());
  const exp = 1797627600; // 2026-12-18 21:00 UTC
  const chain = (date?: number) => ({
    optionChain: {
      result: [
        {
          expirationDates: [exp, exp + 28 * 86400],
          quote: { regularMarketPrice: 600 },
          options: [
            {
              expirationDate: date ?? exp,
              calls: [{ contractSymbol: `SPY${date ? '270115' : '261218'}C00600000`, strike: 600, bid: 14.9, ask: 15.1, lastPrice: 15, volume: 10, openInterest: 100, expiration: date ?? exp }],
              puts: [{ contractSymbol: `SPY${date ? '270115' : '261218'}P00550000`, strike: 550, bid: 0, ask: 0, lastPrice: 3.2, volume: 0, openInterest: 5, expiration: date ?? exp }],
            },
          ],
        },
      ],
      error: null,
    },
  });

  it('gets a crumb, retries once on 401, loads several expiries and solves IVs itself', async () => {
    let first = true;
    const { f, calls } = fake({
      'fc.yahoo.com': () => ({ status: 404, body: '', headers: { 'set-cookie': 'A3=abc; Path=/' } }),
      getcrumb: () => ({ body: 'crumb123' }),
      'finance/options/SPY': (u) => {
        if (first) {
          first = false;
          return { status: 401, body: { finance: { error: 'Invalid Crumb' } } };
        }
        const d = /date=(\d+)/.exec(u)?.[1];
        return { body: chain(d ? Number(d) : undefined) };
      },
    });
    const c = await yahooOptionChain('spy', { fetch: f, expiries: 2, rate: 0.04, now: Date.UTC(2026, 10, 28) / 1000 });
    expect(c.spot).toBe(600);
    expect(calls.filter((u) => u.includes('getcrumb'))).toHaveLength(2); // refreshed after the 401
    expect(c.quotes.map((q) => q.contract.symbol)).toEqual(['SPY261218P00550000', 'SPY261218C00600000', 'SPY270115P00550000', 'SPY270115C00600000']);
    const atm = c.quotes.find((q) => q.contract.symbol === 'SPY261218C00600000')!;
    expect(atm.mark).toBe(15);
    expect(atm.markIv!).toBeGreaterThan(0.2);
    expect(atm.markIv!).toBeLessThan(0.3); // $15 ATM on $600 with 20 days ≈ 25% vol
    const stale = c.quotes.find((q) => q.contract.symbol === 'SPY261218P00550000')!;
    expect(stale.bid).toBeNull();
    expect(stale.mark).toBe(3.2); // falls back to last trade when there is no market
  });
});

describe('Yahoo futures curve', () => {
  afterEach(() => _resetYahooSession());
  it('requests the next contract months and measures roll yield against the front', async () => {
    const now = Date.UTC(2026, 10, 28) / 1000;
    const { f, calls } = fake({
      'fc.yahoo.com': () => ({ status: 404, body: '', headers: { 'set-cookie': 'A3=x' } }),
      getcrumb: () => ({ body: 'c' }),
      'v7/finance/quote': () => ({
        body: {
          quoteResponse: {
            result: [
              { symbol: 'CLG27.NYM', regularMarketPrice: 81.96, expireDate: 1800403200, openInterest: 141391 },
              { symbol: 'CLF27.NYM', regularMarketPrice: 83.08, expireDate: 1797811200, openInterest: 267791 },
              { symbol: 'CLZ26.NYM', regularMarketPrice: 84, expireDate: now - 86400 }, // expired
              { symbol: 'CLH27.NYM' }, // no price
            ],
          },
        },
      }),
    });
    const c = await yahooFuturesCurve('cl', { fetch: f, months: 4, now });
    expect(decodeURIComponent(calls.find((u) => u.includes('v7/finance/quote'))!)).toContain('CLX26.NYM,CLZ26.NYM,CLF27.NYM,CLG27.NYM');
    expect(c.map((x) => x.symbol)).toEqual(['CLF27.NYM', 'CLG27.NYM']);
    expect(c[0].basis).toBe(0);
    expect(c[1].basis).toBeCloseTo(81.96 / 83.08 - 1, 10);
    expect(c[1].annualized!).toBeLessThan(-0.1); // steep backwardation: ~ -15%/yr
    await expect(yahooFuturesCurve('XYZ', { fetch: f })).rejects.toThrow(/no free futures curve/);
  });

  it('flags a stale back-month print that sits off the curve', async () => {
    const now = Date.UTC(2026, 10, 28) / 1000;
    const px = [83.08, 81.96, 80.81, 89.5, 78.42, 77.36];
    const { f } = fake({
      'fc.yahoo.com': () => ({ status: 404, body: '', headers: { 'set-cookie': 'A3=x' } }),
      getcrumb: () => ({ body: 'c' }),
      'v7/finance/quote': () => ({ body: { quoteResponse: { result: px.map((p, i) => ({ symbol: `CL${i}`, regularMarketPrice: p, expireDate: 1797811200 + i * 30 * 86400 })) } } }),
    });
    const c = await yahooFuturesCurve('CL', { fetch: f, now });
    expect(c.filter((x) => x.suspect).map((x) => x.mark)).toEqual([89.5]);
  });
});


describe('settlement and projected dividends', () => {
  it('uses the published delivery for the expiry and caches it', async () => {
    const expiry = Date.UTC(2026, 0, 30, 8) / 1000;
    const { f, calls } = fake({ get_delivery_prices: () => ({ body: { result: { data: [{ date: new Date(expiry * 1000).toISOString().slice(0, 10), delivery_price: 42000 }] } } }) });
    expect(await deribitSettlement('BTC', expiry, f)).toBe(42000);
    expect(await deribitSettlement('BTC', expiry, f)).toBe(42000);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('index_name=btc_usd');
  });
  it('uses a complete index history and refuses incomplete history', async () => {
    const expiry = Date.UTC(2026, 1, 27, 8) / 1000;
    const { f } = fake({ get_delivery_prices: () => ({ body: { result: { data: [] } } }), get_index_chart_data: () => ({ body: { result: Array.from({ length: 30 }, (_, i) => [(expiry - 1800 + i * 60) * 1000, 100 + i]) } }) });
    expect(await deribitSettlement('SOL', expiry, f)).toBe(114.5);
    const empty = fake({ get_delivery_prices: () => ({ body: { result: { data: [] } } }), get_index_chart_data: () => ({ body: { result: [] } }) });
    expect(await deribitSettlement('XRP', expiry, empty.f)).toBeUndefined();
  });
  it('projects and caches a regular quarterly dividend', async () => {
    const dates = ['2025-03-01', '2025-05-31', '2025-08-30', '2025-11-29'].map((x) => Date.parse(x + 'T14:30:00Z') / 1000);
    const { f, calls } = fake({ 'finance/chart/TEST': () => ({ body: { chart: { result: [{ events: { dividends: Object.fromEntries(dates.map((date) => [date, { date, amount: 1.25 }])) } }] } } }) });
    const now = Date.parse('2025-12-01T00:00:00Z') / 1000;
    expect(await estimatedNextDividend('TEST', f, now)).toEqual({ time: dates[3] + 91 * 86400, amount: 1.25, gapDays: 91, estimated: true });
    await estimatedNextDividend('TEST', f, now);
    expect(calls).toHaveLength(1);
  });
  it('recovers American volatility from an early-exercise put premium', async () => {
    const now = Date.UTC(2026, 10, 28) / 1000;
    const c = parseOcc('SPY261218P00650000')!;
    const price = americanPrice(c, { S: 600, T: yearsTo(c.expiry, now), r: 0.04, b: 0.04, sigma: 0.4 }).price;
    const { f } = fake({ 'fc.yahoo.com': () => ({ body: '' }), getcrumb: () => ({ body: 'crumb' }), 'finance/options/SPY': () => ({ body: { optionChain: { result: [{ expirationDates: [c.expiry], quote: { regularMarketPrice: 600 }, options: [{ calls: [], puts: [{ contractSymbol: c.symbol, bid: price, ask: price }] }] }] } } }) });
    _resetYahooSession();
    const chain = await yahooOptionChain('SPY', { fetch: f, now, expiries: 1 });
    expect(chain.quotes[0].markIv).toBeCloseTo(0.4, 4);
    _resetYahooSession();
  });
});
