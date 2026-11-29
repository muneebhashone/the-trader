import { calendarDateTime, parseBlsCalendar } from './calendar-ics.ts';
import { estimatedNextDividend, yahooAuth } from './derivatives.ts';
import { UA } from './http.ts';
import { resolveInstrument, zonedParts } from '@trader/shared';

const BLS = 'https://www.bls.gov/schedule/news_release/bls.ics';
const BEA = 'https://www.bea.gov/news/schedule/full';
const FED = 'https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm';
const BOJ = 'https://www.boj.or.jp/en/mopo/mpmsche_minu/index.htm';
const ECB_CAL = 'https://www.ecb.europa.eu/press/calendars/mgcgc/html/index.en.html';
const BOE = 'https://www.bankofengland.co.uk/monetary-policy/upcoming-mpc-dates';
const DERIBIT = 'https://support.deribit.com/hc/en-us/articles/25944688876957-Contract-Introduction-Policy';
const DERIBIT_API = 'https://www.deribit.com/api/v2/public/get_instruments';
const DERIBIT_ANN = 'https://www.deribit.com/api/v2/public/get_announcements';
const NINJA_UNLOCKS = 'https://ninjatools.io/tools/token-unlock-calendar';
/** MSCI index-review dates. The CSV is the calendar; the November 2026 PR confirms the 30 Nov close / 1 Dec effective open. Checked 2026-11-29. Dates may change. */
const MSCI_IR = 'https://app2.msci.com/eqb/pressreleases/archive/ir_dates.csv';
/** FTSE Russell GEIS 2026 effective opens (LSEG FAQ, July 2026). No 2027 dates were on that page. Russell US reconstitution is a different calendar and is not listed. */
const FTSE_GEIS = 'https://www.lseg.com/content/dam/ftse-russell/en_us/documents/policy-documents/ftse-faq-document-geis-2026.pdf';
/** The only S&P quarterly rebalance verified on an S&P Global press release. The rest of the series was not verified and is not listed. */
const SPX_REBALANCE = 'https://press.spglobal.com/2026-09-04-Bloom-Energy,-Illumina,-and-Everpure-Set-to-Join-S-P-500-Others-to-Join-S-P-100,-S-P-MidCap-400,-and-S-P-SmallCap-600';
const FRED_API = 'https://api.stlouisfed.org/fred/release/dates';
const FRED_PAGE = 'https://fred.stlouisfed.org/releases/calendar';
const TREASURY_AUCTIONS = 'https://www.treasurydirect.gov/TA_WS/securities/announced?format=json';
const JOLTS_BLS = 'https://www.bls.gov/schedule/news_release/jolts.htm';
const ISM = 'https://www.ismworld.org/supply-management-news-and-reports/reports/rob-report-calendar/';
// Published ISM Manufacturing and Services PMI day numbers by month, checked 2026-11-29.
const ISM_2026 = [[5,7],[2,4],[2,4],[1,6],[1,5],[1,3],[1,6],[3,5],[1,3],[1,5],[2,4],[1,3]];
// 41st ONOMM press statement, dated 7 June 2026. Point 8 schedules the 42nd on 29 November 2026. Point 3 says the JMMC meets every two months and gives no dates. Checked 2026-11-29.
const OPEC_PR = 'https://www.opec.org/pr-detail/605-7-june-2026.html';
const AS_OF = '2026-11-29';
const CPI = 'https://www.bls.gov/schedule/news_release/cpi.htm';
const EMP = 'https://www.bls.gov/schedule/news_release/empsit.htm';
const FOMC = ['2026-01-28','2026-03-18','2026-04-29','2026-06-17','2026-07-29','2026-09-16','2026-10-28','2026-12-09','2027-01-27','2027-03-17','2027-04-28','2027-06-09','2027-07-28','2027-09-15','2027-10-27','2027-11-17','2028-01-26'];
const FOMC_STRATEGY = new Set(['2027-10-27']);
// Decision day (second day). The schedule publishes no clock. Checked on boj.or.jp 2026-11-29.
const BOJ_DATES = ['2026-01-23','2026-03-19','2026-04-28','2026-06-16','2026-07-31','2026-09-18','2026-10-30','2026-12-18','2027-01-22','2027-03-18','2027-04-28','2027-06-11','2027-07-22','2027-09-22','2027-10-29','2027-12-17'];
// Day 2, the press conference. 2026 dates still on the decisions/press-conference pages; 2027–2028 on the meeting calendar. Checked 2026-11-29.
const ECB_DATES = ['2026-02-05','2026-03-19','2026-04-30','2026-06-11','2026-07-23','2026-09-10','2026-10-29','2026-12-17','2027-02-04','2027-03-18','2027-04-29','2027-06-10','2027-07-22','2027-09-09','2027-10-28','2027-12-16','2028-02-03','2028-03-23','2028-05-04','2028-06-08','2028-07-20','2028-09-07','2028-10-12','2028-12-07'];
// Announcement day, 12:00 London. Checked on bankofengland.co.uk 2026-11-29.
const BOE_DATES = ['2026-02-05','2026-03-19','2026-04-30','2026-06-18','2026-07-30','2026-09-17','2026-11-05','2026-12-17','2027-02-04','2027-03-18','2027-04-29','2027-06-17','2027-07-29','2027-09-16','2027-11-04','2027-12-16'];
const BOE_MPR = new Set(['2026-02-05','2026-04-30','2026-07-30','2026-11-05','2027-02-04','2027-04-29','2027-07-29','2027-11-04']);
// Ministerial dates only. The same statement says the JMMC meets every two months and gives no dates, so JMMC is not listed.
const OPEC_MEETINGS = [
  { date: '2026-06-07', title: '41st OPEC and non-OPEC Ministerial Meeting (ONOMM)' },
  { date: '2026-11-29', title: '42nd OPEC and non-OPEC Ministerial Meeting (ONOMM)' },
];
/** MSCI effective opens and announcement dates, from ir_dates.csv. The event itself is the prior weekday's close. */
const MSCI_REVIEWS: { announced: string; open: string }[] = [
  { announced: '2026-05-12', open: '2026-06-01' },
  { announced: '2026-08-12', open: '2026-09-01' },
  { announced: '2026-11-11', open: '2026-12-01' },
  { announced: '2027-02-09', open: '2027-03-01' },
  { announced: '2027-05-10', open: '2027-05-28' },
  { announced: '2027-08-12', open: '2027-09-01' },
  { announced: '2027-11-11', open: '2027-12-01' },
  { announced: '2028-02-10', open: '2028-03-01' },
];
/** GEIS effective opens for 2026. December 2026 is effective Monday 21 Dec after the Friday 18 Dec close (notice 2622506). */
const FTSE_GEIS_OPENS = ['2026-03-23', '2026-06-22', '2026-09-21', '2026-12-21'];
/** Effective open verified for S&P 500/100/400/600. Close is the prior weekday. */
const SP_OPENS = ['2026-09-21'];
const CLOSE_NOTE = 'The 16:00 America/New_York clock is the US cash-close convention, not an official published minute.';
const MON3: Record<string, string> = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
const FALLBACK: Record<string, { source: string; dates: string[] }> = {
  CPI: { source: CPI, dates: ['2026-12-10','2027-01-13','2027-02-11','2027-03-10','2027-04-13','2027-05-12','2027-06-10','2027-07-14','2027-08-11','2027-09-14','2027-10-14','2027-11-10','2027-12-10'] },
  'Employment Situation': { source: EMP, dates: ['2026-12-04','2027-01-08','2027-02-05','2027-03-05','2027-04-02','2027-05-07','2027-06-04','2027-07-02','2027-08-06','2027-09-03','2027-10-08','2027-11-05','2027-12-03'] },
};
const FRED_SERIES = [
  { id: 10, kind: 'cpi', title: 'Consumer Price Index' },
  { id: 50, kind: 'employment', title: 'Employment Situation' },
  { id: 53, kind: 'gdp', title: 'Gross Domestic Product' },
  { id: 54, kind: 'pce', title: 'Personal Income and Outlays' },
  { id: 192, kind: 'jolts', title: 'Job Openings and Labor Turnover Survey (JOLTS)' },
] as const;
type MacroKind = (typeof FRED_SERIES)[number]['kind'];
const MONTHS: Record<string, string> = { january: '01', february: '02', march: '03', april: '04', may: '05', june: '06', july: '07', august: '08', september: '09', october: '10', november: '11', december: '12' };
const MONTH_INDEX: Record<string, number> = { january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4, may: 5, june: 6, jun: 6, july: 7, jul: 7, august: 8, aug: 8, september: 9, sep: 9, sept: 9, october: 10, oct: 10, november: 11, nov: 11, december: 12, dec: 12 };
const MONTH_ALT = 'January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept|Sep|Oct|Nov|Dec';
const CACHE_MS = 24 * 60 * 60 * 1000;
type CacheHit<T> = { at: number; value: T };
const bankCache = new Map<string, CacheHit<unknown>>();
type FredGood = { at: number; via: 'api' | 'page'; endpoint: string; rows: { date: string; hhmm?: string }[] };
const fredGood = new Map<MacroKind, FredGood>();
let fredRetryMs = 400;
let fredSleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Tests: drop the 24h central-bank and FRED last-good caches. */
export function _resetEventCaches(): void {
  bankCache.clear();
  fredGood.clear();
}

/** Tests: the pause between the two FRED attempts. Production waits 400ms. */
export function _setFredRetryMs(ms: number): void {
  fredRetryMs = ms;
}

