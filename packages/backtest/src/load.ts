import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { type Candle, tfSeconds } from '@trader/shared';
import { runBacktest, type RunOptions } from './engine.ts';
import { BUILTIN_STRATEGIES } from './strategies.ts';
import type { Strategy } from './types.ts';

export type CandleFetcher = (symbol: string, tf: string, range: { from?: number; to?: number; limit?: number }) => Promise<{ candles: Candle[]; source: string }>;

/**
 * Fetch a long history by paging forward from `from` (providers cap one request at ~20k bars).
 * Without `from`, fetches the most recent `limit` bars.
 */
export async function loadHistory(fetch: CandleFetcher, symbol: string, tf: string, opts: { from?: number; to?: number; limit?: number } = {}): Promise<{ candles: Candle[]; sources: string[] }> {
  const tfSec = tfSeconds(tf);
  const sources = new Set<string>();
  if (opts.from === undefined) {
    const r = await fetch(symbol, tf, { to: opts.to, limit: opts.limit ?? 5000 });
    sources.add(r.source);
    return { candles: r.candles, sources: [...sources] };
  }
  const to = opts.to ?? Math.floor(Date.now() / 1000);
  const out: Candle[] = [];
  let from = opts.from;
  for (let page = 0; page < 50 && from < to; page++) {
    const r = await fetch(symbol, tf, { from, to, limit: 20000 });
    sources.add(r.source);
    const fresh = r.candles.filter((c) => c.time >= from && c.time <= to && (!out.length || c.time > out[out.length - 1].time));
    if (!fresh.length) break;
    out.push(...fresh);
    from = fresh[fresh.length - 1].time + tfSec;
    if (opts.limit && out.length >= opts.limit) break;
  }
  return { candles: opts.limit ? out.slice(0, opts.limit) : out, sources: [...sources] };
}

export function isStrategy(x: unknown): x is Strategy {
  return !!x && typeof x === 'object' && typeof (x as Strategy).name === 'string' && typeof (x as Strategy).onBar === 'function' && typeof (x as Strategy).params === 'object';
}

/** User strategies: every .ts/.js file in `dir` whose default export (or `strategy` export) is a Strategy. */
export async function loadUserStrategies(dir: string): Promise<{ strategies: Strategy[]; errors: { file: string; error: string }[] }> {
  const strategies: Strategy[] = [];
  const errors: { file: string; error: string }[] = [];
  if (!fs.existsSync(dir)) return { strategies, errors };
  for (const f of fs.readdirSync(dir).sort()) {
    if (!/\.(ts|js|mjs)$/.test(f) || f.endsWith('.d.ts') || f.startsWith('_')) continue;
    const file = path.join(dir, f);
    try {
      const mod = await import(pathToFileURL(file).href + `?t=${fs.statSync(file).mtimeMs}`);
      const s = mod.default ?? mod.strategy;
      if (!isStrategy(s)) throw new Error('no default export with { name, params, onBar }');
      strategies.push({ ...s, description: s.description ?? '', source: file } as Strategy);
    } catch (e) {
      errors.push({ file, error: (e as Error).message });
    }
  }
  return { strategies, errors };
}

export async function allStrategies(userDir?: string) {
  const user = userDir ? await loadUserStrategies(userDir) : { strategies: [], errors: [] };
  const byName = new Map<string, Strategy & { builtin?: boolean }>();
  for (const s of BUILTIN_STRATEGIES) byName.set(s.name, { ...s, builtin: true });
  for (const s of user.strategies) byName.set(s.name, s); // a user strategy may shadow a built-in
  return { strategies: [...byName.values()], errors: user.errors };
}

export async function findStrategy(name: string, userDir?: string): Promise<Strategy> {
  if (/[\\/]|\.(ts|js|mjs)$/.test(name) && fs.existsSync(name)) {
    const mod = await import(pathToFileURL(path.resolve(name)).href);
    const s = mod.default ?? mod.strategy;
    if (!isStrategy(s)) throw new Error(`${name}: no default export with { name, params, onBar }`);
    return s;
  }
  const { strategies, errors } = await allStrategies(userDir);
  const s = strategies.find((x) => x.name === name);
  if (!s) {
    const err = errors.length ? ` (failed to load: ${errors.map((e) => `${path.basename(e.file)}: ${e.error}`).join('; ')})` : '';
    throw new Error(`unknown strategy "${name}". Available: ${strategies.map((x) => x.name).join(', ')}${err}`);
  }
  return s;
}

/**
 * Lookahead audit. A strategy that only uses the past makes the same decision on bar i whether or not
 * bars after i exist. Re-run on several truncated histories and compare every signal up to each cut
 * (including the cut bar itself, where a strategy that peeks even one bar ahead has nothing to peek at).
 */
export function lookaheadAudit(candles: Candle[], strategy: Strategy<any>, opts: RunOptions, cuts = [0.5, 0.6, 0.7, 0.8, 0.9]): { ok: boolean; checked: number; mismatches: { bar: number; full?: string; truncated?: string }[] } {
  const cfg = { ...opts.config, fast: true, closeAtEnd: false };
  const customs = new Map<string, (c: readonly Candle[]) => (number | null)[]>();
  const full = runBacktest(candles, strategy, { ...opts, config: cfg, onCustom: (k, f) => customs.set(k, f) });
  const mismatches: { bar: number; full?: string; truncated?: string }[] = [];
  let checked = 0;
  // 1. repaint check: a causal series never changes its past when more bars arrive
  for (const [name, compute] of customs) {
    const whole = compute(candles);
    const steps = 25;
    let found = false;
    for (let s = 1; s <= steps && !found; s++) {
      const cut = Math.max(2, Math.floor((candles.length * s) / (steps + 1)));
      const pre = compute(candles.slice(0, cut));
      for (let i = 0; i < cut; i++) {
        checked++;
        const a = whole[i] ?? null;
        const b = pre[i] ?? null;
        if (a !== b && !(a !== null && b !== null && Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a)))) {
          mismatches.push({ bar: i, full: `custom "${name}" = ${a}`, truncated: `= ${b} when only bars 0..${cut - 1} exist (repaints)` });
          found = true;
          break;
        }
      }
    }
  }
  // 2. decision check: the same signals on truncated histories
  for (const f of cuts) {
    const cut = Math.floor(candles.length * f);
    if (cut < 10) continue;
    let part;
    try {
      part = runBacktest(candles.slice(0, cut), strategy, { ...opts, config: cfg });
    } catch (e) {
      mismatches.push({ bar: cut - 1, truncated: `crashed on truncated data: ${(e as Error).message}` });
      continue;
    }
    const group = (sig: { bar: number; action: string }[]) => {
      const m = new Map<number, string>();
      for (const s of sig) if (s.bar < cut) m.set(s.bar, (m.get(s.bar) ? m.get(s.bar) + ' ' : '') + s.action);
      return m;
    };
    const a = group(full.signals);
    const b = group(part.signals);
    for (const bar of new Set([...a.keys(), ...b.keys()])) {
      checked++;
      if (a.get(bar) !== b.get(bar) && !mismatches.some((x) => x.bar === bar)) mismatches.push({ bar, full: a.get(bar), truncated: b.get(bar) });
    }
  }
  mismatches.sort((x, y) => x.bar - y.bar);
  return { ok: mismatches.length === 0, checked, mismatches: mismatches.slice(0, 10) };
}
