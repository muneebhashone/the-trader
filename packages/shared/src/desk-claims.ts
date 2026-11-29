import type { DeskCall, DeskView } from './desk.ts';
import { DEFAULT_TZ, zonedParts, zonedToUtc } from './time.ts';

/**
 * Compare open desk views and calls with a macro board.
 * Conservative on purpose: a sentence is a current level claim only when it names a board
 * instrument and says the market is above or below a number. Targets, invalidations, stops,
 * closes, and past prints that carry their own date are not claims. Two date mentions of the
 * same event conflict only when (a) both carry explicit times and zones that resolve to
 * different instants, (b) the dates differ by more than one calendar day, or (c) a date
 * matches the calendar instant's local date in neither UTC, America/New_York, nor the desk
 * zone. Date-only mentions one day apart around a US-evening event are the same decision.
 */

export interface BoardPrint {
  key: string;
  last: number;
  /** ISO time of the print */
  asOf?: string | null;
  unit?: string;
  /** Feed the board priced this row from, e.g. `tradingview OANDA:XAUUSD`. */
  feed?: string;
  venue?: string | null;
}

export interface DeskContradiction {
  claim: string;
  file: string;
  view: string;
  /** the board print, or the other desk date */
  board: string;
  asOf: string | null;
}

/** One scheduled instant from the macro calendar, with no network attached. */
export interface DeskEventInstant {
  id: string;
  /** unix seconds */
  time: number;
  label?: string;
}

export interface DeskClaimInput {
  views: Pick<DeskView, 'symbol' | 'summary' | 'flip'>[];
  calls: Pick<DeskCall, 'id' | 'symbol' | 'claim' | 'reasoning' | 'status'>[];
  board: BoardPrint[];
  /** unix seconds; bare dates take their year from this instant */
  now?: number;
  /** market_events instants. Rule (c) is skipped when this is empty. */
  events?: DeskEventInstant[];
  /** IANA zone for rule (c). Defaults to Asia/Karachi. */
  zone?: string;
}

interface TextSrc {
  file: string;
  view: string;
  text: string;
}

const LEVEL_SKIP = /\b(?:if|unless|until|when|once)\b|\b(?:daily\s+)?closes?\s+(?:back\s+)?(?:above|below|over|under)\b|\bno\s+(?:daily\s+)?close\b|\btarget\b|\binvalidat|\bstops?\b|\breclaim\b|\btowards?\b|\bbounce\b|\bsqueeze\b|\bflush\b|\bsell\s+(?:above|below|over|under)\b|\bbuy\s+(?:above|below)\b|\bby\s+(?:year|eom|eoy|mon|tue|wed|thu|fri|sat|sun|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|\d)/i;

const INST = /\b(US\s*10\s*-?\s*y(?:ear)?(?:\s+yield)?|US10Y|US\s*0?2\s*-?\s*y(?:ear)?(?:\s+yield)?|US02Y|10\s*-?\s*y(?:ear)?(?:\s+yield)?|2\s*-?\s*y(?:ear)?(?:\s+yield)?|US\s+dollar\s+index|dollar\s+index|DXY|VIX|SPX500|S&\s*P\s*500|SPX|NAS100|Nasdaq(?:\s*100)?|NDX|XAUUSD|XAU|USOIL|USD\/?JPY|BTC\.D|bitcoin\s+dominance|BTCUSDT|bitcoin|BTC|gold|WTI|crude)\b/gi;

