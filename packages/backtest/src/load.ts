import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { candleFeed, type Candle, type CandleFeed, type CandleInput, type Instrument, resolveInstrument, tfSeconds } from '@trader/shared';
import { runBacktest, type RunOptions } from './engine.ts';
import { BUILTIN_STRATEGIES } from './strategies.ts';
import { BUILTIN_PORTFOLIO_STRATEGIES } from './portfolio-strategies.ts';
import { isPortfolioStrategy, type PortfolioOptions, type PortfolioStrategy, runPortfolioBacktest } from './portfolio.ts';
import type { Strategy } from './types.ts';
import { loadPythonStrategy } from './python.ts';

export type CandleFetcher = (symbol: string, tf: string, range: { from?: number; to?: number; limit?: number; prefer?: string }) => Promise<CandleInput & { source: string }>;

export interface HistoryFeed extends CandleFeed {
  symbol: string;
  from: number;
  to: number;
}

/** Load user-supplied OHLCV data without sorting or silently repairing it. */
export function loadCsv(file: string, tf: string): { candles: Candle[]; source: string; warnings: string[] } {
  if (!file.toLowerCase().endsWith('.csv')) throw new Error('own data supports CSV only (Parquet is not available)');
  const lines = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(line => line.trim());
  const header = (lines.shift() ?? '').split(',').map(x => x.trim().toLowerCase());
  const fields = ['time', 'open', 'high', 'low', 'close', 'volume'];
  const indexes = fields.map(f => header.indexOf(f));
  if (indexes.some(i => i < 0)) throw new Error('CSV requires header time,open,high,low,close,volume');
  const candles: Candle[] = [];
  let gaps = 0, nonPositive = 0, inverted = 0;
  for (const [i, line] of lines.entries()) {
    const cols = line.split(',').map(x => x.trim());
    const raw = cols[indexes[0]] ?? '';
    const time = /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : Date.parse(raw) / 1000;
    const values = indexes.slice(1).map(j => cols[j] === undefined || cols[j] === '' ? NaN : Number(cols[j]));
    if (!Number.isFinite(time) || values.some(v => !Number.isFinite(v))) throw new Error(`CSV row ${i + 2}: invalid time or OHLCV number`);
    const [open, high, low, close, volume] = values;
    const prev = candles[candles.length - 1];
    if (prev && time <= prev.time) throw new Error(`CSV row ${i + 2}: ${time === prev.time ? 'duplicate' : 'unsorted'} timestamp; timestamps must be strictly increasing`);
    if (prev && time - prev.time > tfSeconds(tf)) gaps++;
    if ([open, high, low, close].some(v => v <= 0)) nonPositive++;
    if (high < low) inverted++;
    candles.push({ time, open, high, low, close, volume });
  }
  const warnings = [`CSV data quality: ${gaps} gaps larger than ${tf}, 0 duplicate/unsorted timestamps, ${nonPositive} rows with non-positive prices, ${inverted} rows with high < low. Gaps may include market closures.`];
  return { candles, source: `csv:${file}`, warnings };
}

export async function loadStrategyAssets(fetch: CandleFetcher, strategy: Strategy<any>, tf: string, candles: Candle[]): Promise<Record<string, Candle[]>> {
  if (!candles.length) return {};
  const entries = await Promise.all((strategy.assets ?? []).map(async symbol => {
    const r = await loadHistory(fetch, symbol, tf, { from: candles[0].time - tfSeconds(tf) * 5, to: candles[candles.length - 1].time + tfSeconds(tf) });
    return [symbol, r.candles] as const;
  }));
  return Object.fromEntries(entries);
}

/**
 * Fetch a long history by paging forward from `from` (providers cap one request at ~20k bars).
 * Without `from`, fetches the most recent `limit` bars.
 */
