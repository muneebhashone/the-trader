import { describe, expect, it } from 'vitest';
import { slimEdgePayload } from '../src/edge-slim.ts';

const bitcoin = { key: 'bitcoin', label: 'Bitcoin (CME)', net: 1, matchedName: 'BTC-FULL' };
const gold = { key: 'gold', label: 'Gold (COMEX)', net: 2, matchedName: 'GOLD-FULL-ROW' };
const etherTff = { key: 'ether', label: 'Ether', net: 3, matchedName: 'ETH-TFF-FULL' };
const btcTff = { key: 'bitcoin', label: 'Bitcoin', net: 4, matchedName: 'BTC-TFF-FULL' };

function cryptoBook(): any {
  return {
    cot: { asOf: '2026-11-24', rows: [bitcoin, gold], freshness: { status: 'current', note: 'Tuesday' } },
    tff: { asOf: '2026-11-24', rows: [btcTff, etherTff] },
    threshold: { asOf: '2026-11-27', count: 80, watchlist: [], sample: [{ symbol: 'AAPL', name: 'Apple' }, { symbol: 'MSFT', name: 'Microsoft' }], error: null },
    ftd: { asOf: '2026-11-14', file: 'cnsfails.zip', total: 4000, watchlist: [], top: [{ symbol: 'MSFT', description: 'Microsoft', quantity: 9 }], error: null },
    psx: { asOf: '2026-11-27', indices: [{ name: 'KSE100', level: '111111', change: '1', changePct: '1', direction: 'up' }], stats: [{ label: 'Trades', value: '999' }], error: null },
    etfFlows: { unit: 'US$m', tables: [{ asset: 'bitcoin', latest: { total: 10 } }, { asset: 'ether', latest: { total: -3 } }] },
    notes: ['keep me'],
    relevantTo: ['BTCUSDT'],
    relevant: {
      cot: [bitcoin],
      tff: [btcTff, etherTff],
      threshold: [],
      ftd: [],
      psx: null,
      etfFlows: [{ asset: 'bitcoin', latest: { total: 10 } }],
    },
    other: {
      cot: [gold],
      tff: [],
      threshold: [{ symbol: 'AAPL', name: 'Apple' }, { symbol: 'MSFT', name: 'Microsoft' }],
      ftd: [{ symbol: 'MSFT', description: 'Microsoft', quantity: 9 }],
      psx: { indices: [{ name: 'KSE100', level: '111111', change: '1', changePct: '1', direction: 'up' }], stats: [{ label: 'Trades', value: '999' }] },
      etfFlows: [{ asset: 'ether', latest: { total: -3 } }],
    },
  };
}

describe('slimEdgePayload', () => {
  it('leaves a payload that has no book split alone', () => {
    const raw = { cot: { asOf: '2026-11-24', rows: [gold] }, threshold: { count: 2 }, psx: { indices: [{ name: 'KSE100' }] } };
    expect(slimEdgePayload(raw)).toBe(raw);
  });

  it('keeps a crypto book in full and reduces PSX, Reg SHO and fails-to-deliver to a count and a line', () => {
    const slim = slimEdgePayload(cryptoBook());
    const text = JSON.stringify(slim);
    expect(text).not.toContain('Microsoft');
    expect(text).not.toContain('111111');
    expect(text).not.toContain('GOLD-FULL-ROW');
    // the relevant rows live once, in the top-level table; relevant keeps only what it adds
    expect(slim.cot.rows).toEqual([bitcoin]);
    expect(slim.relevant.cot).toBeUndefined();
    expect(slim.cot.rows).toEqual([bitcoin]);
    expect(slim.tff.rows).toEqual([btcTff, etherTff]);
    expect(slim.etfFlows.tables).toEqual([{ asset: 'bitcoin', latest: { total: 10 } }]);
    expect(slim.threshold.sample).toBeUndefined();
    expect(slim.threshold.watchlist).toBeUndefined();
    expect(slim.threshold.count).toBe(80);
    expect(slim.ftd.top).toBeUndefined();
    expect(slim.ftd.file).toBe('cnsfails.zip');
    expect(slim.psx.indices).toBeUndefined();
    expect(slim.psx.asOf).toBe('2026-11-27');
    expect(slim.other.cot).toEqual({ count: 1, line: 'Gold (COMEX)' });
    expect(slim.other.threshold).toEqual({ count: 2, line: 'AAPL, MSFT' });
    expect(slim.other.ftd).toEqual({ count: 1, line: 'MSFT' });
    expect(slim.other.psx).toEqual({ count: 1, line: 'KSE100' });
    expect(slim.other.etfFlows).toEqual({ count: 1, line: 'ether' });
    expect(slim.other.note).toMatch(/relevantTo/);
    expect(slim.notes).toContain('keep me');
  });

  it('keeps an equity name and a PSX board in full when they are the book', () => {
    const aapl = { symbol: 'AAPL', name: 'Apple', triggeredAt: 'later' };
    const msft = { symbol: 'MSFT', name: 'Microsoft' };
    const board = { indices: [{ name: 'KSE100', level: '111111', direction: 'up' }], stats: [{ label: 'Trades', value: '999' }] };
    const data = cryptoBook();
    data.relevant = { ...data.relevant, threshold: [aapl], ftd: [{ symbol: 'AAPL', description: 'Apple', quantity: 3 }], psx: board, cot: [], tff: [], etfFlows: [] };
    data.other = { ...data.other, threshold: [msft], ftd: [], psx: null };
    data.psx = { asOf: '2026-11-27', ...board, error: null };
    const equity = slimEdgePayload(data);
    expect(equity.threshold.sample).toEqual([aapl]);
    expect(JSON.stringify(equity.threshold)).not.toContain('Microsoft');
    expect(equity.ftd.top).toEqual([{ symbol: 'AAPL', description: 'Apple', quantity: 3 }]);
    expect(equity.psx.indices).toEqual(board.indices);
    expect(equity.other.psx).toEqual({ count: 0, line: 'none' });
    expect(equity.other.threshold).toEqual({ count: 1, line: 'MSFT' });
  });
});
