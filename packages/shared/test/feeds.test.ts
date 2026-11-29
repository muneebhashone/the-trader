import { describe, expect, it } from 'vitest';
import { compareFeeds, describeScoringFeed, venueOf } from '../src/feeds.ts';

describe('feed provenance', () => {
  it('reads the venue from the symbol prefix and treats tradingview and cache as transports', () => {
    expect(venueOf('tradingview')).toBeNull();
    expect(venueOf('cache')).toBeNull();
    expect(venueOf('tradingview OANDA:XAUUSD')).toBe('oanda');
    expect(venueOf('okx-tradfi XAU-USDT-SWAP')).toBe('okx');
    expect(venueOf('BINANCE:BTCUSDT')).toBe('binance');
    expect(venueOf('yahoo GC=F')).toBe('yahoo');
    expect(venueOf('tradingview TVC:USOIL')).toBe('tvc');
    expect(venueOf('tradingview FX:USDJPY')).toBe('fx');
  });

  it('names the instrument the provider scored', () => {
    expect(describeScoringFeed('okx-tradfi', 'XAUUSD')).toBe('okx-tradfi XAU-USDT-SWAP');
    expect(describeScoringFeed('tradingview', 'XAUUSD')).toBe('tradingview OANDA:XAUUSD');
    expect(describeScoringFeed('yahoo', 'XAUUSD')).toBe('yahoo GC=F');
    expect(describeScoringFeed('binance', 'BTCUSDT')).toBe('binance BTCUSDT');
    expect(describeScoringFeed('cache', 'XAUUSD')).toBeNull();
  });

  it('flags a gold call scored on OKX against an OANDA board, and not a matching venue', () => {
    const gold = compareFeeds('okx-tradfi XAU-USDT-SWAP', 'tradingview OANDA:XAUUSD');
    expect(gold.mismatch).toBe(true);
    expect(gold.note).toContain('spread or basis');
    expect(compareFeeds('tradingview OANDA:XAUUSD', 'tradingview OANDA:XAUUSD').mismatch).toBe(false);
    expect(compareFeeds('binance BTCUSDT', 'tradingview BINANCE:BTCUSDT').mismatch).toBe(false);
    expect(compareFeeds('yahoo GC=F', 'tradingview OANDA:XAUUSD').mismatch).toBe(true);
    const stored = compareFeeds(null, 'tradingview OANDA:XAUUSD', { resolved: true });
    expect(stored).toMatchObject({ scoring: null, mismatch: false });
    expect(stored.note).toMatch(/Not re-scored/);
    expect(compareFeeds(null, 'tradingview OANDA:XAUUSD', { failed: true }).note).toMatch(/No candles/);
  });
});
