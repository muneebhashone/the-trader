import { createRequire } from 'node:module';
import { expect, it, vi } from 'vitest';
import { dukascopyFxHistory, fxNewYorkClose } from '../src/dukascopy.ts';

const { compressFile } = createRequire(import.meta.url)('lzma-purejs') as { compressFile(input: Uint8Array): Uint8Array };
const time = (date: string) => Date.parse(date) / 1000;
const candle = (iso: string) => ({ time: time(iso), open: 1, high: 1, low: 1, close: 1, volume: 1 });

it('reads Dukascopy BI5 data and aggregates historical hourly BID candles to 4h and daily', async () => {
  const buffer = new ArrayBuffer(72);
  const view = new DataView(buffer);
  const row = (i: number, hour: number, open: number, close: number, low: number, high: number, volume: number) => {
    [hour * 3600, open, close, low, high].forEach((n, j) => view.setInt32(i * 24 + j * 4, n));
    view.setFloat32(i * 24 + 20, volume);
  };
  row(0, 0, 120000, 120020, 119980, 120050, 8);
  row(1, 1, 120020, 119980, 119970, 120030, 2);
  row(2, 2, 0, 0, 0, 0, 0);
  const fetch = vi.fn(async () => new Response(Buffer.from(compressFile(new Uint8Array(buffer)))));
  const start = time('2018-01-01T00:00:00Z');
  for (const tf of ['4h', '1d'] as const) {
    const r = await dukascopyFxHistory('EURUSD', tf, start, start + 86400, fetch);
    expect(r.candles).toEqual([{ time: start, open: 1.2, high: 1.2005, low: 1.1997, close: 1.1998, volume: 10 }]);
    expect(r.venue).toBe('dukascopy');
  }
  expect(fetch).toHaveBeenCalledWith(expect.stringContaining('/EURUSD/2018/00/BID_candles_hour_1.bi5'), expect.anything());
  const missingMonth = vi.fn(async (url: string) => url.includes('/2018/01/') ? new Response(null, { status: 404 }) : fetch());
  const partial = await dukascopyFxHistory('EURUSD', '4h', start, time('2018-02-20'), missingMonth as typeof globalThis.fetch);
  expect(partial.candles).toHaveLength(1);
  expect(partial.warnings.join(' ')).toMatch(/missing 1 of 2.*2018\/01.*HTTP 404/);
});

it('selects the hour ending at 16:00 New York on both sides of daylight saving time', () => {
  const closes = fxNewYorkClose([
    candle('2025-03-07T19:00:00Z'), candle('2025-03-07T20:00:00Z'),
    candle('2025-03-10T19:00:00Z'), candle('2025-03-10T20:00:00Z'),
    candle('2025-11-28T20:00:00Z'),
  ]);
  expect(closes.map(c => c.time)).toEqual([time('2025-03-07'), time('2025-03-10')]);
});
