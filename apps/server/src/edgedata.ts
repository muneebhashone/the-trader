/**
 * Live edge data: the free, primary-source datasets the Edge Library points at.
 *
 * Everything here is fetched from the publisher, cached in SQLite, and returned with an
 * explicit as-of date and error string. Nothing is estimated: if a feed fails we say so
 * rather than showing a number we cannot source.
 *
 *  - CFTC Commitments of Traders (Socrata, public, no key) — weekly, 3-day lag by design
 *  - Nasdaq/NYSE Reg SHO threshold list — daily, tiny, published as a text file
 *
 * The parsers are exported and pure so they can be tested without the network.
 */
import { CATALOG, FX_CURRENCIES, parseOption, zonedParts, zonedToUtc } from '@trader/shared';
import { kvGet, kvSet } from './repo.ts';
import { zipTextEntry } from './zip.ts';

const UA = 'the-trader/0.1 (local analysis tool)';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const COT_DATASET = 'https://publicreporting.cftc.gov/resource/6dca-aqww.json';
/** Traders in Financial Futures, futures only. Dealers, asset managers, leveraged funds. */
const TFF_DATASET = 'https://publicreporting.cftc.gov/resource/gpe5-46if.json';
const FARSIDE_BTC = 'https://farside.co.uk/btc/';
const FARSIDE_ETH = 'https://farside.co.uk/eth/';
const NINJA_BTC = 'https://ninjatools.io/tools/bitcoin-etf-flows';
const NINJA_ETH = 'https://ninjatools.io/tools/ethereum-etf-flows';
const BITBO_BTC = 'https://bitbo.io/treasuries/etf-flows/';
const THRESHOLD_URL = (ymd: string) => `https://www.nasdaqtrader.com/dynamic/symdir/shorthalts/shorthalts${ymd}.txt`;
const COT_TTL_MS = 6 * 3600_000;
const THRESHOLD_TTL_MS = 6 * 3600_000;
const HISTORY_WEEKS = 170;

export interface CotTarget {
  key: string;
  label: string;
  /** Exact-ish name matcher against the CFTC market name. Must not match micro/alt contracts. */
  re: RegExp;
}

/**
 * Deliberately narrow: these are the contracts a discretionary trader actually reads.
 * Micro and PAX variants are excluded by requiring the exchange suffix.
 */
export const COT_TARGETS: CotTarget[] = [
  { key: 'gold', label: 'Gold (COMEX)', re: /^GOLD - COMMODITY EXCHANGE/i },
  { key: 'silver', label: 'Silver (COMEX)', re: /^SILVER - COMMODITY EXCHANGE/i },
  // the NYMEX contract is filed as "WTI FINANCIAL CRUDE OIL"; older datasets use
  // "CRUDE OIL, LIGHT SWEET". Match both, and never the ICE or crack variants.
  { key: 'crude', label: 'WTI crude (NYMEX)', re: /^(WTI (FINANCIAL )?CRUDE OIL|CRUDE OIL, LIGHT SWEET) - NEW YORK MERCANTILE/i },
  { key: 'bitcoin', label: 'Bitcoin (CME)', re: /^BITCOIN - CHICAGO MERCANTILE/i },
  { key: 'sp500', label: 'E-mini S&P 500 (CME)', re: /^E-MINI S&P 500 - CHICAGO MERCANTILE/i },
];

/** CME standard contracts only. Micro, nano and Coinbase perp names must not match. */
export const TFF_TARGETS: CotTarget[] = [
  { key: 'bitcoin', label: 'Bitcoin (CME TFF)', re: /^BITCOIN - CHICAGO MERCANTILE/i },
  { key: 'ether', label: 'Ether (CME TFF)', re: /^ETHER CASH SETTLED - CHICAGO MERCANTILE/i },
];

export interface CotRow {
  key: string;
  label: string;
  matchedName: string;
  reportDate: string;
  openInterest: number;
  long: number;
  short: number;
  /** Long minus short non-commercial (managed money proxy in the legacy report). */
  net: number;
  netPctOi: number;
  changeNet: number | null;
  percentile: number | null;
  weeks: number;
  crowded: 'long' | 'short' | null;
  /** plain reading of `crowded` with the sign of the net position */
  reading?: string | null;
}

export type CotFreshnessStatus = 'current' | 'delayed-by-holiday' | 'stale' | 'unavailable';

/** Whether the report date is the one that should be public by `now`. Computed at read time, not cached. */
export interface CotFreshness {
  status: CotFreshnessStatus;
  /** Tuesday the newest report that should already be public is as of (YYYY-MM-DD). */
  expected: string;
  /** When that report was due, ISO UTC. The clock time is 15:30 America/New_York. */
  releaseAt: string;
  /** The holiday holding the following report, while status is delayed-by-holiday. */
  holiday?: string;
  /** Tuesday whose release has not happened yet because of that holiday. */
  pending?: string;
  pendingReleaseAt?: string;
  note: string;
}

/** One TFF category: long, short, and the net's percentile against its own history. */
export interface TffSide {
  long: number;
  short: number;
  net: number;
  netPctOi: number;
  changeNet: number | null;
  percentile: number | null;
  crowded: 'long' | 'short' | null;
  /** plain reading of `crowded` with the sign of the net position */
  reading?: string | null;
}

export interface TffRow {
  key: string;
  label: string;
  matchedName: string;
  reportDate: string;
  openInterest: number;
  weeks: number;
  assetManagers: TffSide;
  leveragedFunds: TffSide;
  dealers: TffSide;
}

/** One day's net creations. Parentheses in the source are outflows, stored here as negative. */
export interface EtfFlowDay {
  date: string;
  byTicker: Record<string, number | null>;
  total: number | null;
}

export interface EtfFlowTable {
  asset: 'bitcoin' | 'ether';
  source: string;
  unit: string;
  asOf: string | null;
  latest: EtfFlowDay | null;
  recent: EtfFlowDay[];
  error: string | null;
}

export interface ThresholdRow {
  symbol: string;
  name: string;
  category: string;
  triggeredAt: string;
}

export interface FtdRow {
  symbol: string;
  quantity: number;
  price: number;
  settlement: string;
  description: string;
}

export interface PsxIndex {
  name: string;
  level: string;
  change: string;
  changePct: string;
  direction: 'up' | 'down' | 'flat';
}

export interface EdgeData {
  fetchedAt: number;
  cot: { asOf: string | null; rows: CotRow[]; error: string | null; freshness?: CotFreshness };
  tff: { asOf: string | null; rows: TffRow[]; error: string | null; freshness?: CotFreshness };
  threshold: { asOf: string | null; count: number; watchlist: ThresholdRow[]; sample: ThresholdRow[]; error: string | null };
  ftd: { asOf: string | null; file: string | null; total: number; watchlist: FtdRow[]; top: FtdRow[]; error: string | null };
  psx: { asOf: string | null; indices: PsxIndex[]; stats: { label: string; value: string }[]; error: string | null };
  /** Spot bitcoin and ether ETF daily net flows (US$ millions). Absent on a cache written before this field existed. */
  etfFlows?: { source: string; unit: string; asOf: string | null; tables: EtfFlowTable[]; error: string | null };
  /** Side notes the UI shows verbatim so the staleness is never hidden. */
  notes: string[];
}

