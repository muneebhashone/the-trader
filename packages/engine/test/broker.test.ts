import { describe, expect, it } from 'vitest';
import { Broker, type BrokerOptions, DEFAULT_RULES, DEFAULT_SETTINGS, OrderError, sizeForRisk, riskReward, liquidationPrice } from '../src/index.ts';
import { resolveInstrument, type Account, type BrokerEvent, type Instrument, type Quote, zonedToUtc } from '@trader/shared';

let n = 0;
function makeBroker(opts: { balance?: number; mode?: 'live' | 'replay'; slippage?: 'off' | 'realistic' | 'harsh'; swaps?: boolean; overrides?: Record<string, Partial<Instrument>>; book?: BrokerOptions['book'] } = {}) {
  const account: Account = {
    id: 'acc1',
    name: 'Test',
    mode: opts.mode ?? 'replay',
    startingBalance: opts.balance ?? 10000,
    balance: opts.balance ?? 10000,
    createdAt: 0,
    settings: { ...DEFAULT_SETTINGS, slippage: opts.slippage ?? 'off', swaps: opts.swaps ?? true, defaultLeverage: { crypto: 1, forex: 100, stock: 1, commodity: 10 } },
  };
  const events: BrokerEvent[] = [];
  const instrument = (sym: string) => ({ ...resolveInstrument(sym), ...(opts.overrides?.[resolveInstrument(sym).symbol] ?? {}) });
  const b = new Broker({ account }, { instrument, book: opts.book, rng: () => 0.5, idGen: (p) => `${p}${++n}` });
  b.on((e) => events.push(e));
  return { b, events };
}

// Tuesday 2025-03-04 14:00 UTC (all markets open)
const T0 = Date.UTC(2025, 2, 4, 14, 0) / 1000;
const q = (symbol: string, bid: number, ask: number, dt = 0, kind: Quote['kind'] = 'live'): Quote => ({ symbol, bid, ask, last: (bid + ask) / 2, time: T0 + dt, kind });

describe('market orders & fees', () => {
  it('settles a replay position at the exact assumed zero price and forbids live settlement', () => {
    const { b, events } = makeBroker({ slippage: 'harsh' });
    b.onQuote(q('SPY', 99.9, 100.1, 0, 'path'));
    b.placeOrder({ symbol: 'SPY', side: 'buy', type: 'market', qty: 10 });
    const entry = b.positions.get('SPY')!.avgPrice;
    const before = b.account.balance;
    const order = b.settleReplayPosition('SPY', 0, T0 + 60);
    expect(order.avgFillPrice).toBe(0);
    expect(b.positions.has('SPY')).toBe(false);
    expect(b.account.balance).toBeCloseTo(before - entry * 10 - b.fee(resolveInstrument('SPY'), 'sell', 10, 0, 'taker'), 8);
    expect(events.some((e) => e.type === 'trade_closed')).toBe(true);
    const live = makeBroker({ mode: 'live' }).b;
    expect(() => live.settleReplayPosition('SPY', 0, T0 + 60)).toThrow(/only in replay/);
  });
  it('buys at ask, pays taker fee, realizes PnL on close at bid', () => {
    const { b } = makeBroker();
    b.onQuote(q('BTCUSDT', 50000, 50010));
    const o = b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 0.1 });
    expect(o.status).toBe('filled');
    expect(o.avgFillPrice).toBe(50010);
    const fee1 = 50010 * 0.1 * 0.0005;
    expect(b.account.balance).toBeCloseTo(10000 - fee1, 6);
    const pos = b.positions.get('BTCUSDT')!;
    expect(pos.qty).toBeCloseTo(0.1);
    b.onQuote(q('BTCUSDT', 51000, 51010, 60));
    expect(b.summary().unrealizedPnl).toBeCloseTo((51000 - 50010) * 0.1, 6);
    b.closePosition('BTCUSDT');
    const fee2 = 51000 * 0.1 * 0.0005;
    expect(b.account.balance).toBeCloseTo(10000 - fee1 - fee2 + 99, 6);
    expect(b.positions.size).toBe(0);
  });

  it('walks the real order book for market orders (size-weighted price)', () => {
    const book = () => ({
      time: Date.now(),
      asks: [{ price: 50010, qty: 0.05 }, { price: 50020, qty: 0.05 }, { price: 50050, qty: 1 }],
      bids: [{ price: 50000, qty: 0.05 }, { price: 49990, qty: 1 }],
    });
    const { b } = makeBroker({ slippage: 'realistic', book });
    b.onQuote(q('BTCUSDT', 50000, 50010));
    const o = b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 0.1 });
    expect(o.avgFillPrice!).toBeCloseTo(50015, 6); // half at 50010, half at 50020
    const s2 = b.placeOrder({ symbol: 'BTCUSDT', side: 'sell', type: 'market', qty: 0.1 });
    expect(s2.avgFillPrice!).toBeCloseTo(49995, 6);
  });

  it('without a depth feed fills at exactly the real bid/ask (no random slippage)', () => {
    const { b } = makeBroker({ slippage: 'realistic' });
    b.onQuote(q('BTCUSDT', 50000, 50010));
    expect(b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 0.1 }).avgFillPrice).toBe(50010);
    expect(b.placeOrder({ symbol: 'BTCUSDT', side: 'sell', type: 'market', qty: 0.1 }).avgFillPrice).toBe(50000);
  });

  it('rejects invalid input', () => {
    const { b } = makeBroker();
    b.onQuote(q('BTCUSDT', 50000, 50010));
    expect(() => b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 0 })).toThrow(OrderError);
    expect(() => b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'limit', qty: 0.1 })).toThrow(/Limit price/);
    expect(() => b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 0.1, stopLoss: 51000 })).toThrow(/below/);
  });

  it('rejects orders that need more margin than available', () => {
    const { b } = makeBroker({ balance: 1000 });
    b.onQuote(q('BTCUSDT', 50000, 50010));
    expect(() => b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 0.1 })).toThrow(/Insufficient margin/);
    const o = b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 0.1, leverage: 10 });
    expect(o.status).toBe('filled');
    expect(b.summary().usedMargin).toBeCloseTo((50000 * 0.1) / 10, 0);
  });
});

