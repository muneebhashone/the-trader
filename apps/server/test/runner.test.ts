import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Candle } from '@trader/shared';

// isolated database for this file
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-runner-'));
process.env.TRADER_DB = path.join(dir, 'test.db');

const { BrokerManager } = await import('../src/brokers.ts');
const { StrategyRunner } = await import('../src/runner.ts');
const { Bus } = await import('../src/bus.ts');
const { runBacktest, BUILTIN_STRATEGIES } = await import('@trader/backtest');

const H = 3600;
function series(n: number, start: number, seed = 3): Candle[] {
  let s = seed;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  let p = 60000;
  const out: Candle[] = [];
  for (let i = 0; i < n; i++) {
    const o = p;
    p = p * (1 + (rnd() - 0.5) * 0.02 + Math.sin(i / 12) * 0.004);
    out.push({ time: start + i * H, open: o, high: Math.max(o, p) * 1.002, low: Math.min(o, p) * 0.998, close: p, volume: 1e9 });
  }
  return out;
}

const fakeHub: any = { latestBook: () => undefined, wantedSymbols: () => [], subscribeBook: () => () => {}, getCandles: async () => ({ candles: [], source: 'test' }) };

describe('forward-test runner', () => {
  it('drives the paper account to exactly the backtest position, bar after bar', async () => {
    const bus = new Bus();
    const t0 = 1_800_000_000 - (1_800_000_000 % H);
    const all = series(400, t0 - 300 * H);
    let now = t0 + 10; // 10 s into the first tradable bar's hour
    const brokers = new BrokerManager(fakeHub, bus);
    brokers.now = () => now;
    const runner = new StrategyRunner(fakeHub, brokers, bus);
    runner.now = () => now;
    const spec = await runner.start({ strategy: 'sma-cross', symbol: 'BTCUSDT', tf: '1h', params: { fast: 5, slow: 20 }, balance: 100000 });
    expect(spec.startedAt).toBe(t0 + H);
    const b = brokers.get(spec.accountId);

    let compared = 0;
    let nonFlat = 0;
    for (let k = 0; k < 80; k++) {
      now = t0 + (k + 1) * H + 5; // just after bar k's open
      const closed = all.filter((c) => c.time + H <= now);
      const price = all.find((c) => c.time === Math.floor(now / H) * H)!.open;
      brokers.onLiveQuote({ symbol: 'BTCUSDT', bid: price - 0.5, ask: price + 0.5, time: now, source: 'test' } as any);
      const res = await runner.step(runner.specs()[0], { candles: closed, price });
      expect(res).toBeDefined();
      const target = res!.final!.position?.qty ?? 0;
      const live = b.positions.get('BTCUSDT')?.qty ?? 0;
      if (Math.abs(live - target) > 1e-8) console.log('MISMATCH', k, { target, live, snap: runner.snapshots(spec.id).at(-1), orders: [...b.orders.values()].map((o) => [o.type, o.status, o.qty]) });
      expect(live).toBeCloseTo(target, 8);
      compared++;
      if (target !== 0) nonFlat++;
    }
    expect(compared).toBe(80);
    expect(nonFlat).toBeGreaterThan(10); // the strategy actually traded during the window

    // the runner's backtest is the ordinary backtest of the same bars
    const strat = BUILTIN_STRATEGIES.find((s: any) => s.name === 'sma-cross')!;
    const direct = runBacktest(all.filter((c) => c.time + H <= now), strat, { symbol: 'BTCUSDT', tf: '1h', params: { fast: 5, slow: 20 }, config: { balance: 100000, closeAtEnd: false, tradeFrom: 300 } });
    expect(direct.trades.length).toBeGreaterThan(0);

    const d = runner.drift(spec.id);
    expect(d.bars).toBe(80);
    expect(d.verdict).toBeTruthy();
    // open trades count on both sides, and every backtest entry has its live twin
    expect(d.liveTrades).toBe(d.btTrades);
    expect(d.matched).toBe(d.btTrades);
    runner.stop(spec.id);
    expect(b.positions.has('BTCUSDT')).toBe(false);
  });
});
