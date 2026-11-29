import { describe, expect, it } from 'vitest';
import { deskContradictions, zonedToUtc, type BoardPrint, type CallStatus, type DeskClaimInput } from '../src/index.ts';

const NOW = Date.parse('2026-11-29T00:00:00Z') / 1000;
const asOf = '2026-11-29T15:00:00.000Z';

function run(over: Partial<DeskClaimInput> & { board?: BoardPrint[] }) {
  return deskContradictions({ views: [], calls: [], board: [], now: NOW, ...over });
}
const view = (symbol: string, summary: string, flip = '') => ({ symbol, summary, flip });
const call = (id: number, symbol: string, claim: string, status?: CallStatus) => ({ id, symbol, claim, reasoning: '', status });

describe('desk level claims', () => {
  it('flags a yield, dollar, bitcoin and vol claim the board has already broken', () => {
    const board = [
      { key: 'US10Y', last: 4.94, asOf, unit: '%' },
      { key: 'DXY', last: 105, asOf },
      { key: 'BTCUSDT', last: 64000, asOf },
      { key: 'VIX', last: 22, asOf },
    ];
    const rows = run({
      views: [
        view('TLT', 'US 10y sits above 5%.'),
        view('UUP', 'DXY > 105.'),
        view('BTC', 'BTC below 60k.'),
        view('VIX', 'VIX under 20.'),
      ],
      board,
    });
    expect(rows.map((r) => r.claim)).toEqual(['US 10y sits above 5%', 'DXY > 105', 'BTC below 60k', 'VIX under 20']);
    expect(rows[0]).toMatchObject({ file: 'views.json', view: 'TLT', board: 'US10Y 4.94%', asOf });
    expect(rows[1].board).toBe('DXY 105');
    expect(rows[2].board).toBe('BTCUSDT 64000');
    expect(rows[3].board).toBe('VIX 22');
  });

  it('does not flag a claim the board still satisfies, including equality only on >=', () => {
    expect(run({ views: [view('TLT', 'US 10y sits above 5%.')], board: [{ key: 'US10Y', last: 5.1, unit: '%' }] })).toEqual([]);
    expect(run({ views: [view('UUP', 'DXY > 105.')], board: [{ key: 'DXY', last: 105.1 }] })).toEqual([]);
    expect(run({ views: [view('UUP', 'DXY >= 105.')], board: [{ key: 'DXY', last: 105 }] })).toEqual([]);
    expect(run({ views: [view('BTC', 'BTC below 60k.')], board: [{ key: 'BTCUSDT', last: 59000 }] })).toEqual([]);
    expect(run({ views: [view('VIX', 'VIX under 20.')], board: [{ key: 'VIX', last: 18 }] })).toEqual([]);
  });

  it('ignores conditions, targets, stops, and a past print that carries its own date', () => {
    const board = [
      { key: 'US10Y', last: 4.94, unit: '%' },
      { key: 'BTCUSDT', last: 64000 },
      { key: 'VIX', last: 12 },
      { key: 'SPX500', last: 4000 },
      { key: 'XAUUSD', last: 3700 },
    ];
    const text = [
      'BTC flush below 55k.',
      'A squeeze above 30 on VIX.',
      'No daily close above 5000 on SPX.',
      'Look for a bounce above 4000 in gold.',
      'The target above 5% on the US 10y is not this print.',
      'Gold sell below 3880.',
      'If US 10y is above 5% the trade is off.',
      'US 10y was above 5%.',
    ].join('\n');
    expect(run({ views: [view('MACRO', text)], board })).toEqual([]);
  });

  it('flags the live level and leaves the dated print beside it alone', () => {
    const rows = run({
      views: [view('TLT', 'US 10y sits above 5% (5.15% on Nov 13).')],
      board: [{ key: 'US10Y', last: 4.94, asOf, unit: '%' }],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].claim).toBe('US 10y sits above 5%');
    expect(rows[0].claim).not.toMatch(/Nov|5\.15/);
    expect(run({
      views: [view('TLT', 'US 10y sits above 5.15% on Nov 13.')],
      board: [{ key: 'US10Y', last: 4.94, unit: '%' }],
    })).toEqual([]);
  });

  it('does not invent a level when the board has no print for that instrument', () => {
    expect(run({ views: [view('TLT', 'US 10y sits above 5%.')], board: [{ key: 'VIX', last: 22 }] })).toEqual([]);
  });

  it('scores an open call and skips a resolved one', () => {
    const board = [{ key: 'US10Y', last: 4.94, asOf, unit: '%' }];
    const open = run({ calls: [call(3, 'TLT', 'US 10y above 5%', 'open')], board });
    expect(open).toMatchObject([{ file: 'calls.json', view: '#3 TLT', claim: 'US 10y above 5%', board: 'US10Y 4.94%', asOf }]);
    expect(run({ calls: [call(3, 'TLT', 'US 10y above 5%', 'miss')], board })).toEqual([]);
    expect(run({ calls: [call(4, 'TLT', 'US 10y above 5%')], board })[0].view).toBe('#4 TLT');
  });
});

