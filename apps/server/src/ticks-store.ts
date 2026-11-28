/**
 * Tick tapes for backtests, cached under data/ticks (gitignored). Crypto only: the free archive is Binance's.
 */
import path from 'node:path';
import { loadBinanceTicks } from '@trader/data';
import { type TickTape, resolveInstrument } from '@trader/shared';
import { DATA_DIR } from './paths.ts';

export const TICK_DIR = path.join(DATA_DIR, 'ticks');
export const MAX_TICK_DAYS = 90;

export async function ticksFor(symbol: string, from: number, to: number, onProgress?: (day: string, i: number, n: number, cached: boolean) => void): Promise<{ tape: TickTape; days: string[]; missing: string[] }> {
  const inst = resolveInstrument(symbol);
  if (inst.market !== 'crypto') throw new Error(`tick replay needs a crypto symbol (free prints come from the Binance archive); ${inst.display} is ${inst.market}`);
  const code = inst.sources.binance ?? inst.symbol;
  if ((to - from) / 86400 > MAX_TICK_DAYS + 1) throw new Error(`at most ${MAX_TICK_DAYS} days of ticks per run (~15 MB/day for BTCUSDT)`);
  return loadBinanceTicks(code.toUpperCase(), from, to, { cacheDir: TICK_DIR, onProgress });
}