export async function loadHistory(fetch: CandleFetcher, symbol: string, tf: string, opts: { from?: number; to?: number; limit?: number; prefer?: string } = {}): Promise<{ candles: Candle[]; sources: string[]; feeds: HistoryFeed[]; warnings: string[] }> {
  const tfSec = tfSeconds(tf);
  const feeds: HistoryFeed[] = [];
  const warnings = new Set<string>();
  const now = Math.floor(Date.now() / 1000);
  let incomplete = 0;
  let prefer = opts.prefer;
  const closed = (cs: Candle[]) => [...cs].sort((a, b) => a.time - b.time).filter(c => { if (c.time + tfSec > now) { incomplete++; return false; } return true; });
  const capture = (r: CandleInput, used: Candle[]) => {
    const feed = candleFeed(r, symbol);
    if (!feed || !used.length) return;
    prefer ??= feed.venue ?? undefined;
    if (feed.failover) warnings.add(`${symbol}: ${feed.failover}`);
    const segment = { ...feed, symbol, from: used[0].time, to: used.at(-1)!.time };
    const prior = feeds.at(-1);
    if (prior && prior.source === segment.source && prior.venue === segment.venue && prior.transport === segment.transport && prior.failover === segment.failover) prior.to = segment.to;
    else feeds.push(segment);
  };
  const finish = (candles: Candle[]) => {
    if (incomplete) warnings.add(`Excluded ${incomplete} incomplete ${tf} bar(s) for ${symbol}; backtests use closed bars only.`);
    const venues = new Set(feeds.map(f => f.venue));
    if (venues.size > 1) warnings.add(`${symbol}: history uses multiple venues (${[...venues].map(v => v ?? 'unknown').join(', ')}).`);
    return { candles, sources: [...new Set(feeds.map(f => f.venue && f.venue !== f.source ? `${f.source} (${f.venue})` : f.source))], feeds, warnings: [...warnings] };
  };
  const preference = () => prefer ? { prefer } : {};
  if (opts.from === undefined) {
    const r = await fetch(symbol, tf, { to: opts.to, limit: opts.limit ?? 5000, ...preference() });
    const candles = closed(r.candles);
    capture(r, candles);
    return finish(candles);
  }
  const to = opts.to ?? now;
  const out: Candle[] = [];
  let from = opts.from;
  for (let page = 0; page < 50 && from < to; page++) {
    const r = await fetch(symbol, tf, { from, to, limit: 20000, ...preference() });
    const fresh = closed(r.candles).filter(c => c.time >= from && c.time <= to && (!out.length || c.time > out[out.length - 1].time));
    const used = opts.limit ? fresh.slice(0, opts.limit - out.length) : fresh;
    if (!used.length) break;
    capture(r, used);
    out.push(...used);
    from = used.at(-1)!.time + tfSec;
    if (opts.limit && out.length >= opts.limit) break;
  }
  return finish(out);
}

export function isStrategy(x: unknown): x is Strategy {
  return !!x && typeof x === 'object' && typeof (x as Strategy).name === 'string' && typeof (x as Strategy).onBar === 'function' && typeof (x as Strategy).params === 'object';
}

/** User strategies: every .ts/.js file in `dir` whose default export (or `strategy` export) is a Strategy. */
export async function loadUserStrategies(dir: string): Promise<{ strategies: Strategy[]; portfolios: PortfolioStrategy[]; errors: { file: string; error: string }[] }> {
  const strategies: Strategy[] = [];
  const portfolios: PortfolioStrategy[] = [];
  const errors: { file: string; error: string }[] = [];
  if (!fs.existsSync(dir)) return { strategies, portfolios, errors };
  for (const f of fs.readdirSync(dir).sort()) {
    if (!/\.(ts|js|mjs|py)$/.test(f) || f.endsWith('.d.ts') || f.startsWith('_')) continue;
    const file = path.join(dir, f);
    try {
      if (f.endsWith('.py')) { strategies.push({ ...loadPythonStrategy(file), source: file }); continue; }
      const mod = await import(pathToFileURL(file).href + `?t=${fs.statSync(file).mtimeMs}`);
      const s = mod.default ?? mod.strategy;
      if (isPortfolioStrategy(s)) {
        portfolios.push({ ...s, description: s.description ?? '', source: file });
        continue;
      }
      if (!isStrategy(s)) throw new Error("no default export with { name, params, onBar } (or { kind: 'portfolio', onRebalance })");
      strategies.push({ ...s, description: s.description ?? '', source: file } as Strategy);
    } catch (e) {
      errors.push({ file, error: (e as Error).message });
    }
  }
  return { strategies, portfolios, errors };
}

export async function allStrategies(userDir?: string | string[]) {
  const users = await Promise.all((Array.isArray(userDir) ? userDir : userDir ? [userDir] : []).map(loadUserStrategies));
  const user = { strategies: users.flatMap(x => x.strategies), errors: users.flatMap(x => x.errors) };
  const byName = new Map<string, Strategy & { builtin?: boolean }>();
  for (const s of BUILTIN_STRATEGIES) byName.set(s.name, { ...s, builtin: true });
  for (const s of user.strategies) byName.set(s.name, s); // a user strategy may shadow a built-in
  return { strategies: [...byName.values()], errors: user.errors };
}