describe('desk event dates', () => {
  const fomc = zonedToUtc(2026, 12, 9, 14, 0, 'America/New_York');
  const fomcEvent = { id: 'fomc', time: fomc, label: 'Fed' };

  it('does not flag date-only Fed Dec 9 against Fed Dec 10', () => {
    expect(run({
      views: [
        view('SPY', 'Not before the Fed Dec 9.'),
        view('TLT', 'If the Fed blinks on Dec 10.'),
      ],
    })).toEqual([]);
  });

  it('does not flag those same sentences against the FOMC instant', () => {
    expect(run({
      views: [
        view('SPY', 'Not before the Fed Dec 9.'),
        view('TLT', 'If the Fed blinks on Dec 10.'),
      ],
      events: [fomcEvent],
    })).toEqual([]);
  });

  it('flags two clocks that are different instants', () => {
    const rows = run({
      views: [
        view('SPY', 'Fed Dec 9 10:00 America/New_York.'),
        view('TLT', 'Fed Dec 9 14:00 America/New_York.'),
      ],
      events: [fomcEvent],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].asOf).toBeNull();
    expect(rows[0].view).toBe('SPY');
    expect(rows[0].board).toContain('views.json TLT');
  });

  it('flags date-only mentions more than one calendar day apart', () => {
    const rows = run({
      views: [
        view('SPY', 'Not before the Fed Dec 7.'),
        view('TLT', 'If the Fed blinks on Dec 9.'),
      ],
    });
    expect(rows).toEqual([{
      claim: 'Fed Dec 7',
      file: 'views.json',
      view: 'SPY',
      board: 'Fed Dec 9 (views.json TLT)',
      asOf: null,
    }]);
  });

  it('flags a date that matches the calendar instant in none of UTC, New York, or the desk zone', () => {
    const rows = run({
      views: [view('SPY', 'Not before the Fed Dec 11.')],
      events: [fomcEvent],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].claim).toBe('Fed Dec 11');
    expect(rows[0].file).toBe('views.json');
    expect(rows[0].view).toBe('SPY');
    expect(rows[0].asOf).toBe(new Date(fomc * 1000).toISOString());
    expect(rows[0].board).toBe('Fed 2026-12-09 UTC, 2026-12-09 America/New_York, 2026-12-10 Asia/Karachi');
  });

  it('flags Dec 8 against the calendar even when the other text is Dec 9', () => {
    const rows = run({
      views: [
        view('SPY', 'Not before the Fed Dec 8.'),
        view('TLT', 'If the Fed blinks on Dec 9.'),
      ],
      events: [fomcEvent],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].claim).toBe('Fed Dec 8');
    expect(rows[0].view).toBe('SPY');
    expect(rows[0].asOf).toBe(new Date(fomc * 1000).toISOString());
  });

  it('treats Dec 10 00:00 PKT and Dec 9 14:00 New York as one instant', () => {
    expect(run({
      views: [
        view('SPY', 'Fed Dec 10 00:00 PKT.'),
        view('TLT', 'Fed Dec 9 14:00 America/New_York.'),
      ],
    })).toEqual([]);
  });

  it('does not flag a date range', () => {
    expect(run({ views: [view('SPY', 'The Fed meets Dec 8-9.'), view('TLT', 'Fed Dec 9.')] })).toEqual([]);
  });
});
