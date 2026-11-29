import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { resolveInstrument } from '@trader/shared';
import type { BookMarket, BookVenue, PublicBookObservation } from '@trader/data';
import type { HistoryFeed } from '@trader/backtest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-book-cost-'));
process.env.TRADER_DB = path.join(root, 'test.db');
process.env.TRADER_ROOT = root;
const { ResearchCostService } = await import('../src/research-costs.ts');
const { BacktestService } = await import('../src/backtest.ts');
const repo = await import('../src/repo.ts');
const DAY = 86400;
const NOW = 1_800_000_000;
const book = (venue: BookVenue, asOf = NOW, id = '1', halfSpreadBps = 25): PublicBookObservation => ({
  venue, asOf, id, sourceUrl: `https://depth.fixture/${venue}`, halfSpreadBps,
  buyDepthUsd: 10_000, sellDepthUsd: 10_000,
  ladder: [{ notionalUsd: 1000, buyImpactBps: 200, sellImpactBps: 100 }, { notionalUsd: 10_000, buyImpactBps: 300, sellImpactBps: 200 }],
});
const feed = (symbol: string, venue: string): HistoryFeed => ({ symbol, source: venue, venue, transport: 'rest', from: 1, to: 2 });

describe('research execution cost sources', () => {
  it('keeps venue and product caches separate and counts unique observations', async () => {
    let serial = 1;
    const observe = vi.fn(async (_market: BookMarket, venue: BookVenue) => book(venue, NOW, String(serial), serial * 25));
    const service = new ResearchCostService(observe, () => NOW);
    expect((await service.inspect('BTCUSDT', false, 'bybit', false)).snapshot).toBeNull();
    expect(observe).not.toHaveBeenCalled();
    await service.inspect('BTCUSDT', false, 'bybit', true);
    await service.inspect('BTCUSDT', false, 'bybit', true);
    const restarted = new ResearchCostService(observe, () => NOW);
    expect((await restarted.inspect('BTCUSDT', false, 'bybit', false)).snapshot?.sampleCount).toBe(1);
    serial++;
    expect((await restarted.inspect('BTCUSDT', false, 'bybit', true)).snapshot).toMatchObject({ sampleCount: 2, halfSpreadBps: 37.5, venue: 'bybit', asOf: NOW });
    expect((await restarted.inspect('BTCUSDT', true, 'bybit', false)).snapshot).toBeNull();
    const resolved = await restarted.forBacktest([resolveInstrument('BTCUSDT')], [feed('BTCUSDT', 'bybit')], undefined);
    expect(observe).toHaveBeenCalledTimes(3);
    expect(resolved.report.bySymbol[0]).toMatchObject({ source: 'public-book snapshot', venue: 'bybit', sampleCount: 2 });
  });

  it('warns about a stale alternate venue and reports outages and unsupported instruments', async () => {
    const observe = vi.fn(async (_market: BookMarket, venue: BookVenue) => {
      if (venue === 'binance') throw new Error('HTTP 451');
      return book(venue, NOW - 8 * DAY);
    });
    const service = new ResearchCostService(observe, () => NOW);
    const resolved = await service.forBacktest([resolveInstrument('ETHUSDT'), resolveInstrument('SPY')], [feed('ETHUSDT', 'binance')], undefined);
    expect(resolved.report.bySymbol).toEqual([
      expect.objectContaining({ symbol: 'ETHUSDT', source: 'public-book snapshot', venue: 'bybit' }),
      expect.objectContaining({ symbol: 'SPY', source: 'static default' }),
    ]);
    expect(resolved.report.warnings.join(' ')).toMatch(/binance.*unavailable.*451/);
    expect(resolved.report.warnings.join(' ')).toMatch(/older than 7 days/);
    expect(resolved.report.warnings.join(' ')).toMatch(/differs from bar venue.*binance/);
    const offline = new ResearchCostService(async () => { throw new Error('all feeds unavailable'); }, () => NOW);
    expect((await offline.forBacktest([resolveInstrument('SUIUSDT')], [], undefined)).report).toMatchObject({
      bySymbol: [{ symbol: 'SUIUSDT', source: 'static default' }],
      warnings: [expect.stringContaining('binance'), expect.stringContaining('bybit')],
    });
  });

  it('applies a public curve to fills, freezes it for replay and prioritizes saved route calibration', async () => {
    let sampled = book('binance');
    const observe = vi.fn(async () => sampled);
    const service = new ResearchCostService(observe, () => NOW);
    const candles = Array.from({ length: 65 }, (_, i) => {
      const price = 100 + Math.sin(i / 7);
      return { time: 1_700_000_000 + i * DAY, open: price, close: price, high: price + 1, low: price - 1, volume: 100_000 };
    });
    const hub = { getCandles: async () => ({ source: 'binance', venue: 'binance', candles }) } as any;
    const backtests = new BacktestService(hub, undefined, service);
    const base = { strategy: 'buy-and-hold', tf: '1d', symbol: 'SOLUSDT', config: { balance: 1000, dividends: false, financing: false } };
    const baseline = await backtests.run({ ...base, config: { ...base.config, impact: false, spread: 0 } }, 'costs-static');
    const calibrated = await backtests.run(base, 'costs-public');
    expect(baseline.costs.bySymbol[0].source).toBe('static default');
    expect(calibrated.costs.bySymbol[0]).toMatchObject({ source: 'public-book snapshot', sampleCount: 1, asOf: NOW, venue: 'binance' });
    expect(calibrated.result.metrics.rejectedOrders).toBe(0);
    expect(calibrated.result.trades[0].entryPrice).toBeGreaterThan(baseline.result.trades[0].entryPrice + 1);
    expect(calibrated.manifest.replayInputHash).not.toBe(baseline.manifest.replayInputHash);
    expect(calibrated.manifest.dataHash).toBe(baseline.manifest.dataHash);

    sampled = book('binance', NOW, '2', 40);
    await service.inspect('SOLUSDT', false, undefined, true);
    const replay = await backtests.replay('costs-public');
    expect(replay.match).toBe(true);
    expect(replay.costs).toEqual(calibrated.costs);

    try {
      repo.kvSet('calibration', { crypto: 8 });
      observe.mockClear();
      const routed = await backtests.run(base, 'costs-route');
      expect(routed.costs.bySymbol[0]).toMatchObject({ source: 'calibrated-route', extraSlippageBps: 8 });
      expect(routed.result.config.calibration.crypto).toBe(8);
      expect(observe).not.toHaveBeenCalled();
      const optedOut = await backtests.run({ ...base, calibrated: false }, 'costs-public-override');
      expect(optedOut.costs.bySymbol[0]).toMatchObject({ source: 'public-book snapshot', sampleCount: 2 });
    } finally {
      repo.kvSet('calibration', {});
    }
  }, 30_000);
});