export interface PositionSlice {
  cot: CotRow[];
  tff: TffRow[];
  threshold: ThresholdRow[];
  ftd: FtdRow[];
  psx: { indices: PsxIndex[]; stats: { label: string; value: string }[] } | null;
  etfFlows: EtfFlowTable[];
}

// ------------------------------------------------------------------ pure helpers

/** Percentile rank of `value` within `series` (0..1). Null when there is too little history. */
export function percentileRank(series: number[], value: number): number | null {
  if (series.length < 12) return null;
  const below = series.filter((v) => v < value).length;
  const equal = series.filter((v) => v === value).length;
  return (below + equal / 2) / series.length;
}

/** CSV row parser that handles quoted fields and doubled quotes. */
export function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else quoted = false;
      } else cur += c;
      continue;
    }
    if (c === '"') {
      quoted = true;
      continue;
    }
    if (c === ',') {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

/**
 * Parse the Reg SHO threshold file. The publisher appends a numeric trailer and may
 * repeat a symbol on several trigger times; we keep the most recent per symbol.
 */
export function parseThresholdCsv(text: string): ThresholdRow[] {
  const bySymbol = new Map<string, ThresholdRow>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^\d{10,}$/.test(line)) continue; // trailer timestamp
    const cols = parseCsvLine(line);
    if (cols.length < 3) continue;
    const [symbol, name, category, triggeredAt = ''] = cols;
    if (!symbol || symbol.toLowerCase() === 'symbol') continue; // header
    if (!/^[A-Z][A-Z0-9.\-/]{0,9}$/.test(symbol)) continue;
    const prev = bySymbol.get(symbol);
    if (!prev || triggeredAt > prev.triggeredAt) bySymbol.set(symbol, { symbol, name, category, triggeredAt });
  }
  return [...bySymbol.values()].sort((a, b) => a.symbol.localeCompare(b.symbol));
}

/** YYYYMMDD for a Date, in UTC (the publisher uses US trading dates). */
export function ymd(d: Date): string {
  return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
}

/**
 * SEC fails-to-deliver file: pipe-delimited, one row per settlement date / CUSIP.
 * Rows are aggregated per symbol because a security appears on many settlement dates.
 */
/** SEC ships YYYYMMDD; normalise so every date in this module reads the same way. */
export function isoDate(s: string): string {
  const t = s.trim();
  return /^\d{8}$/.test(t) ? `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}` : t;
}

export function parseFtd(text: string): FtdRow[] {
  const by = new Map<string, FtdRow>();
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith('SETTLEMENT DATE')) continue;
    const p = line.split('|');
    if (p.length < 6) continue;
    const symbol = p[2].trim().toUpperCase();
    const qty = Number(p[3]);
    if (!symbol || !Number.isFinite(qty)) continue;
    const settlement = isoDate(p[0]);
    const price = Number(p[5]);
    const prev = by.get(symbol);
    if (prev) {
      prev.quantity += qty;
      if (settlement > prev.settlement) prev.settlement = settlement;
    } else {
      by.set(symbol, { symbol, quantity: qty, price: Number.isFinite(price) ? price : 0, settlement, description: p[4].trim() });
    }
  }
  return [...by.values()].sort((a, b) => b.quantity - a.quantity);
}

const PSX_ITEM =
  /topIndices__item__name">([^<]+)<\/div><div class="topIndices__item__val">([^<]*)<\/div><\/div><div class="change__text--(pos|neg|flat)"><div class="topIndices__item__change">(?:<i[^>]*><\/i>)?([^<]*)<\/div><div class="topIndices__item__changep">\(([^)]*)\)<\/div>/g;

/** PSX data portal renders the index strip server-side; parse it rather than scraping the JS app. */
export function parsePsxIndices(html: string): PsxIndex[] {
  const out: PsxIndex[] = [];
  for (const m of html.matchAll(PSX_ITEM)) {
    const dir = m[3] === 'pos' ? 'up' : m[3] === 'neg' ? 'down' : 'flat';
    out.push({ name: m[1].trim(), level: m[2].trim(), change: m[4].trim(), changePct: m[5].trim(), direction: dir });
  }
  return out;
}

const PSX_STAT = /markets__item__stat__label">([^<]+)<\/div><div>([^<]*)<\/div>/g;

/**
 * The page repeats State/Trades/Volume/Value for every trading segment (equities, futures,
 * …). Keep the first occurrence of each label, which is the equities board — otherwise the
 * caller gets five copies of every row.
 */
export function parsePsxStats(html: string): { label: string; value: string }[] {
  const seen = new Set<string>();
  const out: { label: string; value: string }[] = [];
  for (const m of html.matchAll(PSX_STAT)) {
    const label = m[1].trim();
    if (seen.has(label)) continue;
    seen.add(label);
    out.push({ label, value: m[2].trim() });
  }
  return out;
}

// ------------------------------------------------------------------ CFTC release calendar

