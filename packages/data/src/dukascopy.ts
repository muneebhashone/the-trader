import { createRequire } from 'node:module';
import { resolveInstrument, zonedParts, type Candle } from '@trader/shared';
import { UA } from './http.ts';

const { decompressFile } = createRequire(import.meta.url)('lzma-purejs') as { decompressFile(input: Uint8Array): Uint8Array };
const HOUR = 3600;
export const DUKASCOPY_SOURCE = 'Dukascopy BID hourly archive (https://datafeed.dukascopy.com/datafeed/)';
const CURRENCIES = new Set(['USD', 'EUR', 'JPY', 'GBP', 'CHF', 'CAD', 'AUD', 'NZD']);
const cache = new Map<string, Promise<{ candles: Candle[]; legacyHttp: boolean }>>();

export function supportsDukascopyFx(symbol: string) {
  const { base, quote, market } = resolveInstrument(symbol);
  return market === 'forex' && CURRENCIES.has(base) && CURRENCIES.has(quote);
}

/** BI5 hourly records are big-endian: elapsed seconds, open, close, low, high, volume. */
export function decodeDukascopyHourly(bytes: Uint8Array, month: number, scale: number): Candle[] {
  const data = Uint8Array.from(decompressFile(bytes));
  const view = new DataView(data.buffer);
  if (view.byteLength % 24) throw new Error('invalid BI5 candle record size');
  const date = new Date(month * 1000);
  const end = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) / 1000;
  const candles: Candle[] = [];
  for (let i = 0; i < view.byteLength; i += 24) {
    const volume = view.getFloat32(i + 20);
    if (!(volume > 0)) continue; // archive pads closures with zero-volume rows
    const open = view.getInt32(i + 4) / scale, close = view.getInt32(i + 8) / scale;
    const low = view.getInt32(i + 12) / scale, high = view.getInt32(i + 16) / scale;
    if (!(low > 0 && low <= Math.min(open, close) && high >= Math.max(open, close))) throw new Error('invalid BI5 OHLC prices');
    const offset = view.getUint32(i);
    const time = month + offset;
    if (offset % HOUR || time >= end || time <= (candles.at(-1)?.time ?? -Infinity)) throw new Error('invalid BI5 hourly timestamps');
    candles.push({ time, open, high, low, close, volume });
  }
  return candles;
}

export async function dukascopyFxHistory(symbol: string, tf: '1h' | '4h' | '1d', from: number, to: number, fetcher = globalThis.fetch) {
  if (!supportsDukascopyFx(symbol)) throw new Error('Dukascopy archive support is limited to major currency crosses');
  const { base, quote } = resolveInstrument(symbol);
  const pair = base + quote;
  const start = new Date(from * 1000);
  const months: number[] = [];
  const now = Math.floor(Date.now() / 1000);
  const until = Math.min(now, to);
  const current = new Date(now * 1000);
  const currentMonth = Date.UTC(current.getUTCFullYear(), current.getUTCMonth(), 1) / 1000;
  for (let m = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1) / 1000; m <= until;) {
    months.push(m);
    if (months.length > 360) throw new Error('Dukascopy FX history is limited to 30 years per request');
    const d = new Date(m * 1000);
    m = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / 1000;
  }
  const out: ({ candles: Candle[]; legacyHttp: boolean } | undefined)[] = new Array(months.length);
  const failures = new Map<number, string>();
  let next = 0;
  const load = async () => {
    while (next < months.length) {
      const i = next++;
      const m = months[i];
      const date = new Date(m * 1000);
      const path = `${pair}/${date.getUTCFullYear()}/${String(date.getUTCMonth()).padStart(2, '0')}/BID_candles_hour_1.bi5`;
      const canCache = fetcher === globalThis.fetch && m < currentMonth;
      let data = canCache ? cache.get(path) : undefined;
      if (!data) {
        data = (async () => {
          const request = (scheme: 'http' | 'https') => fetcher(`${scheme}://datafeed.dukascopy.com/datafeed/${path}`, {
            headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(6000), redirect: 'error',
          });
          let r = await request('https').catch(() => undefined);
          const legacyHttp = !r?.ok;
          if (legacyHttp) {
            try { r = await request('http'); }
            catch (e) { throw new Error(`${path}: HTTPS and the provider's legacy HTTP archive unavailable (${(e as Error).message})`); }
          }
          if (!r?.ok) throw new Error(`${path}: HTTP ${r?.status ?? 'unavailable'}`);
          const cs = decodeDukascopyHourly(new Uint8Array(await r.arrayBuffer()), m, quote === 'JPY' ? 1000 : 100000);
          if (!cs.length) throw new Error(`${path}: empty archive`);
          return { candles: cs, legacyHttp };
        })();
        if (canCache) {
          cache.set(path, data);
          if (cache.size > 480) cache.delete(cache.keys().next().value!);
          void data.catch(() => { if (cache.get(path) === data) cache.delete(path); });
        }
      }
      try { out[i] = await data; }
      catch (e) { failures.set(i, (e as Error).message); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, months.length) }, load));
  const sec = tf === '1d' ? 86400 : tf === '4h' ? 4 * HOUR : HOUR;
  const buckets = new Map<number, Candle>();
  for (const c of out.flatMap(p => p?.candles ?? [])) {
    const time = Math.floor(c.time / sec) * sec;
    if (time < from || time > to || time + sec > now) continue;
    const b = buckets.get(time);
    if (!b) buckets.set(time, { ...c, time });
    else {
      b.close = c.close;
      b.high = Math.max(b.high, c.high);
      b.low = Math.min(b.low, c.low);
      b.volume += c.volume;
    }
  }
  const warnings = out.some(p => p?.legacyHttp) ? ['Some Dukascopy archive months used the provider’s legacy public HTTP endpoint when HTTPS was unavailable. Those downloads lack TLS integrity verification.'] : [];
  if (failures.size) {
    const examples = [...failures].sort(([a], [b]) => a - b).slice(0, 3).map(([, reason]) => reason).join(', ');
    const reason = `Dukascopy archive missing ${failures.size} of ${months.length} requested month(s): ${examples}.`;
    if (!buckets.size) throw new Error(reason);
    warnings.push(reason);
  }
  return { candles: [...buckets.values()], source: DUKASCOPY_SOURCE, venue: 'dukascopy', transport: 'rest' as const, warnings };
}

/** Match the regular US equity close, including US daylight-saving changes. */
export function fxNewYorkClose(hourly: Candle[]): Candle[] {
  return hourly.flatMap(c => {
    const ny = zonedParts(c.time + HOUR, 'America/New_York');
    if (ny.hour !== 16 || ny.minute !== 0 || ny.weekday === 0 || ny.weekday === 6) return [];
    // Exclude candidate early-close dates even when the exchange was open until 16:00.
    if ((ny.month === 7 && ny.day <= 4) || (ny.month === 12 && ny.day === 24) ||
        (ny.month === 11 && ny.weekday === 5 && ny.day >= 23 && ny.day <= 29)) return [];
    return [{ ...c, time: Date.UTC(ny.year, ny.month - 1, ny.day) / 1000 }];
  });
}

export async function dukascopyNewYorkCloses(symbol: string, from: number, to: number) {
  const result = await dukascopyFxHistory(symbol, '1h', from, to);
  return { ...result, candles: fxNewYorkClose(result.candles) };
}
