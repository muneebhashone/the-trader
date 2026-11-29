import { describe, expect, it } from 'vitest';
import { zonedToUtc } from '@trader/shared';
import {
  COT_TARGETS,
  TFF_TARGETS,
  bookFocus,
  cotFreshness,
  cotRelease,
  federalHoliday,
  parseCsvLine,
  loadEtfFlows,
  parseBitboFlows,
  parseEtfFlows,
  parseNinjaFlows,
  parseThresholdCsv,
  partitionEdge,
  percentileRank,
  presentEdge,
  ymd,
  type CotRow,
  type EdgeData,
  type TffRow,
  type TffSide,
} from '../src/edgedata.ts';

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

const ny = (y: number, m: number, d: number, h = 12, min = 0) => new Date(zonedToUtc(y, m, d, h, min, 'America/New_York') * 1000);

describe('CFTC release calendar', () => {
  it('keeps a normal week on Friday and moves a holiday week to the next weekday', () => {
    expect(federalHoliday('2026-04-03')).toBeNull();
    expect(federalHoliday('2026-11-26')).toBe('Thanksgiving Day');
    expect(federalHoliday('2026-07-03')).toBe('Independence Day');
    expect(cotRelease('2026-11-17')).toMatchObject({ date: '2026-11-20', holiday: null, normalFriday: '2026-11-20' });
    expect(cotRelease('2026-11-24')).toMatchObject({ date: '2026-11-30', normalFriday: '2026-11-27', holiday: 'Thanksgiving Day' });
    expect(cotRelease('2026-11-10')).toMatchObject({ date: '2026-11-16', holiday: 'Veterans Day' });
    expect(cotRelease('2026-12-22')).toMatchObject({ date: '2026-12-28', holiday: 'Christmas Day' });
    expect(cotRelease('2026-06-16')).toMatchObject({ date: '2026-06-22', holiday: 'Juneteenth' });
    expect(cotRelease('2026-06-30')).toMatchObject({ date: '2026-07-06', holiday: 'Independence Day' });
    expect(cotRelease('2026-03-31')).toMatchObject({ date: '2026-04-03', holiday: null });
  });

  it('says whether the report in hand is current, delayed by a holiday, or stale', () => {
    const delayed = cotFreshness('2026-11-17T00:00:00.000', ny(2026, 11, 29, 12, 0));
    expect(delayed.status).toBe('delayed-by-holiday');
    expect(delayed.expected).toBe('2026-11-17');
    expect(delayed.pending).toBe('2026-11-24');
    expect(delayed.holiday).toBe('Thanksgiving Day');
    expect(delayed.note).toBe(
      'CFTC report date 2026-11-17 is delayed-by-holiday: the 2026-11-24 report (Tuesday data, normally released Friday 2026-11-27) is held for Thanksgiving Day until 2026-11-30 15:30 America/New_York.',
    );

    const friday = cotFreshness('2026-11-17', ny(2026, 11, 21, 16, 0));
    expect(friday.status).toBe('current');
    expect(friday.note).toContain('Released 2026-11-20 15:30 America/New_York.');
    expect(cotFreshness('2026-11-17', ny(2026, 11, 26, 18, 0)).status).toBe('current');
    expect(cotFreshness('2026-11-17', ny(2026, 11, 27, 16, 0)).status).toBe('delayed-by-holiday');
    expect(cotFreshness('2026-11-17', ny(2026, 11, 30, 15, 29)).status).toBe('delayed-by-holiday');

    const late = cotFreshness('2026-11-17', ny(2026, 11, 30, 15, 31));
    expect(late.status).toBe('stale');
    expect(late.expected).toBe('2026-11-24');
    expect(late.note).toContain('released 2026-11-30 15:30 America/New_York');

    const caughtUp = cotFreshness('2026-11-24', ny(2026, 11, 30, 15, 31));
    expect(caughtUp.status).toBe('current');
    expect(caughtUp.note).toContain('Thanksgiving Day moved that release to 2026-11-30 15:30 America/New_York.');

    const veterans = cotFreshness('2026-11-03', ny(2026, 11, 13, 16, 0));
    expect(veterans).toMatchObject({ status: 'delayed-by-holiday', holiday: 'Veterans Day', pending: '2026-11-10', expected: '2026-11-03' });
    expect(cotFreshness('2026-11-10', ny(2026, 11, 29, 12, 0)).status).toBe('stale');
    expect(cotFreshness(null, ny(2026, 11, 21, 16, 0)).status).toBe('stale');
  });
});