describe('limit and stop orders', () => {
  it('fills a resting buy limit at the limit price as maker', () => {
    const { b, events } = makeBroker();
    b.onQuote(q('ETHUSDT', 3000, 3001));
    const o = b.placeOrder({ symbol: 'ETHUSDT', side: 'buy', type: 'limit', price: 2950, qty: 1 });
    expect(o.status).toBe('open');
    b.onQuote(q('ETHUSDT', 2960, 2961, 10));
    expect(b.orders.has(o.id)).toBe(true);
    b.onQuote(q('ETHUSDT', 2940, 2941, 20));
    const fill = events.find((e) => e.type === 'fill');
    expect(fill && fill.type === 'fill' && fill.fill.price).toBe(2950);
    expect(fill && fill.type === 'fill' && fill.fill.liquidity).toBe('maker');
  });

  it('marketable limit fills at the better ask as taker', () => {
    const { b } = makeBroker();
    b.onQuote(q('ETHUSDT', 3000, 3001));
    const o = b.placeOrder({ symbol: 'ETHUSDT', side: 'buy', type: 'limit', price: 3100, qty: 1 });
    expect(o.status).toBe('filled');
    expect(o.avgFillPrice).toBe(3001);
  });

  it('IOC limit that cannot fill is cancelled', () => {
    const { b } = makeBroker();
    b.onQuote(q('ETHUSDT', 3000, 3001));
    const o = b.placeOrder({ symbol: 'ETHUSDT', side: 'buy', type: 'limit', price: 2900, qty: 1, tif: 'IOC' });
    expect(o.status).toBe('cancelled');
  });

  it('stop fills through a gap at the worse open price', () => {
    const { b } = makeBroker();
    b.onQuote(q('AAPL', 200, 200.02));
    b.placeOrder({ symbol: 'AAPL', side: 'buy', type: 'market', qty: 10 });
    const sl = b.placeOrder({ symbol: 'AAPL', side: 'sell', type: 'stop', stopPrice: 195, qty: 10, reduceOnly: true, kind: 'sl' });
    b.onQuote(q('AAPL', 185, 185.02, 86400, 'open')); // gap down overnight
    expect(sl.status).toBe('filled');
    expect(sl.avgFillPrice).toBe(185);
  });

  it('stop-limit triggers then rests as a limit', () => {
    const { b } = makeBroker();
    b.onQuote(q('SOLUSDT', 100, 100.01));
    const o = b.placeOrder({ symbol: 'SOLUSDT', side: 'buy', type: 'stop_limit', stopPrice: 105, price: 105.5, qty: 1 });
    b.onQuote(q('SOLUSDT', 106, 106.01, 1));
    expect(o.triggered).toBe(true);
    expect(o.status).toBe('open');
    b.onQuote(q('SOLUSDT', 105.2, 105.21, 2));
    expect(o.status).toBe('filled');
    expect(o.avgFillPrice).toBeCloseTo(105.21);
  });

  it('trailing stop follows price and triggers on pullback', () => {
    const { b } = makeBroker();
    b.onQuote(q('SOLUSDT', 100, 100));
    b.placeOrder({ symbol: 'SOLUSDT', side: 'buy', type: 'market', qty: 1 });
    const ts = b.placeOrder({ symbol: 'SOLUSDT', side: 'sell', type: 'trailing_stop', trailAmount: 5, qty: 1, reduceOnly: true });
    b.onQuote(q('SOLUSDT', 120, 120, 1));
    expect(ts.stopPrice).toBe(115);
    b.onQuote(q('SOLUSDT', 116, 116, 2));
    expect(ts.status).toBe('open');
    b.onQuote(q('SOLUSDT', 114.9, 114.9, 3));
    expect(ts.status).toBe('filled');
    expect(b.positions.size).toBe(0);
  });

  it('OCO: one fills, the other is cancelled', () => {
    const { b } = makeBroker();
    b.onQuote(q('BTCUSDT', 50000, 50000));
    const a = b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'stop', stopPrice: 51000, qty: 0.01, ocoGroup: 'g1' });
    const c = b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'limit', price: 49000, qty: 0.01, ocoGroup: 'g1' });
    b.onQuote(q('BTCUSDT', 51000, 51001, 1));
    expect(a.status).toBe('filled');
    expect(c.status).toBe('cancelled');
  });

  it('DAY orders expire at the session end', () => {
    const { b } = makeBroker();
    b.onQuote(q('AAPL', 200, 200.02));
    const o = b.placeOrder({ symbol: 'AAPL', side: 'buy', type: 'limit', price: 150, qty: 1, tif: 'DAY' });
    b.onQuote(q('AAPL', 201, 201.02, 8 * 3600)); // past 16:00 NY (21:00 UTC)
    expect(o.status).toBe('expired');
  });
});