export async function findStrategy(name: string, userDir?: string | string[]): Promise<Strategy> {
  if (/[\\/]|\.(ts|js|mjs|py)$/.test(name) && fs.existsSync(name)) {
    if (name.endsWith('.py')) return { ...loadPythonStrategy(path.resolve(name)), source: path.resolve(name) };
    const mod = await import(pathToFileURL(path.resolve(name)).href + `?t=${fs.statSync(name).mtimeMs}`);
    const s = mod.default ?? mod.strategy;
    if (!isStrategy(s)) throw new Error(`${name}: no default export with { name, params, onBar }`);
    return { ...s, source: path.resolve(name) } as Strategy;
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

export async function allPortfolioStrategies(userDir?: string | string[]) {
  const users = await Promise.all((Array.isArray(userDir) ? userDir : userDir ? [userDir] : []).map(loadUserStrategies));
  const user = { portfolios: users.flatMap(x => x.portfolios), errors: users.flatMap(x => x.errors) };
  const byName = new Map<string, PortfolioStrategy & { builtin?: boolean }>();
  for (const s of BUILTIN_PORTFOLIO_STRATEGIES) byName.set(s.name, { ...s, builtin: true });
  for (const s of user.portfolios) byName.set(s.name, s);
  return { strategies: [...byName.values()], errors: user.errors };
}

export async function findPortfolioStrategy(name: string, userDir?: string | string[]): Promise<PortfolioStrategy> {
  if (/[\\/]|\.(ts|js|mjs)$/.test(name) && fs.existsSync(name)) {
    const file = path.resolve(name);
    const mod = await import(pathToFileURL(file).href + `?t=${fs.statSync(file).mtimeMs}`);
    const s = mod.default ?? mod.strategy;
    if (!isPortfolioStrategy(s)) throw new Error(`${file}: not a portfolio strategy`);
    return { ...s, source: file };
  }
  const { strategies } = await allPortfolioStrategies(userDir);
  const s = strategies.find((x) => x.name === name);
  if (!s) throw new Error(`unknown portfolio strategy "${name}". Available: ${strategies.map((x) => x.name).join(', ')}`);
  return s;
}

/**
 * Portfolio lookahead audit: the target weights chosen at time t must not change when the data after t
 * is removed. Compares every rebalance up to each cut.
 */
export function portfolioLookaheadAudit(data: Record<string, Candle[]>, strategy: PortfolioStrategy<any>, opts: PortfolioOptions, cuts = [0.5, 0.7, 0.9]) {
  const full = runPortfolioBacktest(data, strategy, { ...opts, config: { ...opts.config, fast: true } });
  const times = [...new Set(Object.values(data).flatMap((cs) => cs.map((c) => c.time)))].sort((a, b) => a - b);
  const mismatches: { time: number; full?: string; truncated?: string }[] = [];
  let checked = 0;
  const key = (w: Record<string, number>) => Object.entries(w).filter(([, v]) => v !== 0).map(([k, v]) => `${k}:${v.toFixed(6)}`).sort().join(' ');
  for (const f of cuts) {
    const cutT = times[Math.floor(times.length * f)];
    const part = runPortfolioBacktest(Object.fromEntries(Object.entries(data).map(([s, cs]) => [s, cs.filter((c) => c.time < cutT)])), strategy, { ...opts, config: { ...opts.config, fast: true } });
    const a = new Map(full.weights.filter((x) => x.time <= cutT).map((x) => [x.time, key(x.w)]));
    const b = new Map(part.weights.filter((x) => x.time <= cutT).map((x) => [x.time, key(x.w)]));
    for (const t of new Set([...a.keys(), ...b.keys()])) {
      checked++;
      if (a.get(t) !== b.get(t) && !mismatches.some((m) => m.time === t)) mismatches.push({ time: t, full: a.get(t), truncated: b.get(t) });
    }
  }
  return { ok: mismatches.length === 0, checked, mismatches: mismatches.sort((x, y) => x.time - y.time).slice(0, 20) };
}

/** --perp: trade crypto as the USDT perpetual swap (pays/receives the real 8-hourly funding) */
export function tradedInstrument(symbol: string, opts: { perp?: boolean } = {}): Instrument {
  const inst = resolveInstrument(symbol);
  if (opts.perp && inst.market === 'crypto') return { ...inst, perp: true, financing: 'funding', fundingIntervalSec: 28800, financingSource: 'perpetual swap: historical funding' };
  // spot FX and metals roll at 17:00 New York: model the swap from historical policy rates
  if (inst.market === 'forex' && (inst.financing ?? 'none') === 'none') return { ...inst, financing: 'swap', financingSource: 'historical policy-rate carry' };
  return inst;
}

/** USD conversion history for each non-USD quote currency among `symbols` (USDJPY, GBPUSD, USDPKR, …) */
export async function conversionSeries(fetch: CandleFetcher, symbols: string[], from: number, to: number): Promise<{ fx: Record<string, Candle[]>; missing: string[] }> {
  const fx: Record<string, Candle[]> = {};
  const missing: string[] = [];
  const quotes = new Set(symbols.map((s) => resolveInstrument(s)).filter((i) => !['USD', 'USDT', 'USDC', 'FDUSD'].includes(i.quote) && !(i.base === 'USD')).map((i) => i.quote));
  for (const q of quotes) {
    if (symbols.includes(`USD${q}`) || symbols.includes(`${q}USD`)) continue;
    let got = false;
    for (const pair of [`USD${q}`, `${q}USD`]) {
      const r = await loadHistory(fetch, pair, '1d', { from: from - 10 * 86400, to }).catch(() => null);
      if (r && r.candles.length > 5) {
        fx[pair] = r.candles;
        got = true;
        break;
      }
    }
    if (!got) missing.push(q);
  }
  return { fx, missing };
}