describe('TFF contract names', () => {
  it('match the standard CME contracts and not the micro, nano or cash names', () => {
    const names = [
      'BITCOIN - CHICAGO MERCANTILE EXCHANGE',
      'MICRO BITCOIN - CHICAGO MERCANTILE EXCHANGE',
      'BITCOIN CASH - CHICAGO MERCANTILE EXCHANGE',
      'NANO BITCOIN - CHICAGO MERCANTILE EXCHANGE',
      'ETHER CASH SETTLED - CHICAGO MERCANTILE EXCHANGE',
      'MICRO ETHER  - CHICAGO MERCANTILE EXCHANGE',
      'NANO ETHER - CHICAGO MERCANTILE EXCHANGE',
    ];
    const bitcoin = TFF_TARGETS.find((t) => t.key === 'bitcoin')!;
    const ether = TFF_TARGETS.find((t) => t.key === 'ether')!;
    expect(names.filter((n) => bitcoin.re.test(n))).toEqual(['BITCOIN - CHICAGO MERCANTILE EXCHANGE']);
    expect(names.filter((n) => ether.re.test(n))).toEqual(['ETHER CASH SETTLED - CHICAGO MERCANTILE EXCHANGE']);
  });
});

function side(): TffSide {
  return { long: 2, short: 1, net: 1, netPctOi: 1, changeNet: 0, percentile: 0.5, crowded: null };
}

function cot(key: string): CotRow {
  return {
    key,
    label: key,
    matchedName: key,
    reportDate: '2026-11-17',
    openInterest: 1,
    long: 1,
    short: 0,
    net: 1,
    netPctOi: 1,
    changeNet: 0,
    percentile: 0.5,
    weeks: 20,
    crowded: null,
  };
}

function tff(key: string): TffRow {
  return {
    key,
    label: key,
    matchedName: key,
    reportDate: '2026-11-17',
    openInterest: 10,
    weeks: 20,
    assetManagers: side(),
    leveragedFunds: side(),
    dealers: side(),
  };
}

function sampleEdge(): EdgeData {
  return {
    fetchedAt: 0,
    cot: { asOf: '2026-11-17', rows: ['bitcoin', 'gold', 'silver', 'crude', 'sp500'].map(cot), error: null },
    tff: { asOf: '2026-11-17', rows: [tff('bitcoin'), tff('ether')], error: null },
    threshold: {
      asOf: '2026-11-27',
      count: 2,
      watchlist: [{ symbol: 'AAPL', name: 'Apple', category: 'Q', triggeredAt: 'later' }],
      sample: [
        { symbol: 'AAPL', name: 'Apple', category: 'Q', triggeredAt: 'earlier' },
        { symbol: 'MSFT', name: 'Microsoft', category: 'Q', triggeredAt: 't' },
      ],
      error: null,
    },
    ftd: {
      asOf: '2026-11-14',
      file: 'f',
      total: 2,
      watchlist: [],
      top: [
        { symbol: 'AAPL', quantity: 3, price: 1, settlement: '2026-11-14', description: 'Apple' },
        { symbol: 'MSFT', quantity: 1, price: 1, settlement: '2026-11-14', description: 'Microsoft' },
      ],
      error: null,
    },
    psx: {
      asOf: '2026-11-27',
      indices: [{ name: 'KSE100', level: '1', change: '1', changePct: '1', direction: 'up' }],
      stats: [{ label: 'Trades', value: '1' }],
      error: null,
    },
    etfFlows: {
      source: 'https://farside.co.uk',
      unit: 'US$m',
      asOf: '2026-11-27',
      error: null,
      tables: [
        { asset: 'bitcoin', source: 'https://farside.co.uk/btc/', unit: 'US$m', asOf: '2026-11-27', latest: null, recent: [], error: null },
        { asset: 'ether', source: 'https://farside.co.uk/eth/', unit: 'US$m', asOf: '2026-11-27', latest: null, recent: [], error: null },
      ],
    },
    notes: ['keep me', 'CFTC report date old note that must not survive'],
  };
}