/** Tests: replace the backoff sleep so a fake clock does not have to advance. */
export function _setFredSleep(fn: (ms: number) => Promise<void>): void {
  fredSleep = fn;
}

function ageLabel(ms: number): string {
  const hours = ms / 3_600_000;
  if (hours >= 10) return `${Math.round(hours)}h`;
  if (hours >= 1) return `${(Math.round(hours * 10) / 10).toFixed(1)}h`;
  return `${Math.max(0, Math.round(ms / 60_000))}m`;
}

function freshCache<T>(key: string, nowMs: number): { value: T; ageMs: number } | null {
  const hit = bankCache.get(key) as CacheHit<T> | undefined;
  if (!hit) return null;
  const ageMs = nowMs - hit.at;
  if (ageMs < 0 || ageMs > CACHE_MS) return null;
  return { value: hit.value, ageMs };
}
const TENOR_RANK = { daily: 1, weekly: 2, monthly: 3, quarterly: 4 } as const;
export type DeribitTenor = keyof typeof TENOR_RANK;

export interface CalendarEvent {
  time: number;
  kind: string;
  title: string;
  symbol?: string;
  source: string;
  estimated: boolean;
  importance: 'high' | 'medium' | 'low';
  asOf?: string;
  /** IANA zone the clock was read in. Stamped by eventCalendar; parsers may leave it unset. */
  tz?: string;
  /** UTC instant, ISO-8601 */
  iso?: string;
  /** wall clock in `tz`, `YYYY-MM-DD HH:MM Zone` */
  local?: string;
  /** signed days from the calendar's `now` to `time`, two decimals */
  inDays?: number;
  /** Unix seconds the notice was published. Deribit announcements set this even when `time` is the effective instant. */
  publishedAt?: number;
  /** `effective` when `time` was read from the title or body. `publication` when no effective date was found and `time` is `publishedAt`. */
  timeIs?: 'effective' | 'publication';
  /** date only, no published clock: `time` is 00:00 UTC of that day and the event lasts the whole day */
  allDay?: boolean;
}
export interface EventCalendar { from: number; to: number; events: CalendarEvent[]; sources: string[]; coverage: { source: string; status: 'answered' | 'fallback' | 'unavailable'; detail?: string }[]; warnings: string[] }
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
const ny = (date: string, hhmm = '0830') => calendarDateTime(date.replace(/-/g, '') + 'T' + hhmm + '00', 'America/New_York')!;
const day = (date: string) => Date.parse(date + 'T00:00:00Z') / 1000;

/**
 * Dated macro clocks with no network. Same instants eventCalendar falls back to.
 * GDP and PCE are not in the constants, so they are omitted.
 */
export function staticMacroInstants(): { id: string; time: number; label: string }[] {
  const at = (date: string, hhmm: string, tz: string) => calendarDateTime(date.replace(/-/g, '') + 'T' + hhmm + '00', tz);
  const out: { id: string; time: number; label: string }[] = [];
  const push = (id: string, time: number | undefined, label: string) => {
    if (time != null && Number.isFinite(time)) out.push({ id, time, label });
  };
  for (const d of FOMC) {
    if (FOMC_STRATEGY.has(d)) push('fomc', day(d), 'Fed');
    else {
      push('fomc', at(d, '1400', 'America/New_York'), 'Fed');
      push('fomc', at(d, '1430', 'America/New_York'), 'Fed');
    }
  }
  for (const d of BOJ_DATES) push('boj', at(d, '1200', 'Asia/Tokyo'), 'BoJ');
  for (const d of ECB_DATES) push('ecb', at(d, '1415', 'Europe/Berlin'), 'ECB');
  for (const d of BOE_DATES) push('boe', at(d, '1200', 'Europe/London'), 'BoE');
  for (const m of OPEC_MEETINGS) push('opec', day(m.date), 'OPEC');
  for (const d of FALLBACK.CPI.dates) push('cpi', ny(d), 'CPI');
  for (const d of FALLBACK['Employment Situation'].dates) push('employment', ny(d), 'jobs');
  return out;
}
const strip = (s: string) => s.replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/&#039;|&#39;/g, "'").replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
const isoDay = (sec: number) => new Date(sec * 1000).toISOString().slice(0, 10);
const names = (kinds: readonly string[]) => kinds.map((k) => FRED_SERIES.find((s) => s.kind === k)?.title ?? k).join(', ');

/** Unix seconds. Deribit classic timestamps are milliseconds; some payloads use nanoseconds. */
export function deribitExpirySeconds(ts: unknown): number | null {
  const n = typeof ts === 'number' ? ts : Number(ts);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n > 1e17) return Math.floor(n / 1e9);
  if (n > 1e14) return Math.floor(n / 1e6);
  if (n > 1e11) return Math.floor(n / 1e3);
  return Math.floor(n);
}

/** Quarterly is the month-expiry that falls on the last Friday of Mar/Jun/Sep/Dec. `week` stays weekly. */
export function deribitTenor(expirySec: number, settlementPeriod: string): DeribitTenor | null {
  const sp = settlementPeriod.toLowerCase();
  if (sp === 'perpetual') return null;
  if (sp === 'minute' || sp === 'hour' || sp === 'day') return 'daily';
  if (sp === 'week') return 'weekly';
  const d = new Date(expirySec * 1000);
  if (!Number.isFinite(d.getTime())) return null;
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
  last.setUTCDate(last.getUTCDate() - ((last.getUTCDay() + 2) % 7));
  const lastFriday = d.getUTCDate() === last.getUTCDate() && d.getUTCMonth() === last.getUTCMonth();
  if (sp === 'month' || !sp) {
    if (lastFriday && d.getUTCMonth() % 3 === 2) return 'quarterly';
    if (sp === 'month' || lastFriday) return 'monthly';
    return 'weekly';
  }
  return null;
}

export interface DeribitListed { name: string; kind: string; settlementPeriod: string; expirySec: number; tenor: DeribitTenor }

/** `public/get_instruments` result. Perpetuals are dropped. An empty result is valid. */
export function parseDeribitInstruments(body: unknown): DeribitListed[] {
  if (!body || typeof body !== 'object' || !Array.isArray((body as { result?: unknown }).result)) throw new Error('invalid Deribit instruments payload');
  const out: DeribitListed[] = [];
  for (const row of (body as { result: unknown[] }).result) {
    if (!row || typeof row !== 'object') continue;
    const rec = row as { instrument_name?: unknown; settlement_period?: unknown; expiration_timestamp?: unknown; kind?: unknown };
    const name = String(rec.instrument_name ?? '');
    const period = String(rec.settlement_period ?? '').toLowerCase();
    if (period === 'perpetual' || /PERPETUAL/i.test(name)) continue;
    const expirySec = deribitExpirySeconds(rec.expiration_timestamp);
    if (expirySec === null) continue;
    const tenor = deribitTenor(expirySec, period);
    if (!tenor) continue;
    const kind = String(rec.kind ?? '').toLowerCase();
    if (kind && kind !== 'option' && kind !== 'future') continue;
    out.push({ name, kind: kind || 'option', settlementPeriod: period, expirySec, tenor });
  }
  return out;
}

/** FRED `release/dates` JSON. Dates only; the feed has no clock. */
export function parseFredReleaseDates(body: unknown): { releaseId: number; date: string }[] {
  if (!body || typeof body !== 'object') throw new Error('invalid FRED release dates');
  const rec = body as { error_code?: unknown; error_message?: unknown; release_dates?: unknown };
  if (rec.error_code || rec.error_message) throw new Error(String(rec.error_message ?? rec.error_code));
  if (!Array.isArray(rec.release_dates)) throw new Error('invalid FRED release dates');
  const out: { releaseId: number; date: string }[] = [];
  for (const row of rec.release_dates) {
    if (!row || typeof row !== 'object') continue;
    const date = String((row as { date?: unknown }).date ?? '');
    const releaseId = Number((row as { release_id?: unknown }).release_id);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isInteger(releaseId)) continue;
    out.push({ releaseId, date });
  }
  return out;
}

