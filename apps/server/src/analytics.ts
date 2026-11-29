import { captureCandleSource, type CandleInput, type CandleSource } from '@trader/shared';
/**
 * Account analytics shared by the server routes and the CLI: transaction-cost analysis, benchmark-relative
 * performance, Fama–French attribution, tax lots and crisis stress tests. Pure maths lives in @trader/shared;
 * this file loads the inputs (fills, trades, candles, the factor library) and caches the factor data.
 */
import type { OptionRiskLeg } from '@trader/shared';
import fs from 'node:fs';
import path from 'node:path';
import {
  type AlgoOrder,
  type BenchmarkStats,
  type Candle,
  type FactorData,
  type Fill,
  type LotMethod,
  type RiskPosition,
  type Trade,
  benchmarkStats,
  blendLevels,
  bookStress,
  buildFactorData,
  candleLevels,
  computeStats,
  dailyLevels,
  defaultBenchmark,
  factorAttribution,
  fixedQuoteUsd,
  psxCapitalGainsTax,
  resolveInstrument,
  taxLots,
  transactionCosts,
  usdPer,
} from '@trader/shared';
import { liquidityModel } from '@trader/backtest';
import * as repo from './repo.ts';
import { readZip } from './zip.ts';
import { DATA_DIR } from './paths.ts';

export type CandleFetch = (symbol: string, tf: string, range: { from?: number; to?: number; limit?: number; prefer?: string }) => Promise<CandleInput>;

const DAY = 86400;
const CACHE = path.join(DATA_DIR, 'cache');
const FRENCH = 'https://mba.tuck.dartmouth.edu/pages/faculty/ken.french/ftp/';
const FILES = { ff5: 'F-F_Research_Data_5_Factors_2x3_daily_CSV.zip', mom: 'F-F_Momentum_Factor_daily_CSV.zip' };

async function frenchCsv(file: string, maxAgeDays: number): Promise<string> {
  fs.mkdirSync(CACHE, { recursive: true });
  const local = path.join(CACHE, file.replace(/\.zip$/i, '.csv'));
  const fresh = fs.existsSync(local) && Date.now() - fs.statSync(local).mtimeMs < maxAgeDays * DAY * 1000;
  if (fresh) return fs.readFileSync(local, 'utf8');
  try {
    const r = await fetch(FRENCH + file, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; trading-research-tool)' }, signal: AbortSignal.timeout(60000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const entries = readZip(Buffer.from(await r.arrayBuffer()));
    const e = entries.find((x) => /\.csv$/i.test(x.name)) ?? entries[0];
    if (!e) throw new Error('empty zip');
    const text = e.data.toString('latin1');
    fs.writeFileSync(local, text);
    return text;
  } catch (err) {
    // stale cache beats nothing
    if (fs.existsSync(local)) return fs.readFileSync(local, 'utf8');
    throw new Error(`could not download ${file} from Ken French's data library: ${(err as Error).message}`);
  }
}

let factorMemo: { at: number; data: FactorData } | null = null;
/** Fama–French 5 factors + momentum, daily. Cached on disk for a week (the library updates monthly). */
export async function loadFactorData(maxAgeDays = 7): Promise<FactorData> {
  if (factorMemo && Date.now() - factorMemo.at < 3600_000) return factorMemo.data;
  const [ff5, mom] = await Promise.all([frenchCsv(FILES.ff5, maxAgeDays), frenchCsv(FILES.mom, maxAgeDays)]);
  const data = buildFactorData(ff5, mom);
  factorMemo = { at: Date.now(), data };
  return data;
}

// ---------------------------------------------------------------- inputs

export function accountFills(accountId: string, since?: number): Fill[] {
  return repo.recentFills(accountId, 1_000_000).filter((f) => !since || f.time >= since);
}

