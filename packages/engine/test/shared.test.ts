import { describe, expect, it } from 'vitest';
import {
  sma, ema, rsi, bollinger, macd, atr, resample, bucketStart, tfSeconds, marketPhase, fxSessions, computeStats, findPivots, lastSwing,
  zonedToUtc, tzOffset, nextForexRollover, rolloverDays, resolveInstrument, toUnits, type Candle, type Trade,
} from '@trader/shared';

describe('indicators', () => {
  it('sma / ema', () => {
    expect(sma([1, 2, 3, 4, 5], 3)).toEqual([null, null, 2, 3, 4]);
    const e = ema([1, 2, 3, 4, 5], 3);
    expect(e[2]).toBe(2);
    expect(e[3]).toBeCloseTo(3);
    expect(e[4]).toBeCloseTo(4);
  });
  it('rsi is 100 on a straight rise and ~50 on alternating moves', () => {
    const up = Array.from({ length: 30 }, (_, i) => i + 1);
    expect(rsi(up, 14)[29]).toBe(100);
    const alt = Array.from({ length: 60 }, (_, i) => (i % 2 ? 11 : 10));
    expect(rsi(alt, 14)[59]!).toBeGreaterThan(40);
    expect(rsi(alt, 14)[59]!).toBeLessThan(60);
  });
  it('bollinger, macd and atr produce aligned series', () => {
    const closes = Array.from({ length: 50 }, (_, i) => 100 + Math.sin(i / 3) * 5);
    const bb = bollinger(closes);
    expect(bb.upper[49]!).toBeGreaterThan(bb.middle[49]!);
    const m = macd(closes);
    expect(m.macd.length).toBe(50);
    expect(m.signal[49]).not.toBeNull();
    const c: Candle[] = closes.map((x, i) => ({ time: i * 60, open: x, high: x + 1, low: x - 1, close: x, volume: 1 }));
    expect(atr(c)[49]!).toBeGreaterThan(1.9);
  });
});

describe('timeframes', () => {
  it('parses and resamples', () => {
    expect(tfSeconds('4h')).toBe(14400);
    const c: Candle[] = Array.from({ length: 8 }, (_, i) => ({ time: i * 3600, open: i, high: i + 1, low: i - 1, close: i + 0.5, volume: 1 }));
    const r = resample(c, 14400);
    expect(r.length).toBe(2);
    expect(r[0]).toEqual({ time: 0, open: 0, high: 4, low: -1, close: 3.5, volume: 4 });
  });
  it('weekly buckets start Monday', () => {
    const wed = Date.UTC(2025, 2, 5, 12) / 1000;
    expect(new Date(bucketStart(wed, 604800) * 1000).getUTCDay()).toBe(1);
  });
});

describe('time & sessions', () => {
  it('karachi offset is +5h', () => {
    expect(tzOffset(Date.UTC(2025, 0, 1) / 1000, 'Asia/Karachi')).toBe(18000);
  });
  it('zonedToUtc handles DST', () => {
    expect(zonedToUtc(2025, 7, 1, 9, 30, 'America/New_York')).toBe(Date.UTC(2025, 6, 1, 13, 30) / 1000);
    expect(zonedToUtc(2025, 1, 2, 9, 30, 'America/New_York')).toBe(Date.UTC(2025, 0, 2, 14, 30) / 1000);
  });
  it('market phases', () => {
    expect(marketPhase('us_equity', Date.UTC(2025, 2, 4, 15) / 1000)).toBe('open');
    expect(marketPhase('us_equity', Date.UTC(2025, 2, 4, 12) / 1000)).toBe('pre');
    expect(marketPhase('us_equity', Date.UTC(2025, 2, 8, 15) / 1000)).toBe('closed');
    expect(marketPhase('us_equity', Date.UTC(2025, 11, 25, 15) / 1000)).toBe('closed');
    expect(marketPhase('forex', Date.UTC(2025, 2, 8, 12) / 1000)).toBe('closed');
    expect(marketPhase('forex', Date.UTC(2025, 2, 9, 23) / 1000)).toBe('open');
    expect(marketPhase('crypto', Date.UTC(2025, 2, 8, 12) / 1000)).toBe('open');
  });
  it('fx sessions', () => {
    const s = fxSessions(Date.UTC(2025, 2, 4, 14) / 1000);
    expect(s.london).toBe(true);
    expect(s.newyork).toBe(true);
    expect(s.tokyo).toBe(false);
  });
  it('rollover schedule', () => {
    const t = Date.UTC(2025, 2, 4, 12) / 1000; // Tue
    const r = nextForexRollover(t);
    expect(r).toBe(Date.UTC(2025, 2, 4, 22) / 1000);
    expect(rolloverDays(nextForexRollover(r))).toBe(3);
    const fri = nextForexRollover(Date.UTC(2025, 2, 7, 23) / 1000);
    expect(new Date(fri * 1000).getUTCDay()).toBe(1);
  });
});

describe('instruments', () => {
  it('resolves catalog and inferred symbols', () => {
    expect(resolveInstrument('XAUUSD').sources.yahoo).toBe('GC=F');
    expect(resolveInstrument('pepeusdt').market).toBe('crypto');
    expect(resolveInstrument('EURCHF').market).toBe('forex');
    expect(resolveInstrument('AMD').market).toBe('stock');
    expect(toUnits(resolveInstrument('EURUSD'), 0.5)).toBe(50000);
  });
});

describe('pivots & stats', () => {
  it('finds swing highs/lows', () => {
    const prices = [1, 2, 3, 5, 3, 2, 1, 2, 3, 4, 3, 2, 1];
    const c: Candle[] = prices.map((p, i) => ({ time: i, open: p, high: p, low: p, close: p, volume: 0 }));
    expect(findPivots(c).map((p) => `${p.kind}@${p.index}`)).toEqual(['high@3', 'low@6', 'high@9']);
    expect(lastSwing(c, 'high')!.price).toBe(4);
  });
  it('computes win rate, expectancy and drawdown', () => {
    const mk = (pnl: number, r: number, i: number): Trade => ({
      id: `t${i}`, accountId: 'a', symbol: 'X', market: 'crypto', mode: 'live', side: 'long', status: 'closed', openedAt: i * 100, closedAt: i * 100 + 50,
      entryPrice: 1, qty: 1, openQty: 0, pnl, grossPnl: pnl, fees: 0, swap: 0, leverage: 1, equityAtOpen: 1000, mae: 0, mfe: 0, flags: [], rMultiple: r, initialStop: 0.9, initialRisk: 100,
    });
    const s = computeStats([mk(200, 2, 1), mk(-100, -1, 2), mk(-100, -1, 3), mk(300, 3, 4)], 1000);
    expect(s.winRate).toBe(0.5);
    expect(s.netPnl).toBe(300);
    expect(s.avgR).toBe(0.75);
    expect(s.profitFactor).toBe(2.5);
    expect(s.maxDrawdown).toBe(200);
    expect(s.longestLossStreak).toBe(2);
  });
});