describe('brackets, R-multiples and journal flags', () => {
  it('stop loss hit => R = -1 (no fees/slippage), TP cancelled', () => {
    const { b, events } = makeBroker();
    b.onQuote(q('ETHUSDT', 3000, 3000));
    // fee-free comparison: use forex-like zero fee instrument? ETH has fees; compute expectation including fees
    b.placeOrder({ symbol: 'ETHUSDT', side: 'buy', type: 'market', qty: 1, stopLoss: 2900, takeProfit: 3200 });
    const protective = [...b.orders.values()];
    expect(protective.map((o) => o.kind).sort()).toEqual(['sl', 'tp']);
    b.onQuote(q('ETHUSDT', 2899, 2899, 60));
    const closed = events.find((e) => e.type === 'trade_closed');
    expect(closed?.type).toBe('trade_closed');
    if (closed?.type === 'trade_closed') {
      expect(closed.trade.exitReason).toBe('sl');
      expect(closed.trade.initialRisk).toBeCloseTo(100);
      expect(closed.trade.rMultiple!).toBeCloseTo((-101 - 3000 * 0.0005 - 2899 * 0.0005) / 100, 4); // live tick fills at the market (2899)
    }
    expect(b.orders.size).toBe(0);
  });

  it('take profit hit on EUR/USD gives +2R with zero commission', () => {
    const { b, events } = makeBroker();
    b.onQuote(q('EURUSD', 1.1, 1.1));
    b.placeOrder({ symbol: 'EURUSD', side: 'buy', type: 'market', qty: 10000, stopLoss: 1.095, takeProfit: 1.11 });
    b.onQuote(q('EURUSD', 1.1101, 1.1101, 60));
    const closed = events.find((e) => e.type === 'trade_closed');
    if (closed?.type !== 'trade_closed') throw new Error('not closed');
    expect(closed.trade.exitReason).toBe('tp');
    expect(closed.trade.pnl).toBeCloseTo(100, 6);
    expect(closed.trade.rMultiple).toBeCloseTo(2, 6);
  });

  it('flags: no stop, stop moved away, risk over 2%, revenge size', () => {
    const { b, events } = makeBroker();
    b.onQuote(q('EURUSD', 1.1, 1.1));
    b.placeOrder({ symbol: 'EURUSD', side: 'buy', type: 'market', qty: 10000 });
    b.onQuote(q('EURUSD', 1.09, 1.09, 60));
    b.closePosition('EURUSD');
    const t1 = events.filter((e) => e.type === 'trade_closed')[0];
    if (t1?.type !== 'trade_closed') throw new Error();
    expect(t1.trade.flags).toContain('no_stop');
    expect(t1.trade.pnl).toBeLessThan(0);

    b.placeOrder({ symbol: 'EURUSD', side: 'buy', type: 'market', qty: 300000, stopLoss: 1.08 });
    const tr = [...b.trades.values()][0];
    expect(tr.flags).toContain('revenge_size');
    expect(tr.flags).toContain('risk_over_2pct'); // 0.01 * 300000 = 3000 USD risk
    const sl = [...b.orders.values()].find((o) => o.kind === 'sl')!;
    b.modifyOrder(sl.id, { stopPrice: 1.07 });
    expect(tr.flags).toContain('stop_moved_away');
  });

  it('partial close shrinks protective orders', () => {
    const { b } = makeBroker();
    b.onQuote(q('EURUSD', 1.1, 1.1));
    b.placeOrder({ symbol: 'EURUSD', side: 'buy', type: 'market', qty: 20000, stopLoss: 1.09 });
    b.closePosition('EURUSD', 10000);
    const sl = [...b.orders.values()].find((o) => o.kind === 'sl')!;
    expect(sl.qty).toBe(10000);
    expect(b.positions.get('EURUSD')!.qty).toBe(10000);
  });

  it('flips from long to short in one order', () => {
    const { b, events } = makeBroker();
    b.onQuote(q('EURUSD', 1.1, 1.1));
    b.placeOrder({ symbol: 'EURUSD', side: 'buy', type: 'market', qty: 10000 });
    b.placeOrder({ symbol: 'EURUSD', side: 'sell', type: 'market', qty: 30000 });
    expect(b.positions.get('EURUSD')!.qty).toBe(-20000);
    expect(events.filter((e) => e.type === 'trade_closed').length).toBe(1);
    expect(events.filter((e) => e.type === 'trade_opened').length).toBe(2);
  });
});

describe('currency conversion', () => {
  it('converts USD/JPY PnL to USD', () => {
    const { b } = makeBroker();
    b.onQuote(q('USDJPY', 150, 150));
    b.placeOrder({ symbol: 'USDJPY', side: 'buy', type: 'market', qty: 100000 });
    b.onQuote(q('USDJPY', 151, 151, 60));
    // 1 yen * 100000 = 100000 JPY = 662.25 USD at 151
    expect(b.summary().unrealizedPnl).toBeCloseTo(100000 / 151, 2);
  });

  it('position sizing for 1% risk', () => {
    const eur = resolveInstrument('EURUSD');
    const units = sizeForRisk(eur, 1.1, 1.095, 100);
    expect(units).toBe(20000);
    const btc = resolveInstrument('BTCUSDT');
    expect(sizeForRisk(btc, 50000, 49000, 100)).toBe(0.1);
    expect(riskReward('buy', 100, 95, 110)).toBe(2);
    expect(liquidationPrice('long', 100, 10, 0.5)).toBeCloseTo(95);
  });
});

describe('leverage and liquidation', () => {
  it('stop-out liquidates the losing position', () => {
    const { b, events } = makeBroker({ balance: 1000 });
    b.onQuote(q('BTCUSDT', 50000, 50000));
    b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 1, leverage: 100 });
    // margin = 500; equity 1000-25 fee. Drop 600 -> equity ~375 -> level ~ 0.76; drop 800 -> ~0.36 => liquidation
    b.onQuote(q('BTCUSDT', 49400, 49400, 1));
    expect(events.some((e) => e.type === 'margin_call')).toBe(true);
    expect(b.positions.size).toBe(1);
    b.onQuote(q('BTCUSDT', 49200, 49200, 2));
    expect(b.positions.size).toBe(0);
    const closed = events.find((e) => e.type === 'trade_closed');
    if (closed?.type !== 'trade_closed') throw new Error();
    expect(closed.trade.exitReason).toBe('liquidation');
    expect(closed.trade.flags).toContain('liquidated');
    expect(closed.trade.flags).toContain('high_leverage');
  });
});