const clockOf = (text: string) => {
  const tm = /(\d{1,2}):(\d{2})\s*(am|pm)/i.exec(text);
  if (!tm || Number(tm[1]) < 1 || Number(tm[1]) > 12 || Number(tm[2]) > 59) return null;
  const hour = (Number(tm[1]) % 12) + (tm[3].toLowerCase() === 'pm' ? 12 : 0);
  return `${String(hour).padStart(2, '0')}${tm[2]}`;
};
const dateOf = (text: string) => {
  const dm = /(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\s+([A-Za-z]+)\s+(\d{1,2}),\s+(20\d{2})\b/i.exec(text);
  const month = dm ? MONTHS[dm[1].toLowerCase()] : undefined;
  return dm && month ? `${dm[3]}-${month}-${dm[2].padStart(2, '0')}` : null;
};

/**
 * FRED's public release calendar. Times are US Central, as the page states.
 * Release links are `/release?rid=N`. Sidebar links that sit in a row with no clock are ignored.
 */
export function parseFredCalendarPage(html: string): { releaseId: number; date: string; hhmm: string }[] {
  if (!/All times are US Central Time/i.test(html)) throw new Error('FRED calendar page did not state US Central Time');
  const rows = [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map((m) => m[1]);
  if (!rows.length) throw new Error('FRED calendar page has no table rows');
  const out: { releaseId: number; date: string; hhmm: string }[] = [];
  let current: string | null = null;
  for (const row of rows) {
    const text = strip(row);
    const dated = dateOf(text);
    if (dated) current = dated;
    const hhmm = clockOf(text);
    if (!current || !hhmm) continue;
    for (const link of row.matchAll(/\/release\?rid=(\d+)/gi)) out.push({ releaseId: Number(link[1]), date: current, hhmm });
  }
  if (!out.length && /\/release\?rid=\d+/i.test(html)) throw new Error('FRED calendar page had release links but no parseable rows');
  return out;
}

function ismEvent(date: string, services: boolean, source: string): CalendarEvent {
  return { time: ny(date, '1000'), kind: services ? 'ism-services' : 'ism-manufacturing', source,
    title: `ISM ${services ? 'Services' : 'Manufacturing'} PMI`, estimated: false, importance: 'high', tz: 'America/New_York' };
}

/** The ISM publishes specific day numbers, including holiday exceptions. */
export function parseIsmCalendar(html: string): CalendarEvent[] {
  const events: CalendarEvent[] = [];
  for (const row of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)];
    const monthYear = /^([A-Za-z]+)\s+(20\d\d)$/.exec(strip(cells[0]?.[1] ?? ''));
    const month = monthYear && MONTH_INDEX[monthYear[1].toLowerCase()];
    if (!month || !monthYear) continue;
    for (const [index, cell] of cells.slice(1, 3).entries()) {
      const d = /^(\d{1,2})(?:\s*\*+)?$/.exec(strip(cell[1]));
      if (d && Number(d[1]) > 0 && Number(d[1]) <= 31) events.push(ismEvent(isoDate(Number(monthYear[2]), month, Number(d[1])), index === 1, ISM));
    }
  }
  if (!events.length) throw new Error('no published PMI dates found on ISM calendar');
  return events;
}

