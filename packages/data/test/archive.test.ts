import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { loadBinanceTicks, sp500MembershipCsv } from '../src/index.ts';

/** One-entry deflate ZIP (the reader skips CRC), so the loader is tested without a network or fixture file. */
function zip1(name: string, body: string): Buffer {
  const n = Buffer.from(name);
  const raw = Buffer.from(body);
  const data = deflateRawSync(raw);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(raw.length, 22);
  local.writeUInt16LE(n.length, 26);
  const cen = Buffer.alloc(46);
  cen.writeUInt32LE(0x02014b50, 0);
  cen.writeUInt16LE(8, 10);
  cen.writeUInt32LE(data.length, 20);
  cen.writeUInt32LE(raw.length, 24);
  cen.writeUInt16LE(n.length, 28);
  const central = Buffer.concat([cen, n]);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(30 + n.length + data.length, 16);
  return Buffer.concat([local, n, data, central, eocd]);
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'trader-ticks-'));
const DAY0 = Date.UTC(2026, 10, 1) / 1000;

function archive(days: Record<string, string>, opts: { badChecksum?: boolean } = {}) {
  const calls: string[] = [];
  const f = (async (url: string) => {
    calls.push(url);
    const m = /aggTrades-(\d{4}-\d{2}-\d{2})\.zip(\.CHECKSUM)?$/.exec(url);
    if (!m || !(m[1] in days)) return new Response('not found', { status: 404 });
    const z = zip1(`BTCUSDT-aggTrades-${m[1]}.csv`, days[m[1]]);
    if (m[2]) {
      const h = opts.badChecksum ? '0'.repeat(64) : createHash('sha256').update(z).digest('hex');
      return new Response(`${h}  BTCUSDT-aggTrades-${m[1]}.zip`);
    }
    return new Response(z);
  }) as unknown as typeof fetch;
  return { f, calls };
}

const us = (t: number) => Math.round(t * 1e6);

describe('Binance trade archive loader', () => {
  const csv1 = [`1,100.5,1,1,1,${us(DAY0 + 10)},True,True`, `2,100.6,2,2,2,${us(DAY0 + 20)},False,True`].join('\n');
  const csv2 = [`3,100.7,1,3,3,${us(DAY0 + 86400 + 5)},False,True`].join('\n');

  it('downloads, verifies, caches, and reports days not yet published', async () => {
    const dir = tmp();
    const { f, calls } = archive({ '2026-11-01': csv1, '2026-11-02': csv2 });
    const r = await loadBinanceTicks('BTCUSDT', DAY0, DAY0 + 3 * 86400, { cacheDir: dir, fetchImpl: f });
    expect(r.days).toEqual(['2026-11-01', '2026-11-02']);
    expect(r.missing).toEqual(['2026-11-03']);
    expect(r.tape.length).toBe(3);
    expect(Array.from(r.tape.price)).toEqual([100.5, 100.6, 100.7]);
    expect(r.tape.buy[0]).toBe(0);
    // second load comes from the cache: only the unpublished day is asked for again
    const before = calls.length;
    await loadBinanceTicks('BTCUSDT', DAY0, DAY0 + 3 * 86400, { cacheDir: dir, fetchImpl: f });
    expect(calls.slice(before).every((u) => u.includes('2026-11-03'))).toBe(true);
  });

  it('refuses a file whose checksum does not match, and caches nothing', async () => {
    const dir = tmp();
    const { f } = archive({ '2026-11-01': csv1 }, { badChecksum: true });
    await expect(loadBinanceTicks('BTCUSDT', DAY0, DAY0 + 86400, { cacheDir: dir, fetchImpl: f })).rejects.toThrow(/checksum mismatch/);
    expect(fs.existsSync(path.join(dir, 'binance', 'BTCUSDT', '2026-11-01.zip'))).toBe(false);
  });

  it('trims the tape to the requested window', async () => {
    const dir = tmp();
    const { f } = archive({ '2026-11-01': csv1 });
    const r = await loadBinanceTicks('BTCUSDT', DAY0 + 15, DAY0 + 86400, { cacheDir: dir, fetchImpl: f });
    expect(Array.from(r.tape.price)).toEqual([100.6]);
  });
});

describe('S&P 500 membership file', () => {
  const body = 'ticker,start_date,end_date\nAAA,2000-01-03,\nBBB,2001-02-01,2010-05-03\n';
  it('fetches with the dataset as-of, caches, and serves a stale cache when offline', async () => {
    const dir = tmp();
    let online = true;
    const f = (async (url: string) => {
      if (!online) throw new Error('offline');
      if (url.includes('api.github.com')) return new Response(JSON.stringify([{ commit: { committer: { date: '2026-09-07T14:57:01Z' } } }]));
      return new Response(body);
    }) as unknown as typeof fetch;
    const a = await sp500MembershipCsv(dir, { fetchImpl: f });
    expect(a.cached).toBe(false);
    expect(a.asOf).toBe('2026-09-07');
    expect(a.source).toMatch(/MIT; data as of 2026-09-07/);
    const b = await sp500MembershipCsv(dir, { fetchImpl: f });
    expect(b.cached).toBe(true);
    online = false;
    const c = await sp500MembershipCsv(dir, { fetchImpl: f, maxAgeDays: 0 });
    expect(c.csv).toBe(body);
    expect(c.source).toMatch(/stale/);
  });

  it('rejects a file that is not the membership table', async () => {
    const f = (async () => new Response('<html>rate limited</html>')) as unknown as typeof fetch;
    await expect(sp500MembershipCsv(tmp(), { fetchImpl: f })).rejects.toThrow(/unexpected file format/);
  });
});