describe('financing', () => {
  // OANDA-style schedule: Wed counts triple, weekend days 0
  const OANDA_DAYS = [0, 1, 1, 3, 1, 1, 0];

  it('charges forex swap at 17:00 New York using the live rate and weekday schedule', () => {
    const { b } = makeBroker({ overrides: { EURUSD: { financing: 'swap', swapLong: -0.0242, swapShort: 0.0041, swapDays: OANDA_DAYS } } });
    const tue = zonedToUtc(2025, 3, 4, 12, 0, 'America/New_York');
    b.onQuote({ symbol: 'EURUSD', bid: 1.1, ask: 1.1, last: 1.1, time: tue });
    b.placeOrder({ symbol: 'EURUSD', side: 'buy', type: 'market', qty: 100000 });
    const bal0 = b.account.balance;
    b.onQuote({ symbol: 'EURUSD', bid: 1.1, ask: 1.1, last: 1.1, time: tue + 6 * 3600 }); // Tue 18:00 NY
    const daily = 110000 * (-0.0242 / 365);
    expect(b.account.balance - bal0).toBeCloseTo(daily, 6);
    b.onQuote({ symbol: 'EURUSD', bid: 1.1, ask: 1.1, last: 1.1, time: tue + 30 * 3600 }); // Wed 18:00 NY: triple
    expect(b.account.balance - bal0).toBeCloseTo(daily * 4, 6);
  });

  it('charges nothing when no real financing rate is available', () => {
    const { b } = makeBroker();
    const tue = zonedToUtc(2025, 3, 4, 12, 0, 'America/New_York');
    b.onQuote({ symbol: 'EURUSD', bid: 1.1, ask: 1.1, last: 1.1, time: tue });
    b.placeOrder({ symbol: 'EURUSD', side: 'buy', type: 'market', qty: 100000 });
    const bal0 = b.account.balance;
    b.onQuote({ symbol: 'EURUSD', bid: 1.1, ask: 1.1, last: 1.1, time: tue + 30 * 3600 });
    expect(b.account.balance - bal0).toBe(0);
  });

  it('charges crypto funding only on leveraged positions, at the live rate', () => {
    const t = Date.UTC(2025, 2, 4, 7, 0) / 1000;
    const over = { BTCUSDT: { financing: 'funding' as const, fundingRate: 0.00005, fundingIntervalSec: 28800, nextFundingTime: Date.UTC(2025, 2, 4, 8, 0) / 1000 } };
    const { b } = makeBroker({ overrides: over });
    b.onQuote({ symbol: 'BTCUSDT', bid: 50000, ask: 50000, last: 50000, time: t });
    b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 0.1, leverage: 5 });
    const bal = b.account.balance;
    b.onQuote({ symbol: 'BTCUSDT', bid: 50000, ask: 50000, last: 50000, time: t + 3601 });
    expect(b.account.balance - bal).toBeCloseTo(-5000 * 0.00005, 6);

    const { b: spot } = makeBroker({ overrides: over });
    spot.onQuote({ symbol: 'BTCUSDT', bid: 50000, ask: 50000, last: 50000, time: t });
    spot.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 0.1 });
    const sb = spot.account.balance;
    spot.onQuote({ symbol: 'BTCUSDT', bid: 50000, ask: 50000, last: 50000, time: t + 3601 });
    expect(spot.account.balance - sb).toBe(0);
  });

  it('stock margin interest accrues on the borrowed portion, /360', () => {
    const { b } = makeBroker();
    const t = zonedToUtc(2025, 3, 4, 10, 0, 'America/New_York');
    b.onQuote({ symbol: 'AAPL', bid: 200, ask: 200, last: 200, time: t });
    b.placeOrder({ symbol: 'AAPL', side: 'buy', type: 'market', qty: 10, leverage: 2 });
    const bal = b.account.balance;
    b.onQuote({ symbol: 'AAPL', bid: 200, ask: 200, last: 200, time: t + 7 * 3600 }); // past 16:00 NY
    expect(b.account.balance - bal).toBeCloseTo(2000 * 0.5 * (-0.065 / 360), 6);
  });
});

describe('replay bars', () => {
  it('bullish bar path hits the stop (low) before the target (high)', () => {
    const { b, events } = makeBroker();
    b.onQuote(q('EURUSD', 1.1, 1.1));
    b.placeOrder({ symbol: 'EURUSD', side: 'buy', type: 'market', qty: 10000, stopLoss: 1.098, takeProfit: 1.103 });
    b.onBar('EURUSD', { time: T0 + 3600, open: 1.1, high: 1.104, low: 1.097, close: 1.103, volume: 0 }, 3600, 0);
    const closed = events.find((e) => e.type === 'trade_closed');
    if (closed?.type !== 'trade_closed') throw new Error();
    expect(closed.trade.exitReason).toBe('sl');
    expect(closed.trade.exitPrice).toBeCloseTo(1.098, 6);
  });

  it('flatten closes everything for replay end', () => {
    const { b } = makeBroker();
    b.onQuote(q('EURUSD', 1.1, 1.1));
    b.placeOrder({ symbol: 'EURUSD', side: 'buy', type: 'market', qty: 10000, stopLoss: 1.09 });
    b.flatten('replay_end');
    expect(b.positions.size).toBe(0);
    expect(b.orders.size).toBe(0);
  });
});

