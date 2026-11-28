import { calendarDateTime, parseBlsCalendar } from './calendar-ics.ts';
import { estimatedNextDividend, yahooAuth } from './derivatives.ts';
import { UA } from './http.ts';
import { resolveInstrument } from '@trader/shared';

const BLS = 'https://www.bls.gov/schedule/news_release/bls.ics';
const BEA = 'https://www.bea.gov/news/schedule/full';
const FED = 'https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm';
const DERIBIT = 'https://support.deribit.com/hc/en-us/articles/25944688876957-Contract-Introduction-Policy';
const AS_OF = '2026-11-29';
const CPI = 'https://www.bls.gov/schedule/news_release/cpi.htm';
const EMP = 'https://www.bls.gov/schedule/news_release/empsit.htm';
const FOMC = ['2026-01-28','2026-03-18','2026-04-29','2026-06-17','2026-07-29','2026-09-16','2026-10-28','2026-12-09','2027-01-27','2027-03-17','2027-04-28','2027-06-09','2027-07-28','2027-09-15','2027-10-27','2027-11-17','2028-01-26'];
const FALLBACK: Record<string, { source: string; dates: string[] }> = {
  CPI: { source: CPI, dates: ['2026-12-10','2027-01-13','2027-02-11','2027-03-10','2027-04-13','2027-05-12','2027-06-10','2027-07-14','2027-08-11','2027-09-14','2027-10-14','2027-11-10','2027-12-10'] },
  'Employment Situation': { source: EMP, dates: ['2026-12-04','2027-01-08','2027-02-05','2027-03-05','2027-04-02','2027-05-07','2027-06-04','2027-07-02','2027-08-06','2027-09-03','2027-10-08','2027-11-05','2027-12-03'] },
};
export interface CalendarEvent { time: number; kind: string; title: string; symbol?: string; source: string; estimated: boolean; importance: 'high' | 'medium' | 'low'; asOf?: string }
export interface EventCalendar { from: number; to: number; events: CalendarEvent[]; sources: string[]; coverage: { source: string; status: 'answered' | 'fallback' | 'unavailable'; detail?: string }[]; warnings: string[] }
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
const ny = (date: string, hhmm = '0830') => calendarDateTime(date.replace(/-/g, '') + 'T' + hhmm + '00', 'America/New_York')!;
const day = (date: string) => Date.parse(date + 'T00:00:00Z') / 1000;
const strip = (s: string) => s.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&#039;|&#39;/g, "'").replace(/&nbsp;/g, ' ').trim();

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

