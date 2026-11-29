/**
 * Property-based accounting invariants of the paper broker. fast-check drives random sequences of quotes and
 * orders (market, limit, stop, brackets, partial closes, flips, leverage) through the real Broker and checks,
 * after every step, the identities a back office would check:
 *
 *   1. cash: balance = start + Σ ledger amounts       (nothing moves money without a ledger entry)
 *   2. fees are never negative, and every fill's fee is in the ledger
 *   3. position: qty = Σ signed fills for that symbol (no fill is lost, none is counted twice)
 *   4. equity = balance + unrealised P&L               (the summary is not a separate truth)
 *   5. realised P&L in the ledger = Σ fill.realizedPnl
 *
 * Money is IEEE-754 doubles; these run to a tolerance of 1e-6 USD on accounts up to $1M, which is the claim
 * the engine makes about its arithmetic.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { Broker, DEFAULT_SETTINGS } from '../src/index.ts';
import { type Account, type BrokerEvent, resolveInstrument } from '@trader/shared';

const T0 = Date.UTC(2025, 2, 4, 14, 0) / 1000; // a Tuesday, every market open
const SYMS = ['BTCUSDT', 'EURUSD', 'AAPL'] as const;
const BASE: Record<(typeof SYMS)[number], number> = { BTCUSDT: 50000, EURUSD: 1.08, AAPL: 200 };
const QTY: Record<(typeof SYMS)[number], [number, number]> = { BTCUSDT: [0.001, 0.5], EURUSD: [1000, 200000], AAPL: [1, 200] };

type Step =
  | { k: 'move'; sym: number; pct: number }
  | { k: 'market'; sym: number; buy: boolean; q: number; bracket: boolean }
  | { k: 'limit'; sym: number; buy: boolean; q: number; off: number }
  | { k: 'stop'; sym: number; buy: boolean; q: number; off: number }
  | { k: 'close'; sym: number; frac: number }
  | { k: 'cancelAll' };

const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ k: fc.constant('move' as const), sym: fc.nat(2), pct: fc.double({ min: -0.03, max: 0.03, noNaN: true }) }) },
  { weight: 3, arbitrary: fc.record({ k: fc.constant('market' as const), sym: fc.nat(2), buy: fc.boolean(), q: fc.double({ min: 0, max: 1, noNaN: true }), bracket: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant('limit' as const), sym: fc.nat(2), buy: fc.boolean(), q: fc.double({ min: 0, max: 1, noNaN: true }), off: fc.double({ min: 0.001, max: 0.02, noNaN: true }) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('stop' as const), sym: fc.nat(2), buy: fc.boolean(), q: fc.double({ min: 0, max: 1, noNaN: true }), off: fc.double({ min: 0.001, max: 0.02, noNaN: true }) }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant('close' as const), sym: fc.nat(2), frac: fc.double({ min: 0.1, max: 1, noNaN: true }) }) },
  { weight: 1, arbitrary: fc.constant({ k: 'cancelAll' as const }) },
);

const seen = { fills: 0, realized: 0, fees: 0 };

function run(steps: Step[], slippage: 'off' | 'realistic') {
  const start = 1_000_000;
  const account: Account = {
    id: 'inv',
    name: 'inv',
    mode: 'replay',
    startingBalance: start,
    balance: start,
    createdAt: 0,
    settings: { ...DEFAULT_SETTINGS, slippage, swaps: false, defaultLeverage: { crypto: 2, forex: 30, stock: 2, commodity: 5 } },
  };
  let n = 0;
  const b = new Broker({ account }, { instrument: (s) => resolveInstrument(s), rng: () => 0.37, idGen: (p) => `${p}${++n}` });
  const events: BrokerEvent[] = [];
  b.on((e) => events.push(e));
  const px = { ...BASE };
  let t = T0;
  const quote = (s: (typeof SYMS)[number]) => {
    const p = px[s];
    const half = s === 'EURUSD' ? 0.00005 : p * 0.0001;
    b.onQuote({ symbol: s, bid: p - half, ask: p + half, last: p, time: t, kind: 'live' });
  };
  for (const s of SYMS) quote(s);

  const check = (label: string) => {
    const ledger = events.filter((e): e is Extract<BrokerEvent, { type: 'balance' }> => e.type === 'balance');
    const fills = events.filter((e): e is Extract<BrokerEvent, { type: 'fill' }> => e.type === 'fill').map((e) => e.fill);
    const sumLedger = ledger.reduce((a, e) => a + e.amount, 0);
    expect(b.account.balance, `${label}: balance = start + ledger`).toBeCloseTo(start + sumLedger, 6);
    for (const f of fills) expect(f.fee, `${label}: fee ≥ 0`).toBeGreaterThanOrEqual(0);
    const feeLedger = -ledger.filter((e) => e.reason === 'fee').reduce((a, e) => a + e.amount, 0);
    const feeFills = fills.reduce((a, f) => a + f.fee, 0);
    expect(feeLedger, `${label}: fills' fees are in the ledger`).toBeCloseTo(feeFills, 6);
    const realizedLedger = ledger.filter((e) => e.reason === 'realized').reduce((a, e) => a + e.amount, 0);
    expect(realizedLedger, `${label}: realised P&L in the ledger`).toBeCloseTo(fills.reduce((a, f) => a + f.realizedPnl, 0), 6);
    for (const s of SYMS) {
      const signed = fills.filter((f) => f.symbol === s).reduce((a, f) => a + (f.side === 'buy' ? f.qty : -f.qty), 0);
      const pos = b.positions.get(s)?.qty ?? 0;
      expect(pos, `${label}: ${s} position = Σ signed fills`).toBeCloseTo(signed, 9);
    }
    const sum = b.summary();
    expect(sum.equity, `${label}: equity = balance + unrealised`).toBeCloseTo(sum.balance + sum.unrealizedPnl, 6);
  };

  for (const [i, st] of steps.entries()) {
    t += 30;
    const s = 'sym' in st ? SYMS[st.sym] : SYMS[0];
    const [lo, hi] = QTY[s];
    const q = 'q' in st ? Number((lo + st.q * (hi - lo)).toFixed(s === 'BTCUSDT' ? 3 : 0)) : 0;
    try {
      if (st.k === 'move') {
        px[s] = Math.max(px[s] * (1 + st.pct), BASE[s] * 0.2);
        quote(s);
      } else if (st.k === 'market' && q > 0) {
        const p = px[s];
        b.placeOrder({ symbol: s, side: st.buy ? 'buy' : 'sell', type: 'market', qty: q, ...(st.bracket ? (st.buy ? { stopLoss: p * 0.97, takeProfit: p * 1.05 } : { stopLoss: p * 1.03, takeProfit: p * 0.95 }) : {}) });
      } else if (st.k === 'limit' && q > 0) {
        b.placeOrder({ symbol: s, side: st.buy ? 'buy' : 'sell', type: 'limit', qty: q, price: px[s] * (st.buy ? 1 - st.off : 1 + st.off) });
      } else if (st.k === 'stop' && q > 0) {
        b.placeOrder({ symbol: s, side: st.buy ? 'buy' : 'sell', type: 'stop', qty: q, stopPrice: px[s] * (st.buy ? 1 + st.off : 1 - st.off) });
      } else if (st.k === 'close' && b.positions.has(s)) {
        const p = b.positions.get(s)!;
        const cq = Number((Math.abs(p.qty) * st.frac).toFixed(s === 'BTCUSDT' ? 3 : 0));
        if (cq > 0) b.closePosition(s, cq);
      } else if (st.k === 'cancelAll') {
        for (const o of [...b.orders.values()]) if (o.status === 'open' && o.kind === 'entry') b.cancelOrder(o.id);
      }
    } catch (e) {
      // the broker refusing an order (margin, min qty) is allowed; corrupting the books is not
      if ((e as Error).constructor.name !== 'OrderError') throw e;
    }
    check(`step ${i} ${st.k}`);
  }
  const fills = events.filter((e) => e.type === 'fill').map((e: any) => e.fill);
  seen.fills += fills.length;
  seen.realized += fills.filter((f: any) => f.realizedPnl !== 0).length;
  seen.fees += fills.filter((f: any) => f.fee > 0).length;
}

describe('broker accounting invariants (property-based)', () => {
  it('hold for random order flow, without slippage', () => {
    fc.assert(fc.property(fc.array(step, { minLength: 5, maxLength: 60 }), (steps) => run(steps, 'off')), { numRuns: 300, seed: 20261128 });
  });
  it('hold with realistic slippage and market impact', () => {
    fc.assert(fc.property(fc.array(step, { minLength: 5, maxLength: 60 }), (steps) => run(steps, 'realistic')), { numRuns: 200, seed: 7 });
  });
  it('actually exercised the books (not a vacuous pass)', () => {
    expect(seen.fills).toBeGreaterThan(1000);
    expect(seen.realized).toBeGreaterThan(200);
    expect(seen.fees).toBeGreaterThan(500); // FX is spread-only, so only crypto and stock fills carry a fee
  });
});