describe('market hours (live accounts)', () => {
  it('queues a stock market order while the market is closed', () => {
    const sat = Date.UTC(2025, 2, 8, 15, 0) / 1000;
    const account: Account = { id: 'a', name: 'L', mode: 'live', startingBalance: 10000, balance: 10000, createdAt: 0, settings: { ...DEFAULT_SETTINGS, slippage: 'off' } };
    let now = sat;
    const b = new Broker({ account }, { instrument: resolveInstrument, now: () => now });
    b.onQuote({ symbol: 'AAPL', bid: 200, ask: 200.02, last: 200, time: sat });
    const o = b.placeOrder({ symbol: 'AAPL', side: 'buy', type: 'market', qty: 1 });
    expect(o.status).toBe('open');
    now = Date.UTC(2025, 2, 10, 14, 31) / 1000; // Monday open
    b.onQuote({ symbol: 'AAPL', bid: 205, ask: 205.02, last: 205, time: now, kind: 'open' });
    expect(o.status).toBe('filled');
    expect(o.avgFillPrice).toBe(205.02);
  });
});

describe('serialization', () => {
  it('round-trips state', () => {
    const { b } = makeBroker();
    b.onQuote(q('EURUSD', 1.1, 1.1));
    b.placeOrder({ symbol: 'EURUSD', side: 'buy', type: 'market', qty: 10000, stopLoss: 1.09, takeProfit: 1.12 });
    const s = JSON.parse(JSON.stringify(b.serialize()));
    const b2 = new Broker(s, { instrument: resolveInstrument });
    expect(b2.positions.get('EURUSD')!.qty).toBe(10000);
    expect(b2.orders.size).toBe(2);
    b2.onQuote(q('EURUSD', 1.121, 1.121, 10));
    expect(b2.positions.size).toBe(0);
  });
});

describe('commodities', () => {
  it('oil: 1 lot = 1000 barrels, $1 move = $1000, perp funding every 8h', () => {
    const thu = zonedToUtc(2025, 3, 6, 12, 0, 'America/New_York'); // 17:00 UTC
    const { b } = makeBroker({ overrides: { USOIL: { financing: 'funding', fundingRate: 0.0001, fundingIntervalSec: 28800, nextFundingTime: Date.UTC(2025, 2, 7, 0, 0) / 1000 } } });
    b.onQuote({ symbol: 'USOIL', bid: 70, ask: 70, last: 70, time: thu });
    b.placeOrder({ symbol: 'USOIL', side: 'buy', type: 'market', qty: 1000, leverage: 10 });
    const pos = b.positions.get('USOIL')!;
    expect(b.positionMargin(pos)).toBeCloseTo(7000, 6);
    const bal0 = b.account.balance;
    b.onQuote({ symbol: 'USOIL', bid: 71, ask: 71, last: 71, time: thu + 3600 });
    expect(b.summary().unrealizedPnl).toBeCloseTo(1000, 6);
    expect(b.account.balance - bal0).toBe(0); // no funding before 00:00 UTC
    b.onQuote({ symbol: 'USOIL', bid: 71, ask: 71, last: 71, time: thu + 7 * 3600 + 1 }); // past 00:00 UTC
    expect(b.account.balance - bal0).toBeCloseTo(-71000 * 0.0001, 6);
  });

  it('cents-quoted grains: corn 450.00¢ → 460.00¢ on 1 lot (5000 bu) = +$500', () => {
    const { b } = makeBroker();
    const t = zonedToUtc(2025, 3, 4, 10, 0, 'America/Chicago');
    b.onQuote({ symbol: 'CORN', bid: 450, ask: 450, last: 450, time: t });
    b.placeOrder({ symbol: 'CORN', side: 'buy', type: 'market', qty: 5000, leverage: 10 });
    expect(b.notionalUsd(resolveInstrument('CORN'), 5000, 450)).toBeCloseTo(22500, 6);
    b.onQuote({ symbol: 'CORN', bid: 460, ask: 460, last: 460, time: t + 60 });
    expect(b.summary().unrealizedPnl).toBeCloseTo(500, 6);
  });

  it('sizes a commodity trade for 1% risk', () => {
    const inst = resolveInstrument('CORN');
    // $100 risk, 10-cent stop: 100 / (10 × $0.01) = 1000 bushels
    expect(sizeForRisk(inst, 450, 440, 100, 0.01)).toBeCloseTo(1000, 6);
  });
});

describe('commodity sessions', () => {
  it('knows exchange hours', async () => {
    const { marketPhase } = await import('@trader/shared');
    const ny = (d: number, h: number, m = 0) => zonedToUtc(2025, 3, d, h, m, 'America/New_York');
    const chi = (d: number, h: number, m = 0) => zonedToUtc(2025, 3, d, h, m, 'America/Chicago');
    expect(marketPhase('cme', ny(4, 12))).toBe('open'); // Tue noon
    expect(marketPhase('cme', ny(4, 17, 30))).toBe('closed'); // daily break
    expect(marketPhase('cme', ny(9, 17))).toBe('closed'); // Sunday before open
    expect(marketPhase('cme', ny(9, 18, 30))).toBe('open'); // Sunday evening open
    expect(marketPhase('cbot_grains', chi(4, 8))).toBe('closed'); // 07:45-08:30 pause
    expect(marketPhase('cbot_grains', chi(4, 10))).toBe('open');
    expect(marketPhase('cbot_grains', chi(4, 15))).toBe('closed');
    expect(marketPhase('cbot_grains', chi(4, 20))).toBe('open'); // evening session
    expect(marketPhase('ice_softs', ny(4, 10))).toBe('open');
    expect(marketPhase('ice_softs', ny(4, 15))).toBe('closed');
  });

  it('maps Yahoo futures tickers to catalog symbols', () => {
    expect(resolveInstrument('CL=F').symbol).toBe('USOIL');
    expect(resolveInstrument('XAGUSD').sources.yahoo).toBe('SI=F');
    expect(resolveInstrument('COPPER').market).toBe('commodity');
  });
});

