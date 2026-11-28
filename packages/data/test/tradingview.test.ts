import { describe, expect, it } from 'vitest';
import { type Candle, type Instrument, CATALOG, resolveInstrument } from '@trader/shared';
import { MarketHub, type MarketDataProvider, ProviderError, normalizeBarTime, parseDelay, ratingLabel, tvCandidates, tvScale } from '@trader/data';

const iso = (s: string) => Date.parse(s) / 1000;

describe('tradingview symbol mapping', () => {
  it('every catalog instrument has a TradingView candidate', () => {
    for (const inst of CATALOG) expect(tvCandidates(inst).length, inst.symbol).toBeGreaterThan(0);
  });
  it('prefers the explicit symbol, then market fallbacks', () => {
    expect(tvCandidates(resolveInstrument('EURUSD'))).toEqual(['FX:EURUSD', 'OANDA:EURUSD', 'FX_IDC:EURUSD']);
    expect(tvCandidates(resolveInstrument('XAUUSD'))[0]).toBe('OANDA:XAUUSD');
    expect(tvCandidates(resolveInstrument('USDPKR'))).toContain('FX_IDC:USDPKR');
    expect(tvCandidates(resolveInstrument('CORN'))).toEqual(['OANDA:CORNUSD']);
    expect(tvCandidates(resolveInstrument('AAPL'))[0]).toBe('AAPL');
    expect(tvCandidates(resolveInstrument('BTCUSDT'))[0]).toBe('BINANCE:BTCUSDT');
  });
  it('rescales USD CFDs to instruments quoted in US cents', () => {
    expect(tvScale('USX', 'USD')).toBe(100);
    expect(tvScale('USD', 'USX')).toBe(0.01);
    expect(tvScale('USD', 'USD')).toBe(1);
    expect(tvScale('JPY', 'JPY')).toBe(1);
  });
  it('labels daily bars by trading day', () => {
    // FX daily bar opens 22:00 UTC (17:00 New York) the evening before
    expect(normalizeBarTime(iso('2026-11-24T22:00:00Z'), 86400)).toBe(iso('2026-11-25T00:00:00Z'));
    // US stock daily bar opens 14:30 UTC the same day
    expect(normalizeBarTime(iso('2026-11-25T14:30:00Z'), 86400)).toBe(iso('2026-11-25T00:00:00Z'));
    // crypto opens at midnight
    expect(normalizeBarTime(iso('2026-11-25T00:00:00Z'), 86400)).toBe(iso('2026-11-25T00:00:00Z'));
    // weekly FX bar opening Sunday evening belongs to Monday
    expect(normalizeBarTime(iso('2026-11-22T22:00:00Z'), 604800)).toBe(iso('2026-11-23T00:00:00Z'));
    // intraday untouched
    expect(normalizeBarTime(iso('2026-11-24T22:00:00Z'), 3600)).toBe(iso('2026-11-24T22:00:00Z'));
  });
  it('parses feed delays and rating labels', () => {
    expect(parseDelay('delayed_streaming_600')).toBe(600);
    expect(parseDelay('streaming')).toBeUndefined();
    expect(ratingLabel(0.6)).toBe('strong buy');
    expect(ratingLabel(0.2)).toBe('buy');
    expect(ratingLabel(0)).toBe('neutral');
    expect(ratingLabel(-0.3)).toBe('sell');
    expect(ratingLabel(-0.9)).toBe('strong sell');
  });
});

function bars(n: number, start: number, step = 3600, price = 1): Candle[] {
  return Array.from({ length: n }, (_, i) => ({ time: start + i * step, open: price, high: price, low: price, close: price, volume: 1 }));
}

function fake(id: string, impl: (inst: Instrument, tf: number) => Promise<Candle[]>): MarketDataProvider {
  return { id, markets: ['forex'], nativeTfs: [3600], canServe: () => true, fetchCandles: impl, fetchQuotes: async () => [] };
}