const NY = 'America/New_York';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function isoDay(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function addDays(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
}

function weekday(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function nthWeekday(year: number, month: number, wd: number, n: number): string {
  const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const day = 1 + ((wd - first + 7) % 7) + (n - 1) * 7;
  return isoDay(year, month, day);
}

function lastWeekday(year: number, month: number, wd: number): string {
  const last = new Date(Date.UTC(year, month, 0));
  const day = last.getUTCDate() - ((last.getUTCDay() - wd + 7) % 7);
  return isoDay(year, month, day);
}

/** Saturday → Friday, Sunday → Monday. The date can fall in the previous year (New Year's). */
function observed(year: number, month: number, day: number): string {
  const wd = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const iso = isoDay(year, month, day);
  if (wd === 6) return addDays(iso, -1);
  if (wd === 0) return addDays(iso, 1);
  return iso;
}

const holidayCache = new Map<number, Map<string, string>>();

/** US federal holidays, observed. CFTC is closed these days; NYSE is not the same list. */
function federalHolidays(year: number): Map<string, string> {
  let hit = holidayCache.get(year);
  if (hit) return hit;
  hit = new Map<string, string>();
  const add = (date: string, name: string) => hit!.set(date, name);
  add(observed(year, 1, 1), "New Year's Day");
  add(nthWeekday(year, 1, 1, 3), 'Birthday of Martin Luther King, Jr.');
  add(nthWeekday(year, 2, 1, 3), "Washington's Birthday");
  add(lastWeekday(year, 5, 1), 'Memorial Day');
  add(observed(year, 6, 19), 'Juneteenth');
  add(observed(year, 7, 4), 'Independence Day');
  add(nthWeekday(year, 9, 1, 1), 'Labor Day');
  add(nthWeekday(year, 10, 1, 2), 'Columbus Day');
  add(observed(year, 11, 11), 'Veterans Day');
  add(nthWeekday(year, 11, 4, 4), 'Thanksgiving Day');
  add(observed(year, 12, 25), 'Christmas Day');
  holidayCache.set(year, hit);
  return hit;
}

export function federalHoliday(iso: string): string | null {
  const year = Number(iso.slice(0, 4));
  for (const y of [year - 1, year, year + 1]) {
    const name = federalHolidays(y).get(iso);
    if (name) return name;
  }
  return null;
}

function nyToday(now: Date): string {
  const p = zonedParts(now.getTime() / 1000, NY);
  return isoDay(p.year, p.month, p.day);
}

function atNy(iso: string, hour: number, minute: number): number {
  const [y, m, d] = iso.split('-').map(Number);
  return zonedToUtc(y, m, d, hour, minute, NY);
}

interface CotRelease {
  tuesday: string;
  /** Friday the report would have used with no holiday in the processing window. */
  normalFriday: string;
  /** The day it is actually due. Monday (or later) when a holiday sits in Wed–Fri. */
  date: string;
  at: number;
  holiday: string | null;
}

/**
 * Tuesday positions, published Friday 15:30 America/New_York.
 * A federal holiday on Wednesday, Thursday or Friday of that week delays the release to the
 * next business day (Thanksgiving week lands on Monday). The as-of Tuesday does not move.
 */
export function cotRelease(tuesday: string): CotRelease {
  const normalFriday = addDays(tuesday, 3);
  let holiday: string | null = null;
  for (const d of [addDays(tuesday, 1), addDays(tuesday, 2), normalFriday]) {
    const name = federalHoliday(d);
    if (name) holiday = name;
  }
  let date = normalFriday;
  if (holiday) {
    date = addDays(normalFriday, 1);
    while (weekday(date) === 0 || weekday(date) === 6 || federalHoliday(date)) {
      const name = federalHoliday(date);
      if (name) holiday = name;
      date = addDays(date, 1);
    }
  }
  return { tuesday, normalFriday, date, at: atNy(date, 15, 30), holiday };
}

function latestTuesday(iso: string): string {
  return addDays(iso, -((weekday(iso) - 2 + 7) % 7));
}

export interface CotSchedule {
  expected: CotRelease;
  next: CotRelease;
}

/** The newest Tuesday whose 15:30 release instant is already in the past, and the Tuesday after it. */
export function cotSchedule(now: Date): CotSchedule {
  let tuesday = latestTuesday(nyToday(now));
  const nowSec = now.getTime() / 1000;
  for (let i = 0; i < 8; i++) {
    const rel = cotRelease(tuesday);
    if (nowSec + 1e-6 >= rel.at) return { expected: rel, next: cotRelease(addDays(tuesday, 7)) };
    tuesday = addDays(tuesday, -7);
  }
  const rel = cotRelease(tuesday);
  return { expected: rel, next: cotRelease(addDays(tuesday, 7)) };
}

const clock = (iso: string) => `${iso} 15:30 America/New_York`;

/**
 * `current` — we have the Tuesday that should already be public.
 * `delayed-by-holiday` — we have that Tuesday, and the next one is held for a federal holiday
 * (its normal Friday has arrived, the delayed release has not).
 * `stale` — the Tuesday that should be public is still missing. A holiday does not excuse it.
 */
export function cotFreshness(asOf: string | null, now: Date, fetchError?: string | null): CotFreshness {
  const sch = cotSchedule(now);
  const asOfDay = asOf ? asOf.slice(0, 10) : '';
  const base = { expected: sch.expected.tuesday, releaseAt: new Date(sch.expected.at * 1000).toISOString() };
  // the fetch failed: that is an outage, not an old report, and says so
  if (!asOfDay && fetchError) return { ...base, status: 'unavailable', note: `CFTC fetch failed (${fetchError}); no report to date. The latest expected Tuesday is ${sch.expected.tuesday}, released ${clock(sch.expected.date)}.` };
  if (!asOfDay) {
    return { ...base, status: 'stale', note: `CFTC report date is missing. The latest expected Tuesday is ${sch.expected.tuesday}, released ${clock(sch.expected.date)}.` };
  }
  if (asOfDay < sch.expected.tuesday) {
    return {
      ...base,
      status: 'stale',
      note: `CFTC report date ${asOfDay} is stale. The latest expected Tuesday is ${sch.expected.tuesday}, released ${clock(sch.expected.date)}.`,
    };
  }
  const gapOpen = sch.next.holiday && asOfDay < sch.next.tuesday && now.getTime() / 1000 >= atNy(sch.next.normalFriday, 0, 0) && now.getTime() / 1000 < sch.next.at;
  if (gapOpen && sch.next.holiday) {
    return {
      ...base,
      status: 'delayed-by-holiday',
      holiday: sch.next.holiday,
      pending: sch.next.tuesday,
      pendingReleaseAt: new Date(sch.next.at * 1000).toISOString(),
      note: `CFTC report date ${asOfDay} is delayed-by-holiday: the ${sch.next.tuesday} report (Tuesday data, normally released Friday ${sch.next.normalFriday}) is held for ${sch.next.holiday} until ${clock(sch.next.date)}.`,
    };
  }
  const moved = sch.expected.holiday ? ` ${sch.expected.holiday} moved that release to ${clock(sch.expected.date)}.` : ` Released ${clock(sch.expected.date)}.`;
  return { ...base, status: 'current', note: `CFTC report date ${asOfDay} is current (Tuesday data).${moved}` };
}

// ------------------------------------------------------------------ relevance

const CRYPTO_BASES = new Set(['BTC', 'XBT', 'ETH', 'SOL', 'XRP', 'BNB', 'DOGE', 'ADA', 'AVAX', 'LINK', 'DOT', 'LTC', 'BCH', 'PAXG', 'TON']);
const BTC_ETF = new Set(['IBIT', 'FBTC', 'BITB', 'ARKB', 'BTCO', 'EZBC', 'BRRR', 'HODL', 'BTCW', 'MSBT', 'GBTC']);
const ETH_ETF = new Set(['ETHA', 'ETHB', 'FETH', 'ETHW', 'TETH', 'ETHV', 'QETH', 'EZET', 'MSSE', 'ETHE', 'CETH']);
const GOLD = new Set(['XAUUSD', 'XAU', 'GLD', 'IAU', 'SGOL', 'GC', 'GOLD']);
const SILVER = new Set(['XAGUSD', 'XAG', 'SLV', 'SIVR', 'SI', 'SILVER']);
const CRUDE = new Set(['USOIL', 'UKOIL', 'CL', 'USO', 'BNO', 'UCO', 'SCO', 'WTI']);
const SPX = new Set(['SPY', 'ES', 'MES', 'SPX', 'SPX500', 'VOO', 'IVV', 'SPLG']);
const EQUITY_ALSO = new Set(['GLD', 'IAU', 'SGOL', 'SLV', 'SIVR', 'USO', 'BNO', 'UCO', 'SCO', 'SPY', 'VOO', 'IVV', 'SPLG', ...BTC_ETF, ...ETH_ETF]);

export interface BookFocus {
  bitcoin: boolean;
  ether: boolean;
  crypto: boolean;
  gold: boolean;
  silver: boolean;
  crude: boolean;
  sp500: boolean;
  psx: boolean;
  equity: Set<string>;
  /** First position of each tag in the caller's symbol list. Lower sorts first. */
  order: Map<string, number>;
}

function touch(focus: BookFocus, tag: string, at: number) {
  if (!focus.order.has(tag)) focus.order.set(tag, at);
}

function markCrypto(focus: BookFocus, base: string, at: number) {
  focus.crypto = true;
  touch(focus, 'crypto', at);
  if (base === 'BTC' || base === 'XBT') {
    focus.bitcoin = true;
    touch(focus, 'bitcoin', at);
  }
  if (base === 'ETH') {
    focus.ether = true;
    touch(focus, 'ether', at);
  }
}

function tagSymbol(focus: BookFocus, raw: string, at: number) {
  const opt = parseOption(raw);
  if (opt) {
    tagSymbol(focus, opt.underlying, at);
    return;
  }
  const s = raw.toUpperCase().replace(/[^A-Z0-9.]/g, '');
  if (!s) return;
  if (s.endsWith('.KA')) {
    focus.psx = true;
    touch(focus, 'psx', at);
    return;
  }
  const inst = CATALOG.find((i) => i.symbol === s);
  if (inst?.market === 'crypto') {
    markCrypto(focus, inst.base, at);
    return;
  }
  if (inst?.market === 'stock' && (inst.quote === 'PKR' || inst.session === 'psx')) {
    focus.psx = true;
    touch(focus, 'psx', at);
    return;
  }
  if (inst?.market === 'forex') {
    if (inst.base === 'XAU') {
      focus.gold = true;
      touch(focus, 'gold', at);
    }
    if (inst.base === 'XAG') {
      focus.silver = true;
      touch(focus, 'silver', at);
    }
    return;
  }
  if (inst?.market === 'commodity') {
    if (inst.symbol === 'USOIL' || inst.symbol === 'UKOIL') {
      focus.crude = true;
      touch(focus, 'crude', at);
    }
    return;
  }
  for (const q of ['USDT', 'USDC', 'FDUSD']) {
    if (s.endsWith(q) && s.length > q.length + 1) {
      markCrypto(focus, s.slice(0, -q.length), at);
      return;
    }
  }
  if (s.endsWith('USD') && CRYPTO_BASES.has(s.slice(0, -3))) {
    markCrypto(focus, s.slice(0, -3), at);
    return;
  }
  if (CRYPTO_BASES.has(s)) {
    markCrypto(focus, s, at);
    return;
  }
  if (s.length === 6 && FX_CURRENCIES.includes(s.slice(0, 3)) && FX_CURRENCIES.includes(s.slice(3))) {
    if (s.slice(0, 3) === 'XAU') {
      focus.gold = true;
      touch(focus, 'gold', at);
    }
    if (s.slice(0, 3) === 'XAG') {
      focus.silver = true;
      touch(focus, 'silver', at);
    }
    return;
  }
  const equity = EQUITY_ALSO.has(s) || (inst?.market === 'stock');
  if (BTC_ETF.has(s)) markCrypto(focus, 'BTC', at);
  if (ETH_ETF.has(s)) markCrypto(focus, 'ETH', at);
  if (GOLD.has(s)) {
    focus.gold = true;
    touch(focus, 'gold', at);
  }
  if (SILVER.has(s)) {
    focus.silver = true;
    touch(focus, 'silver', at);
  }
  if (CRUDE.has(s)) {
    focus.crude = true;
    touch(focus, 'crude', at);
  }
  if (SPX.has(s)) {
    focus.sp500 = true;
    touch(focus, 'sp500', at);
  }
  if (equity || (!GOLD.has(s) && !SILVER.has(s) && !CRUDE.has(s) && !SPX.has(s) && /^[A-Z]{1,5}$/.test(s))) {
    // futures roots (ES, CL, GC) are not Reg SHO names
    if (!new Set(['ES', 'MES', 'CL', 'GC', 'SI', 'SPX']).has(s)) focus.equity.add(s);
  }
  if (inst?.market === 'stock') focus.equity.add(inst.symbol);
}

/** What in the positioning payload belongs to these symbols. Order follows the caller's list. */
export function bookFocus(symbols: string[]): BookFocus {
  const focus: BookFocus = {
    bitcoin: false,
    ether: false,
    crypto: false,
    gold: false,
    silver: false,
    crude: false,
    sp500: false,
    psx: false,
    equity: new Set(),
    order: new Map(),
  };
  symbols.forEach((s, i) => tagSymbol(focus, s, i));
  return focus;
}

function splitBySymbol<T extends { symbol: string }>(rows: T[], want: Set<string>): { relevant: T[]; other: T[] } {
  const seen = new Set<string>();
  const relevant: T[] = [];
  const other: T[] = [];
  for (const row of rows) {
    if (seen.has(row.symbol)) continue;
    seen.add(row.symbol);
    (want.has(row.symbol) ? relevant : other).push(row);
  }
  return { relevant, other };
}

function rankOf(focus: BookFocus, tag: string): number {
  return focus.order.get(tag) ?? 999;
}

export function partitionEdge(data: EdgeData, symbols: string[]): { relevantTo: string[]; focus: string[]; relevant: PositionSlice; other: PositionSlice } {
  const focus = bookFocus(symbols);
  const cotRelevant = data.cot.rows.filter((r) => {
    if (r.key === 'bitcoin') return focus.bitcoin || focus.crypto;
    if (r.key === 'gold') return focus.gold;
    if (r.key === 'silver') return focus.silver;
    if (r.key === 'crude') return focus.crude;
    if (r.key === 'sp500') return focus.sp500;
    return false;
  });
  const cotOther = data.cot.rows.filter((r) => !cotRelevant.includes(r));
  const byBook = (key: string) => rankOf(focus, key === 'ether' ? 'ether' : key === 'bitcoin' ? 'bitcoin' : key);
  cotRelevant.sort((a, b) => byBook(a.key) - byBook(b.key) || a.key.localeCompare(b.key));
  const tffRows = data.tff?.rows ?? [];
  const tffRelevant = focus.crypto ? [...tffRows].sort((a, b) => byBook(a.key) - byBook(b.key) || a.key.localeCompare(b.key)) : [];
  const tffOther = focus.crypto ? [] : [...tffRows];
  const threshold = splitBySymbol([...data.threshold.watchlist, ...data.threshold.sample], focus.equity);
  const ftd = splitBySymbol([...data.ftd.watchlist, ...data.ftd.top], focus.equity);
  const psxBoard = data.psx.indices.length || data.psx.stats.length ? { indices: data.psx.indices, stats: data.psx.stats } : null;
  const tables = data.etfFlows?.tables ?? [];
  const etfRelevant = tables
    .filter((t) => (t.asset === 'bitcoin' && focus.bitcoin) || (t.asset === 'ether' && focus.ether))
    .sort((a, b) => rankOf(focus, a.asset) - rankOf(focus, b.asset));
  const etfOther = tables.filter((t) => !etfRelevant.includes(t));
  const tags = [...focus.order.entries()].sort((a, b) => a[1] - b[1]).map(([tag]) => tag);
  return {
    relevantTo: symbols,
    focus: tags,
    relevant: { cot: cotRelevant, tff: tffRelevant, threshold: threshold.relevant, ftd: ftd.relevant, psx: focus.psx ? psxBoard : null, etfFlows: etfRelevant },
    other: { cot: cotOther, tff: tffOther, threshold: threshold.other, ftd: ftd.other, psx: focus.psx ? null : psxBoard, etfFlows: etfOther },
  };
}

/** Attach freshness and the book split. Freshness uses `now`, so it is not part of the cached payload. */
export function presentEdge(data: EdgeData, symbols: string[], now = new Date()) {
  const cotFresh = cotFreshness(data.cot.asOf, now, data.cot.error ?? null);
  const tffFresh = cotFreshness(data.tff?.asOf ?? null, now, data.tff?.error ?? null);
  const cot = { ...data.cot, freshness: cotFresh };
  const tff = { asOf: data.tff?.asOf ?? null, rows: data.tff?.rows ?? [], error: data.tff?.error ?? null, freshness: tffFresh };
  const view = partitionEdge({ ...data, cot, tff }, symbols);
  const notes = data.notes.filter((n) => !n.startsWith('CFTC report date'));
  if (!notes.some((n) => n === cotFresh.note)) notes.push(cotFresh.note);
  return { ...data, cot, tff, ...view, notes };
}

// ------------------------------------------------------------------ ETF flow table

function cellText(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#8211;|&ndash;|&#8212;|&mdash;/g, '-')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseFlowNumber(raw: string): number | null {
  const t = raw.trim();
  if (!t || t === '-' || t === '–') return null;
  const neg = /^\(.*\)$/.test(t);
  const n = Number(t.replace(/[(),]/g, ''));
  if (!Number.isFinite(n)) return null;
  return neg ? -n : n;
}

/**
 * Farside's spot-ETF table. Dates are "09 Nov 2026", outflows are "(213.2)", the unit is in the title (US$m).
 * Returns no rows when the table is missing, so a block page cannot be mistaken for a zero-flow day.
 */
export function parseEtfFlows(html: string): { unit: string; rows: EtfFlowDay[] } {
  const unit = html.includes('US$m') ? 'US$m' : 'US$m';
  const table = html.match(/<table class="etf">[\s\S]*?<\/table>/i);
  if (!table) return { unit, rows: [] };
  const trs = [...table[0].matchAll(/<tr\b[\s\S]*?<\/tr>/gi)].map((m) => [...m[0].matchAll(/<t[dh]\b[\s\S]*?<\/t[dh]>/gi)].map((c) => cellText(c[0])));
  const tickerRow = trs.find((cells) => cells.some((c) => /^(IBIT|ETHA|FBTC|GBTC|ETHE)$/.test(c)));
  if (!tickerRow) return { unit, rows: [] };
  const totalRow = trs.find((cells) => cells.includes('Total'));
  const tickers = tickerRow.map((c, i) => c || (totalRow && totalRow[i] === 'Total' ? 'Total' : ''));
  if (tickers.length && !tickers[tickers.length - 1] && totalRow?.at(-1) === 'Total') tickers[tickers.length - 1] = 'Total';
  const rows: EtfFlowDay[] = [];
  for (const cells of trs) {
    const m = /^(\d{1,2}) ([A-Za-z]{3}) (\d{4})$/.exec(cells[0] ?? '');
    if (!m) continue;
    const mi = MONTHS.indexOf(m[2].slice(0, 1).toUpperCase() + m[2].slice(1, 3).toLowerCase());
    if (mi < 0) continue;
    const date = `${m[3]}-${String(mi + 1).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    const byTicker: Record<string, number | null> = {};
    let total: number | null = null;
    for (let i = 1; i < cells.length; i++) {
      const name = tickers[i];
      if (!name || name === 'Fee') continue;
      const n = parseFlowNumber(cells[i] ?? '');
      if (name === 'Total') total = n;
      else byTicker[name] = n;
    }
    rows.push({ date, byTicker, total });
  }
  return { unit, rows };
}

function htmlRows(html: string): string[][][] {
  return [...html.matchAll(/<table\b[\s\S]*?<\/table>/gi)].map((table) =>
    [...table[0].matchAll(/<tr\b[\s\S]*?<\/tr>/gi)].map((tr) => [...tr[0].matchAll(/<t[dh]\b[\s\S]*?<\/t[dh]>/gi)].map((c) => c[0])),
  );
}

function monthIndex(name: string): number {
  return MONTHS.findIndex((m) => m.toLowerCase() === name.slice(0, 3).toLowerCase());
}

function isoFromParts(year: number, monthName: string, day: number): string | null {
  const mi = monthIndex(monthName);
  if (mi < 0 || day < 1 || day > 31) return null;
  return `${year}-${String(mi + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function dateOfCell(cell: string): string | null {
  const dt = /datetime="(\d{4}-\d{2}-\d{2})"/.exec(cell);
  if (dt) return dt[1];
  const text = cellText(cell);
  let m = /^(\d{1,2}) ([A-Za-z]{3,9}) (\d{4})$/.exec(text);
  if (m) return isoFromParts(Number(m[3]), m[2], Number(m[1]));
  m = /^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})$/.exec(text);
  if (m) return isoFromParts(Number(m[3]), m[1], Number(m[2]));
  return null;
}

/**
 * A flow cell in US$ millions. Parentheses or a leading minus are outflows.
 * `M` is already millions, `B` is billions, `K` is thousands. An em dash or "not reported" is null, not zero.
 * A bare number (Bitbo) is already millions. Do not assume a missing suffix means something else.
 */
function flowMillions(raw: string): number | null {
  const text = cellText(raw);
  if (!text || /^[-–—]$/.test(text) || /not reported/i.test(text)) return null;
  const paren = /^\(.*\)$/.test(text);
  const flat = text.replace(/[()$,]/g, '').replace(/\s+/g, '');
  const m = /^([+-]?)(\d+(?:\.\d+)?)([BMK])?$/i.exec(flat);
  if (!m) return null;
  let n = Number(m[2]);
  const suf = (m[3] ?? '').toUpperCase();
  if (suf === 'B') n *= 1000;
  else if (suf === 'K') n /= 1000;
  if (m[1] === '-' || paren) n = -Math.abs(n);
  return n;
}

function chronological(rows: EtfFlowDay[]): EtfFlowDay[] {
  return [...rows].sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * NinjaTools daily table. Caption is "Last 15 trading days by fund (USD)"; cells are `-$389.00M` (millions).
 * Newest first on the page. "Other funds" is kept as Other. The price column is not a flow.
 */
export function parseNinjaFlows(html: string): { unit: string; rows: EtfFlowDay[] } {
  const unit = 'US$m';
  for (const rows of htmlRows(html)) {
    const headerIdx = rows.findIndex((cells) => cells.some((c) => /net flow/i.test(cellText(c))));
    if (headerIdx < 0) continue;
    const headers = rows[headerIdx].map((c) => cellText(c));
    const out: EtfFlowDay[] = [];
    for (const cells of rows.slice(headerIdx + 1)) {
      const date = dateOfCell(cells[0] ?? '');
      if (!date) continue;
      const byTicker: Record<string, number | null> = {};
      let total: number | null = null;
      for (let i = 1; i < cells.length; i++) {
        const name = headers[i] ?? '';
        if (/price/i.test(name)) continue;
        const n = flowMillions(cells[i] ?? '');
        if (/net flow|^total/i.test(name)) total = n;
        else if (/other funds/i.test(name)) byTicker.Other = n;
        else if (name) byTicker[name] = n;
      }
      out.push({ date, byTicker, total });
    }
    if (out.length) return { unit, rows: chronological(out) };
  }
  return { unit, rows: [] };
}

/**
 * Bitbo bitcoin table. The heading is "Bitcoin ETF Flow (US$m)" and the cells are already signed millions, newest first.
 * There is no public ether table on this site.
 */
export function parseBitboFlows(html: string): { unit: string; rows: EtfFlowDay[] } {
  const unit = 'US$m';
  if (!/US\$m/.test(html) && !/stats-table/.test(html)) return { unit, rows: [] };
  for (const rows of htmlRows(html)) {
    const headerIdx = rows.findIndex((cells) => {
      const names = cells.map((c) => cellText(c));
      return names.some((c) => /^date$/i.test(c)) && names.some((c) => /^(IBIT|Totals|Total)$/i.test(c));
    });
    if (headerIdx < 0) continue;
    const headers = rows[headerIdx].map((c) => cellText(c));
    const out: EtfFlowDay[] = [];
    for (const cells of rows.slice(headerIdx + 1)) {
      const date = dateOfCell(cells[0] ?? '');
      if (!date) continue;
      const byTicker: Record<string, number | null> = {};
      let total: number | null = null;
      for (let i = 1; i < cells.length; i++) {
        const name = headers[i] ?? '';
        if (!name || /price/i.test(name)) continue;
        const n = flowMillions(cells[i] ?? '');
        if (/^totals?$/i.test(name)) total = n;
        else byTicker[name] = n;
      }
      out.push({ date, byTicker, total });
    }
    if (out.length) return { unit, rows: chronological(out) };
  }
  return { unit, rows: [] };
}

type EtfGetter = (url: string) => Promise<string>;

async function loadEtfTable(
  asset: 'bitcoin' | 'ether',
  tries: { url: string; parse: (html: string) => { unit: string; rows: EtfFlowDay[] } }[],
  get: EtfGetter,
): Promise<EtfFlowTable> {
  const errors: string[] = [];
  for (const attempt of tries) {
    try {
      const html = await get(attempt.url);
      const parsed = attempt.parse(html);
      if (!parsed.rows.length) throw new Error(`no dated flow rows at ${attempt.url}`);
      const recent = parsed.rows.slice(-15);
      const latest = recent[recent.length - 1] ?? null;
      return { asset, source: attempt.url, unit: parsed.unit || 'US$m', asOf: latest?.date ?? null, latest, recent, error: null };
    } catch (e) {
      errors.push(`${attempt.url}: ${(e as Error).message}`);
    }
  }
  return { asset, source: tries[0]?.url ?? '', unit: 'US$m', asOf: null, latest: null, recent: [], error: errors.join('; ') };
}

/**
 * Farside first. When that page is blocked, NinjaTools for bitcoin and ether, then Bitbo's HTML table for bitcoin only.
 * The first source that yields dated rows wins. Each table keeps that source and its as-of date.
 */
export async function loadEtfFlows(get: EtfGetter): Promise<NonNullable<EdgeData['etfFlows']>> {
  const plans = [
    {
      asset: 'bitcoin' as const,
      tries: [
        { url: FARSIDE_BTC, parse: parseEtfFlows },
        { url: NINJA_BTC, parse: parseNinjaFlows },
        { url: BITBO_BTC, parse: parseBitboFlows },
      ],
    },
    {
      asset: 'ether' as const,
      tries: [
        { url: FARSIDE_ETH, parse: parseEtfFlows },
        { url: NINJA_ETH, parse: parseNinjaFlows },
      ],
    },
  ];
  const tables = await Promise.all(plans.map((plan) => loadEtfTable(plan.asset, plan.tries, get)));
  const asOf = tables.reduce((max, t) => (t.asOf && t.asOf > max ? t.asOf : max), '');
  const sources = [...new Set(tables.filter((t) => !t.error && t.source).map((t) => t.source))];
  const failed = tables.filter((t) => t.error);
  return {
    source: sources.length ? sources.join(', ') : 'https://farside.co.uk',
    unit: 'US$m',
    asOf: asOf || null,
    tables,
    error: failed.length === tables.length ? failed.map((t) => `${t.asset}: ${t.error}`).join('; ') : null,
  };
}

// ------------------------------------------------------------------ fetch layer

async function getJson(url: string, timeoutMs = 20000): Promise<any> {
  const r = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${r.statusText}`);
  return r.json();
}

async function getText(url: string, timeoutMs = 20000, headers?: Record<string, string>): Promise<string> {
  const r = await fetch(url, { headers: { 'user-agent': UA, ...(headers ?? {}) }, signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${r.statusText}`);
  return r.text();
}

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

function netOf(longRaw: unknown, shortRaw: unknown) {
  return num(longRaw) - num(shortRaw);
}

async function fetchLatestDate(dataset: string): Promise<string> {
  const q = `${dataset}?$select=report_date_as_yyyy_mm_dd&$order=${encodeURIComponent('report_date_as_yyyy_mm_dd DESC')}&$limit=1`;
  const rows = await getJson(q);
  const d = rows?.[0]?.report_date_as_yyyy_mm_dd;
  if (!d) throw new Error('CFTC returned no report dates');
  return String(d);
}

async function fetchCatalog(dataset: string, date: string): Promise<{ market_and_exchange_names?: string }[]> {
  const where = `report_date_as_yyyy_mm_dd='${date.replace(/'/g, "''")}'`;
  const q = `${dataset}?$select=market_and_exchange_names&$where=${encodeURIComponent(where)}&$limit=2000`;
  return (await getJson(q, 30000)) ?? [];
}

async function fetchHistory(dataset: string, name: string, select: string): Promise<any[]> {
  const where = `market_and_exchange_names='${name.replace(/'/g, "''")}'`;
  const q = `${dataset}?$select=${select}&$where=${encodeURIComponent(where)}&$order=${encodeURIComponent('report_date_as_yyyy_mm_dd DESC')}&$limit=${HISTORY_WEEKS}`;
  return (await getJson(q, 30000)) ?? [];
}

function tffSide(rows: { long: number; short: number }[], oi: number): TffSide {
  const head = rows[0] ?? { long: 0, short: 0 };
  const net = head.long - head.short;
  const nets = rows.map((r) => r.long - r.short);
  const pct = percentileRank(nets.slice(1), net);
  const prev = rows[1];
  return {
    long: head.long,
    short: head.short,
    net,
    netPctOi: oi > 0 ? (net / oi) * 100 : 0,
    changeNet: prev ? net - (prev.long - prev.short) : null,
    percentile: pct,
    // crowded needs the sign to agree: a net-short group at the top of its range is 'least short' (see reading), not crowded long
    crowded: pct === null ? null : pct >= 0.9 && net > 0 ? 'long' : pct <= 0.1 && net < 0 ? 'short' : null,
    reading: positionReading(net, pct, rows.length),
  };
}

/**
 * Plain reading of a net position against its own history: "crowded long" on a group that is net short only means
 * it is the least short it has been, so say that instead of leaving the label to be misread.
 */
export function positionReading(net: number, pct: number | null, weeks?: number): string | null {
  if (pct === null) return null;
  const span = weeks ? ` in ${weeks} weeks` : ' in its history';
  if (pct >= 0.9) return net >= 0 ? `net long, near its longest${span} (top decile)` : `net short, but the least short${span} (top decile of net)`;
  if (pct <= 0.1) return net <= 0 ? `net short, near its shortest${span} (bottom decile)` : `net long, but the least long${span} (bottom decile of net)`;
  return null;
}

async function buildCot(): Promise<EdgeData['cot']> {
  const latest = await fetchLatestDate(COT_DATASET);
  const catalog = await fetchCatalog(COT_DATASET, latest);
  const names = catalog.map((r) => String(r.market_and_exchange_names ?? ''));
  const rows: CotRow[] = [];
  const select = 'report_date_as_yyyy_mm_dd,open_interest_all,noncomm_positions_long_all,noncomm_positions_short_all';

  for (const t of COT_TARGETS) {
    const matched = names.find((n) => t.re.test(n));
    if (!matched) continue;
    const hist = await fetchHistory(COT_DATASET, matched, select);
    if (!hist.length) continue;
    const parsed = hist
      .map((r) => ({
        date: String(r.report_date_as_yyyy_mm_dd ?? ''),
        oi: num(r.open_interest_all),
        long: num(r.noncomm_positions_long_all),
        short: num(r.noncomm_positions_short_all),
      }))
      .filter((r) => r.date)
      .sort((a, b) => b.date.localeCompare(a.date));
    const head = parsed[0];
    if (!head) continue;
    const nets = parsed.map((r) => r.long - r.short);
    const net = head.long - head.short;
    const pct = percentileRank(nets.slice(1), net);
    rows.push({
      key: t.key,
      label: t.label,
      matchedName: matched,
      reportDate: head.date.slice(0, 10),
      openInterest: head.oi,
      long: head.long,
      short: head.short,
      net,
      netPctOi: head.oi > 0 ? (net / head.oi) * 100 : 0,
      changeNet: parsed.length > 1 ? net - (parsed[1].long - parsed[1].short) : null,
      percentile: pct,
      weeks: parsed.length,
      // crowded needs the sign to agree: a net-short group at the top of its range is 'least short' (see reading), not crowded long
    crowded: pct === null ? null : pct >= 0.9 && net > 0 ? 'long' : pct <= 0.1 && net < 0 ? 'short' : null,
      reading: positionReading(net, pct, parsed.length),
    });
  }

  return { asOf: latest.slice(0, 10), rows, error: null };
}

const TFF_SELECT = 'report_date_as_yyyy_mm_dd,open_interest_all,dealer_positions_long_all,dealer_positions_short_all,asset_mgr_positions_long,asset_mgr_positions_short,lev_money_positions_long,lev_money_positions_short';

async function buildTff(): Promise<EdgeData['tff']> {
  const latest = await fetchLatestDate(TFF_DATASET);
  const catalog = await fetchCatalog(TFF_DATASET, latest);
  const names = catalog.map((r) => String(r.market_and_exchange_names ?? ''));
  const rows: TffRow[] = [];
  for (const t of TFF_TARGETS) {
    const matched = names.find((n) => t.re.test(n));
    if (!matched) continue;
    const hist = await fetchHistory(TFF_DATASET, matched, TFF_SELECT);
    const parsed = hist
      .map((r) => ({
        date: String(r.report_date_as_yyyy_mm_dd ?? ''),
        oi: num(r.open_interest_all),
        dealers: { long: num(r.dealer_positions_long_all), short: num(r.dealer_positions_short_all) },
        assetManagers: { long: num(r.asset_mgr_positions_long), short: num(r.asset_mgr_positions_short) },
        leveragedFunds: { long: num(r.lev_money_positions_long), short: num(r.lev_money_positions_short) },
      }))
      .filter((r) => r.date)
      .sort((a, b) => b.date.localeCompare(a.date));
    const head = parsed[0];
    if (!head) continue;
    rows.push({
      key: t.key,
      label: t.label,
      matchedName: matched,
      reportDate: head.date.slice(0, 10),
      openInterest: head.oi,
      weeks: parsed.length,
      assetManagers: tffSide(parsed.map((r) => r.assetManagers), head.oi),
      leveragedFunds: tffSide(parsed.map((r) => r.leveragedFunds), head.oi),
      dealers: tffSide(parsed.map((r) => r.dealers), head.oi),
    });
  }
  return { asOf: latest.slice(0, 10), rows, error: null };
}

async function buildEtfFlows(): Promise<NonNullable<EdgeData['etfFlows']>> {
  return loadEtfFlows((url) => getText(url, 25000, { 'user-agent': BROWSER_UA, accept: 'text/html' }));
}

async function buildThreshold(): Promise<EdgeData['threshold']> {
  // The file only exists for days the market was open, and the publisher leaves an
  // empty placeholder on quiet days. An empty file is NOT "zero securities on the list" —
  // keep walking back until we find one with real rows.
  const now = new Date();
  let all: ThresholdRow[] | null = null;
  let used: string | null = null;
  let lastErr: string | null = null;
  const empty: string[] = [];
  for (let i = 0; i < 8; i++) {
    const d = new Date(now.getTime() - i * 86400_000);
    const day = ymd(d);
    try {
      const rows = parseThresholdCsv(await getText(THRESHOLD_URL(day)));
      if (!rows.length) {
        empty.push(day);
        continue;
      }
      all = rows;
      used = `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}`;
      break;
    } catch (e) {
      lastErr = (e as Error).message;
    }
  }
  if (!all || !used) {
    throw new Error(`no non-empty threshold file in the last 8 days${empty.length ? ` (${empty.join(', ')} were empty)` : ''}${lastErr ? `; last error: ${lastErr}` : ''}`);
  }
  const watchSymbols = watchTickers();
  return {
    asOf: used,
    count: all.length,
    watchlist: all.filter((r) => watchSymbols.has(r.symbol)),
    sample: all.slice(0, 40),
    error: null,
  };
}

/** Plain tickers from the watchlist — crypto pairs are not securities and get stripped. */
function watchTickers(): Set<string> {
  const watch = (kvGet<string[]>('watchlist', []) ?? []).map((s) => String(s).toUpperCase());
  return new Set(watch.map((s) => s.replace(/USDT$|USD$/i, '')).filter((s) => /^[A-Z]{1,5}$/.test(s)));
}

const FTD_INDEX = 'https://www.sec.gov/data-research/sec-markets-data/fails-deliver-data';
const FTD_ORIGIN = 'https://www.sec.gov';
const PSX_HOME = 'https://dps.psx.com.pk/';

/**
 * The SEC renames/moves these archives, so the newest file is discovered from the index
 * page rather than hard-coded to a year. Takes the latest half-month (a before b).
 */
async function latestFtdArchive(): Promise<{ url: string; key: string }> {
  const html = await getText(FTD_INDEX, 30000);
  const found = new Map<string, string>();
  for (const m of html.matchAll(/href="([^"]*cnsfails(\d{6}[ab])\.zip)"/gi)) found.set(m[2].toLowerCase(), m[1]);
  if (!found.size) throw new Error('no cnsfails archive links on the SEC index page');
  const key = [...found.keys()].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))[0];
  const href = found.get(key)!;
  return { url: href.startsWith('http') ? href : FTD_ORIGIN + href, key };
}

async function buildFtd(): Promise<EdgeData['ftd']> {
  const { url, key } = await latestFtdArchive();
  const r = await fetch(url, { headers: { 'user-agent': UA, accept: '*/*' }, signal: AbortSignal.timeout(90000) });
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${key}`);
  const { name, text } = zipTextEntry(Buffer.from(await r.arrayBuffer()));
  const all = parseFtd(text);
  if (!all.length) throw new Error(`parsed 0 rows from ${name}`);
  const watch = watchTickers();
  const asOf = all.reduce((max, r2) => (r2.settlement > max ? r2.settlement : max), '');
  return {
    asOf: asOf || null, // parseFtd already normalised this to ISO
    file: `${key} · ${name}`,
    total: all.length,
    watchlist: all.filter((r2) => watch.has(r2.symbol)),
    top: all.slice(0, 20),
    error: null,
  };
}

async function buildPsx(): Promise<EdgeData['psx']> {
  const html = await getText(PSX_HOME, 25000);
  const indices = parsePsxIndices(html);
  const stats = parsePsxStats(html);
  if (!indices.length) throw new Error('PSX page had no parseable index strip (layout may have changed)');
  return { asOf: new Date().toISOString().slice(0, 10), indices, stats, error: null };
}

// ------------------------------------------------------------------ cache + public

export class EdgeDataService {
  private inflight: Promise<EdgeData> | null = null;

  private async fresh(): Promise<EdgeData> {
    const notes = [
      'CFTC reports are as of Tuesday and published Friday at 15:30 America/New_York. A federal holiday in that week (Thanksgiving, Christmas, Veterans Day) delays the release, usually to Monday. The freshness line says current, delayed-by-holiday, or stale.',
      'Percentiles compare today against the contract\'s own history in this dataset (max 170 weeks).',
      'Legacy COT "non-commercial" is not the disaggregated "managed money" and not a TFF category. TFF splits CME bitcoin and ether into dealers, asset managers and leveraged funds.',
      'Spot crypto ETF rows are daily net creations in US$ millions. Farside Investors (farside.co.uk) is tried first; if that page is blocked, NinjaTools supplies bitcoin and ether, then Bitbo\'s HTML table supplies bitcoin. Each table names its source and as-of. A negative number is an outflow.',
      'The threshold list is regulatory evidence of settlement failures, not proof of manipulation.',
      'Fails-to-deliver are summed per symbol across every settlement date in the latest SEC half-month file, so a single stock appears once with a cumulative quantity — not one row per fail.',
      'PSX figures are read from the data portal page as rendered: the last available snapshot, not a guaranteed tick-by-tick feed.',
      'relevant is the book and the watchlist. other is everything else, so a bitcoin book does not lead with the threshold sample or the PSX board.',
    ];
    const [cot, tff, threshold, ftd, psx, etfFlows] = await Promise.all([
      buildCot().catch((e) => ({ asOf: null, rows: [], error: (e as Error).message }) as EdgeData['cot']),
      buildTff().catch((e) => ({ asOf: null, rows: [], error: (e as Error).message }) as EdgeData['tff']),
      buildThreshold().catch((e) => ({ asOf: null, count: 0, watchlist: [], sample: [], error: (e as Error).message }) as EdgeData['threshold']),
      buildFtd().catch((e) => ({ asOf: null, file: null, total: 0, watchlist: [], top: [], error: (e as Error).message }) as EdgeData['ftd']),
      buildPsx().catch((e) => ({ asOf: null, indices: [], stats: [], error: (e as Error).message }) as EdgeData['psx']),
      buildEtfFlows().catch((e) => ({ source: 'https://farside.co.uk', unit: 'US$m', asOf: null, tables: [], error: (e as Error).message })),
    ]);
    const out: EdgeData = { fetchedAt: Math.floor(Date.now() / 1000), cot, tff, threshold, ftd, psx, etfFlows, notes };
    kvSet('edgeData:v2', out);
    return out;
  }

  /** Cached view. Serves stale data with its original timestamp rather than failing. */
  async get(force = false): Promise<EdgeData> {
    const cached = kvGet<EdgeData | null>('edgeData:v2', null);
    const age = cached ? Date.now() - cached.fetchedAt * 1000 : Infinity;
    if (!force && cached && age < COT_TTL_MS) return cached;
    if (this.inflight) return this.inflight;
    this.inflight = this.fresh()
      .catch((e) => {
        if (cached) return { ...cached, notes: [...cached.notes, `refresh failed: ${(e as Error).message}`] };
        throw e;
      })
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }
}

export const edgeData = new EdgeDataService();
export { COT_TTL_MS, THRESHOLD_TTL_MS, netOf };