describe('PSX PKR conversion', () => {
  // ccyToUsd() falls back to 1 when it cannot find a rate, which would quietly price a
  // 310 PKR share as $310 instead of about $1.12. These lock the conversion in.
  it('converts a PKR notional to USD through USDPKR', () => {
    const { b } = makeBroker();
    b.onQuote(q('USDPKR', 276.0, 276.2));
    const usd = b.notionalUsd(resolveInstrument('OGDC'), 100, 310.1);
    expect(usd).toBeCloseTo((100 * 310.1) / 276.1, 2);
  });

  it('never treats PKR as USD when the rate is present', () => {
    const { b } = makeBroker();
    b.onQuote(q('USDPKR', 276.0, 276.2));
    const usd = b.notionalUsd(resolveInstrument('OGDC'), 1, 310);
    expect(usd).toBeGreaterThan(1);
    expect(usd).toBeLessThan(2);
  });

  it('matches the direction of the USDJPY inverse (1/USDPKR, not USDPKR)', () => {
    const { b } = makeBroker();
    b.onQuote(q('USDPKR', 200, 200)); // clean number so an inverted rate is obvious
    expect(b.notionalUsd(resolveInstrument('OGDC'), 1, 200)).toBeCloseTo(1, 6);
  });
});

describe('PSX rules', () => {
  const pk = { usdRate: undefined };
  void pk;
  const psxQ = (bid: number, ask: number, prevClose = 250): Quote => ({ symbol: 'OGDC', bid, ask, last: (bid + ask) / 2, time: T0, kind: 'live', prevClose });
  const usdpkr: Quote = { symbol: 'USDPKR', bid: 280, ask: 280, last: 280, time: T0, kind: 'live' };

  it('charges real PSX costs in PKR, converted to USD', () => {
    const { b } = makeBroker({ mode: 'replay' });
    b.onQuote(usdpkr);
    b.onQuote(psxQ(250, 250.1));
    const o = b.placeOrder({ symbol: 'OGDC', side: 'buy', type: 'market', qty: 1000 });
    expect(o.status).toBe('filled');
    const v = 250.1 * 1000;
    const pkr = (Math.max(v * 0.0015, 30) + v * (0.0000415 + 0.0000322) + Math.max(5, v * 0.000036)) * 1.15;
    expect(10000 - b.account.balance).toBeCloseTo(pkr / 280, 4);
  });

  it('refuses blank short selling', () => {
    const { b } = makeBroker({ mode: 'replay' });
    b.onQuote(usdpkr);
    b.onQuote(psxQ(250, 250.1));
    expect(() => b.placeOrder({ symbol: 'OGDC', side: 'sell', type: 'market', qty: 10 })).toThrow(/blank short/);
    b.placeOrder({ symbol: 'OGDC', side: 'buy', type: 'market', qty: 10 });
    expect(() => b.placeOrder({ symbol: 'OGDC', side: 'sell', type: 'market', qty: 11 })).toThrow(/at most the 10/);
    expect(b.placeOrder({ symbol: 'OGDC', side: 'sell', type: 'market', qty: 10 }).status).toBe('filled');
  });

  it('rejects limit prices outside the daily band', () => {
    const { b } = makeBroker({ mode: 'replay' });
    b.onQuote(usdpkr);
    b.onQuote(psxQ(250, 250.1, 250));
    expect(() => b.placeOrder({ symbol: 'OGDC', side: 'buy', type: 'limit', price: 220, qty: 10 })).toThrow(/price band 225–275/);
    expect(b.placeOrder({ symbol: 'OGDC', side: 'buy', type: 'limit', price: 226, qty: 10 }).status).toBe('open');
  });
});

describe('trading rules', () => {
  const withRules = (rules: Partial<import('@trader/shared').TradingRules>) => {
    const { b } = makeBroker({ balance: 10000, slippage: 'off' });
    b.account.settings.rules = { ...DEFAULT_RULES, enabled: true, ...rules };
    return b;
  };

  it('does nothing while disabled', () => {
    const { b } = makeBroker();
    b.onQuote(q('BTCUSDT', 50000, 50000));
    expect(b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 0.1 }).status).toBe('filled');
  });

  it('requires a stop and caps the risk at the stop', () => {
    const b = withRules({ maxRiskPct: 0.01 });
    b.onQuote(q('BTCUSDT', 50000, 50000));
    expect(() => b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 0.1 })).toThrow(/needs a stop loss/);
    // 0.1 BTC with a $2 000 stop risks $200 = 2% > 1%
    expect(() => b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 0.1, stopLoss: 48000 })).toThrow(/risks 2.00%/);
    expect(b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 0.05, stopLoss: 48000 }).status).toBe('filled');
  });

  it('stops new trades after the daily loss limit, and resumes the next day', () => {
    const b = withRules({ maxDailyLossPct: 0.03, maxRiskPct: 0, requireStop: false, cooldownAfterLosses: 0 });
    b.onQuote(q('BTCUSDT', 50000, 50000));
    b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 0.1 });
    b.onQuote(q('BTCUSDT', 46000, 46000, 60)); // -$400 = -4%
    b.closePosition('BTCUSDT');
    expect(() => b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 0.01 })).toThrow(/daily loss limit/);
    b.onQuote(q('BTCUSDT', 46000, 46000, 86400));
    expect(b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 0.01 }).status).toBe('filled');
  });

  it('cools off after a losing streak and caps trades per day', () => {
    const b = withRules({ requireStop: false, maxRiskPct: 0, maxDailyLossPct: 0, cooldownAfterLosses: 2, cooldownMinutes: 30, maxTradesPerDay: 10 });
    let t = 0;
    for (let i = 0; i < 2; i++) {
      b.onQuote(q('BTCUSDT', 50000, 50000, (t += 10)));
      b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 0.01 });
      b.onQuote(q('BTCUSDT', 49900, 49900, (t += 10)));
      b.closePosition('BTCUSDT');
    }
    expect(() => b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 0.01 })).toThrow(/2 losses in a row/);
    b.onQuote(q('BTCUSDT', 49900, 49900, t + 31 * 60));
    expect(b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 0.01 }).status).toBe('filled');
    const c = withRules({ requireStop: false, maxRiskPct: 0, maxDailyLossPct: 0, cooldownAfterLosses: 0, maxTradesPerDay: 1 });
    c.onQuote(q('BTCUSDT', 50000, 50000));
    c.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 0.01 });
    c.closePosition('BTCUSDT'); // closing is always allowed
    expect(() => c.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 0.01 })).toThrow(/limit is 1/);
  });
});

