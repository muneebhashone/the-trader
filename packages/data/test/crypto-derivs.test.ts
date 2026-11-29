import { describe, expect, it } from 'vitest';
import { cryptoDerivsSnapshot, percentileOf } from '../src/crypto-derivs.ts';

const now = 1_800_000_000;
const res = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 503, text: async () => JSON.stringify(body) }) as unknown as Response;

describe('cryptoDerivsSnapshot', () => {
  it('reads funding, DVOL percentile and OI from public APIs, and lists a failed piece instead of failing', async () => {
    const f = async (url: string) => {
      if (url.includes('bybit.com/v5/market/tickers')) return res({ retCode: 0, result: { list: [{ fundingRate: '0.0001', nextFundingTime: String((now + 3600) * 1000), fundingIntervalHour: '8', openInterest: '50000', openInterestValue: '0' }] } });
      if (url.includes('okx.com')) return res({}, false);
      if (url.includes('funding/history')) return res({ retCode: 0, result: { list: Array.from({ length: 90 }, (_, i) => ({ fundingRate: String(i === 0 ? 0.0003 : 0.0001), fundingRateTimestamp: String((now - i * 8 * 3600) * 1000) })) } });
      if (url.includes('get_volatility_index_data')) return res({ result: { data: Array.from({ length: 300 }, (_, i) => [(now - (299 - i) * 86400) * 1000, 0, 0, 0, 40 + (i % 30)]), continuation: null } });
      if (url.includes('open-interest')) return res({ retCode: 0, result: { list: Array.from({ length: 8 }, (_, i) => ({ openInterest: String(50000 + i * 1000), timestamp: String((now - (7 - i) * 86400) * 1000) })) } });
      throw new Error(url);
    };
    const s = await cryptoDerivsSnapshot('BTC', f as any, now);
    expect(s.funding).toHaveLength(1);
    expect(s.funding[0].annualized).toBeCloseTo(0.0001 * 3 * 365, 8);
    expect(s.funding30d!.percentileOfLatest).toBe(1);
    expect(s.dvol!.level).toBeGreaterThan(0);
    expect(s.dvol!.percentile1y).toBeGreaterThan(0);
    expect(s.perpOpenInterest!.change7dPct).toBeCloseTo(57000 / 50000 - 1, 8);
    expect(s.unavailable.map((u) => u.piece)).toEqual(['funding okx']);
  });
  it('percentileOf counts values at or below', () => expect(percentileOf([1, 2, 3, 4], 3)).toBe(0.75));
});