function hubWith(...providers: MarketDataProvider[]) {
  const hub = new MarketHub({ noStreams: true, noTradingView: true });
  hub.providers.forex.splice(0, Infinity, ...providers);
  for (const p of providers) hub.health.set(p.id, { ok: true });
  return hub;
}

describe('hub fallback on partial history', () => {
  const t0 = iso('2026-11-02T00:00:00Z');

  it('uses the next provider when the first hits a history limit, without marking it down', async () => {
    const hub = hubWith(
      fake('limited', async () => {
        throw new ProviderError('history limit', false, bars(10, t0));
      }),
      fake('deep', async () => bars(100, t0, 3600, 2)),
    );
    const r = await hub.getCandles('EURUSD', '1h', { limit: 100 });
    expect(r.source).toBe('deep');
    expect(r.candles).toHaveLength(100);
    expect(hub.status().providers.limited.ok).toBe(true);
  });

  it('keeps the partial answer when the fallback returns less', async () => {
    const hub = hubWith(
      fake('limited', async () => {
        throw new ProviderError('history limit', false, bars(60, t0));
      }),
      fake('shallow', async () => bars(20, t0)),
    );
    const r = await hub.getCandles('EURUSD', '1h', { limit: 100 });
    expect(r.source).toBe('limited');
    expect(r.candles).toHaveLength(60);
  });

  it('returns the partial answer when every fallback fails', async () => {
    const hub = hubWith(
      fake('limited', async () => {
        throw new ProviderError('history limit', false, bars(30, t0));
      }),
      fake('broken', async () => {
        throw new ProviderError('HTTP 500');
      }),
    );
    const r = await hub.getCandles('EURUSD', '1h', { limit: 100 });
    expect(r.source).toBe('limited');
    expect(hub.status().providers.broken.ok).toBe(false);
  });

  it('an outage (no partial) still marks the provider down and fails over', async () => {
    const hub = hubWith(
      fake('down', async () => {
        throw new ProviderError('socket closed');
      }),
      fake('backup', async () => bars(5, t0)),
    );
    const r = await hub.getCandles('EURUSD', '1h', { limit: 5 });
    expect(r.source).toBe('backup');
    expect(hub.status().providers.down.ok).toBe(false);
  });
});

describe('hub: a feed that silently truncates history does not win', () => {
  const D = 86400;
  const from = Date.UTC(2005, 0, 3) / 1000;
  const fakeD = (id: string, impl: () => Promise<Candle[]>): MarketDataProvider => ({ id, markets: ['forex'], nativeTfs: [86400], canServe: () => true, fetchCandles: impl, fetchQuotes: async () => [] });
  it('falls through to the deeper feed when the preferred one starts years late', async () => {
    const hub = hubWith(fakeD('keyed', async () => bars(2000, Date.UTC(2018, 0, 2) / 1000, D)), fakeD('deep', async () => bars(7000, from, D)));
    const r = await hub.getCandles('EURUSD', '1d', { from, limit: 20000 });
    expect(r.source).toBe('deep');
    expect(r.candles[0].time).toBe(from);
  });
  it('keeps the late answer when nothing deeper exists (a recent listing)', async () => {
    const hub = hubWith(fakeD('keyed', async () => bars(2000, Date.UTC(2018, 0, 2) / 1000, D)), fakeD('short', async () => bars(500, Date.UTC(2023, 0, 2) / 1000, D)));
    const r = await hub.getCandles('EURUSD', '1d', { from, limit: 20000 });
    expect(r.source).toBe('keyed');
    expect(r.candles).toHaveLength(2000);
  });
  it('a weekend start is not "late"', async () => {
    const sat = Date.UTC(2026, 0, 3) / 1000;
    const hub = hubWith(fakeD('keyed', async () => bars(50, sat + 2 * D, D)), fakeD('deep', async () => bars(60, sat, D)));
    expect((await hub.getCandles('EURUSD', '1d', { from: sat, limit: 100 })).source).toBe('keyed');
  });
});