describe('limit fill realism', () => {
  const bar = (b: Broker, low: number) => b.onBar('BTCUSDT', { time: T0 + 3600, open: 50500, high: 50600, low, close: 50400, volume: 1 }, 3600, 0);
  it("'touch' fills a buy limit when the low equals it; 'through' needs the price to trade below", () => {
    for (const [mode, filled] of [['touch', true], ['through', false]] as const) {
      const { b } = makeBroker();
      b.account.settings.limitFill = mode;
      b.onQuote(q('BTCUSDT', 50500, 50500));
      const o = b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'limit', price: 50000, qty: 0.01 });
      bar(b, 50000);
      expect(o.status === 'filled', mode).toBe(filled);
    }
    const { b } = makeBroker();
    b.account.settings.limitFill = 'through';
    b.onQuote(q('BTCUSDT', 50500, 50500));
    const o = b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'limit', price: 50000, qty: 0.01 });
    bar(b, 49999);
    expect(o.status).toBe('filled');
    expect(o.avgFillPrice).toBe(50000);
  });
});

describe('execution algos', () => {
  it('TWAP slices evenly over the window and reports shortfall vs arrival', () => {
    const { b, events } = makeBroker({ balance: 1e6 });
    b.onQuote(q('BTCUSDT', 50000, 50010));
    const a = b.placeAlgo({ symbol: 'BTCUSDT', side: 'buy', qty: 1, style: 'twap', durationSec: 600, slices: 10 });
    expect(a.arrivalPrice).toBe(50005);
    expect(a.filledQty).toBeCloseTo(0.1, 8); // the first slice is due immediately
    // price drifts up 10 per minute; one quote per minute
    for (let m = 1; m <= 10; m++) b.onQuote(q('BTCUSDT', 50000 + 10 * m, 50010 + 10 * m, m * 60));
    const done = b.algos.get(a.id)!;
    expect(done.status).toBe('done');
    expect(done.filledQty).toBeCloseTo(1, 8);
    expect(done.childCount).toBe(10);
    expect(b.positions.get('BTCUSDT')!.qty).toBeCloseTo(1, 8);
    // paid the drift: average ask ≈ 50010 + 10 × mean(0..9) = 50055
    expect(done.avgPrice!).toBeCloseTo(50055, 0);
    expect(done.shortfallBps!).toBeGreaterThan(9);
    expect(events.some((e) => e.type === 'notice' && /TWAP buy/.test(e.message))).toBe(true);
  });

  it('a limit price skips slices instead of chasing', () => {
    const { b } = makeBroker({ balance: 1e6 });
    b.onQuote(q('BTCUSDT', 50000, 50010));
    const a = b.placeAlgo({ symbol: 'BTCUSDT', side: 'buy', qty: 1, style: 'twap', durationSec: 300, slices: 5, limitPrice: 50020 });
    b.onQuote(q('BTCUSDT', 50100, 50110, 60)); // above the limit: skipped
    b.onQuote(q('BTCUSDT', 50000, 50010, 120)); // back under: catches up to 3/5
    expect(b.algos.get(a.id)!.filledQty).toBeCloseTo(0.6, 8);
    expect(b.algos.get(a.id)!.skipped).toBe(1);
    b.cancelAlgo(a.id);
    b.onQuote(q('BTCUSDT', 50000, 50010, 400));
    expect(b.algos.get(a.id)!.status).toBe('cancelled');
    expect(b.positions.get('BTCUSDT')!.qty).toBeCloseTo(0.6, 8);
  });

  it('VWAP front- and back-loads a US stock along the volume curve', () => {
    const { b } = makeBroker({ balance: 1e6 });
    const open = Date.UTC(2025, 2, 4, 14, 30) / 1000; // 09:30 New York
    const at = (dt: number): Quote => ({ symbol: 'AAPL', bid: 200, ask: 200.01, last: 200, time: open + dt, kind: 'path' });
    b.onQuote(at(0));
    b.setTime(open);
    const a = b.placeAlgo({ symbol: 'AAPL', side: 'buy', qty: 1300, style: 'vwap', durationSec: 390 * 60, slices: 13 });
    const after: number[] = [b.algos.get(a.id)!.filledQty];
    for (let k = 1; k <= 13; k++) {
      b.onQuote(at(k * 1800));
      after.push(b.algos.get(a.id)!.filledQty);
    }
    expect(b.algos.get(a.id)!.status).toBe('done');
    const slice = after.slice(1).map((v, i) => v - after[i]);
    // the opening half hour (12%) and the close (13.5%) are bigger than a midday one (5.5%), unlike TWAP
    expect(after[0]).toBeGreaterThan(140);
    expect(slice[5]).toBeLessThan(80);
    expect(after[13]).toBe(1300);
  });

  it('impact of a sliced order grows with the metaorder, so slicing spreads cost instead of erasing it', () => {
    const run = (sliced: boolean) => {
      const account = { id: 'x', name: 'x', mode: 'replay' as const, startingBalance: 1e7, balance: 1e7, createdAt: 0, settings: { ...DEFAULT_SETTINGS, slippage: 'off' as const, defaultLeverage: { crypto: 1, forex: 100, stock: 1, commodity: 10 } } };
      const br = new Broker({ account }, { instrument: resolveInstrument, rng: () => 0.5, idGen: (p) => `${p}${++n}`, liquidity: () => ({ adv: 10000, dailyVol: 0.02 }) });
      br.onQuote(q('AAPL', 100, 100, 3600, 'path'));
      if (!sliced) br.placeOrder({ symbol: 'AAPL', side: 'buy', type: 'market', qty: 900 });
      else {
        br.placeAlgo({ symbol: 'AAPL', side: 'buy', qty: 900, style: 'twap', durationSec: 900, slices: 9 });
        for (let m = 1; m <= 15; m++) br.onQuote(q('AAPL', 100, 100, 3600 + m * 60, 'path'));
      }
      const p = br.positions.get('AAPL')!;
      return p.avgPrice;
    };
    const block = run(false); // 0.02 × √0.09 = 60 bp
    const algo = run(true);
    expect(block).toBeCloseTo(100.6, 2);
    expect(algo).toBeLessThan(block); // the early slices are cheaper…
    expect(algo).toBeGreaterThan(100.3); // …but the average still pays most of the square-root impact
  });

  it('refuses a block above the participation cap but accepts the same size as an algo', () => {
    const account = { id: 'x', name: 'x', mode: 'replay' as const, startingBalance: 1e7, balance: 1e7, createdAt: 0, settings: { ...DEFAULT_SETTINGS, slippage: 'off' as const, defaultLeverage: { crypto: 1, forex: 100, stock: 1, commodity: 10 } } };
    const br = new Broker({ account }, { instrument: resolveInstrument, rng: () => 0.5, idGen: (p) => `${p}${++n}`, liquidity: () => ({ adv: 1000, dailyVol: 0.02 }) });
    br.onQuote(q('AAPL', 100, 100, 3600, 'path'));
    expect(() => br.placeOrder({ symbol: 'AAPL', side: 'buy', type: 'market', qty: 500 })).toThrow(/average daily volume/);
    expect(() => br.placeAlgo({ symbol: 'AAPL', side: 'buy', qty: 500, style: 'twap', durationSec: 3600, slices: 10 })).not.toThrow();
  });
});