describe('positioning relevance', () => {
  it('puts a bitcoin book ahead of the threshold sample and the PSX board', () => {
    const view = partitionEdge(sampleEdge(), ['BTCUSDT']);
    expect(view.relevant.cot.map((r) => r.key)).toEqual(['bitcoin']);
    expect(view.other.cot.map((r) => r.key)).toEqual(['gold', 'silver', 'crude', 'sp500']);
    expect(view.relevant.tff.map((r) => r.key)).toEqual(['bitcoin', 'ether']);
    expect(view.other.tff).toEqual([]);
    expect(view.relevant.etfFlows.map((t) => t.asset)).toEqual(['bitcoin']);
    expect(view.other.etfFlows.map((t) => t.asset)).toEqual(['ether']);
    expect(view.relevant.threshold).toEqual([]);
    expect(view.other.threshold.map((r) => r.symbol)).toEqual(['AAPL', 'MSFT']);
    expect(view.relevant.psx).toBeNull();
    expect(view.other.psx?.indices).toHaveLength(1);
    expect(view.focus).toEqual(['crypto', 'bitcoin']);
  });

  it('keeps gold and a PSX name, and leaves TFF with the rest', () => {
    const view = partitionEdge(sampleEdge(), ['XAUUSD', 'OGDC']);
    expect(view.relevant.cot.map((r) => r.key)).toEqual(['gold']);
    expect(view.relevant.tff).toEqual([]);
    expect(view.other.tff.map((r) => r.key)).toEqual(['bitcoin', 'ether']);
    expect(view.relevant.psx?.indices[0]?.name).toBe('KSE100');
    expect(view.other.psx).toBeNull();
    expect(view.relevant.etfFlows).toEqual([]);
  });

  it('treats any crypto as TFF-relevant and only bitcoin or ether as an ETF book', () => {
    const sol = partitionEdge(sampleEdge(), ['SOLUSDT']);
    expect(sol.relevant.cot.map((r) => r.key)).toEqual(['bitcoin']);
    expect(sol.relevant.tff.map((r) => r.key)).toEqual(['bitcoin', 'ether']);
    expect(sol.relevant.etfFlows).toEqual([]);
    expect(sol.other.etfFlows.map((t) => t.asset)).toEqual(['bitcoin', 'ether']);
    const ordered = partitionEdge(sampleEdge(), ['ETHUSDT', 'BTCUSDT']);
    expect(ordered.relevant.tff.map((r) => r.key)).toEqual(['ether', 'bitcoin']);
    expect(ordered.relevant.etfFlows.map((t) => t.asset)).toEqual(['ether', 'bitcoin']);
  });

  it('does not treat a futures root or a PKR pair as a Reg SHO equity, and dedupes the watchlist', () => {
    expect([...bookFocus(['ES']).equity]).toEqual([]);
    expect(bookFocus(['ES']).sp500).toBe(true);
    expect(bookFocus(['USDPKR']).psx).toBe(false);
    expect(bookFocus(['USDPKR']).crypto).toBe(false);
    const view = partitionEdge(sampleEdge(), ['AAPL', 'ES']);
    expect(view.relevant.threshold.map((r) => r.triggeredAt)).toEqual(['later']);
    expect(view.other.threshold.map((r) => r.symbol)).toEqual(['MSFT']);
    expect(view.relevant.ftd.map((r) => r.symbol)).toEqual(['AAPL']);
    expect(view.relevant.cot.map((r) => r.key)).toEqual(['sp500']);
    expect(bookFocus(['IBIT']).bitcoin).toBe(true);
    expect(bookFocus(['IBIT']).equity.has('IBIT')).toBe(true);
  });

  it('attaches freshness at read time and replaces a stale CFTC note', () => {
    const view = presentEdge(sampleEdge(), ['BTCUSDT'], ny(2026, 11, 29, 12, 0));
    expect(view.cot.freshness.status).toBe('delayed-by-holiday');
    expect(view.tff.freshness.status).toBe('delayed-by-holiday');
    expect(view.notes.filter((n) => n.startsWith('CFTC report date'))).toEqual([view.cot.freshness.note]);
    expect(view.notes).toContain('keep me');
    expect(view.relevantTo).toEqual(['BTCUSDT']);
    expect(view.other.psx).not.toBeNull();
  });
});