function accountAlgos(accountId: string): AlgoOrder[] {
  const raw = repo.kvGet<any>(`broker:${accountId}`, {})?.algos;
  if (!raw) return [];
  const xs: any[] = Array.isArray(raw) ? raw.map((x) => (Array.isArray(x) ? x[1] : x)) : Object.values(raw);
  return xs.filter((x) => x && x.id);
}

async function usdMap(symbols: string[], fetch: CandleFetch): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const s of symbols) {
    const q = resolveInstrument(s).quote;
    try {
      out[s] = fixedQuoteUsd(q) ?? (await usdPer(q, fetch));
    } catch {
      out[s] = 1;
    }
  }
  return out;
}

// ---------------------------------------------------------------- TCA

export async function accountTca(accountId: string, fetch: CandleFetch, opts: { days?: number; estimate?: boolean } = {}) {
  const since = opts.days ? Date.now() / 1000 - opts.days * DAY : undefined;
  const fills = accountFills(accountId, since).filter((f) => f.kind !== 'liquidation');
  const symbols = [...new Set(fills.map((f) => f.symbol))].slice(0, 40);
  const usd = await usdMap(symbols, fetch);
  // ADV from 40 daily bars ending at the latest fill (good enough for size buckets)
  const adv: Record<string, number> = {};
  await Promise.all(
    symbols.map(async (s) => {
      try {
        const c = (await fetch(s, '1d', { limit: 40 })).candles;
        const m = liquidityModel(c)(c.at(-1)!.time + DAY);
        if (m) adv[s] = m.adv;
      } catch {
        /* unknown ADV bucket */
      }
    }),
  );
  // fills recorded before quotes were captured: use the 1-minute bar open as an estimated mid
  const ref = new Map<string, number>();
  const old = fills.filter((f) => f.mid === undefined);
  if (old.length && opts.estimate !== false) {
    const bySym = new Map<string, Fill[]>();
    for (const f of old.slice(-500)) bySym.set(f.symbol, [...(bySym.get(f.symbol) ?? []), f]);
    await Promise.all(
      [...bySym].map(async ([s, fs]) => {
        const from = Math.min(...fs.map((f) => f.time)) - 120;
        const to = Math.max(...fs.map((f) => f.time)) + 120;
        try {
          const c = (await fetch(s, '1m', { from, to, limit: Math.min(5000, Math.ceil((to - from) / 60) + 5) })).candles;
          for (const f of fs) {
            const bar = c.filter((x) => x.time <= f.time).at(-1);
            if (bar && f.time - bar.time < 120) ref.set(f.id, bar.open);
          }
        } catch {
          /* 1m history too old for the feed: those fills are skipped */
        }
      }),
    );
  }
  const shadow = repo.kvGet<{ accountId: string; symbol: string; diffBps?: number }[]>('route:shadow', []).filter((r) => r.accountId === accountId);
  return transactionCosts(fills, { usdPer: (s) => usd[s] ?? 1, adv, ref: (f) => ref.get(f.id), algos: accountAlgos(accountId), shadow });
}

// ---------------------------------------------------------------- benchmark + attribution

/** Daily level series of the account from its realised equity curve (closed trades only, no mark-to-market). */
export function accountLevels(trades: Trade[], startingBalance: number): Map<number, number> {
  const st = computeStats(trades, startingBalance);
  return dailyLevels(st.equityCurve.map((p) => ({ time: p.time, value: p.equity })));
}