const CMP = /^\s*((?:was|were|sits|is|trades|trading|remains|stays|still|now|at)\s+)*(?:or\s+)?(above|over|below|under|greater than|less than|higher than|lower than|>=|<=|>|<)\s*(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)(\s*[kK]|\s*%)?/i;

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const MONTH = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
const DATE_RE = new RegExp(`\\b(${MONTH})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?!\\d)(?:\\s*,?\\s*(20\\d{2}))?`, 'gi');
const EVENTS: { id: string; label: string; re: RegExp }[] = [
  { id: 'fomc', label: 'Fed', re: /\b(?:fomc|fed)\b/i },
  { id: 'cpi', label: 'CPI', re: /\bcpi\b/i },
  { id: 'employment', label: 'jobs', re: /\b(?:nfp|nonfarm|payrolls|jobs report|employment situation)\b/i },
  { id: 'pce', label: 'PCE', re: /\bpce\b/i },
  { id: 'gdp', label: 'GDP', re: /\bgdp\b/i },
  { id: 'boj', label: 'BoJ', re: /\b(?:boj|bank of japan)\b/i },
  { id: 'ecb', label: 'ECB', re: /\becb\b/i },
  { id: 'boe', label: 'BoE', re: /\b(?:boe|bank of england)\b/i },
  { id: 'opec', label: 'OPEC', re: /\b(?:opec\+?|onomm|jmmc)\b/i },
];
const ZONES: [RegExp, string][] = [
  [/America\/New_York|New York|\b(?:ET|EST|EDT)\b/i, 'America/New_York'],
  [/America\/Chicago|\bCentral Time\b/i, 'America/Chicago'],
  [/Europe\/London|\bLondon\b/i, 'Europe/London'],
  [/Europe\/Berlin/i, 'Europe/Berlin'],
  [/Asia\/Tokyo|\bTokyo\b|\bJST\b/i, 'Asia/Tokyo'],
  [/Asia\/Karachi|\bPKT\b/i, 'Asia/Karachi'],
  [/\bUTC\b/i, 'UTC'],
];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function sentences(text: string): string[] {
  return text.split(/\n+|(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
}

function keyOf(raw: string): string | null {
  const s = raw.toLowerCase().replace(/[\s_-]+/g, '');
  if (s === 'us10y' || s === 'us10year' || s === 'us10yearyield' || s === '10y' || s === '10year' || s === '10yearyield') return 'US10Y';
  if (s === 'us02y' || s === 'us2y' || s === 'us2year' || s === 'us2yearyield' || s === '2y' || s === '2year' || s === '2yearyield') return 'US02Y';
  if (s === 'dxy' || s === 'dollarindex' || s === 'usdollarindex') return 'DXY';
  if (s === 'vix') return 'VIX';
  if (s === 'spx500' || s === 's&p500' || s === 'spx') return 'SPX500';
  if (s === 'nas100' || s === 'nasdaq' || s === 'nasdaq100' || s === 'ndx') return 'NAS100';
  if (s === 'xauusd' || s === 'xau' || s === 'gold') return 'XAUUSD';
  if (s === 'usoil' || s === 'wti' || s === 'crude') return 'USOIL';
  if (s === 'usdjpy' || s === 'usd/jpy') return 'USDJPY';
  if (s === 'btc.d' || s === 'bitcoindominance') return 'BTC.D';
  if (s === 'btcusdt' || s === 'bitcoin' || s === 'btc') return 'BTCUSDT';
  return null;
}

function monthOf(name: string): number {
  return MONTHS[name.slice(0, 3).toLowerCase()] ?? 0;
}

function fmtLast(n: number): string {
  const abs = Math.abs(n);
  const d = abs >= 1000 ? 2 : abs >= 10 ? 2 : 4;
  return n.toFixed(d).replace(/\.?0+$/, '');
}

function datedPrint(text: string, numberEnd: number): boolean {
  const tail = text.slice(numberEnd, numberEnd + 48);
  const on = new RegExp(`\\bon\\s+(?:(?:${MONTH})\\.?\\s+\\d{1,2}|20\\d{2}-\\d{2}-\\d{2})\\b`, 'i').exec(tail);
  return !!on && !/\d/.test(tail.slice(0, on.index));
}

interface LevelHit {
  key: string;
  side: 'above' | 'below';
  /** true when equality still satisfies the claim (`>=` / `<=`) */
  allowEqual: boolean;
  level: number;
  claim: string;
  file: string;
  view: string;
}

function levelHits(src: TextSrc): LevelHit[] {
  const out: LevelHit[] = [];
  for (const sentence of sentences(src.text)) {
    if (LEVEL_SKIP.test(sentence)) continue;
    for (const m of sentence.matchAll(INST)) {
      const key = keyOf(m[1]);
      if (!key) continue;
      const rest = sentence.slice((m.index ?? 0) + m[0].length);
      const c = CMP.exec(rest);
      if (!c) continue;
      if (/\b(?:was|were)\b/i.test(c[1] ?? '')) continue;
      const level = Number(c[3].replace(/,/g, '')) * (/k/i.test(c[4] ?? '') ? 1000 : 1);
      if (!Number.isFinite(level)) continue;
      const end = (m.index ?? 0) + m[0].length + c[0].length;
      if (datedPrint(sentence, end - (c[4]?.length ?? 0))) continue;
      const word = c[2].toLowerCase();
      const above = word === 'above' || word === 'over' || word === '>' || word === '>=' || word === 'greater than' || word === 'higher than';
      out.push({
        key,
        side: above ? 'above' : 'below',
        allowEqual: word === '>=' || word === '<=',
        level,
        claim: sentence.slice(m.index ?? 0, end).replace(/\s+/g, ' ').trim(),
        file: src.file,
        view: src.view,
      });
    }
  }
  return out;
}

interface Mention {
  id: string;
  claim: string;
  file: string;
  view: string;
  month: number;
  day: number;
  year: number | null;
  instant: number | null;
}

function mentions(src: TextSrc, nowSec: number): Mention[] {
  const out: Mention[] = [];
  const today = new Date(nowSec * 1000);
  const fallbackYear = today.getUTCFullYear();
  for (const sentence of sentences(src.text)) {
    const events = EVENTS.filter((e) => e.re.test(sentence));
    if (events.length !== 1) continue;
    const event = events[0];
    for (const m of sentence.matchAll(DATE_RE)) {
      const day = Number(m[2]);
      const month = monthOf(m[1]);
      if (!month || day < 1 || day > 31) continue;
      const at = m.index ?? 0;
      const after = sentence.slice(at + m[0].length);
      if (/^\s*[-–—]\s*\d{1,2}\b/.test(after)) continue;
      let year = m[3] ? Number(m[3]) : null;
      const clock = /^\s*(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i.exec(after);
      const hasClock = !!clock && (clock[2] !== undefined || !!clock[3]);
      let instant: number | null = null;
      if (hasClock && clock) {
        let hour = Number(clock[1]);
        const minute = Number(clock[2] ?? 0);
        if (clock[3]) {
          const ap = clock[3].toLowerCase();
          if (hour === 12) hour = ap === 'am' ? 0 : 12;
          else if (ap === 'pm') hour += 12;
        }
        const window = after.slice(0, (clock[0]?.length ?? 0) + 60);
        const zones = ZONES.filter(([re]) => re.test(window));
        if (zones.length === 1 && hour <= 23 && minute <= 59) {
          const y = year ?? fallbackYear;
          instant = zonedToUtc(y, month, day, hour, minute, zones[0][1]);
          year = y;
        }
      }
      out.push({
        id: event.id,
        claim: `${event.label} ${MON[month - 1]} ${day}${year ? ` ${year}` : ''}`,
        file: src.file,
        view: src.view,
        month,
        day,
        year,
        instant,
      });
    }
  }
  return out;
}

function dayNumber(year: number, month: number, day: number): number {
  return Math.floor(Date.UTC(year, month - 1, day) / 86400000);
}

/** (a) clocks must be the same instant. (b) date-only mentions agree through one calendar day. */
function agrees(a: Mention, b: Mention, year: number): boolean {
  if (a.instant != null && b.instant != null) return Math.abs(a.instant - b.instant) <= 60;
  const da = dayNumber(a.year ?? year, a.month, a.day);
  const db = dayNumber(b.year ?? year, b.month, b.day);
  return Math.abs(da - db) <= 1;
}

function ymdIn(tSec: number, tz: string): string {
  const p = zonedParts(tSec, tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

function eventLabel(id: string, given?: string): string {
  return given || EVENTS.find((e) => e.id === id)?.label || id;
}

function dateClashes(rows: Mention[], year: number): DeskContradiction[] {
  const byEvent = new Map<string, Mention[]>();
  for (const m of rows) {
    const list = byEvent.get(m.id) ?? [];
    list.push(m);
    byEvent.set(m.id, list);
  }
  const out: DeskContradiction[] = [];
  for (const list of byEvent.values()) {
    const parent = list.map((_, i) => i);
    const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) if (agrees(list[i], list[j], year)) parent[find(j)] = find(i);
    const clusters = new Map<number, Mention[]>();
    list.forEach((m, i) => {
      const k = find(i);
      const g = clusters.get(k) ?? [];
      g.push(m);
      clusters.set(k, g);
    });
    const groups = [...clusters.values()];
    if (groups.length < 2) continue;
    const [head, ...rest] = groups.map((g) => g[0]);
    out.push({
      claim: head.claim,
      file: head.file,
      view: head.view,
      board: rest.map((m) => `${m.claim} (${m.file} ${m.view})`).join('; '),
      asOf: null,
    });
  }
  return out;
}

/**
 * (c) A mention conflicts when events of that id exist and its calendar date equals none of
 * the nearest unmatched instant's local dates in UTC, America/New_York, and the desk zone.
 */
function calendarClashes(rows: Mention[], events: DeskEventInstant[], zone: string, year: number): DeskContradiction[] {
  if (!events.length) return [];
  const out: DeskContradiction[] = [];
  const seen = new Set<string>();
  const zones = ['UTC', 'America/New_York', zone].filter((z, i, all) => all.indexOf(z) === i);
  for (const m of rows) {
    const ofKind = events.filter((e) => e.id === m.id && Number.isFinite(e.time));
    if (!ofKind.length) continue;
    const ymd = `${m.year ?? year}-${String(m.month).padStart(2, '0')}-${String(m.day).padStart(2, '0')}`;
    const anchor = m.instant ?? Date.UTC(m.year ?? year, m.month - 1, m.day, 12) / 1000;
    let nearest = ofKind[0];
    let best = Math.abs(nearest.time - anchor);
    for (const e of ofKind) {
      const d = Math.abs(e.time - anchor);
      if (d < best) {
        best = d;
        nearest = e;
      }
    }
    const locals = zones.map((z) => ymdIn(nearest.time, z));
    if (locals.includes(ymd)) continue;
    // A date that lands on any scheduled instant of this event is that instant, even if a nearer one does not match.
    const anywhere = ofKind.some((e) => zones.some((z) => ymdIn(e.time, z) === ymd));
    if (anywhere) continue;
    const id = `${m.file}|${m.view}|${m.claim}|${ymd}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      claim: m.claim,
      file: m.file,
      view: m.view,
      board: `${eventLabel(m.id, nearest.label)} ${zones.map((z, i) => `${locals[i]} ${z}`).join(', ')}`,
      asOf: new Date(nearest.time * 1000).toISOString(),
    });
  }
  return out;
}

function sourcesOf(views: DeskClaimInput['views'], calls: DeskClaimInput['calls']): TextSrc[] {
  const out: TextSrc[] = [];
  for (const v of views) {
    const text = [v.summary, v.flip].filter(Boolean).join('\n');
    if (text.trim()) out.push({ file: 'views.json', view: v.symbol, text });
  }
  for (const c of calls) {
    if (c.status && c.status !== 'open') continue;
    const text = [c.claim, c.reasoning].filter(Boolean).join('\n');
    if (text.trim()) out.push({ file: 'calls.json', view: `#${c.id} ${c.symbol}`, text });
  }
  return out;
}

/** Level claims the board disagrees with, then event dates that conflict under (a), (b), or (c). */
export function deskContradictions(input: DeskClaimInput): DeskContradiction[] {
  const now = input.now ?? Date.now() / 1000;
  const texts = sourcesOf(input.views, input.calls);
  const board = new Map<string, BoardPrint>();
  for (const row of input.board) if (!board.has(row.key) && row.last != null && Number.isFinite(row.last)) board.set(row.key, row);
  const levels: DeskContradiction[] = [];
  const seen = new Set<string>();
  for (const src of texts) {
    for (const hit of levelHits(src)) {
      const print = board.get(hit.key);
      if (!print) continue;
      const broken = hit.side === 'above'
        ? (hit.allowEqual ? print.last < hit.level : print.last <= hit.level)
        : (hit.allowEqual ? print.last > hit.level : print.last >= hit.level);
      if (!broken) continue;
      const id = `${hit.file}|${hit.view}|${hit.claim}`;
      if (seen.has(id)) continue;
      seen.add(id);
      levels.push({
        claim: hit.claim,
        file: hit.file,
        view: hit.view,
        board: `${hit.key} ${fmtLast(print.last)}${print.unit ?? ''}`,
        asOf: print.asOf ?? null,
      });
    }
  }
  const year = new Date(now * 1000).getUTCFullYear();
  const mentioned = texts.flatMap((src) => mentions(src, now));
  return [
    ...levels,
    ...dateClashes(mentioned, year),
    ...calendarClashes(mentioned, input.events ?? [], input.zone || DEFAULT_TZ, year),
  ];
}
