import { describe, expect, it } from 'vitest';
import { COT_TARGETS, parseCsvLine, parseThresholdCsv, percentileRank, ymd } from '../src/edgedata.ts';

describe('threshold list parser', () => {
  it('parses quoted names containing commas', () => {
    expect(parseCsvLine('VIVK,"Vivakor, Inc. Cm St",R,11/25/2026 9:30:00 AM')).toEqual(['VIVK', 'Vivakor, Inc. Cm St', 'R', '11/25/2026 9:30:00 AM']);
  });

  it('handles doubled quotes', () => {
    expect(parseCsvLine('X,"He said ""hi""",Q,t')).toEqual(['X', 'He said "hi"', 'Q', 't']);
  });

  it('skips the header and the numeric trailer', () => {
    const csv = ['Symbol,Security Name,Market Category,Trigger Time', 'AAPL,"Apple, Inc.",Q,11/27/2026 9:30:00 AM', '20261127163026'].join('\r\n');
    const rows = parseThresholdCsv(csv);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ symbol: 'AAPL', name: 'Apple, Inc.', category: 'Q' });
  });

  it('keeps the most recent trigger per symbol and sorts', () => {
    const csv = [
      'BBB,Bee,Q,11/25/2026 9:30:00 AM',
      'AAA,Aye,R,11/25/2026 9:30:00 AM',
      'BBB,Bee,Q,11/27/2026 9:30:05 AM',
    ].join('\n');
    const rows = parseThresholdCsv(csv);
    expect(rows.map((r) => r.symbol)).toEqual(['AAA', 'BBB']);
    expect(rows[1].triggeredAt).toBe('11/27/2026 9:30:05 AM');
  });

  it('drops malformed rows instead of inventing data', () => {
    expect(parseThresholdCsv('garbage\n\nCCC,"Cee",Q,t')).toHaveLength(1);
  });
});

describe('percentileRank', () => {
  it('returns null without enough history', () => {
    expect(percentileRank([1, 2, 3], 2)).toBeNull();
  });

  it('ranks the maximum near the top and the minimum near the bottom', () => {
    const series = Array.from({ length: 40 }, (_, i) => i);
    expect(percentileRank(series, 39)).toBeGreaterThan(0.95);
    expect(percentileRank(series, 0)).toBeLessThan(0.05);
  });

  it('is monotonic', () => {
    const series = Array.from({ length: 50 }, (_, i) => i * 2);
    expect(percentileRank(series, 50)! > percentileRank(series, 20)!).toBe(true);
  });
});

describe('cot targets', () => {
  it('do not collide with micro or alt contracts', () => {
    const names = [
      'GOLD - COMMODITY EXCHANGE INC.',
      'MICRO GOLD - COMMODITY EXCHANGE INC.',
      'PAX GOLD PERP STYLE - COINBASE DERIVATIVES, LLC',
      'SILVER - COMMODITY EXCHANGE INC.',
      // the real NYMEX name, which is NOT "CRUDE OIL, LIGHT SWEET" — a regression we hit live
      'WTI FINANCIAL CRUDE OIL - NEW YORK MERCANTILE EXCHANGE',
      'CRUDE OIL, LIGHT SWEET - NEW YORK MERCANTILE EXCHANGE',
      'CRUDE OIL, LIGHT SWEET-WTI - ICE FUTURES EUROPE',
      'WTI CRUDE OIL 1ST LINE - ICE FUTURES ENERGY DIV',
      'GULF # 6 FUEL OIL CRACK - NEW YORK MERCANTILE EXCHANGE',
    ];
    const gold = COT_TARGETS.find((t) => t.key === 'gold')!;
    expect(names.filter((n) => gold.re.test(n))).toEqual(['GOLD - COMMODITY EXCHANGE INC.']);
    const crude = COT_TARGETS.find((t) => t.key === 'crude')!;
    expect(names.filter((n) => crude.re.test(n))).toEqual([
      'WTI FINANCIAL CRUDE OIL - NEW YORK MERCANTILE EXCHANGE',
      'CRUDE OIL, LIGHT SWEET - NEW YORK MERCANTILE EXCHANGE',
    ]);
  });
});

describe('ymd', () => {
  it('formats a UTC date as YYYYMMDD', () => {
    expect(ymd(new Date(Date.UTC(2026, 10, 27)))).toBe('20261127');
    expect(ymd(new Date(Date.UTC(2026, 0, 5)))).toBe('20260105');
  });
});
