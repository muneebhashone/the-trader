import { describe, expect, it } from 'vitest';
import type { OptionQuote } from '@trader/shared';
import { americanPrice, bsm, yearsTo } from '@trader/shared';
import { pageChainQuotes, readChainPage } from '../src/chain-page.ts';

const now = Date.UTC(2026, 11, 1) / 1000;
const exp = now + 60 * 86400;
const quote = (type: 'call' | 'put', strike: number, style: 'crypto' | 'equity' = 'crypto'): OptionQuote => ({
  contract: { symbol: `X-${strike}-${type}`, root: 'BTC', underlying: 'BTCUSDT', type, strike, expiry: exp, multiplier: 1, style, settlement: 'cash', exercise: style === 'crypto' ? 'european' : 'american' },
  bid: 1, ask: 1.4, mark: 1.2, markIv: 0.2, bidIv: null, askIv: null, underlyingPrice: 100, indexPrice: 100, openInterest: strike, volume: 0, source: style === 'crypto' ? 'deribit' : 'yahoo', time: now,
});

describe('pageChainQuotes', () => {
  const quotes = [50, 80, 90, 100, 110, 120, 150].flatMap((k) => [quote('put', k), quote('call', k)]);

  it('keeps strikes within ±25% of spot, pages them, and compacts fields', () => {
    const page = pageChainQuotes(quotes, 100, 0, 0, now, { pct: 25, page: 1, limit: 4, fields: 'compact' });
    expect(page.total).toBe(10); // 80, 90, 100, 110, 120 × call/put
    expect(page.bandPct).toBe(25);
    expect(page.quotes.map((q) => `${q.strike}${'type' in q ? q.type[0] : ''}`)).toEqual(['80c', '80p', '90c', '90p']);
    expect(Object.keys(page.quotes[0]).sort()).toEqual(['ask', 'bid', 'delta', 'mark', 'markIv', 'oi', 'strike', 'type']);
    const call = page.quotes[0] as { delta: number; oi: number };
    const T = yearsTo(exp, now);
    expect(call.delta).toBeCloseTo(bsm({ S: 100, K: 80, T, r: 0, b: 0, sigma: 0.2, type: 'call' }).delta, 10);
    expect(call.oi).toBe(80);
    const next = pageChainQuotes(quotes, 100, 0, 0, now, { pct: 25, page: 3, limit: 4, fields: 'compact' });
    expect(next.total).toBe(10);
    expect(next.quotes).toHaveLength(2);
    expect(pageChainQuotes(quotes, 100, 0, 0, now, { pct: 25, page: 9, limit: 4, fields: 'compact' }).quotes).toEqual([]);
  });

  it('returns every strike and the stored quote only when asked', () => {
    const all = pageChainQuotes(quotes, 100, 0, 0, now, readChainPage({ pct: '0', page: '1', limit: '100', fields: 'full' }));
    expect(all.total).toBe(14);
    expect(all.fields).toBe('full');
    expect(all.quotes[0]).toHaveProperty('contract');
    expect(all.quotes[0]).not.toHaveProperty('oi');
    expect(readChainPage({}).pct).toBe(25);
    expect(readChainPage({ limit: '9000' }).limit).toBe(500);
  });

  it('prices an equity delta off spot, not the forward', () => {
    const q = quote('call', 100, 'equity');
    q.dividendYield = 0.02;
    const page = pageChainQuotes([q], 100, 0.04, 0, now, { pct: 25, page: 1, limit: 10, fields: 'compact' });
    const T = yearsTo(exp, now);
    const delta = (page.quotes[0] as { delta: number }).delta;
    expect(delta).toBeCloseTo(americanPrice(q.contract, { S: 100, T, r: 0.04, b: 0.02, sigma: 0.2 }).delta, 10);
  });
});