describe('spot ETF flow table', () => {
  const html = `
    <h1>Bitcoin ETF Flow (US$m)</h1>
    <table class="etf">
      <tr><td></td><td></td><td>Total</td></tr>
      <tr><td></td><td>IBIT</td><td></td></tr>
      <tr><td>Fee</td><td>0.25</td><td></td></tr>
      <tr><td>09 Nov 2026</td><td><span class="redFont">(213.2)</span></td><td>61,484</td></tr>
      <tr><td>Total</td><td>1,000.0</td><td>2</td></tr>
      <tr><td>Average</td><td>1.0</td><td>2</td></tr>
    </table>`;

  it('reads the date, an outflow in parentheses, and the total column', () => {
    const parsed = parseEtfFlows(html);
    expect(parsed.unit).toBe('US$m');
    expect(parsed.rows).toEqual([{ date: '2026-11-09', byTicker: { IBIT: -213.2 }, total: 61484 }]);
  });

  it('returns no rows when the table is missing', () => {
    expect(parseEtfFlows('<html>Access denied</html>').rows).toEqual([]);
  });

  const ninjaBtc = `
    <table><caption>Last 15 trading days by fund (USD)</caption>
      <tr><th>Date</th><th>Net flow</th><th>IBIT</th><th>Other funds</th><th>BTC price</th></tr>
      <tr><td><time datetime="2026-11-27">27 Nov 2026</time></td><td>-$389.00M</td><td>-$327.20M</td><td>-$61.80M</td><td>$91,000</td></tr>
      <tr><td><time datetime="2026-11-26">26 Nov 2026</time></td><td>$10.00M</td><td title="Not reported">—</td><td>$10.00M</td><td>$90,000</td></tr>
    </table>`;
  const ninjaEth = `
    <table>
      <tr><th>Date</th><th>Net flow</th><th>ETHA</th><th>Other funds</th><th>ETH price</th></tr>
      <tr><td><time datetime="2026-11-27">27 Nov 2026</time></td><td>-$69.40M</td><td>-$57.30M</td><td>-$12.10M</td><td>$3,000</td></tr>
    </table>`;
  const bitbo = `
    <h2>Bitcoin ETF Flow (US$m)</h2>
    <table class="stats-table">
      <tr><th>Date</th><th>IBIT</th><th>FBTC</th><th>Totals</th></tr>
      <tr><td>Nov 25, 2026</td><td>-326.3</td><td>-50.0</td><td>-400.1</td></tr>
      <tr><td>Nov 24, 2026</td><td>10.0</td><td>2.5</td><td>12.5</td></tr>
    </table>`;

  it('reads a NinjaTools table as millions, with an em dash as missing', () => {
    const parsed = parseNinjaFlows(ninjaBtc);
    expect(parsed.unit).toBe('US$m');
    expect(parsed.rows.map((r) => r.date)).toEqual(['2026-11-26', '2026-11-27']);
    expect(parsed.rows[1]).toEqual({ date: '2026-11-27', byTicker: { IBIT: -327.2, Other: -61.8 }, total: -389 });
    expect(parsed.rows[0].byTicker.IBIT).toBeNull();
    expect(parsed.rows[0].total).toBe(10);
    expect(JSON.stringify(parsed)).not.toContain('91000');
  });

  it('reads the Bitbo bitcoin table as signed US$ millions', () => {
    const parsed = parseBitboFlows(bitbo);
    expect(parsed.unit).toBe('US$m');
    expect(parsed.rows).toEqual([
      { date: '2026-11-24', byTicker: { IBIT: 10, FBTC: 2.5 }, total: 12.5 },
      { date: '2026-11-25', byTicker: { IBIT: -326.3, FBTC: -50 }, total: -400.1 },
    ]);
  });

  it('uses NinjaTools when Farside returns 403', async () => {
    const flows = await loadEtfFlows(async (url) => {
      if (url.includes('farside.co.uk')) throw new Error('HTTP 403');
      if (url.includes('ninjatools.io/tools/bitcoin')) return ninjaBtc;
      if (url.includes('ninjatools.io/tools/ethereum')) return ninjaEth;
      throw new Error(`unexpected ${url}`);
    });
    expect(flows.error).toBeNull();
    expect(flows.unit).toBe('US$m');
    const btc = flows.tables.find((t) => t.asset === 'bitcoin')!;
    const eth = flows.tables.find((t) => t.asset === 'ether')!;
    expect(btc.source).toBe('https://ninjatools.io/tools/bitcoin-etf-flows');
    expect(btc.asOf).toBe('2026-11-27');
    expect(btc.recent[0].date).toBe('2026-11-26');
    expect(eth.source).toBe('https://ninjatools.io/tools/ethereum-etf-flows');
    expect(eth.latest?.byTicker.ETHA).toBe(-57.3);
    expect(flows.source).toContain('ninjatools.io');
    expect(flows.source).not.toContain('farside');
  });

  it('uses Bitbo for bitcoin when Farside and NinjaTools fail', async () => {
    const flows = await loadEtfFlows(async (url) => {
      if (url.includes('bitbo.io')) return bitbo;
      throw new Error('HTTP 403');
    });
    const btc = flows.tables.find((t) => t.asset === 'bitcoin')!;
    const eth = flows.tables.find((t) => t.asset === 'ether')!;
    expect(btc.error).toBeNull();
    expect(btc.source).toBe('https://bitbo.io/treasuries/etf-flows/');
    expect(btc.asOf).toBe('2026-11-25');
    expect(eth.error).toMatch(/403/);
    expect(eth.recent).toEqual([]);
    expect(flows.error).toBeNull();
  });

  it('keeps the error when every ETF source fails', async () => {
    const flows = await loadEtfFlows(async () => { throw new Error('HTTP 403'); });
    expect(flows.tables.every((t) => t.recent.length === 0)).toBe(true);
    expect(flows.error).toMatch(/403/);
    expect(flows.source).toBe('https://farside.co.uk');
  });

  it('keeps Farside when that table has dated rows', async () => {
    const flows = await loadEtfFlows(async (url) => {
      if (!url.includes('farside.co.uk')) throw new Error('fallback should not be fetched');
      return html;
    });
    expect(flows.error).toBeNull();
    expect(flows.tables.every((t) => t.source.startsWith('https://farside.co.uk/'))).toBe(true);
    expect(flows.tables[0].asOf).toBe('2026-11-09');
    expect(flows.tables[0].recent[0].byTicker.IBIT).toBe(-213.2);
  });
});

describe('positioning reading', async () => {
  const { positionReading } = await import('../src/edgedata.ts');
  it('says "least short" for a net-short group at the top of its range, never "crowded long"', () => {
    expect(positionReading(-1211, 1, 170)).toBe('net short, but the least short in 170 weeks (top decile of net)');
    expect(positionReading(2285, 0.02, 170)).toBe('net long, but the least long in 170 weeks (bottom decile of net)');
    expect(positionReading(5000, 0.95, 52)).toMatch(/near its longest/);
    expect(positionReading(100, 0.5)).toBeNull();
  });
});

describe('COT freshness when the fetch failed', () => {
  it('says the fetch failed (unavailable), not that an old report is stale', () => {
    const f = cotFreshness(null, new Date('2026-11-29T17:00:00Z'), 'fetch failed');
    expect(f.status).toBe('unavailable');
    expect(f.note).toMatch(/CFTC fetch failed \(fetch failed\)/);
    expect(cotFreshness(null, new Date('2026-11-29T17:00:00Z')).status).toBe('stale');
  });
});
