import { describe, expect, it } from 'vitest';
import { Broker, DEFAULT_SETTINGS } from '@trader/engine';
import { type Account, type Candle, type Quote, TapeBuilder, type TickTape, aggregateTape, archiveSeconds, levelDepthFromTape, parseAggTradesCsv, resolveInstrument } from '@trader/shared';
import { runBacktest, type Strategy } from '../src/index.ts';

const H = 3600;
const T0 = Date.UTC(2026, 0, 5) / 1000;

function tape(prints: [number, number, number, boolean][], merge = true): TickTape {
  const b = new TapeBuilder('BTCUSDT', 'test', merge);
  for (const [t, p, q, buy] of prints) b.push(t, p, q, buy);
  return b.build();
}

describe('tick tapes', () => {
  it('parses Binance aggTrades CSV (µs timestamps, header, aggressor side)', () => {
    const csv = [
      'agg_trade_id,price,quantity,first_trade_id,last_trade_id,transact_time,is_buyer_maker,is_best_match',
      '1,60000.00,0.5,10,11,1795651200077704,True,True',
      '2,60000.01,0.25,12,12,1795651200345017,False,True',
      '3,60000.01,0.25,13,13,1795651200445017,False,True', // merges into the previous step
    ].join('\n');
    const b = new TapeBuilder('BTCUSDT', 'test');
    expect(parseAggTradesCsv(csv, b)).toBe(3);
    const t = b.build();
    expect(t.length).toBe(2);
    expect(t.time[0]).toBeCloseTo(1795651200.077704, 6);
    expect(t.buy[0]).toBe(0); // buyer was maker → seller aggressed
    expect(t.buy[1]).toBe(1);
    expect(t.qty[1]).toBeCloseTo(0.5, 12);
    expect(archiveSeconds(1735689600123)).toBeCloseTo(1735689600.123, 6); // pre-2025 millisecond files
  });

  it('aggregating prints reproduces each bar exactly, and merging never crosses a minute boundary', () => {
    const prints: [number, number, number, boolean][] = [];
    let p = 100;
    for (let i = 0; i < 5000; i++) {
      p = Math.round((p + Math.sin(i * 0.37) * 0.05 + (i % 7 === 0 ? -0.03 : 0.01)) * 100) / 100;
      prints.push([T0 + i * 2.9, p, 0.01 + (i % 5) * 0.001, i % 3 !== 0]);
    }
    // a same-price, same-side pair straddling the hour boundary must stay in its own bars
    prints.push([T0 + 3 * H - 0.2, 101.5, 1, true], [T0 + 3 * H + 0.1, 101.5, 2, true]);
    prints.sort((a, b) => a[0] - b[0]);
    const expected = new Map<number, Candle>();
    for (const [t, px, q] of prints) {
      const bt = Math.floor(t / H) * H;
      const c = expected.get(bt);
      if (!c) expected.set(bt, { time: bt, open: px, high: px, low: px, close: px, volume: q });
      else Object.assign(c, { high: Math.max(c.high, px), low: Math.min(c.low, px), close: px, volume: c.volume! + q });
    }
    for (const merge of [false, true]) {
      const bars = aggregateTape(tape(prints, merge), H);
      expect(bars.length).toBe(expected.size);
      for (const b of bars) {
        const e = expected.get(b.time)!;
        expect([b.open, b.high, b.low, b.close]).toEqual([e.open, e.high, e.low, e.close]);
        expect(b.volume).toBeCloseTo(e.volume!, 9);
      }
    }
  });

  it('infers level depth from levels the price traded through', () => {
    // sellers eat 3 at 100.00, price drops; 5 at 99.99, drops; buyers lift 1 at 100.02, price rises
    const t = tape([
      [T0, 100, 1, false],
      [T0 + 1, 100, 2, false],
      [T0 + 2, 99.99, 5, false],
      [T0 + 3, 99.98, 0.5, true],
      [T0 + 4, 100.02, 1, true],
      [T0 + 5, 100.05, 1, true],
    ]);
    // exhausted visits: 100 (3, sellers then down), 99.99 (5, sellers then down), 99.98 (0.5, buyers then up),
    // 100.02 (1, buyers then up) → median of [0.5, 1, 3, 5] = 2
    expect(levelDepthFromTape(t, 0, t.length)).toBe(2);
  });
});

function broker() {
  const account: Account = { id: 'a', name: 'a', mode: 'replay', startingBalance: 1e6, balance: 1e6, createdAt: T0, settings: { ...DEFAULT_SETTINGS, slippage: 'off', queue: { factor: 1 } } };
  let n = 0;
  return new Broker({ account }, { instrument: (s) => resolveInstrument(s), rng: () => 0.5, idGen: (p) => `${p}${++n}` });
}
const print = (price: number, qty: number, aggressor: 'buy' | 'sell', dt: number, levelDepth = 2): Quote => ({
  symbol: 'BTCUSDT', bid: price, ask: price, last: price, time: T0 + dt, kind: 'path', synthSpread: true, tradeQty: qty, aggressor, levelDepth,
});