export function parseTreasuryAuctions(body: unknown): CalendarEvent[] {
  if (!Array.isArray(body)) throw new Error('invalid TreasuryDirect announced auctions payload');
  const events: CalendarEvent[] = [];
  for (const row of body) {
    const date = String(row?.competitiveAuctionCloseDate ?? '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(day(date))) continue;
    const time = clockOf(String(row.competitiveAuctionCloseTime ?? ''));
    const description = row.securityDescription || [row.securityTerm, row.securityType].filter(Boolean).join(' ');
    if (!description || !row.cusip) continue;
    events.push({ time: time ? ny(date, time) : day(date), kind: 'treasury-auction', source: TREASURY_AUCTIONS,
      title: `US Treasury auction: ${description} (${row.cusip})${time ? ', competitive bidding closes' : ', date only'}`,
      estimated: false, importance: row.securityType === 'Bill' ? 'medium' : 'high',
      ...(time ? { tz: 'America/New_York' } : { allDay: true, tz: 'UTC' }) });
  }
  if (body.length && !events.length) throw new Error('no valid TreasuryDirect auction rows');
  return events;
}

function parseBlsJolts(html: string): CalendarEvent[] {
  const rows: CalendarEvent[] = [];
  for (const row of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map(c => strip(c[1]));
    const label = /^([A-Za-z]+)\.?\s+(\d{1,2}),\s+(20\d{2})$/.exec(cells[1] ?? '');
    const month = label && MONTH_INDEX[label[1].toLowerCase()];
    const date = label && month ? isoDate(Number(label[3]), month, Number(label[2])) : dateOf(cells[1] ?? '');
    const clock = clockOf(cells[2] ?? '');
    if (date && clock) rows.push({ time: ny(date, clock), kind: 'jolts', title: 'Job Openings and Labor Turnover Survey (JOLTS)', source: JOLTS_BLS, importance: 'high', estimated: false, tz: 'America/New_York' });
  }
  if (!rows.length) throw new Error('no published JOLTS dates found on BLS calendar');
  return rows;
}

/** Parse BEA's public schedule table; its heading supplies the release year. */
export function parseBeaSchedule(html: string, source: string): CalendarEvent[] {
  const year = /Year\s+(20\d\d)/i.exec(html)?.[1];
  if (!year || !/release-date/.test(html) || !/release-title/.test(html)) throw new Error('invalid BEA schedule');
  const events: CalendarEvent[] = [];
  for (const row of html.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? []) {
    const date = /class="release-date"[^>]*>([\s\S]*?)<\/div>/i.exec(row)?.[1];
    const clock = /class="text-muted"[^>]*>([^<]+)</i.exec(row)?.[1];
    const title = /class="release-title[^"]*"[^>]*>([\s\S]*?)<\/td>/i.exec(row)?.[1];
    if (!date || !clock || !title) continue;
    const name = strip(title);
    if (!/^(GDP \(|Gross Domestic Product(?:,| \()|Personal Income and Outlays)/i.test(name)) continue;
    const parsed = Date.parse(`${strip(date)} ${year} 00:00:00 GMT`);
    const tm = /^(\d{1,2}):(\d{2})\s*(AM|PM)/i.exec(strip(clock));
    if (!Number.isFinite(parsed) || !tm) continue;
    const hour = Number(tm[1]) % 12 + (tm[3].toUpperCase() === 'PM' ? 12 : 0);
    const ds = new Date(parsed).toISOString().slice(0, 10);
    events.push({ time: ny(ds, `${String(hour).padStart(2,'0')}${tm[2]}`), kind: /^Personal Income and Outlays/i.test(name) ? 'pce' : 'gdp', title: name, source, estimated: false, importance: 'high' });
  }
  if (!events.length) throw new Error('BEA schedule contains no matching releases');
  return events;
}

/** Zone the event's clock belongs to. An explicit `tz` wins. Central Time is checked before CPI so a FRED page row stays Chicago. */
function eventZone(e: CalendarEvent): string {
  if (e.tz) return e.tz;
  const src = `${e.source} ${e.title}`;
  if (/Central Time|America\/Chicago/i.test(src)) return 'America/Chicago';
  if (e.kind === 'boj') return 'Asia/Tokyo';
  if (e.kind === 'ecb') return 'Europe/Berlin';
  if (e.kind === 'boe') return 'Europe/London';
  if (e.kind === 'index-rebalance') return 'America/New_York';
  if (e.kind === 'opec' || e.kind === 'crypto-expiry' || e.kind === 'crypto-announcement' || e.kind === 'token-unlock') return 'UTC';
  if (e.kind === 'fomc') return /date only|no policy decision/i.test(e.title) ? 'UTC' : 'America/New_York';
  if (e.kind === 'ex-dividend') return e.time % 86400 === 0 ? 'UTC' : 'America/New_York';
  if (e.kind === 'cpi' || e.kind === 'employment' || e.kind === 'gdp' || e.kind === 'pce' || e.kind === 'earnings') return 'America/New_York';
  return 'UTC';
}

function eventTimeFields(e: CalendarEvent, now: number): { tz: string; iso: string; local: string; inDays: number } {
  const tz = eventZone(e);
  const p = zonedParts(e.time, tz);
  const pad = (n: number) => String(n).padStart(2, '0');
  const hour = p.hour % 24;
  return {
    tz,
    iso: new Date(e.time * 1000).toISOString(),
    local: `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(hour)}:${pad(p.minute)} ${tz}`,
    inDays: Math.round(((e.time - now) / 86400) * 100) / 100,
  };
}

const DMY = new RegExp(`(?:(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday),?\\s+)?(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_ALT})\\s+(20\\d{2})`, 'gi');
const MDY = new RegExp(`\\b(${MONTH_ALT})\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(20\\d{2})`, 'gi');

function isoDate(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function monthNum(name: string): number | undefined {
  const key = name.toLowerCase();
  return MONTH_INDEX[key] ?? MONTH_INDEX[key.slice(0, 3)];
}

/** Calendar dates named in a Deribit title or body, earliest in the text first. */
function namedDates(text: string): { date: string; index: number }[] {
  const out: { date: string; index: number }[] = [];
  for (const m of text.matchAll(/\b(20\d{2})-(\d{2})-(\d{2})\b/g)) {
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) continue;
    out.push({ date: `${m[1]}-${m[2]}-${m[3]}`, index: m.index ?? 0 });
  }
  for (const m of text.matchAll(DMY)) {
    const month = monthNum(m[2]);
    const day = Number(m[1]);
    if (!month || day < 1 || day > 31) continue;
    out.push({ date: isoDate(Number(m[3]), month, day), index: m.index ?? 0 });
  }
  for (const m of text.matchAll(MDY)) {
    const month = monthNum(m[1]);
    const day = Number(m[2]);
    if (!month || day < 1 || day > 31) continue;
    out.push({ date: isoDate(Number(m[3]), month, day), index: m.index ?? 0 });
  }
  return out.sort((a, b) => a.index - b.index);
}

/** `09:00 AM UTC` or `21:00 UTC`. A clock with no timezone is ignored. */
function namedClock(text: string): string | null {
  const m = /\b(\d{1,2}):(\d{2})\s*(am|pm)?\s*(?:UTC|GMT)\b/i.exec(text);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = Number(m[2]);
  if (minute > 59) return null;
  const ap = m[3]?.toLowerCase();
  if (ap) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (ap === 'pm' ? 12 : 0);
  } else if (hour > 23) return null;
  return `${String(hour).padStart(2, '0')}${String(minute).padStart(2, '0')}`;
}

/**
 * Effective instant from a Deribit title, then the body. The date in the title wins.
 * A clock is applied only when the text names UTC or GMT. Date-only is 00:00 UTC.
 */
export function deribitEffectiveSeconds(title: string, body: string): number | null {
  const dated = namedDates(title)[0] ?? namedDates(body)[0];
  if (!dated) return null;
  const hhmm = namedClock(title) ?? namedClock(body);
  if (!hhmm) return day(dated.date);
  return Date.parse(`${dated.date}T${hhmm.slice(0, 2)}:${hhmm.slice(2)}:00Z`) / 1000;
}

/** `public/get_announcements`. Keeps listing, delisting, maintenance and settlement notices. */
export function parseDeribitAnnouncements(body: unknown): CalendarEvent[] {
  const result = Array.isArray(body) ? body : (body as { result?: unknown } | null)?.result;
  if (!Array.isArray(result)) throw new Error('invalid Deribit announcements payload');
  const events: CalendarEvent[] = [];
  for (const row of result) {
    if (!row || typeof row !== 'object') continue;
    const rec = row as { title?: unknown; body?: unknown; important?: unknown; publication_timestamp?: unknown };
    const title = String(rec.title ?? '').trim();
    const plain = strip(String(rec.body ?? ''));
    if (!/listing|delist|maintenance|settlement/i.test(`${title} ${plain}`)) continue;
    const published = deribitExpirySeconds(rec.publication_timestamp);
    if (published === null) continue;
    const effective = deribitEffectiveSeconds(title, plain);
    events.push({
      time: effective ?? published,
      publishedAt: published,
      timeIs: effective == null ? 'publication' : 'effective',
      kind: 'crypto-announcement',
      title: title || 'Deribit announcement',
      source: DERIBIT_ANN,
      estimated: false,
      importance: rec.important === true || rec.important === 1 ? 'high' : 'medium',
      tz: 'UTC',
    });
  }
  return events;
}

/**
 * NinjaTools token-unlock table (no key). The date cell looks like `28 Nov 2026 WAL`.
 * The page is a larger-events subset of DefiLlama emissions. api.llama.fi/emissions is paid (402) and CryptoRank needs a key, so neither is fetched.
 * Throws when the table is missing so coverage is reported unavailable instead of an empty calendar.
 */
export function parseTokenUnlocks(html: string): CalendarEvent[] {
  const table = html.match(/<table\b[\s\S]*?<\/table>/i);
  if (!table) throw new Error('token unlock calendar has no table');
  const rows = [...table[0].matchAll(/<tr\b[\s\S]*?<\/tr>/gi)].map((m) =>
    [...m[0].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((c) => strip(c[1])),
  );
  const header = rows.findIndex((r) => r.some((c) => /date/i.test(c)));
  if (header < 0) throw new Error('token unlock calendar table has no date column');
  const asOf = html.match(/data as of\s+([^<·|\n]+)/i)?.[1]?.replace(/\s+/g, ' ').trim();
  const events: CalendarEvent[] = [];
  for (const cells of rows.slice(header + 1)) {
    const m = (cells[0] ?? '').match(/(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})(?:\s+([A-Z][A-Z0-9]{1,14}))?/);
    if (!m) continue;
    const mon = MON3[m[2].slice(0, 3).toLowerCase()];
    if (!mon) continue;
    const date = `${m[3]}-${mon}-${m[1].padStart(2, '0')}`;
    const ticker = m[4];
    const typeCell = cells[cells.length - 1] ?? '';
    const type = /cliff|linear/i.test(typeCell) ? typeCell : '';
    events.push({
      time: day(date),
      allDay: true,
      kind: 'token-unlock',
      title: `${ticker ?? 'Token'} unlock${type ? ` (${type})` : ''} (NinjaTools; DefiLlama emissions subset)`,
      ...(ticker ? { symbol: ticker } : {}),
      source: NINJA_UNLOCKS,
      estimated: false,
      importance: 'medium',
      ...(asOf ? { asOf } : {}),
    });
  }
  if (!events.length) throw new Error('token unlock calendar table matched no rows');
  return events;
}

export interface FomcMeeting { date: string; strategy: boolean }
export interface BoeMeeting { date: string; mpr: boolean }

/** Second day of a Fed meeting. `Apr/May` + `30-1` is 1 May. A notation vote is not a meeting. */
function fomcDecisionDay(year: number, monthLabel: string, dateText: string): string | null {
  if (/notation vote/i.test(dateText)) return null;
  const parts = monthLabel.split('/').map((part) => MONTH_INDEX[part.trim().toLowerCase()]).filter((n): n is number => !!n);
  if (!parts.length) return null;
  const cleaned = dateText.replace(/&nbsp;/g, ' ').replace(/\*/g, '').trim();
  const m = /^(\d{1,2})(?:\s*-\s*(\d{1,2}))?/.exec(cleaned);
  if (!m) return null;
  const start = Number(m[1]);
  const end = m[2] ? Number(m[2]) : start;
  let month = parts[0];
  let y = year;
  if (m[2] && end < start) {
    month = parts[1] ?? (month === 12 ? 1 : month + 1);
    if (month === 1 && parts[0] === 12) y += 1;
  }
  if (end < 1 || end > 31) return null;
  return isoDate(y, month, end);
}

/**
 * federalreserve.gov FOMC calendar. Decision day is the second day.
 * "Monetary Policy Strategy Meeting" is date-only. A notation vote is dropped.
 */
export function parseFomcCalendar(html: string): FomcMeeting[] {
  if (!/fomc-meeting__date/i.test(html) || !/FOMC Meetings/i.test(html)) throw new Error('FOMC calendar page has no meeting list');
  const sections = [...html.matchAll(/<h4>\s*<a[^>]*>(\d{4}) FOMC Meetings<\/a>\s*<\/h4>([\s\S]*?)(?=<h4>\s*<a[^>]*>\d{4} FOMC Meetings<\/a>|Note:\s*A two-day meeting|$)/gi)];
  if (!sections.length) throw new Error('FOMC calendar page has no year headings');
  const out: FomcMeeting[] = [];
  for (const section of sections) {
    const year = Number(section[1]);
    for (const chunk of section[2].split(/fomc-meeting__month/i).slice(1)) {
      const monthLabel = /<strong>([^<]+)<\/strong>/i.exec(chunk)?.[1] ?? '';
      const dateText = /fomc-meeting__date[^>]*>([^<]+)/i.exec(chunk)?.[1] ?? '';
      const date = fomcDecisionDay(year, monthLabel, dateText);
      if (!date) continue;
      out.push({ date, strategy: /Monetary Policy Strategy Meeting/i.test(chunk) });
    }
  }
  const note = /two-day meeting is scheduled for\s+([A-Za-z]+)\s+(\d{1,2})\s*-\s*(\d{1,2}),\s*(20\d{2})/i.exec(html);
  if (note) {
    const month = MONTH_INDEX[note[1].toLowerCase()];
    if (month) out.push({ date: isoDate(Number(note[4]), month, Number(note[3])), strategy: false });
  }
  const seen = new Set<string>();
  const unique = out.filter((row) => (seen.has(row.date) ? false : (seen.add(row.date), true)));
  if (!unique.length) throw new Error('FOMC calendar page had no parseable meetings');
  return unique;
}

/** ECB meeting calendar. Decision day is Governing Council monetary-policy Day 2 (press conference). Dates are DD/MM/YYYY. */
export function parseEcbCalendar(html: string): string[] {
  if (!/Governing Council/i.test(html)) throw new Error('ECB calendar page has no Governing Council schedule');
  const pairs = [...html.matchAll(/<dt>\s*([\s\S]*?)<\/dt>\s*<dd>\s*([\s\S]*?)<\/dd>/gi)];
  if (!pairs.length) throw new Error('ECB calendar page has no dated entries');
  const out: string[] = [];
  for (const pair of pairs) {
    const text = strip(pair[2]);
    if (/non-monetary/i.test(text) || !/monetary policy meeting/i.test(text) || !/Day\s*2/i.test(text)) continue;
    const m = /^(\d{2})\/(\d{2})\/(20\d{2})$/.exec(strip(pair[1]));
    if (!m) continue;
    out.push(`${m[3]}-${m[2]}-${m[1]}`);
  }
  const unique = [...new Set(out)].sort();
  if (!unique.length) throw new Error('ECB calendar page had no monetary-policy decision days');
  return unique;
}

/** First cell of a BoJ MPM row: `Dec. 17 (Thurs.), 18 (Fri.)`. The decision day is the second date. */
function bojDecisionDay(year: number, text: string): string | null {
  const m = /^([A-Za-z]+)\.?\s+(\d{1,2})\s*\([^)]*\)\s*,\s*(?:([A-Za-z]+)\.?\s+)?(\d{1,2})\s*\(/i.exec(text);
  if (!m) return null;
  const first = monthNum(m[1]);
  const second = m[3] ? monthNum(m[3]) : first;
  const dayNum = Number(m[4]);
  if (!first || !second || dayNum < 1 || dayNum > 31) return null;
  return isoDate(second < first ? year + 1 : year, second, dayNum);
}

/** BoJ MPM schedule. Each year is an h2; the decision day is the second day of the meeting. */
export function parseBojCalendar(html: string): string[] {
  if (!/Date of MPM/i.test(html)) throw new Error('BoJ MPM page has no schedule table');
  const sections = [...html.matchAll(/<h2[^>]*>\s*(20\d{2})\s*<\/h2>([\s\S]*?)(?=<h2[^>]*>\s*20\d{2}\s*<\/h2>|$)/gi)];
  if (!sections.length) throw new Error('BoJ MPM page has no year headings');
  const out: string[] = [];
  for (const section of sections) {
    const year = Number(section[1]);
    for (const row of section[2].match(/<tr\b[\s\S]*?<\/tr>/gi) ?? []) {
      const cell = /<td\b[^>]*>([\s\S]*?)<\/td>/i.exec(row)?.[1];
      if (!cell) continue;
      const date = bojDecisionDay(year, strip(cell));
      if (date) out.push(date);
    }
  }
  const unique = [...new Set(out)].sort();
  if (!unique.length) throw new Error('BoJ MPM page had no decision days');
  return unique;
}

/** BoE upcoming MPC dates. Each `YYYY confirmed dates` heading owns the table under it. Monetary Policy Report rows are flagged. */
export function parseBoeCalendar(html: string): BoeMeeting[] {
  if (!/Monetary Policy Committee/i.test(html)) throw new Error('BoE MPC page has no schedule');
  const sections = [...html.matchAll(/<h2>\s*(20\d{2})\s+confirmed dates\s*<\/h2>([\s\S]*?)(?=<h2>\s*20\d{2}\s+confirmed dates|$)/gi)];
  if (!sections.length) throw new Error('BoE MPC page has no confirmed-date headings');
  const out: BoeMeeting[] = [];
  for (const section of sections) {
    const year = Number(section[1]);
    for (const row of section[2].match(/<tr\b[\s\S]*?<\/tr>/gi) ?? []) {
      const cell = strip(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/i.exec(row)?.[1] ?? '');
      const m = /(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)?\s*(\d{1,2})\s+([A-Za-z]+)/i.exec(cell);
      const month = m ? monthNum(m[2]) : undefined;
      if (!m || !month) continue;
      out.push({ date: isoDate(year, month, Number(m[1])), mpr: /Monetary Policy Report/i.test(row) });
    }
  }
  if (!out.length) throw new Error('BoE MPC page had no announcement dates');
  return out;
}

/** Weekday immediately before an effective open. */
function priorWeekday(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  do d.setUTCDate(d.getUTCDate() - 1);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6);
  return d.toISOString().slice(0, 10);
}