/** SPY / BTCUSDT blended by each market's share of traded notional, or the symbol you name. */
export async function benchmarkFor(trades: Trade[], fetch: CandleFetch, name?: string, from?: number): Promise<{ label: string; levels: Map<number, number> } | null> {
  const range = { from: from ? from - 10 * DAY : undefined, limit: 12000 };
  if (name) {
    const inst = resolveInstrument(name);
    return { label: inst.symbol, levels: candleLevels((await fetch(inst.symbol, '1d', range)).candles) };
  }
  const w = new Map<string, number>();
  for (const t of trades) {
    const b = defaultBenchmark(t.market);
    if (b) w.set(b, (w.get(b) ?? 0) + Math.abs(t.qty * t.entryPrice));
  }
  if (!w.size) w.set('SPY', 1);
  const parts = await Promise.all([...w].map(async ([sym, weight]) => ({ sym, weight, levels: candleLevels((await fetch(sym, '1d', range)).candles) })));
  const tot = parts.reduce((a, p) => a + p.weight, 0);
  if (parts.length === 1) return { label: parts[0].sym, levels: parts[0].levels };
  return { label: parts.map((p) => `${((p.weight / tot) * 100).toFixed(0)}% ${p.sym}`).join(' + '), levels: blendLevels(parts) };
}

export async function accountBenchmark(trades: Trade[], startingBalance: number, fetch: CandleFetch, name?: string): Promise<BenchmarkStats | null> {
  const lv = accountLevels(trades, startingBalance);
  if (lv.size < 3) return null;
  const from = Math.min(...lv.keys()) * DAY;
  const b = await benchmarkFor(trades, fetch, name, from);
  return b ? benchmarkStats(lv, b.levels, b.label) : null;
}

// ---------------------------------------------------------------- tax

export function accountTax(accountId: string, trades: Trade[], opts: { method?: LotMethod; jurisdiction?: 'us' | 'psx'; filer?: boolean } = {}) {
  if (opts.jurisdiction === 'psx') return { jurisdiction: 'psx' as const, psx: psxCapitalGainsTax(trades, (s) => resolveInstrument(s).session === 'psx', opts.filer ?? true) };
  // US lots: US-listed stocks/ETFs and crypto (crypto exempt from wash sales); FX/CFDs are §988/§1256, not lots
  const fills = accountFills(accountId).filter((f) => {
    const i = resolveInstrument(f.symbol);
    return (i.market === 'stock' && i.session !== 'psx') || i.market === 'crypto';
  });
  return { jurisdiction: 'us' as const, lots: taxLots(fills, { method: opts.method ?? 'fifo', washSale: (s) => resolveInstrument(s).market === 'stock' }) };
}

// ---------------------------------------------------------------- stress

export async function positionsStress(positions: { symbol: string; qty: number }[], extra: RiskPosition[], equity: number, fetch: CandleFetch, options: OptionRiskLeg[] = [], volIndex: Record<string, Map<number, number>> = {}, opts: { roll?: boolean } = {}) {
  const sources: CandleSource[] = [];
  const venueBySymbol = new Map<string, string>();
  const tracked: CandleFetch = async (symbol, tf, range) => {
    const prefer = venueBySymbol.get(symbol);
    const result = await fetch(symbol, tf, { ...range, ...(prefer ? { prefer } : {}) });
    captureCandleSource(sources, symbol, result);
    if (result.venue && result.candles.length && !prefer) venueBySymbol.set(symbol, result.venue);
    return result;
  };
  const book: RiskPosition[] = [];
  for (const p of positions) {
    const inst = resolveInstrument(p.symbol);
    const px = (await tracked(inst.symbol, '1d', { limit: 3 })).candles.at(-1)?.close ?? 0;
    book.push({ symbol: inst.symbol, exposureUsd: p.qty * px * (await usdPer(inst.quote, tracked)) });
  }
  for (const x of extra) {
    const sym = resolveInstrument(x.symbol).symbol;
    const have = book.find((b) => b.symbol === sym);
    if (have) have.exposureUsd += x.exposureUsd;
    else book.push({ symbol: sym, exposureUsd: x.exposureUsd });
  }
  const result = await bookStress(book, equity, tracked, undefined, options, volIndex, opts);
  return { ...result, sources: sources.sort((a, b) => a.symbol.localeCompare(b.symbol) || (a.from ?? 0) - (b.from ?? 0)) };
}

export { factorAttribution };
