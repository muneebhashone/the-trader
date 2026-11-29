import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { OptionQuote } from '@trader/shared';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-surface-'));
process.env.TRADER_ROOT = root;
process.env.TRADER_DB = path.join(root, 'test.db');

function fixture() {
  const now = Date.now() / 1000;
  const expiries = [now + 40 * 86400, now + 120 * 86400];
  const row = (expiry: number, type: 'call' | 'put', strike: number, iv: number): OptionQuote => ({
    contract: { symbol: `BTC-${strike}-${type}`, root: 'BTC', underlying: 'BTCUSDT', type, strike, expiry, multiplier: 1, style: 'crypto', settlement: 'cash', exercise: 'european' },
    bid: 1, ask: 1.2, mark: 1.1, markIv: iv, bidIv: null, askIv: null, underlyingPrice: 100, indexPrice: 100, openInterest: 3, volume: 1, source: 'deribit', time: now,
  });
  const quotes = expiries.flatMap((expiry, i) => [70, 80, 90, 95, 100, 105, 110, 120, 140].flatMap((k) => [
    row(expiry, 'call', k, 0.5 - i * 0.1 + 0.0005 * Math.abs(k - 100)),
    row(expiry, 'put', k, 0.5 - i * 0.1 + 0.004 * Math.abs(k - 100)),
  ]));
  return { root: 'BTC', spot: 100, rate: 0, dividendYield: 0, dividends: [], source: 'deribit' as const, quotes };
}

vi.mock('@trader/data', async (original) => ({ ...(await original<typeof import('@trader/data')>()), optionChain: async () => fixture() }));
const { createServer } = await import('../src/index.ts');

describe('option chain and surface', () => {
  it('returns the same per-expiry skew and expected move, and pages the chain', async () => {
    const server = await createServer({ port: 0, noStreams: true });
    const closes = [100];
    for (let i = 0; i < 60; i++) closes.push(closes[i] * 1.01);
    const t0 = Math.floor(Date.now() / 1000) - closes.length * 86400;
    const candles = closes.map((close, i) => ({ time: t0 + i * 86400, open: close, high: close * 1.02, low: close / 1.02, close, volume: 1 }));
    const bars = vi.spyOn(server.hub, 'getCandles').mockResolvedValueOnce({ candles, source: 'binance', venue: 'binance', transport: 'rest' }).mockResolvedValue({ candles, source: 'bybit', venue: 'bybit', transport: 'rest' });
    try {
      const surface = await server.app.inject({ method: 'GET', url: '/api/options/surface?root=BTC' });
      const chain = await server.app.inject({ method: 'GET', url: '/api/options/chain?root=BTC' });
      expect(surface.statusCode).toBe(200);
      expect(chain.statusCode).toBe(200);
      const s = surface.json();
      const c = chain.json();
      expect(c.spot).toBe(100);
      expect(s.term).toHaveLength(2);
      expect(s.rows).toHaveLength(2);
      for (let i = 0; i < s.term.length; i++) {
        for (const k of ['expiry', 'atmIv', 'rr25', 'bf25', 'expectedMove'] as const) {
          expect(s.term[i][k]).toBeCloseTo(c.term[i][k], 6);
          expect(s.rows[i][k]).toBeCloseTo(s.term[i][k], 8);
        }
        expect(s.term[i].rr25).not.toBeNull();
        expect(s.term[i].expectedMove).toBeGreaterThan(0);
        expect(s.term[i].expectedMove).toBeCloseTo(s.term[i].atmIv * Math.sqrt(s.term[i].days / 365), 8);
        expect(s.term[i].excluded).toBe(0);
        expect(s.rows[i].excluded).toBe(0);
      }
      const rv = Math.abs(Math.log(1.01)) * Math.sqrt(365);
      expect(bars).toHaveBeenCalledWith('BTCUSDT', '1d', { limit: 90 });
      expect(bars).toHaveBeenCalledTimes(1);
      expect(c.realized).toMatchObject({ source: 'binance', venue: 'binance', transport: 'rest' });
      expect(s.realized).toMatchObject({ source: 'binance', venue: 'binance', transport: 'rest', annualization: 365, bars: 61, asOf: new Date(candles[candles.length - 1].time * 1000).toISOString() });
      expect(s.realized.rv10).toBeCloseTo(rv, 8);
      expect(s.realized.rv20).toBeCloseTo(rv, 8);
      expect(s.realized.rv60).toBeCloseTo(rv, 8);
      expect(s.realized.parkinson20).toBeGreaterThan(0);
      expect(s.realized.atm30).toBeNull();
      expect(s.realized.ivRv).toBeNull();
      expect(c.realized.rv20).toBeCloseTo(s.realized.rv20, 8);
      expect(c.smile.excluded).toBe(0);
      expect(c.quotes).toHaveLength(18);
      expect(c.smile.points.length).toBeGreaterThan(0);

      const page = await server.app.inject({ method: 'GET', url: '/api/options/chain?root=BTC&pct=25&page=1&limit=4&fields=compact' });
      const p = page.json();
      expect(p.total).toBe(14); // 80–120 of the near expiry; 70 and 140 sit outside ±25%
      expect(p.page).toBe(1);
      expect(p.limit).toBe(4);
      expect(p.fields).toBe('compact');
      expect(p.bandPct).toBe(25);
      expect(p.quotes).toHaveLength(4);
      expect(Object.keys(p.quotes[0]).sort()).toEqual(['ask', 'bid', 'delta', 'mark', 'markIv', 'oi', 'strike', 'type']);
      expect(p.smile.points).toBeUndefined();
      expect(p.smile.excluded).toBe(0);
      expect(p.realized.rv20).toBeCloseTo(rv, 8);
      expect(p.smile.expectedMove).toBeCloseTo(s.term[0].expectedMove, 6);
      expect(p.quotes.every((q: { strike: number }) => q.strike >= 75 && q.strike <= 125)).toBe(true);

      const full = await server.app.inject({ method: 'GET', url: '/api/options/chain?root=BTC&pct=0&fields=full&limit=3' });
      const f = full.json();
      expect(f.fields).toBe('full');
      expect(f.total).toBe(18);
      expect(f.quotes[0].contract.strike).toBeTypeOf('number');

      bars.mockRejectedValue(new Error('bars down'));
      const later = Date.now() + 61_000;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
      const failed = await server.app.inject({ method: 'GET', url: '/api/options/surface?root=BTC' }).finally(() => clock.mockRestore());
      expect(bars).toHaveBeenLastCalledWith('BTCUSDT', '1d', { limit: 90, prefer: 'binance' });
      expect(failed.statusCode).toBe(200);
      expect(failed.json().realized).toMatchObject({ rv20: null, source: null, unavailable: 'bars down', annualization: 365 });
    } finally { await server.close(); }
  });
});
