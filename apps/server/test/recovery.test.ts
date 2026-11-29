/**
 * Recovery drills: kill the server at the worst moment and check that a restart neither loses nor duplicates
 * anything. "Crash" = drop the BrokerManager without letting any timer run, then build a fresh one on the same
 * database, as a real restart would.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-recovery-'));
process.env.TRADER_DB = path.join(dir, 'test.db');

const { BrokerManager } = await import('../src/brokers.ts');
const { Bus } = await import('../src/bus.ts');
const repo = await import('../src/repo.ts');

const fakeHub: any = { latestBook: () => undefined, wantedSymbols: () => [], subscribeBook: () => () => {}, getCandles: async () => ({ candles: [], source: 'test' }) };
const T0 = 1_800_000_000;

function boot(now: { t: number }) {
  const m = new BrokerManager(fakeHub, new Bus());
  m.now = () => now.t;
  m.init();
  return m;
}
const quote = (m: any, t: number, px = 60000) => m.onLiveQuote({ symbol: 'BTCUSDT', bid: px - 0.5, ask: px + 0.5, last: px, time: t, source: 'test' });

describe('recovery drills', () => {
  it('a crash in the middle of a TWAP neither loses nor repeats a slice', () => {
    const now = { t: T0 };
    let m: any = boot(now);
    const acc = m.create('Drill', 'live', 1_000_000, true, { rules: { enabled: false } as any });
    const b = m.get(acc.id);
    quote(m, now.t);
    const algo = b.placeAlgo({ symbol: 'BTCUSDT', side: 'buy', qty: 1, style: 'twap', durationSec: 600, slices: 10 });
    for (let k = 1; k <= 4; k++) {
      now.t = T0 + k * 60 + 1;
      quote(m, now.t);
    }
    const filledBefore = m.get(acc.id).algos.get(algo.id).filledQty;
    const posBefore = m.get(acc.id).positions.get('BTCUSDT')?.qty ?? 0;
    expect(filledBefore).toBeGreaterThan(0);
    expect(posBefore).toBeCloseTo(filledBefore, 8);

    // crash: no timers run, nothing flushed beyond what was written synchronously
    m = boot(now);
    const b2 = m.get(acc.id);
    expect(b2.positions.get('BTCUSDT')?.qty ?? 0).toBeCloseTo(posBefore, 8);
    expect(b2.algos.get(algo.id)?.filledQty).toBeCloseTo(filledBefore, 8); // the algo knows what it already did

    // finish the schedule after the restart
    for (let k = 5; k <= 12; k++) {
      now.t = T0 + k * 60 + 1;
      quote(m, now.t);
    }
    const done = b2.algos.get(algo.id);
    expect(done.filledQty).toBeCloseTo(1, 8);
    expect(b2.positions.get('BTCUSDT')!.qty).toBeCloseTo(1, 8); // exactly the parent quantity: no slice twice
    const fills = repo.recentFills(acc.id).filter((f: any) => f.symbol === 'BTCUSDT');
    expect(fills.reduce((a: number, f: any) => a + f.qty, 0)).toBeCloseTo(1, 8);
  });

  it('a crash right after a trade keeps the trading-rule counters (no way round the daily limit)', () => {
    const now = { t: T0 + 86400 * 3 };
    let m: any = boot(now);
    const acc = m.create('Rules', 'live', 100_000, true, { rules: { enabled: true, requireStop: false, maxRiskPct: 0, maxDailyLossPct: 0, maxTradesPerDay: 1, cooldownAfterLosses: 0, cooldownMinutes: 0 } });
    quote(m, now.t);
    m.get(acc.id).placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 0.01 });
    m.get(acc.id).closePosition('BTCUSDT');
    m = boot(now); // crash
    quote(m, now.t + 1);
    expect(() => m.get(acc.id).placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 0.01 })).toThrow(/trades today/);
  });

  it('a restart does not re-fill an order that already filled', () => {
    const now = { t: T0 + 86400 * 6 };
    let m: any = boot(now);
    const acc = m.create('Fills', 'live', 100_000, true, { rules: { enabled: false } as any });
    quote(m, now.t);
    m.get(acc.id).placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'limit', price: 59990, qty: 0.1 });
    now.t += 5;
    quote(m, now.t, 59980); // trades through the limit: fills
    const qty = m.get(acc.id).positions.get('BTCUSDT')!.qty;
    m = boot(now); // crash
    now.t += 5;
    quote(m, now.t, 59970);
    expect(m.get(acc.id).positions.get('BTCUSDT')!.qty).toBeCloseTo(qty, 8);
    expect([...m.get(acc.id).orders.values()].filter((o: any) => o.status === 'open')).toHaveLength(0);
  });
});