/** Free scheduled event coverage. Times are Unix seconds; from and to are inclusive. */
export async function eventCalendar({ from, to, symbols, now: nowArg }: { from: number; to: number; symbols: string[]; now?: number }, f: Fetch = fetch): Promise<EventCalendar> {
  if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) throw new Error('Invalid event calendar date range');
  const events: CalendarEvent[] = [], warnings: string[] = [];
  const coverage: EventCalendar['coverage'] = [];
  const openOnDay = new Set(['fomc', 'boj', 'opec']);
  const add = (e: CalendarEvent) => { if ((e.time >= from || ((e.allDay || openOnDay.has(e.kind)) && e.time + 86400 > from)) && e.time <= to) events.push(e); };
  const get = async (url: string) => { const r = await f(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r; };
  const at = (date: string, hhmm: string, tz: string) => calendarDateTime(date.replace(/-/g, '') + 'T' + hhmm + '00', tz)!;
  const dated = (url: string) => `${url} (dated fallback, as of ${AS_OF})`;
  const taken = (kind: string, date: string) => events.some((e) => e.kind === kind && isoDay(e.time) === date);
  // FOMC, BoJ, ECB and BoE are fetched below (24h cache, dated constants only when the page fails).
  for (const m of OPEC_MEETINGS) add({ time: day(m.date), allDay: true, kind: 'opec', title: `${m.title} (dated fallback)`, source: dated(OPEC_PR), asOf: AS_OF, estimated: false, importance: 'high' });
  coverage.push({ source: OPEC_PR, status: 'fallback', detail: `Dated ONOMM schedule as of ${AS_OF}: 41st on 2026-06-07 (the press statement of that meeting) and 42nd on 2026-11-29 (point 8 of that statement). No clock is published, so the time is the meeting date only. JMMC is described only as every two months, so no JMMC dates are listed.` });
  if (from < day('2026-06-07') || to >= day('2026-11-30')) warnings.push('OPEC fallback does not cover the entire requested period.');
  for (const m of MSCI_REVIEWS) {
    const close = priorWeekday(m.open);
    add({ time: at(close, '1600', 'America/New_York'), kind: 'index-rebalance', title: `MSCI index review: changes as of the close of ${close} (effective at the open of ${m.open}; announced ${m.announced}). ${CLOSE_NOTE}`, source: dated(MSCI_IR), asOf: AS_OF, estimated: false, importance: 'high', tz: 'America/New_York' });
  }
  coverage.push({ source: MSCI_IR, status: 'fallback', detail: `Dated MSCI index-review effective opens from ir_dates.csv as of ${AS_OF} (May 2026 through February 2028). The November 2026 press release confirms changes as of the close of 30 Nov 2026, effective 1 Dec 2026. MSCI says the dates may change. Each event is the prior weekday close, stamped 16:00 America/New_York as a cash-close convention.` });
  for (const open of FTSE_GEIS_OPENS) {
    const close = priorWeekday(open);
    add({ time: at(close, '1600', 'America/New_York'), kind: 'index-rebalance', title: `FTSE Russell GEIS review: changes as of the close of ${close} (effective at the open of ${open}). ${CLOSE_NOTE}`, source: dated(FTSE_GEIS), asOf: AS_OF, estimated: false, importance: 'high', tz: 'America/New_York' });
  }
  coverage.push({ source: FTSE_GEIS, status: 'fallback', detail: `Dated FTSE Russell GEIS 2026 effective opens from the LSEG GEIS FAQ (July 2026): 23 Mar, 22 Jun, 21 Sep and 21 Dec 2026. The December notice says changes are effective Monday 21 Dec 2026 after the close of Friday 18 Dec 2026. No 2027 GEIS dates were verified, so none are listed. Russell US reconstitution is a different schedule and is not included.` });
  for (const open of SP_OPENS) {
    const close = priorWeekday(open);
    add({ time: at(close, '1600', 'America/New_York'), kind: 'index-rebalance', title: `S&P Dow Jones indices (S&P 500, S&P 100, S&P MidCap 400 and S&P SmallCap 600): changes as of the close of ${close} (effective at the open of ${open}, to coincide with the quarterly rebalance). ${CLOSE_NOTE}`, source: dated(SPX_REBALANCE), asOf: AS_OF, estimated: false, importance: 'high', tz: 'America/New_York' });
  }
  coverage.push({ source: SPX_REBALANCE, status: 'fallback', detail: `Only the 21 Sep 2026 effective open was verified on an S&P Global press release (changes effective prior to the open on Monday 21 Sep 2026). The rest of the S&P quarterly series was not verified and was not added. A Dow Jones Global Indices methodology note about third-Friday closes is not an S&P 500 calendar.` });
  const tasks: Promise<void>[] = [];
  tasks.push((async () => {
    try {
      const rows = parseTreasuryAuctions(await (await get(TREASURY_AUCTIONS)).json());
      for (const e of rows) add(e);
      const latest = rows.reduce((max, e) => Math.max(max, e.time), 0);
      coverage.push({ source: TREASURY_AUCTIONS, status: 'answered', detail: `Announced auctions only. Times are competitive bidding deadlines in New York. Latest announced auction: ${latest ? isoDay(latest) : 'none'}.` });
      if (!latest || isoDay(to) > isoDay(latest)) warnings.push('TreasuryDirect announcements do not cover the entire requested window. Unannounced auctions are not covered.');
    } catch (e) {
      coverage.push({ source: TREASURY_AUCTIONS, status: 'unavailable', detail: (e as Error).message });
      warnings.push(`Treasury auctions not covered: ${(e as Error).message}.`);
    }
  })());
  tasks.push((async () => {
    let rows: CalendarEvent[];
    try {
      rows = parseIsmCalendar(await (await get(ISM)).text());
      coverage.push({ source: ISM, status: 'answered', detail: 'Official dated Manufacturing and Services PMI tables at 10:00 New York time.' });
    } catch (e) {
      rows = ISM_2026.flatMap((dates, i) => dates.map((d, j) => ({ ...ismEvent(isoDate(2026, i + 1, d), j === 1, dated(ISM)), asOf: AS_OF })));
      coverage.push({ source: ISM, status: 'fallback', detail: `2026 official PMI schedule as of ${AS_OF}; live page failed: ${(e as Error).message}.` });
    }
    for (const e of rows) add(e);
    const byKind = (kind: string) => new Set(rows.filter(e => e.kind === kind).map(e => isoDay(e.time).slice(0, 7)));
    const manufacturing = byKind('ism-manufacturing'), services = byKind('ism-services');
    let month = new Date(`${isoDay(from).slice(0, 7)}-01T00:00:00Z`);
    while (month.getTime() / 1000 <= to) {
      const key = month.toISOString().slice(0, 7);
      if (!manufacturing.has(key) || !services.has(key)) { warnings.push('ISM PMI dates are not covered for the entire requested window.'); break; }
      month.setUTCMonth(month.getUTCMonth() + 1);
    }
  })());
  const spanWarn = (dates: string[]) => {
    if (!dates.length) return true;
    const sorted = [...dates].sort();
    return from < day(sorted[0]) || to >= day(sorted[sorted.length - 1]) + 86400;
  };
  tasks.push((async () => {
    const nowMs = Date.now();
    const cached = freshCache<FomcMeeting[]>(FED, nowMs);
    const use = async (): Promise<{ rows: FomcMeeting[]; ageMs: number | null }> => {
      if (cached) return { rows: cached.value, ageMs: cached.ageMs };
      const html = await (await get(FED)).text();
      const rows = parseFomcCalendar(html);
      bankCache.set(FED, { at: nowMs, value: rows });
      return { rows, ageMs: null };
    };
    try {
      const { rows, ageMs } = await use();
      for (const m of rows) {
        if (m.strategy) add({ time: day(m.date), allDay: true, kind: 'fomc', title: 'FOMC strategy meeting (date only; no policy decision scheduled)', source: FED, estimated: false, importance: 'high' });
        else {
          add({ time: at(m.date, '1400', 'America/New_York'), kind: 'fomc', title: 'FOMC statement (second day, 14:00 America/New_York)', source: FED, estimated: false, importance: 'high' });
          add({ time: at(m.date, '1430', 'America/New_York'), kind: 'fomc', title: 'FOMC press conference (second day, 14:30 America/New_York)', source: FED, estimated: false, importance: 'high' });
        }
      }
      const age = ageMs == null ? '' : ` Cached, age ${ageLabel(ageMs)}.`;
      coverage.push({ source: FED, status: 'answered', detail: `Live FOMC calendar (${FED}).${age} Statement 14:00 America/New_York and press conference 14:30 on the second day. A Monetary Policy Strategy Meeting stays date-only. ${rows.length} decision days.` });
      if (spanWarn(rows.map((m) => m.date))) warnings.push('FOMC calendar does not cover the entire requested period.');
    } catch (e) {
      const source = (d: string) => (d >= '2027' ? 'https://www.federalreserve.gov/newsevents/pressreleases/monetary20261112a.htm' : FED) + ` (dated constant, as of ${AS_OF}; 2027 tentative)`;
      for (const d of FOMC) {
        if (FOMC_STRATEGY.has(d)) add({ time: day(d), allDay: true, kind: 'fomc', title: 'FOMC strategy meeting (date only; no policy decision scheduled)', source: source(d), asOf: AS_OF, estimated: false, importance: 'high' });
        else {
          add({ time: at(d, '1400', 'America/New_York'), kind: 'fomc', title: 'FOMC statement (second day, 14:00 America/New_York)', source: source(d), asOf: AS_OF, estimated: false, importance: 'high' });
          add({ time: at(d, '1430', 'America/New_York'), kind: 'fomc', title: 'FOMC press conference (second day, 14:30 America/New_York)', source: source(d), asOf: AS_OF, estimated: false, importance: 'high' });
        }
      }
      coverage.push({ source: FED, status: 'fallback', detail: `Dated constant as of ${AS_OF}, covers 2026 through January 2028; 2027 dates tentative. Statement 14:00 America/New_York and press conference 14:30 on the second day. The 2027-10-27 strategy meeting has no policy decision, so it stays date-only. The live page was not used: ${(e as Error).message}.` });
      if (from < day('2026-01-01') || to >= day('2028-02-01')) warnings.push('FOMC constant does not cover the entire requested period.');
    }
  })());
  tasks.push((async () => {
    const nowMs = Date.now();
    const cached = freshCache<string[]>(BOJ, nowMs);
    try {
      let rows: string[];
      let ageMs: number | null = null;
      if (cached) { rows = cached.value; ageMs = cached.ageMs; }
      else {
        rows = parseBojCalendar(await (await get(BOJ)).text());
        bankCache.set(BOJ, { at: nowMs, value: rows });
      }
      for (const d of rows) add({ time: at(d, '1200', 'Asia/Tokyo'), kind: 'boj', title: 'Bank of Japan monetary policy meeting concludes; decision usually around midday Tokyo, no fixed time', source: BOJ, estimated: true, importance: 'high' });
      const age = ageMs == null ? '' : ` Cached, age ${ageLabel(ageMs)}.`;
      coverage.push({ source: BOJ, status: 'answered', detail: `Live BoJ MPM schedule (${BOJ}).${age} No fixed clock is published. The timestamp is 12:00 Asia/Tokyo, the centre of an estimated window around midday (about 11:00–13:00 Asia/Tokyo). ${rows.length} decision days.` });
      if (spanWarn(rows)) warnings.push('BoJ calendar does not cover the entire requested period.');
    } catch (e) {
      for (const d of BOJ_DATES) add({ time: at(d, '1200', 'Asia/Tokyo'), kind: 'boj', title: 'Bank of Japan monetary policy meeting concludes (dated fallback); decision usually around midday Tokyo, no fixed time', source: dated(BOJ), asOf: AS_OF, estimated: true, importance: 'high' });
      coverage.push({ source: BOJ, status: 'fallback', detail: `Dated BoJ MPM schedule as of ${AS_OF}, decision days 2026-01-23 through 2027-12-17. No fixed clock is published. The timestamp is 12:00 Asia/Tokyo, the centre of an estimated window around midday (about 11:00–13:00 Asia/Tokyo). The live page was not used: ${(e as Error).message}.` });
      if (from < day('2026-01-23') || to >= day('2027-12-18')) warnings.push('BoJ fallback does not cover the entire requested period.');
    }
  })());
  tasks.push((async () => {
    const nowMs = Date.now();
    const cached = freshCache<string[]>(ECB_CAL, nowMs);
    try {
      let rows: string[];
      let ageMs: number | null = null;
      if (cached) { rows = cached.value; ageMs = cached.ageMs; }
      else {
        rows = parseEcbCalendar(await (await get(ECB_CAL)).text());
        bankCache.set(ECB_CAL, { at: nowMs, value: rows });
      }
      for (const d of rows) add({ time: at(d, '1415', 'Europe/Berlin'), kind: 'ecb', title: 'ECB Governing Council monetary policy decision', source: ECB_CAL, estimated: false, importance: 'high' });
      const age = ageMs == null ? '' : ` Cached, age ${ageLabel(ageMs)}.`;
      coverage.push({ source: ECB_CAL, status: 'answered', detail: `Live ECB monetary-policy meeting calendar (${ECB_CAL}).${age} Decision day (press conference) at 14:15 Europe/Berlin. ${rows.length} decision days.` });
      if (spanWarn(rows)) warnings.push('ECB calendar does not cover the entire requested period.');
    } catch (e) {
      for (const d of ECB_DATES) add({ time: at(d, '1415', 'Europe/Berlin'), kind: 'ecb', title: 'ECB Governing Council monetary policy decision (dated fallback)', source: dated(ECB_CAL), asOf: AS_OF, estimated: false, importance: 'high' });
      coverage.push({ source: ECB_CAL, status: 'fallback', detail: `Dated ECB monetary-policy decision days as of ${AS_OF}, 2026-02-05 through 2028-12-07, 14:15 Europe/Berlin. The live page was not used: ${(e as Error).message}.` });
      if (from < day('2026-02-05') || to >= day('2028-12-08')) warnings.push('ECB fallback does not cover the entire requested period.');
    }
  })());
  tasks.push((async () => {
    const nowMs = Date.now();
    const cached = freshCache<BoeMeeting[]>(BOE, nowMs);
    try {
      let rows: BoeMeeting[];
      let ageMs: number | null = null;
      if (cached) { rows = cached.value; ageMs = cached.ageMs; }
      else {
        rows = parseBoeCalendar(await (await get(BOE)).text());
        bankCache.set(BOE, { at: nowMs, value: rows });
      }
      for (const m of rows) add({ time: at(m.date, '1200', 'Europe/London'), kind: 'boe', title: `Bank of England MPC decision${m.mpr ? ' and Monetary Policy Report' : ''}`, source: BOE, estimated: false, importance: 'high' });
      const age = ageMs == null ? '' : ` Cached, age ${ageLabel(ageMs)}.`;
      coverage.push({ source: BOE, status: 'answered', detail: `Live BoE MPC dates (${BOE}).${age} Announcement at 12:00 Europe/London. ${rows.length} decision days.` });
      if (spanWarn(rows.map((m) => m.date))) warnings.push('BoE calendar does not cover the entire requested period.');
    } catch (e) {
      for (const d of BOE_DATES) add({ time: at(d, '1200', 'Europe/London'), kind: 'boe', title: `Bank of England MPC decision${BOE_MPR.has(d) ? ' and Monetary Policy Report' : ''} (dated fallback)`, source: dated(BOE), asOf: AS_OF, estimated: false, importance: 'high' });
      coverage.push({ source: BOE, status: 'fallback', detail: `Dated BoE MPC announcement schedule as of ${AS_OF}, 2026-02-05 through 2027-12-16, 12:00 Europe/London. The live page was not used: ${(e as Error).message}.` });
      if (from < day('2026-02-05') || to >= day('2027-12-17')) warnings.push('BoE fallback does not cover the entire requested period.');
    }
  })());
  const annWarnings: string[] = [];
  const unlockWarnings: string[] = [];
  let blsError: string | null = null;
  const beaFailures: { url: string; message: string }[] = [];
  const fredGot = new Set<MacroKind>();
  tasks.push((async () => {
    try {
      const releases = parseBlsCalendar(await (await get(BLS)).text());
      if (!releases.length) throw new Error('no CPI or Employment Situation entries in calendar');
      if (!releases.some((x) => /consumer price/i.test(x.title))) warnings.push('BLS calendar answered but contained no CPI releases.');
      if (!releases.some((x) => /employment situation/i.test(x.title))) warnings.push('BLS calendar answered but contained no Employment Situation releases.');
      for (const x of releases) add({ ...x, kind: /consumer price/i.test(x.title) ? 'cpi' : 'employment', source: BLS, estimated: false, importance: 'high' });
      coverage.push({ source: BLS, status: 'answered' });
    } catch (e) {
      blsError = (e as Error).message;
      warnings.push(`BLS calendar unavailable: ${blsError}.`);
    }
  })());
  const currentYear = new Date().getUTCFullYear();
  for (const [url, year] of [[BEA, currentYear], ['https://www.bea.gov/news/schedule/next-year', currentYear + 1]] as const) {
    if (to < day(`${year}-01-01`) || from >= day(`${year + 1}-01-01`)) continue;
    tasks.push((async () => {
      try { const rows = parseBeaSchedule(await (await get(url)).text(), url); if (rows.some((x) => new Date(x.time * 1000).getUTCFullYear() !== year)) throw new Error('BEA returned a schedule for the wrong year'); for (const x of rows) add(x); coverage.push({ source: url, status: 'answered' }); }
      catch (e) {
        const message = (e as Error).message;
        beaFailures.push({ url, message });
        warnings.push(`BEA schedule unavailable: ${message}.`);
      }
    })());
  }
  if (from < day(`${currentYear}-01-01`) || to >= day(`${currentYear + 2}-01-01`)) warnings.push('BEA online schedule covers only the current and next calendar year.');
  const unique = [...new Set(symbols.map((s) => s.trim().toUpperCase()).filter(Boolean))];
  for (const symbol of unique) {
    if (/^(BTC|ETH)(USD|USDT|USDC)?$/.test(symbol)) continue;
    const instrument = resolveInstrument(symbol);
    if (instrument.market !== 'stock') { warnings.push(`${symbol}: earnings and dividend dates are not covered for ${instrument.market} instruments.`); continue; }
    const ticker = instrument.sources.yahoo?.endsWith('.KA') ? instrument.sources.yahoo : (instrument.sources.yahoo ?? symbol).replace(/\./g, '-');
    const source = `https://finance.yahoo.com/quote/${encodeURIComponent(ticker)}/analysis/`;
    tasks.push((async () => {
      try {
        let result: any;
        for (let attempt = 0; attempt < 2; attempt++) {
          const { cookie, crumb } = await yahooAuth(f, attempt > 0);
          const response = await f(`https://query2.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(ticker)}?modules=calendarEvents&crumb=${encodeURIComponent(crumb)}`, { headers: { 'User-Agent': UA, Cookie: cookie }, signal: AbortSignal.timeout(15000) });
          if (response.status === 401 && !attempt) continue;
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          result = await response.json(); break;
        }
        const entry = result?.quoteSummary?.result?.[0];
        if (!entry || result.quoteSummary.error) throw new Error('invalid quoteSummary response');
        const dates = entry.calendarEvents?.earnings?.earningsDate ?? [];
        if (!Array.isArray(dates)) throw new Error('invalid earnings dates');
        const times = dates.map((x: any) => typeof x === 'number' ? x : x?.raw);
        if (times.some((time: unknown) => typeof time !== 'number' || !Number.isFinite(time))) throw new Error('invalid earnings timestamp');
        // A window can overlap the requested period even when neither boundary falls inside it.
        const overlaps = times.length > 1 && Math.min(...times) <= to && Math.max(...times) >= from;
        for (const time of times) {
          const event: CalendarEvent = { time, kind: 'earnings', title: times.length > 1 ? 'Earnings date window boundary (Yahoo estimate)' : 'Earnings (Yahoo estimate)', symbol, source, estimated: true, importance: 'high' };
          if (overlaps) events.push(event); else add(event);
        }
        coverage.push({ source, status: 'answered', detail: `${symbol}: ${dates.length ? 'earnings date supplied' : 'no earnings date supplied'}` });
      } catch (e) { warnings.push(`Yahoo earnings ${symbol} unavailable: ${(e as Error).message}`); coverage.push({ source, status: 'unavailable' }); }
    })());
    tasks.push((async () => {
      const dividendSource = `https://finance.yahoo.com/quote/${encodeURIComponent(ticker)}/history/`;
      try {
        const next = await estimatedNextDividend(ticker, f, Date.now() / 1000, true);
        if (next) add({ time: next.time, kind: 'ex-dividend', title: `Projected ex-dividend (recent ${next.gapDays}-day cadence)`, symbol, source: dividendSource, estimated: true, importance: 'medium' });
        coverage.push({ source: dividendSource, status: 'answered', detail: next ? 'next ex-date only: forward cadence estimate from recent history, not a confirmed declaration' : 'insufficient regular dividend history for a next-date estimate' });
      } catch (e) { warnings.push(`Yahoo dividends ${symbol} unavailable: ${(e as Error).message}`); coverage.push({ source: dividendSource, status: 'unavailable' }); }
    })());
  }
  const crypto = [...new Set(unique.map((s) => /^(BTC|ETH)(USD|USDT|USDC)?$/.exec(s)?.[1]).filter((s): s is string => !!s))];
  const estimateExpiry = (symbol: string) => {
    for (let d = new Date(Date.UTC(new Date(from * 1000).getUTCFullYear(), new Date(from * 1000).getUTCMonth(), 1)); d.getTime() / 1000 <= to; d.setUTCMonth(d.getUTCMonth() + 1)) {
      const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0, 8));
      last.setUTCDate(last.getUTCDate() - ((last.getUTCDay() + 2) % 7));
      add({ time: last.getTime() / 1000, kind: 'crypto-expiry', title: `Deribit ${last.getUTCMonth() % 3 === 2 ? 'monthly and quarterly' : 'monthly'} option/futures expiry (schedule estimate)`, symbol, source: DERIBIT, estimated: true, importance: 'medium' });
    }
  };
  tasks.push((async () => {
    try {
      const rows = parseDeribitAnnouncements(await (await get(`${DERIBIT_ANN}?count=50`)).json());
      // a notice is dated when it was published, usually before what it announces: keep the 7 days before the window too
      const kept = rows.filter((e) => e.time >= from - 7 * 86400 && e.time <= to);
      for (const e of kept) events.push(e);
      coverage.push({ source: DERIBIT_ANN, status: 'answered', detail: `${rows.length} listing, delisting, maintenance or settlement announcement${rows.length === 1 ? '' : 's'} in the Deribit public feed; ${kept.length} fall in the window or the 7 days before it. When the title or body names a date, time is that effective instant and publishedAt is the publication; otherwise time is the publication and timeIs is publication.` });
    } catch (e) {
      const message = (e as Error).message;
      annWarnings.push(`Deribit announcements unavailable: ${message}.`);
      coverage.push({ source: DERIBIT_ANN, status: 'unavailable', detail: message });
    }
  })());
  tasks.push((async () => {
    try {
      const rows = parseTokenUnlocks(await (await get(NINJA_UNLOCKS)).text());
      // only tokens the book or the request names; the rest are counted, not listed (a BTC desk does not need 40 alt unlocks)
      const bases = new Set(symbols.map((s) => s.trim().toUpperCase().replace(/[-/]?(USDT|USDC|USD|PERP)$/, '')).filter(Boolean));
      const kept = bases.size ? rows.filter((e) => e.symbol && bases.has(String(e.symbol).toUpperCase())) : rows;
      for (const e of kept) add(e);
      const asOf = rows.find((e) => e.asOf)?.asOf;
      coverage.push({ source: NINJA_UNLOCKS, status: 'answered', detail: `${kept.length} of ${rows.length} unlocks listed (${bases.size ? 'tokens in the book or request only' : 'all'}) on the NinjaTools page (a larger-events subset of DefiLlama emissions, not the full market; schedules can be revised)${asOf ? `; data as of ${asOf}` : ''}. api.llama.fi/emissions returns 402 without a paid plan and CryptoRank requires an API key, so neither is fetched.` });
    } catch (e) {
      const message = (e as Error).message;
      unlockWarnings.push(`Token unlocks unavailable: ${message}.`);
      coverage.push({ source: NINJA_UNLOCKS, status: 'unavailable', detail: message });
    }
  })());
  if (crypto.length) tasks.push((async () => {
    for (const symbol of crypto) {
      const url = `${DERIBIT_API}?currency=${symbol}`;
      const notes: string[] = [];
      const listed: DeribitListed[] = [];
      let ok = 0;
      for (const kind of ['option', 'future'] as const) {
        try {
          listed.push(...parseDeribitInstruments(await (await get(`${url}&kind=${kind}`)).json()));
          ok++;
        } catch (e) { notes.push(`${kind}: ${(e as Error).message}`); }
      }
      if (!ok) {
        estimateExpiry(symbol);
        coverage.push({ source: url, status: 'fallback', detail: `Deribit public/get_instruments failed (${notes.join('; ')}); using the last-Friday estimate.` });
        continue;
      }
      const byTime = new Map<number, { tenor: DeribitTenor; kinds: Set<string> }>();
      for (const row of listed) {
        const prev = byTime.get(row.expirySec);
        if (!prev) byTime.set(row.expirySec, { tenor: row.tenor, kinds: new Set([row.kind]) });
        else {
          prev.kinds.add(row.kind);
          if (TENOR_RANK[row.tenor] > TENOR_RANK[prev.tenor]) prev.tenor = row.tenor;
        }
      }
      const counts: Record<string, number> = {};
      for (const [time, g] of byTime) {
        if (time < from || time > to) continue;
        const opt = g.kinds.has('option'), fut = g.kinds.has('future');
        const book = opt && fut ? 'option and futures' : fut ? 'futures' : 'option';
        add({ time, kind: 'crypto-expiry', title: `Deribit ${symbol} ${g.tenor} ${book} expiry`, symbol, source: `${url}&kind=option and kind=future`, estimated: false, importance: 'medium' });
        counts[g.tenor] = (counts[g.tenor] ?? 0) + 1;
      }
      const summary = Object.keys(counts).length ? Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ') : 'no dated expiries in the window';
      coverage.push({ source: url, status: 'answered', detail: `${symbol}: public/get_instruments listed ${summary}${notes.length ? ` (${notes.join('; ')})` : ''}.` });
    }
  })());
  await Promise.all(tasks);
  warnings.push(...annWarnings, ...unlockWarnings);
  const need: MacroKind[] = ['jolts'];
  if (blsError) need.push('cpi', 'employment');
  if (beaFailures.length) need.push('pce', 'gdp');
  if (need.length) {
    const key = process.env.FRED_API_KEY?.trim() ?? '';
    const redact = (s: string) => (key ? s.split(key).join('FRED_API_KEY') : s);
    const apiGot: MacroKind[] = [], pageGot: MacroKind[] = [], errors: string[] = [];
    let pending: MacroKind[] = [...need];
    const attempt = async <T>(load: () => Promise<T>): Promise<T> => {
      try { return await load(); }
      catch {
        await fredSleep(fredRetryMs);
        return await load();
      }
    };
    if (key) {
      const still: MacroKind[] = [];
      for (const series of FRED_SERIES) {
        if (!pending.includes(series.kind)) continue;
        const endpoint = `${FRED_API}?release_id=${series.id}&file_type=json&include_release_dates_with_no_data=true&sort_order=desc&limit=10000`;
        try {
          const rows = await attempt(async () => parseFredReleaseDates(await (await get(`${endpoint}&api_key=${encodeURIComponent(key)}`)).json()).filter((row) => row.releaseId === series.id));
          if (rows.length) fredGood.set(series.kind, { at: Date.now(), via: 'api', endpoint, rows: rows.map((row) => ({ date: row.date })) });
          for (const row of rows) {
            if (taken(series.kind, row.date)) continue;
            add({ time: ny(row.date, series.kind === 'jolts' ? '1000' : '0830'), kind: series.kind, title: `${series.title} (FRED)`, source: `${endpoint} (FRED API; ${series.kind === 'jolts' ? '10:00' : '08:30'} America/New_York — the date feed has no clock)`, estimated: false, importance: 'high' });
          }
          apiGot.push(series.kind);
          fredGot.add(series.kind);
        } catch (e) {
          errors.push(`${series.title} API: ${redact((e as Error).message)}`);
          still.push(series.kind);
        }
      }
      pending = still;
    }
    if (pending.length) {
      const still: MacroKind[] = [];
      const vs = new Date(from * 1000).toISOString().slice(0, 10);
      const ve = new Date(to * 1000).toISOString().slice(0, 10);
      for (const series of FRED_SERIES) {
        if (!pending.includes(series.kind)) continue;
        const page = `${FRED_PAGE}?rid=${series.id}&vs=${vs}&ve=${ve}`;
        try {
          const rows = await attempt(async () => parseFredCalendarPage(await (await get(page)).text()).filter((row) => row.releaseId === series.id));
          if (rows.length) fredGood.set(series.kind, { at: Date.now(), via: 'page', endpoint: page, rows: rows.map((row) => ({ date: row.date, hhmm: row.hhmm })) });
          for (const row of rows) {
            if (taken(series.kind, row.date)) continue;
            add({ time: at(row.date, row.hhmm, 'America/Chicago'), kind: series.kind, title: `${series.title} (FRED)`, source: `${page} (FRED public release calendar, US Central Time)`, estimated: false, importance: 'high' });
          }
          pageGot.push(series.kind);
          fredGot.add(series.kind);
        } catch (e) {
          errors.push(`${series.title} page: ${redact((e as Error).message)}`);
          still.push(series.kind);
        }
      }
      pending = still;
    }
    if (pending.length) {
      const still: MacroKind[] = [];
      const rescued: { kind: MacroKind; via: 'api' | 'page'; ageMs: number }[] = [];
      for (const series of FRED_SERIES) {
        if (!pending.includes(series.kind)) continue;
        const last = fredGood.get(series.kind);
        const ageMs = last ? Date.now() - last.at : Infinity;
        if (!last || ageMs < 0 || ageMs > CACHE_MS) { still.push(series.kind); continue; }
        for (const row of last.rows) {
          if (taken(series.kind, row.date)) continue;
          if (last.via === 'api') add({ time: ny(row.date, series.kind === 'jolts' ? '1000' : '0830'), kind: series.kind, title: `${series.title} (FRED)`, source: `${last.endpoint} (FRED API last-good, age ${ageLabel(ageMs)}; ${series.kind === 'jolts' ? '10:00' : '08:30'} America/New_York — the date feed has no clock)`, estimated: false, importance: 'high' });
          else add({ time: at(row.date, row.hhmm ?? '0830', 'America/Chicago'), kind: series.kind, title: `${series.title} (FRED)`, source: `${last.endpoint} (FRED public release calendar last-good, age ${ageLabel(ageMs)}, US Central Time)`, estimated: false, importance: 'high' });
        }
        fredGot.add(series.kind);
        rescued.push({ kind: series.kind, via: last.via, ageMs });
      }
      const line = (via: 'api' | 'page') => rescued.filter((row) => row.via === via).map((row) => `${names([row.kind])} (age ${ageLabel(row.ageMs)})`).join(', ');
      const apiLine = line('api');
      const pageLine = line('page');
      if (apiLine) coverage.push({ source: FRED_API, status: 'answered', detail: `FRED API last-good for ${apiLine}. The live fetch failed; this is the cached release, not the dated BLS snapshot.` });
      if (pageLine) coverage.push({ source: FRED_PAGE, status: 'answered', detail: `FRED public release calendar last-good for ${pageLine}. The live fetch failed; this is the cached release, not the dated BLS snapshot.` });
      pending = still;
    }
    if (apiGot.length) coverage.push({ source: FRED_API, status: 'answered', detail: `FRED API (FRED_API_KEY) answered for ${names(apiGot)}.` });
    if (pageGot.length) coverage.push({ source: FRED_PAGE, status: 'answered', detail: `FRED public release calendar page answered for ${names(pageGot)}.` });
    if (pending.length) coverage.push({ source: key ? FRED_API : FRED_PAGE, status: 'unavailable', detail: `FRED did not answer for ${names(pending)}: ${errors.join('; ') || 'no dates'}.` });
  }
  if (!events.some(e => e.kind === 'jolts')) {
    try {
      const rows = parseBlsJolts(await (await get(JOLTS_BLS)).text());
      for (const e of rows) add(e);
      coverage.push({ source: JOLTS_BLS, status: 'fallback', detail: 'Official BLS dates, used when the FRED calendar had no matching JOLTS entry.' });
      if (isoDay(to) > isoDay(rows.at(-1)!.time)) warnings.push('JOLTS schedule only covers published dates; the requested end extends beyond the latest BLS date.');
    } catch (e) {
      coverage.push({ source: JOLTS_BLS, status: 'unavailable', detail: (e as Error).message });
      if (!fredGot.has('jolts')) warnings.push(`JOLTS not covered: ${(e as Error).message}.`);
    }
  }
  if (blsError) {
    const missing = (['cpi', 'employment'] as const).filter((k) => !fredGot.has(k));
    if (missing.length) {
      warnings.push(`using dated BLS fallback as of ${AS_OF} for ${names(missing)}, limited to December 2026–December 2027.`);
      coverage.push({ source: BLS, status: 'fallback', detail: `BLS published schedule snapshot as of ${AS_OF} for ${names(missing)} after bls.gov failed (${blsError})` });
      for (const [title, table] of Object.entries(FALLBACK)) {
        const kind = title === 'CPI' ? 'cpi' : 'employment';
        if (!missing.includes(kind)) continue;
        for (const d of table.dates) add({ time: ny(d), kind, title: `${title} (dated fallback)`, source: `${table.source} (dated fallback, as of ${AS_OF})`, asOf: AS_OF, estimated: false, importance: 'high' });
      }
      if (from < day('2026-12-01') || to >= day('2028-01-01')) warnings.push('BLS fallback does not cover the entire requested period.');
    } else coverage.push({ source: BLS, status: 'unavailable', detail: blsError });
  }
  if (beaFailures.length) {
    const missing = (['pce', 'gdp'] as const).filter((k) => !fredGot.has(k));
    if (missing.length) {
      warnings.push('dated BEA fallback covers only December 2026.');
      coverage.push({ source: BEA, status: 'fallback', detail: `Snapshot as of ${AS_OF}, December 2026 only, after BEA failed (${beaFailures.map((x) => x.message).join('; ')})` });
      for (const [kind, title] of [['gdp', 'GDP (Third Estimate), 3rd Quarter 2026'], ['pce', 'Personal Income and Outlays, November 2026']] as const) {
        if (!missing.includes(kind)) continue;
        add({ time: ny('2026-12-23'), kind, title: `${title} (dated fallback)`, source: `${BEA} (dated fallback, as of ${AS_OF})`, asOf: AS_OF, estimated: false, importance: 'high' });
      }
    } else for (const fail of beaFailures) coverage.push({ source: fail.url, status: 'unavailable', detail: fail.message });
  }
  const now = nowArg ?? Date.now() / 1000;
  const distinct = [...new Map(events.map((event) => [`${event.time}|${event.kind}|${event.symbol ?? ''}|${event.title}`, event])).values()];
  const stamped = distinct.map((event) => ({ ...event, ...eventTimeFields(event, now) }));
  return { from, to, events: stamped.sort((a, b) => a.time - b.time || a.title.localeCompare(b.title)), coverage, sources: [...new Set(coverage.map((x) => x.source).concat(events.map((x) => x.source)))], warnings };
}