describe('fitted calibration', () => {
  it('adds the fitted adverse bps for that market only, and never in slippage off', () => {
    const run = (slippage: 'off' | 'realistic', cal?: Record<string, number>) => {
      const { b } = makeBroker({ balance: 1e6, slippage });
      b.account.settings.calibration = cal as any;
      b.onQuote(q('BTCUSDT', 50000, 50010));
      b.onQuote(q('EURUSD', 1.1, 1.1001));
      const c = b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 0.01 }).avgFillPrice!;
      const f = b.placeOrder({ symbol: 'EURUSD', side: 'sell', type: 'market', qty: 1000 }).avgFillPrice!;
      return { c, f };
    };
    const base = run('realistic');
    const cal = run('realistic', { crypto: 10 });
    expect(cal.c).toBeCloseTo(base.c * 1.001, 1);
    expect(cal.f).toBe(base.f);
    expect(run('off', { crypto: 10 }).c).toBe(run('off').c);
  });
});

describe('fills carry quote context for TCA', () => {
  it('records arrival mid, fill mid and quoted spread', () => {
    const { b, events } = makeBroker();
    b.onQuote(q('BTCUSDT', 50000, 50010));
    // a resting limit placed now (arrival mid 50005), filled later when the market trades through it
    b.placeOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'limit', price: 49900, qty: 0.1 });
    b.onQuote(q('BTCUSDT', 49880, 49890, 60));
    const f = events.filter((e) => e.type === 'fill').map((e) => (e as any).fill).at(-1);
    expect(f.arrivalMid).toBe(50005);
    expect(f.mid).toBe(49885);
    expect(f.spread).toBe(10);
    expect(f.orderType).toBe('limit');
  });
});

describe('previewOrder', () => {
  it('reports size, margin, risk at the stop and cost, and places nothing', () => {
    const { b, events } = makeBroker();
    b.onQuote(q('BTCUSDT', 50000, 50010));
    const before = events.length;
    const p = b.previewOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 0.1, stopLoss: 49010, takeProfit: 52010 });
    expect(p.ok).toBe(true);
    expect(p.refPrice).toBe(50010);
    expect(p.notionalUsd).toBeCloseTo(5001, 6);
    expect(p.riskUsd).toBeCloseTo(100, 6);
    expect(p.riskPct).toBeCloseTo(0.01, 6);
    expect(p.rr).toBeCloseTo(2, 6);
    expect(p.estFeeUsd).toBeCloseTo(5001 * 0.0005, 6);
    expect(p.estSpreadUsd).toBeCloseTo(0.5, 6);
    expect(b.orders.size).toBe(0);
    expect(b.positions.size).toBe(0);
    expect(events.length).toBe(before);
  });

  it('refuses exactly what placeOrder refuses, with the same reason', () => {
    const { b } = makeBroker();
    b.account.settings.rules = { ...DEFAULT_RULES, enabled: true };
    b.onQuote(q('BTCUSDT', 50000, 50010));
    const req = { symbol: 'BTCUSDT', side: 'buy' as const, type: 'market' as const, qty: 0.1 };
    const p = b.previewOrder(req);
    expect(p.ok).toBe(false);
    expect(p.error).toMatch(/needs a stop loss/);
    expect(() => b.placeOrder(req)).toThrow(p.error!);
    const tooBig = b.previewOrder({ ...req, stopLoss: 40000 });
    expect(tooBig.ok).toBe(false);
    expect(tooBig.error).toMatch(/risks .* of equity/);
  });

  it('does not move the rules day counters', () => {
    const { b } = makeBroker();
    b.account.settings.rules = { ...DEFAULT_RULES, enabled: true };
    b.onQuote(q('BTCUSDT', 50000, 50010));
    const d = { ...b.discipline };
    b.previewOrder({ symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 0.01, stopLoss: 49900 });
    expect(b.discipline).toEqual(d);
  });
});
