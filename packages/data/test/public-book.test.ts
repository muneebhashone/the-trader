import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchPublicBook, publicBookMarket } from '../src/public-book.ts';
import { bookImpactBps } from '@trader/shared';

const now = () => 1_800_000_000_000;
const bids = [['97', '3'], ['99', '0.5']];
const asks = [['104', '3'], ['101', '0.5']];
const mockDepth = (body: unknown) => {
  const fetch = vi.fn(async (_url: string) => Response.json(body));
  vi.stubGlobal('fetch', fetch);
  return fetch;
};
afterEach(() => vi.unstubAllGlobals());

describe('public book calibration', () => {
  it('walks both sides from the best price, reports half spread and leaves unaffordable rungs unpriced', async () => {
    const fetch = mockDepth({ bids, asks, lastUpdateId: 46 });
    const snap = await fetchPublicBook(publicBookMarket('btcusdt'), 'binance', now);
    expect(fetch.mock.calls[0][0]).toBe('https://api.binance.com/api/v3/depth?symbol=BTCUSDT&limit=100');
    expect(snap).toMatchObject({ halfSpreadBps: 100, asOf: now() / 1000, id: '46', buyDepthUsd: 350, sellDepthUsd: 350 });
    expect(snap.ladder.find(r => r.notionalUsd === 100)).toEqual({ notionalUsd: 100, buyImpactBps: 150, sellImpactBps: 100 });
    expect(snap.ladder.find(r => r.notionalUsd === 500)).toEqual({ notionalUsd: 500, buyImpactBps: null, sellImpactBps: null });
    expect(bookImpactBps(snap, 'buy', 75)).toBe(75);
    expect(bookImpactBps(snap, 'sell', 1000)).toBeNull();
  });

  it('uses the separate Binance USDT perpetual endpoint and exchange time', async () => {
    const fetch = mockDepth({ bids, asks, T: now() - 1250 });
    const snap = await fetchPublicBook(publicBookMarket('BTCUSDT', true), 'binance', now);
    expect(fetch.mock.calls[0][0]).toBe('https://fapi.binance.com/fapi/v1/depth?symbol=BTCUSDT&limit=100');
    expect(snap.asOf).toBe((now() - 1250) / 1000);
  });

  it('uses Bybit spot and linear categories and rejects provider errors', async () => {
    const fetch = mockDepth({ retCode: 0, result: { b: bids, a: asks, ts: now(), u: 56 } });
    await expect(fetchPublicBook(publicBookMarket('BTCUSDT'), 'bybit', now)).resolves.toMatchObject({ venue: 'bybit', id: '56' });
    expect(fetch.mock.calls[0][0]).toContain('category=spot');
    await fetchPublicBook(publicBookMarket('BTCUSDT', true), 'bybit', now);
    expect(fetch.mock.calls[1][0]).toContain('category=linear');
    mockDepth({ retCode: 10001, retMsg: 'Unknown symbol' });
    await expect(fetchPublicBook(publicBookMarket('BTCUSDT'), 'bybit', now)).rejects.toThrow('Unknown symbol');
  });

  it('sizes Deribit by underlying notional while measuring option premium bps', async () => {
    const fetch = mockDepth({ result: {
      bids: [[0.0099, 0.001], [0.0098, 0.002]], asks: [[0.0101, 0.001], [0.0103, 0.002]],
      underlying_price: 50_000, change_id: 7, timestamp: now(),
    } });
    const snap = await fetchPublicBook(publicBookMarket('BTC-25DEC26-70000-C'), 'deribit', now);
    expect(fetch.mock.calls[0][0]).toContain('instrument_name=BTC-25DEC26-70000-C');
    expect(snap.halfSpreadBps).toBeCloseTo(100);
    expect(snap.buyDepthUsd).toBeCloseTo(150);
    expect(snap.ladder.find(r => r.notionalUsd === 100)?.buyImpactBps).toBeCloseTo(100);
    expect(snap.ladder.find(r => r.notionalUsd === 500)?.buyImpactBps).toBeNull();
    mockDepth({ result: { bids: [[0.01, 1]], asks: [[0.009, 1]], underlying_price: 50_000 } });
    await expect(fetchPublicBook(publicBookMarket('BTC-25DEC26-70000-C'), 'deribit', now)).rejects.toThrow(/crossed/);
  });
});
