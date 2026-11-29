import { afterEach, describe, expect, it, vi } from 'vitest';
import { MarketHub } from '../src/hub.ts';
import type { BinanceProvider } from '../src/binance.ts';

const candle = { time: 1_700_000_000, open: 100, high: 102, low: 99, close: 101, volume: 10 };
afterEach(() => vi.restoreAllMocks());

describe('MarketHub candle venue and stream status', () => {
  it('keeps the default provider order and reports preferred-venue failover', async () => {
    const hub = new MarketHub({ noTradingView: true, noStreams: true });
    const [binance, bybit] = hub.providers.crypto;
    const primary = vi.spyOn(binance, 'fetchCandles').mockResolvedValue([candle]);
    const secondary = vi.spyOn(bybit, 'fetchCandles').mockResolvedValue([candle]);
    try {
      expect(await hub.getCandles('BTCUSDT', '1h')).toMatchObject({ source: 'binance', venue: 'binance', transport: 'rest' });
      expect(secondary).not.toHaveBeenCalled();
      expect(await hub.getCandles('BTCUSDT', '1h', { prefer: 'bybit' })).toMatchObject({ source: 'bybit', venue: 'bybit', transport: 'rest' });
      secondary.mockRejectedValue(new Error('Bybit unavailable'));
      expect(await hub.getCandles('BTCUSDT', '1h', { prefer: 'bybit' })).toMatchObject({ venue: 'binance', failover: 'failover from bybit to binance' });
      expect(primary).toHaveBeenCalledTimes(2);
      expect(secondary).toHaveBeenCalledTimes(2);
    } finally { hub.stop(); }
  });

  it('labels the served TradingView chart independently of its requested symbol', async () => {
    const hub = new MarketHub({ noStreams: true });
    const tv = hub.tv!;
    const resolve = vi.spyOn(tv, 'resolve').mockResolvedValue({ tv: 'OANDA:EURUSD', scale: 1 });
    const callbacks = new Map<string, (value: unknown) => void>();
    const chart = {
      candles: [candle, { ...candle, time: candle.time + 3600 }],
      on: (event: string, cb: (value: unknown) => void) => { callbacks.set(event, cb); return () => callbacks.delete(event); },
      delete: vi.fn(),
      setMarket: vi.fn(() => {
        callbacks.get('symbolLoaded')?.({ full_name: 'FX_IDC:EURUSD' });
        callbacks.get('seriesCompleted')?.({ dataCompleted: 'limit' });
      }),
    };
    for (const backup of hub.providers.forex.filter(p => p !== tv)) vi.spyOn(backup, 'fetchCandles').mockRejectedValue(new Error('mock fallback offline'));
    const client = { isClosed: false, on: () => () => {}, createChart: () => chart };
    vi.spyOn(tv as unknown as { conn(): typeof client }, 'conn').mockReturnValue(client);
    try {
      expect(await hub.getCandles('EURUSD', '1h', { limit: 1 })).toMatchObject({ source: 'tradingview', venue: 'fx_idc', transport: 'websocket' });
      expect(await hub.getCandles('EURUSD', '1h', { prefer: 'fx_idc', limit: 1 })).toMatchObject({ source: 'tradingview', venue: 'fx_idc' });
      expect(resolve.mock.calls.at(-1)?.[1]).toBe('fx_idc');
      expect(chart.delete).toHaveBeenCalledTimes(2);
    } finally { hub.stop(); }
  });

  it('continues serving Binance bars while its quote stream is silent', async () => {
    const hub = new MarketHub({ noTradingView: true });
    const [p, bybit] = hub.providers.crypto;
    const binance = p as BinanceProvider;
    const start = 1_800_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    vi.spyOn(binance, 'streamQuotes').mockImplementation(() => {});
    vi.spyOn(binance, 'fetchQuotes').mockResolvedValue([]);
    vi.spyOn(bybit, 'fetchQuotes').mockResolvedValue([{ symbol: 'BTCUSDT', bid: 99, ask: 101, last: 100, time: start / 1000 }]);
    const bars = vi.spyOn(binance, 'fetchCandles').mockResolvedValue([candle]);
    vi.spyOn(bybit, 'fetchCandles').mockResolvedValue([candle]);
    try {
      hub.setWanted(['BTCUSDT']);
      await hub.getCandles('BTCUSDT', '1h');
      clock.mockReturnValue(start + 25_000);
      const driver = hub as unknown as { watchdog(): void; pollNonStreaming(force: boolean): Promise<void> };
      driver.watchdog();
      await driver.pollNonStreaming(true);
      expect(hub.status().providers.binance).toMatchObject({ ok: true, stream: 'silent', rest: 'up', detail: 'stream silent (REST bars still served)' });
      expect((await hub.getCandles('BTCUSDT', '1h')).venue).toBe('binance');
      expect(hub.lastQuote('BTCUSDT')).toMatchObject({ venue: 'bybit', transport: 'rest', failover: 'failover from binance to bybit (stream silent)' });
      bars.mockRejectedValue(new Error('REST unavailable'));
      expect((await hub.getCandles('BTCUSDT', '1h')).venue).toBe('bybit');
      expect(hub.status().providers.binance).toMatchObject({ ok: false, rest: 'down', detail: 'venue down (REST unavailable)' });
    } finally { hub.stop(); }
  });
});
