import { describe, expect, it, vi } from 'vitest';
import { historicalFinancing } from '../src/history.ts';
import { fxRateSpread } from '../src/fx-rates.ts';
import { macroSnapshot, type TradingViewProvider } from '../src/tradingview.ts';

describe('rate data conventions', () => {
  it('converts yield moves to basis points, including zero prior yield', async () => {
    const tv = { snapshot: async () => ({
      'TVC:US10Y': { lp: 4.25, prev_close_price: 4.23 }, 'TVC:US02Y': { lp: -0.01, prev_close_price: 0 },
      'TVC:DXY': { lp: 101, prev_close_price: 100 },
    }) } as unknown as TradingViewProvider;
    const { rows } = await macroSnapshot(tv);
    expect(rows.find(x => x.key === 'US10Y')).toMatchObject({ changeBps: 2, changePct: null });
    expect(rows.find(x => x.key === 'US02Y')).toMatchObject({ changeBps: -1, changePct: null });
    expect(rows.find(x => x.key === 'DXY')?.changePct).toBeCloseTo(0.01);
  });

  it('uses a signed spread and returns margin interest as a debit', async () => {
    vi.stubGlobal('fetch', async () => new Response('DATE,DFF\n2026-11-24,3.38\n2026-11-25,3.88\n'));
    try {
      const inst = { symbol: 'SPY', base: 'SPY', quote: 'USD', market: 'stock', financing: 'margin', swapLong: -0.065, swapShort: 0 };
      const from = Date.UTC(2026, 10, 24) / 1000;
      const to = Date.UTC(2026, 10, 25) / 1000;
      const financing = (await historicalFinancing(inst, from, to))!;
      expect(financing.source).toContain('DFF) + 2.62 percentage points');
      expect(financing.at(to)?.swapLong).toBeCloseTo(-0.065);
      expect(financing.at(from)?.swapLong).toBeCloseTo(-0.060);
      const discount = (await historicalFinancing({ ...inst, swapLong: -0.03 }, from, to))!;
      expect(discount.source).toContain('DFF) - 0.88 percentage points');
      expect(discount.at(to)?.swapLong).toBeCloseTo(-0.03);
      expect(await historicalFinancing({ ...inst, swapLong: 0.065 }, from, to)).toBeNull();
    } finally { vi.unstubAllGlobals(); }
  });

  it('uses matched 2y observations or a named policy fallback, never ratios of yields', async () => {
    const start = Date.UTC(2026, 7, 1) / 1000, day = 86400;
    const times = Array.from({ length: 80 }, (_, i) => start + i * day);
    const date = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
    const mock = async (url: string) => {
      if (url.includes('DGS2')) return new Response(times.map(t => date(t) + ',4.1').join('\n'));
      if (url.includes('mof.go.jp')) return new Response(times.map(t => date(t).replaceAll('-', '/') + ',0.5,1.1').join('\n'));
      if (url.includes('id=DFF')) return new Response(times.map(t => date(t) + ',3.5').join('\n'));
      if (url.includes('id=IUDSOIA')) return new Response(times.map(t => date(t) + ',4.0').join('\n'));
      return new Response('down', { status: 503 });
    };
    const two = await fxRateSpread('USD', 'JPY', times, mock);
    expect(two.basis).toBe('2y-yield');
    expect(two.levels[0].value).toBeCloseTo(300);
    expect(two.sources.join(' ')).toMatch(/DGS2.*mof.go.jp/);
    const policy = await fxRateSpread('GBP', 'USD', times, mock);
    expect(policy.basis).toBe('policy-rate');
    expect(policy.levels[0].value).toBeCloseTo(50);
    expect(policy.warnings.join(' ')).toMatch(/policy-rate differential/);
  });
});
