import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { MarketHub } from '@trader/data';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-desk-feeds-'));
process.env.TRADER_ROOT = root;
process.env.TRADER_DB = path.join(root, 'test.db');
const desk = path.join(root, '.claude', 'skills', 'trading-coach', 'desk');
fs.mkdirSync(desk, { recursive: true });
fs.writeFileSync(path.join(desk, 'lessons.md'), '# Lessons\n');
fs.writeFileSync(path.join(desk, 'views.json'), '[]\n');
fs.writeFileSync(path.join(desk, 'calls.json'), JSON.stringify([
  { id: 1, made: '2026-11-01T00:00:00.000Z', symbol: 'XAUUSD', ref: 4000, kind: 'close_at', claim: 'Gold holds the break', prob: 0.6, level: 3900, side: 'above', deadline: '2026-12-31', reasoning: 'feed is now OKX XAU-USDT-SWAP', status: 'open' },
  { id: 2, made: '2026-11-01T00:00:00.000Z', symbol: 'BTCUSDT', ref: 90000, kind: 'close_at', claim: 'Bitcoin holds', prob: 0.55, level: 80000, side: 'above', deadline: '2026-12-31', status: 'open' },
  { id: 3, made: '2026-10-01T00:00:00.000Z', symbol: 'XAUUSD', ref: 3800, kind: 'close_at', claim: 'Gold already resolved', prob: 0.5, level: 3700, side: 'above', deadline: '2026-10-15', status: 'hit', resolvedAt: '2026-10-15T00:00:00.000Z', resolution: 'hit' },
], null, 2));

const { deskSnapshot, saveResolutions } = await import('../src/desk.ts');

describe('desk snapshot feeds and folder', () => {
  it('names the scoring feed and the board feed, and flags an OKX gold call against OANDA', async () => {
    const seen: string[] = [];
    const hub = {
      allQuotes: () => [],
      getCandles: async (symbol: string) => {
        seen.push(symbol);
        const close = symbol === 'BTCUSDT' ? 95000 : 4100;
        return { candles: [{ time: Math.floor(Date.now() / 1000) - 86400, open: close, high: close, low: close, close, volume: 1 }], source: symbol === 'BTCUSDT' ? 'binance' : 'okx-tradfi' };
      },
    } as unknown as MarketHub;
    const snap = await deskSnapshot(hub);
    expect(snap.deskDir).toBe(desk);
    const gold = snap.calls.find((c) => c.id === 1)!;
    expect(gold.feeds).toMatchObject({ scoring: 'okx-tradfi XAU-USDT-SWAP', board: 'tradingview OANDA:XAUUSD', mismatch: true });
    expect(gold.feeds.note).toContain('spread or basis');
    const btc = snap.calls.find((c) => c.id === 2)!;
    expect(btc.feeds).toMatchObject({ scoring: 'binance BTCUSDT', board: 'tradingview BINANCE:BTCUSDT', mismatch: false });
    const stored = snap.calls.find((c) => c.id === 3)!;
    expect(stored.feeds).toMatchObject({ scoring: null, board: 'tradingview OANDA:XAUUSD', mismatch: false });
    expect(stored.feeds.note).toMatch(/Not re-scored/);
    expect(seen).toEqual(['XAUUSD', 'BTCUSDT']);
    expect(snap.deskSource).toBe('server');
  });

  it('scores a caller desk and writes a resolution there, not into the server desk', async () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-desk-other-'));
    const call = { id: 42, made: '2026-11-01T00:00:00.000Z', symbol: 'BTCUSDT', ref: 90000, kind: 'close_at' as const, claim: 'Foreign desk only', prob: 0.55, level: 80000, side: 'above' as const, deadline: '2026-12-31', status: 'open' as const };
    fs.writeFileSync(path.join(other, 'calls.json'), JSON.stringify([call], null, 2));
    fs.writeFileSync(path.join(other, 'views.json'), '[]\n');
    const hub = {
      allQuotes: () => [],
      getCandles: async () => ({ candles: [{ time: Math.floor(Date.now() / 1000) - 86400, open: 95000, high: 95000, low: 95000, close: 95000, volume: 1 }], source: 'binance' }),
    } as unknown as MarketHub;
    const snap = await deskSnapshot(hub, { dir: other, source: 'home' });
    expect(snap.deskDir).toBe(path.resolve(other));
    expect(snap.deskSource).toBe('home');
    expect(snap.deskNote).toMatch(/not this repo/);
    expect(snap.calls.map((c) => c.id)).toEqual([42]);
    expect(snap.calls.some((c) => c.id === 1)).toBe(false);
    saveResolutions([{ ...call, score: { status: 'hit', resolvedAt: '2026-11-29T00:00:00.000Z', resolution: 'hit' } }], other);
    expect(JSON.parse(fs.readFileSync(path.join(other, 'calls.json'), 'utf8'))[0].status).toBe('hit');
    const serverCalls = JSON.parse(fs.readFileSync(path.join(desk, 'calls.json'), 'utf8'));
    expect(serverCalls.find((c: { id: number }) => c.id === 42)).toBeUndefined();
    expect(serverCalls.find((c: { id: number }) => c.id === 1).status).toBe('open');
  });
  it('locks the first venue, keeps it through failover, and reports the actual board venue', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-venue-lock-'));
    const file = path.join(dir, 'calls.json');
    const made = new Date(Date.now() - 2 * 86400e3).toISOString();
    const deadline = new Date(Date.now() + 2 * 86400e3).toISOString().slice(0, 10);
    fs.writeFileSync(file, JSON.stringify([{ id: 1, made, deadline, symbol: 'BTCUSDT', ref: 90, kind: 'close_at', level: 80, side: 'above', claim: 'Bitcoin holds', prob: 0.6, status: 'open' }]));
    const seen: (string | undefined)[] = [];
    let binanceUp = true, bybitUp = true;
    const hub = {
      allQuotes: () => [{ symbol: 'BTCUSDT', last: 101, source: 'binance', venue: 'binance', time: Date.now() / 1000 }],
      getCandles: async (_s: string, _tf: string, range: { prefer?: string }) => {
        seen.push(range.prefer);
        const venue = range.prefer === 'bybit' && bybitUp ? 'bybit' : seen.length === 1 || !binanceUp ? 'bybit' : 'binance';
        return { candles: [{ time: Math.floor(Date.now() / 86400e3) * 86400 - 86400, open: 100, high: 100, low: 100, close: 100, volume: 1 }], source: venue, venue, transport: 'rest' };
      },
    } as unknown as MarketHub;
    const read = async () => (await deskSnapshot(hub, { dir })).calls[0];
    try {
      expect(await read()).toMatchObject({ scoringVenue: 'bybit', boardVenue: 'binance', scoringFeed: { venue: 'bybit' }, feeds: { mismatch: true } });
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))[0].scoringVenue).toBe('bybit');
      expect((await read()).scoringFeed?.venue).toBe('bybit');
      bybitUp = false;
      const fallback = await read();
      expect(fallback.scoringFeed).toMatchObject({ venue: 'binance', failover: 'failover from bybit to binance' });
      expect(fallback.score.resolution).toContain('failover from bybit to binance');
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))[0].scoringVenue).toBe('bybit');
      bybitUp = true;
      binanceUp = false;
      expect((await read()).scoringFeed?.venue).toBe('bybit');
      expect(seen).toEqual([undefined, 'bybit', 'bybit', 'bybit']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

});
