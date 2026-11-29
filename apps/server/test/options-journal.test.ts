import { describe, expect, it } from 'vitest';
import { optionsJournal } from '../src/options-journal.ts';
import { computeReadiness } from '@trader/shared';
import type { OptionFill } from '@trader/engine';

const put = 'SPY261218P00580000';
const wing = 'SPY261218P00560000';
const call = 'SPY261218C00620000';
const fill = (id: string, symbol: string, side: 'buy' | 'sell', price: number, time: number, realized = 0): OptionFill => ({ id, symbol, side, price, time, qty: 1, fee: 1, realized, kind: 'trade' });

describe('option packages in the journal', () => {
  it('groups a spread, calculates entry risk, marked and realized P&L, and leaves unrecorded excursions unknown', () => {
    const fills = [fill('a', put, 'sell', 5, 1000), fill('b', wing, 'buy', 2, 1060)];
    const positions = [{ symbol: put, qty: -1, mark: 3 }, { symbol: wing, qty: 1, mark: 1 }];
    const open = optionsJournal(fills, positions);
    expect(open).toMatchObject({ trades: 1, openTrades: 1, closedTrades: 0, expectancyR: null });
    expect(open.packages[0]).toMatchObject({ maxLossAtEntry: 1702, realized: 0, unrealized: 100, fees: 2, pnl: 98, mae: null, mfe: null });
    expect(open.packages[0].rMultiple).toBeCloseTo(98 / 1702);
    expect(open.packages[0].excursionNote).toMatch(/unknown/);
    const closed = optionsJournal([...fills, fill('c', put, 'buy', 3, 2000, 200), fill('d', wing, 'sell', 1, 2010, -100)], []);
    expect(closed).toMatchObject({ trades: 1, closedTrades: 1, expectancy: 96, tradesWithR: 1 });
    expect(closed.expectancyR).toBeCloseTo(96 / 1702);
  });
  it('uses recorded package premium marks for excursions and does not group later ideas', () => {
    const fills = [fill('a', put, 'sell', 5, 1000), fill('b', wing, 'buy', 2, 1060), fill('c', call, 'buy', 2, 2000)];
    const positions = [{ symbol: put, qty: -1, mark: 4 }, { symbol: wing, qty: 1, mark: 2 }, { symbol: call, qty: 1, mark: 2 }];
    const result = optionsJournal(fills, positions, { marks: [{ time: 1100, marks: { [put]: 7, [wing]: 2 } }, { time: 1200, marks: { [put]: 3, [wing]: 2 } }] });
    expect(result.trades).toBe(2);
    expect(result.packages[0].mae).toBe(-200);
    expect(result.packages[0].mfe).toBe(200);
    expect(result.packages[1].mae).toBeNull();
  });
  it('books a ticket that closes held legs and opens a new one as an adjustment of that structure, with 1R restated', () => {
    const c60 = 'BTC-25DEC26-60000-C', c65 = 'BTC-25DEC26-65000-C', c68 = 'BTC-25DEC26-68000-C', p54 = 'BTC-25DEC26-54000-P';
    const f = (id: string, symbol: string, side: 'buy' | 'sell', price: number, time: number, packageId?: string): OptionFill => ({ id, symbol, side, price, time, qty: 1, fee: 5, realized: 0, kind: 'trade', ...(packageId ? { packageId } : {}) } as OptionFill);
    // the seagull, then one fix ticket: buy back the 54P and the 68C, sell the 65C
    const fills = [f('a', c60, 'buy', 3000, 1000), f('b', p54, 'sell', 1500, 1001), f('c', c68, 'sell', 900, 1002), f('d', p54, 'buy', 1550, 5000, 'fix'), f('e', c68, 'buy', 950, 5001, 'fix'), f('g', c65, 'sell', 1200, 5002, 'fix')];
    const r = optionsJournal(fills, [{ symbol: c60, qty: 1, mark: 3100 }, { symbol: c65, qty: -1, mark: 1250 }]);
    expect(r.trades).toBe(1);
    const pk: any = r.packages[0];
    expect(pk.symbol).toMatch(/65000-C/);
    expect(pk.adjustments).toBe(1);
    expect(pk.restatedRiskUsd).toBeGreaterThan(0);
    expect(pk.restatedRiskUsd).toBeLessThan(pk.maxLossAtEntry ?? Infinity);
    expect(pk.riskNote).not.toMatch(/unlimited/);
  });
  it('does not fabricate open P&L if a mark or opening history is missing', () => {
    const result = optionsJournal([fill('a', put, 'sell', 5, 1000)], [{ symbol: put, qty: -1, mark: null }]);
    expect(result.packages[0].pnl).toBeNull();
    expect(result.packages[0].rMultiple).toBeNull();
    const missing = optionsJournal([], [{ symbol: put, qty: -1, mark: 5 }]);
    expect(missing.warnings.join(' ')).toMatch(/incomplete fill history/i);
  });
  it('prioritizes a held rule breach over readiness advice', () => {
    const r = computeReadiness([], 10000, { ruleBreaches: 1 });
    expect(r.ready).toBe(false);
    expect(r.next).toMatch(/resolve the rule breach first/i);
    expect(r.checks.find(c => c.id === 'held_rule_breach')).toMatchObject({ pass: false, status: 'fail' });
  });
});