/** Free scheduled event coverage. Times are Unix seconds; from and to are inclusive. */
export async function eventCalendar({ from, to, symbols }: { from: number; to: number; symbols: string[] }, f: Fetch = fetch): Promise<EventCalendar> {
  if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) throw new Error('Invalid event calendar date range');
  const events: CalendarEvent[] = [], warnings: string[] = [];
  const coverage: EventCalendar['coverage'] = [];
  const add = (e: CalendarEvent) => { if ((e.time >= from || (e.kind === 'fomc' && e.time + 86400 > from)) && e.time <= to) events.push(e); };
  const get = async (url: string) => { const r = await f(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r; };
  for (const d of FOMC) add({ time: day(d), kind: 'fomc', title: d === '2027-10-27' ? 'FOMC strategy meeting (date only; no policy decision scheduled)' : 'FOMC meeting concludes (date only)', source: (d >= '2027' ? 'https://www.federalreserve.gov/newsevents/pressreleases/monetary20261112a.htm' : FED) + ` (dated constant, as of ${AS_OF}; 2027 tentative)`, asOf: AS_OF, estimated: false, importance: 'high' });
  coverage.push({ source: FED, status: 'fallback', detail: `Dated constant as of ${AS_OF}, covers 2026 through January 2028; 2027 dates tentative.` });
  if (from < day('2026-01-01') || to >= day('2028-02-01')) warnings.push('FOMC constant does not cover the entire requested period.');
  const tasks: Promise<void>[] = [];
  tasks.push((async () => {
    try {
      const releases = parseBlsCalendar(await (await get(BLS)).text());
      if (!releases.length) throw new Error('no CPI or Employment Situation entries in calendar');
      if (!releases.some((x) => /consumer price/i.test(x.title))) warnings.push('BLS calendar answered but contained no CPI releases.');
      if (!releases.some((x) => /employment situation/i.test(x.title))) warnings.push('BLS calendar answered but contained no Employment Situation releases.');
      for (const x of releases) add({ ...x, kind: /consumer price/i.test(x.title) ? 'cpi' : 'employment', source: BLS, estimated: false, importance: 'high' });
      coverage.push({ source: BLS, status: 'answered' });
    } catch (e) {
      warnings.push(`BLS calendar unavailable: ${(e as Error).message}; using dated BLS fallback as of ${AS_OF}, limited to December 2026–December 2027.`);
      coverage.push({ source: BLS, status: 'fallback', detail: `BLS published schedule snapshot as of ${AS_OF}` });
      for (const [title, table] of Object.entries(FALLBACK)) for (const d of table.dates) add({ time: ny(d), kind: title === 'CPI' ? 'cpi' : 'employment', title: `${title} (dated fallback)`, source: `${table.source} (dated fallback, as of ${AS_OF})`, asOf: AS_OF, estimated: false, importance: 'high' });
      if (from < day('2026-12-01') || to >= day('2028-01-01')) warnings.push('BLS fallback does not cover the entire requested period.');
    }
  })());
  const currentYear = new Date().getUTCFullYear();
  for (const [url, year] of [[BEA, currentYear], ['https://www.bea.gov/news/schedule/next-year', currentYear + 1]] as const) {
    if (to < day(`${year}-01-01`) || from >= day(`${year + 1}-01-01`)) continue;
    tasks.push((async () => {
      try { const rows = parseBeaSchedule(await (await get(url)).text(), url); if (rows.some((x) => new Date(x.time * 1000).getUTCFullYear() !== year)) throw new Error('BEA returned a schedule for the wrong year'); for (const x of rows) add(x); coverage.push({ source: url, status: 'answered' }); }
      catch (e) {
        warnings.push(`BEA schedule unavailable: ${(e as Error).message}; dated fallback covers only December 2026.`);
        coverage.push({ source: url, status: 'fallback', detail: `Snapshot as of ${AS_OF}, December 2026 only` });
        for (const [kind, title] of [['gdp','GDP (Third Estimate), 3rd Quarter 2026'], ['pce','Personal Income and Outlays, November 2026']]) add({ time: ny('2026-12-23'), kind, title: `${title} (dated fallback)`, source: `${BEA} (dated fallback, as of ${AS_OF})`, asOf: AS_OF, estimated: false, importance: 'high' });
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
  for (const symbol of crypto) {
    for (let d = new Date(Date.UTC(new Date(from * 1000).getUTCFullYear(), new Date(from * 1000).getUTCMonth(), 1)); d.getTime() / 1000 <= to; d.setUTCMonth(d.getUTCMonth() + 1)) {
      const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0, 8)); last.setUTCDate(last.getUTCDate() - ((last.getUTCDay() + 2) % 7));
      add({ time: last.getTime() / 1000, kind: 'crypto-expiry', title: `Deribit ${last.getUTCMonth() % 3 === 2 ? 'monthly and quarterly' : 'monthly'} option/futures expiry (schedule estimate)`, symbol, source: DERIBIT, estimated: true, importance: 'medium' });
    }
  }
  if (crypto.length) coverage.push({ source: DERIBIT, status: 'fallback', detail: 'Calculated last-Friday convention, not a live instrument listing.' });
  await Promise.all(tasks);
  const distinct = [...new Map(events.map((event) => [`${event.time}|${event.kind}|${event.symbol ?? ''}|${event.title}`, event])).values()];
  return { from, to, events: distinct.sort((a,b) => a.time - b.time || a.title.localeCompare(b.title)), coverage, sources: [...new Set(coverage.map((x) => x.source).concat(events.map((x) => x.source)))], warnings };
}
