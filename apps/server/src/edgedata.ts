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
import { kvGet, kvSet } from './repo.ts';
import { zipTextEntry } from './zip.ts';

const UA = 'the-trader/0.1 (local analysis tool)';
const COT_DATASET = 'https://publicreporting.cftc.gov/resource/6dca-aqww.json';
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
  cot: { asOf: string | null; rows: CotRow[]; error: string | null };
  threshold: { asOf: string | null; count: number; watchlist: ThresholdRow[]; sample: ThresholdRow[]; error: string | null };
  ftd: { asOf: string | null; file: string | null; total: number; watchlist: FtdRow[]; top: FtdRow[]; error: string | null };
  psx: { asOf: string | null; indices: PsxIndex[]; stats: { label: string; value: string }[]; error: string | null };
  /** Side notes the UI shows verbatim so the staleness is never hidden. */
  notes: string[];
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

// ------------------------------------------------------------------ fetch layer

async function getJson(url: string, timeoutMs = 20000): Promise<any> {
  const r = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${r.statusText}`);
  return r.json();
}

async function getText(url: string, timeoutMs = 20000): Promise<string> {
  const r = await fetch(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(timeoutMs) });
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

async function fetchLatestCotDate(): Promise<string> {
  const q = `${COT_DATASET}?$select=report_date_as_yyyy_mm_dd&$order=${encodeURIComponent('report_date_as_yyyy_mm_dd DESC')}&$limit=1`;
  const rows = await getJson(q);
  const d = rows?.[0]?.report_date_as_yyyy_mm_dd;
  if (!d) throw new Error('CFTC returned no report dates');
  return String(d);
}

async function fetchCotCatalog(date: string): Promise<{ market_and_exchange_names?: string }[]> {
  const where = `report_date_as_yyyy_mm_dd='${date.replace(/'/g, "''")}'`;
  const q = `${COT_DATASET}?$select=market_and_exchange_names&$where=${encodeURIComponent(where)}&$limit=2000`;
  return (await getJson(q, 30000)) ?? [];
}

async function fetchCotHistory(name: string): Promise<any[]> {
  const where = `market_and_exchange_names='${name.replace(/'/g, "''")}'`;
  const select = 'report_date_as_yyyy_mm_dd,open_interest_all,noncomm_positions_long_all,noncomm_positions_short_all';
  const q = `${COT_DATASET}?$select=${select}&$where=${encodeURIComponent(where)}&$order=${encodeURIComponent('report_date_as_yyyy_mm_dd DESC')}&$limit=${HISTORY_WEEKS}`;
  return (await getJson(q, 30000)) ?? [];
}

async function buildCot(): Promise<EdgeData['cot']> {
  const latest = await fetchLatestCotDate();
  const catalog = await fetchCotCatalog(latest);
  const names = catalog.map((r) => String(r.market_and_exchange_names ?? ''));
  const rows: CotRow[] = [];

  for (const t of COT_TARGETS) {
    const matched = names.find((n) => t.re.test(n));
    if (!matched) continue;
    const hist = await fetchCotHistory(matched);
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
      crowded: pct === null ? null : pct >= 0.9 ? 'long' : pct <= 0.1 ? 'short' : null,
    });
  }

  return { asOf: latest.slice(0, 10), rows, error: null };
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
      'CFTC reports are as of Tuesday and published Friday — a 3-day lag is structural, not a bug.',
      'Percentiles compare today against the contract\'s own history in this dataset (max 170 weeks).',
      'This is the LEGACY COT: "non-commercial" is not the same category as the disaggregated "managed money". Read the level as a positioning proxy, never as an exact category.',
      'The threshold list is regulatory evidence of settlement failures, not proof of manipulation.',
      'Fails-to-deliver are summed per symbol across every settlement date in the latest SEC half-month file, so a single stock appears once with a cumulative quantity — not one row per fail.',
      'PSX figures are read from the data portal page as rendered: the last available snapshot, not a guaranteed tick-by-tick feed.',
    ];
    const [cot, threshold, ftd, psx] = await Promise.all([
      buildCot().catch((e) => ({ asOf: null, rows: [], error: (e as Error).message }) as EdgeData['cot']),
      buildThreshold().catch((e) => ({ asOf: null, count: 0, watchlist: [], sample: [], error: (e as Error).message }) as EdgeData['threshold']),
      buildFtd().catch((e) => ({ asOf: null, file: null, total: 0, watchlist: [], top: [], error: (e as Error).message }) as EdgeData['ftd']),
      buildPsx().catch((e) => ({ asOf: null, indices: [], stats: [], error: (e as Error).message }) as EdgeData['psx']),
    ]);
    const out: EdgeData = { fetchedAt: Math.floor(Date.now() / 1000), cot, threshold, ftd, psx, notes };
    kvSet('edgeData:v1', out);
    return out;
  }

  /** Cached view. Serves stale data with its original timestamp rather than failing. */
  async get(force = false): Promise<EdgeData> {
    const cached = kvGet<EdgeData | null>('edgeData:v1', null);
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
