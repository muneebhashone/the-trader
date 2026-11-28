import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { parseFtd, parsePsxIndices, parsePsxStats } from '../src/edgedata.ts';
import { readZip, zipTextEntry } from '../src/zip.ts';

/** Build a real ZIP in memory so the reader is tested against the format, not a fixture file. */
function buildZip(files: { name: string; body: Buffer; method: 0 | 8 }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const data = f.method === 8 ? deflateRawSync(f.body) : f.body;
    const crc = 0; // the reader does not verify CRC

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(f.method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(f.body.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(f.method, 10);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(f.body.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(offset, 42);
    centrals.push(cen, name);

    offset += 30 + name.length + data.length;
  }

  const central = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, eocd]);
}

describe('zip reader', () => {
  it('reads a stored entry', () => {
    const zip = buildZip([{ name: 'a.txt', body: Buffer.from('hello world'), method: 0 }]);
    const entries = readZip(zip);
    expect(entries).toHaveLength(1);
    expect(entries[0].name).toBe('a.txt');
    expect(entries[0].data.toString()).toBe('hello world');
  });

  it('inflates a deflated entry', () => {
    const body = Buffer.from('SETTLEMENT DATE|CUSIP|SYMBOL\n20260101|x|AAPL\n'.repeat(50));
    const zip = buildZip([{ name: 'cnsfails.txt', body, method: 8 }]);
    expect(zipTextEntry(zip).text).toBe(body.toString());
  });

  it('picks the entry matching the pattern', () => {
    const zip = buildZip([
      { name: 'readme.md', body: Buffer.from('ignore'), method: 0 },
      { name: 'data.txt', body: Buffer.from('take me'), method: 0 },
    ]);
    expect(zipTextEntry(zip).name).toBe('data.txt');
  });

  it('rejects a non-zip buffer', () => {
    expect(() => readZip(Buffer.from('definitely not a zip file'))).toThrow(/not a zip|too short/);
  });
});

describe('FTD parser', () => {
  const text = [
    'SETTLEMENT DATE|CUSIP|SYMBOL|QUANTITY (FAILS)|DESCRIPTION|PRICE',
    '2026-11-14|037833100|AAPL|1200|APPLE INC|228.10',
    '2026-11-17|037833100|AAPL|800|APPLE INC|229.00',
    '2026-11-14|88160R101|TSLA|5000|TESLA INC|410.50',
  ].join('\n');

  it('sums quantity per symbol across settlement dates', () => {
    const rows = parseFtd(text);
    const aapl = rows.find((r) => r.symbol === 'AAPL')!;
    expect(aapl.quantity).toBe(2000);
    expect(aapl.settlement).toBe('2026-11-17'); // latest seen
  });

  it('sorts by cumulative fails descending', () => {
    expect(parseFtd(text)[0].symbol).toBe('TSLA');
  });

  it('ignores the header and malformed rows', () => {
    expect(parseFtd('nonsense\n2026-11-14|X|MSFT|10|MICROSOFT|400').map((r) => r.symbol)).toEqual(['MSFT']);
  });

  it('normalises the SEC YYYYMMDD settlement format to ISO', () => {
    const rows = parseFtd('20261030|X|AAPL|5|APPLE INC|228.10');
    expect(rows[0].settlement).toBe('2026-10-30');
  });

  it('sorts normalised dates chronologically', () => {
    const rows = parseFtd(['20261020|X|AAA|1|A|1', '20261030|Y|AAA|1|A|1'].join('\n'));
    expect(rows[0].settlement).toBe('2026-10-30');
  });
});

describe('PSX parsers', () => {
  const html = `<div class="glide__slide"><div class="topIndices__item"><div><div class="topIndices__item__name">KSE100</div><div class="topIndices__item__val">177,663.89</div></div><div class="change__text--neg"><div class="topIndices__item__change"><i class="icon-down-dir"></i> -396.79</div><div class="topIndices__item__changep">(-0.22%)</div></div></div></div><div class="glide__slide"><div class="topIndices__item"><div><div class="topIndices__item__name">ALLSHR</div><div class="topIndices__item__val">106,405.65</div></div><div class="change__text--pos"><div class="topIndices__item__change"><i class="icon-up-dir"></i> 120.10</div><div class="topIndices__item__changep">(0.11%)</div></div></div></div><div class="markets__item__stat"><div class="markets__item__stat__label">Volume</div><div>717,778,655</div></div>`;

  it('extracts index level and direction', () => {
    const rows = parsePsxIndices(html);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ name: 'KSE100', level: '177,663.89', direction: 'down', changePct: '-0.22%' });
    expect(rows[1]).toMatchObject({ name: 'ALLSHR', direction: 'up' });
  });

  it('strips the direction icon from the change value', () => {
    expect(parsePsxIndices(html)[0].change).toBe('-396.79');
  });

  it('extracts market stats', () => {
    expect(parsePsxStats(html)).toEqual([{ label: 'Volume', value: '717,778,655' }]);
  });

  it('returns empty rather than throwing on a layout change', () => {
    expect(parsePsxIndices('<html><body>maintenance</body></html>')).toEqual([]);
  });

  it('dedupes per-segment stats so the equities board wins', () => {
    const multi = html + '<div class="markets__item__stat"><div class="markets__item__stat__label">Volume</div><div>248,220,146</div></div>';
    const stats = parsePsxStats(multi);
    expect(stats.filter((s) => s.label === 'Volume')).toEqual([{ label: 'Volume', value: '717,778,655' }]);
    expect(new Set(stats.map((s) => s.label)).size).toBe(stats.length);
  });
});