describe('limit queue model (tick replay)', () => {
  it('waits for the queue ahead plus its own size to trade at its price', () => {
    const b = broker();
    b.onQuote({ symbol: 'BTCUSDT', bid: 60010, ask: 60010, last: 60010, time: T0, kind: 'path' });
    const o = b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'limit', price: 60000, qty: 1 });
    b.onQuote(print(60005, 3, 'sell', 1)); // queue ahead fixed now: 1 × depth 2
    expect(o.queueAhead).toBe(2);
    b.onQuote(print(60000, 1.5, 'sell', 2));
    b.onQuote(print(60000, 5, 'buy', 3)); // buyers at 60000 don't consume a resting bid
    expect(o.status).toBe('open');
    b.onQuote(print(60000, 1, 'sell', 4)); // 2.5 traded < 2 ahead + 1 own
    expect(o.status).toBe('open');
    b.onQuote(print(60000, 0.6, 'sell', 5)); // 3.1 ≥ 3
    expect(o.status).toBe('filled');
    expect(o.avgFillPrice).toBe(60000);
  });

  it('a print through the price fills at once; re-pricing goes to the back of the new queue', () => {
    const b = broker();
    b.onQuote({ symbol: 'BTCUSDT', bid: 60010, ask: 60010, last: 60010, time: T0, kind: 'path' });
    const o = b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'limit', price: 60000, qty: 1 });
    b.onQuote(print(60000, 2.5, 'sell', 1));
    expect(o.queueTraded).toBe(2.5);
    b.modifyOrder(o.id, { price: 59990 });
    expect(o.queueTraded).toBe(0); // re-armed on the next print
    b.onQuote(print(59989.99, 0.01, 'sell', 2));
    expect(o.status).toBe('filled');
  });
});

describe('tick replay in the backtester', () => {
  // flat hourly bars; bar 12 spans 80..120 and closes flat. Bar mode visits the low first (stop);
  // the prints say the high came first (target).
  const bars: Candle[] = Array.from({ length: 30 }, (_, i) => ({ time: T0 + i * H, open: 100, high: 100, low: 100, close: 100, volume: 1e9 }));
  bars[12] = { ...bars[12], high: 120, low: 80 };
  const prints: [number, number, number, boolean][] = [];
  for (let i = 0; i < 30; i++) prints.push([T0 + i * H + 1, 100, 1, true], [T0 + i * H + 3599, 100, 1, false]);
  const t12 = T0 + 12 * H;
  prints.push([t12 + 600, 110, 1, true], [t12 + 900, 120, 1, true], [t12 + 1800, 100, 1, false], [t12 + 2400, 80, 1, false]);
  prints.sort((a, b) => a[0] - b[0]);
  const s: Strategy = { name: 't', description: '', params: {}, warmup: () => 1, onBar: (ctx) => ctx.i === 10 && ctx.buy({ stop: 90, target: 110 }) };
  const cfg = { slippage: 'off' as const, spread: 0, impact: false };

  it('real prints decide which of stop and target came first', () => {
    const plain = runBacktest(bars, s, { symbol: 'BTCUSDT', tf: '1h', config: cfg });
    const ticked = runBacktest(bars, s, { symbol: 'BTCUSDT', tf: '1h', config: { ...cfg, ticks: tape(prints), queueFactor: 0 } });
    expect(plain.trades[0].exitReason).toBe('sl');
    expect(ticked.trades[0].exitReason).toBe('tp');
    expect(ticked.config.ticks?.bars).toBe(30);
    expect(ticked.warnings.join(' ')).not.toMatch(/both the stop and the target/);
  });

  it('a target that is only touched by a small print is not filled under the queue model', () => {
    const p2 = prints.map((x) => (x[1] === 110 ? ([x[0], 110, 0.0001, x[3]] as typeof x) : x)).filter((x) => x[1] !== 120);
    // high 110 by a tiny print, then the low: with a 1-unit position the target needs ≥1 unit traded at 110
    const b2 = bars.map((c, i) => (i === 12 ? { ...c, high: 110 } : c));
    const r = runBacktest(b2, s, { symbol: 'BTCUSDT', tf: '1h', config: { ...cfg, ticks: tape(p2), queueFactor: 0 } });
    expect(r.trades[0].exitReason).toBe('sl');
  });

  it('reports bars the tape does not cover', () => {
    const half = tape(prints.filter((x) => x[0] < T0 + 15 * H));
    const r = runBacktest(bars, s, { symbol: 'BTCUSDT', tf: '1h', config: { ...cfg, ticks: half } });
    expect(r.warnings.join(' ')).toMatch(/covered 15 of 30 bars/);
  });
});
