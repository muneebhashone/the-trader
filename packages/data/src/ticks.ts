/**
 * Free tick history: Binance's public trade archive (https://data.binance.vision, no key, no account).
 *
 * One file per symbol per UTC day of aggregated trades (every print, with aggressor side). Files are verified
 * against Binance's published SHA-256 checksum and cached as the original zip under `cacheDir`, so a day is
 * downloaded once. A day becomes available the morning after (UTC); a missing day is reported, never invented.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { TapeBuilder, type TickTape, concatTapes, parseAggTradesCsv } from '@trader/shared';
import { zipTextEntry } from './zip.ts';

const BASE = 'https://data.binance.vision/data/spot/daily/aggTrades';

export interface TickArchiveOptions {
  /** where the zips are kept, e.g. data/ticks */
  cacheDir: string;
  /** merge consecutive same-price same-side prints (default true; keeps the path and volume-at-price exact) */
  merge?: boolean;
  fetchImpl?: typeof fetch;
  onProgress?: (day: string, i: number, n: number, cached: boolean) => void;
}

export const dayOf = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

async function download(url: string, f: typeof fetch): Promise<Buffer | null> {
  const r = await f(url, { signal: AbortSignal.timeout(120000) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return Buffer.from(await r.arrayBuffer());
}

/** The zip for one day, from the cache or the archive (checksum-verified). null = not published. */
export async function binanceAggTradesZip(symbol: string, day: string, opts: TickArchiveOptions): Promise<{ zip: Buffer; cached: boolean } | null> {
  const dir = path.join(opts.cacheDir, 'binance', symbol);
  const file = path.join(dir, `${day}.zip`);
  if (fs.existsSync(file)) return { zip: fs.readFileSync(file), cached: true };
  const f = opts.fetchImpl ?? fetch;
  const name = `${symbol}-aggTrades-${day}.zip`;
  const zip = await download(`${BASE}/${symbol}/${name}`, f);
  if (!zip) return null;
  const sum = await download(`${BASE}/${symbol}/${name}.CHECKSUM`, f);
  if (sum) {
    const want = sum.toString('utf8').trim().split(/\s+/)[0]?.toLowerCase();
    const got = sha256(zip);
    if (want && want !== got) throw new Error(`checksum mismatch for ${name}: archive says ${want.slice(0, 12)}…, file is ${got.slice(0, 12)}…`);
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file + '.part', zip);
  fs.renameSync(file + '.part', file); // never leave a half-written cache entry
  return { zip, cached: false };
}

export function tapeFromAggTradesZip(symbol: string, zip: Buffer, merge = true): TickTape {
  const { text } = zipTextEntry(zip, /\.csv$/i);
  const b = new TapeBuilder(symbol, 'binance-archive', merge);
  parseAggTradesCsv(text, b);
  return b.build();
}

/**
 * Every print for [from, to) (unix seconds), day by day. Days not yet published (or before the symbol listed)
 * are returned in `missing`; the caller decides whether a partial tape is acceptable.
 */
export async function loadBinanceTicks(symbol: string, from: number, to: number, opts: TickArchiveOptions): Promise<{ tape: TickTape; days: string[]; missing: string[]; prints: number }> {
  const days: string[] = [];
  for (let t = Math.floor(from / 86400) * 86400; t < to; t += 86400) days.push(dayOf(t));
  const tapes: TickTape[] = [];
  const missing: string[] = [];
  for (let i = 0; i < days.length; i++) {
    const z = await binanceAggTradesZip(symbol, days[i], opts);
    opts.onProgress?.(days[i], i + 1, days.length, !!z?.cached);
    if (!z) {
      missing.push(days[i]);
      continue;
    }
    tapes.push(tapeFromAggTradesZip(symbol, z.zip, opts.merge ?? true));
  }
  const all = tapes.length ? concatTapes(tapes) : new TapeBuilder(symbol, 'binance-archive').build();
  // trim to the requested window
  let lo = 0;
  while (lo < all.length && all.time[lo] < from) lo++;
  let hi = all.length;
  while (hi > lo && all.time[hi - 1] >= to) hi--;
  const tape: TickTape = { ...all, length: hi - lo, time: all.time.subarray(lo, hi), price: all.price.subarray(lo, hi), qty: all.qty.subarray(lo, hi), buy: all.buy.subarray(lo, hi) };
  return { tape, days: days.filter((d) => !missing.includes(d)), missing, prints: tape.length };
}
