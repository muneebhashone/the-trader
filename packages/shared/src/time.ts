import type { SessionKind } from './types.ts';

export const DEFAULT_TZ = 'Asia/Karachi';

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
    });
    fmtCache.set(tz, f);
  }
  return f;
}

const WD: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/**
 * PSX exchange holidays (weekdays only). Source: PSX holiday calendar notice of 20 Jan 2026
 * (psx.com.pk/psx/exchange/general/calendar-holidays), with Eid Milad-un-Nabi moved to 26 Aug by the
 * PSX notice of 20 Aug 2026. Islamic dates are moon-dependent and PSX can add ad-hoc closures.
 *
 * 2027: PSX publishes its calendar in January. Until then the fixed national days are certain and the
 * Islamic ones are astronomical estimates for Karachi (see PSX_HOLIDAYS_ESTIMATED); replace them with
 * the PSX notice when it is out.
 */
export const PSX_HOLIDAYS = new Set<string>([
  '2026-02-05', // Kashmir Day
  '2026-03-20', // Juma-tul-Wida
  '2026-03-23', // Eid-ul-Fitr / Pakistan Day
  '2026-05-01', // Labour Day
  '2026-05-26', // Eid-ul-Azha
  '2026-05-27', // Eid-ul-Azha
  '2026-05-28', // Eid-ul-Azha / Youm-e-Takbeer
  '2026-06-25', // Ashura
  '2026-06-26', // Ashura
  '2026-08-14', // Independence Day
  '2026-08-26', // Eid Milad-un-Nabi
  '2026-11-09', // Iqbal Day
  '2026-12-25', // Quaid Day
  '2027-02-05', // Kashmir Day (Fri)
  '2027-03-05', // Juma-tul-Wida (estimate)
  '2027-03-10', // Eid-ul-Fitr (estimate)
  '2027-03-11', // Eid-ul-Fitr (estimate)
  '2027-03-12', // Eid-ul-Fitr (estimate)
  '2027-03-23', // Pakistan Day (Tue)
  '2027-05-17', // Eid-ul-Azha (estimate)
  '2027-05-18', // Eid-ul-Azha (estimate)
  '2027-05-19', // Eid-ul-Azha (estimate)
  '2027-05-28', // Youm-e-Takbeer (Fri)
  '2027-06-15', // Ashura (estimate)
  '2027-06-16', // Ashura (estimate)
  '2027-11-09', // Iqbal Day (Tue)
]);

/** 2027 dates above that are moon-sighting estimates, not a PSX notice. */
export const PSX_HOLIDAYS_ESTIMATED = new Set<string>(['2027-03-05', '2027-03-10', '2027-03-11', '2027-03-12', '2027-05-17', '2027-05-18', '2027-05-19', '2027-06-15', '2027-06-16']);

/**
 * Ramadan, when PSX trades shorter hours (notice PSX/N-209, 18 Feb 2026): Mon–Thu 09:17–13:30,
 * Fri 09:17–12:30, pre-open 09:00–09:17. 1447 is confirmed (first fast 19 Feb, last 20 Mar 2026);
 * 1448 is an astronomical estimate.
 */
export const PSX_RAMADAN: { from: string; to: string; estimated?: boolean }[] = [
  { from: '2026-02-19', to: '2026-03-20' },
  { from: '2027-02-08', to: '2027-03-09', estimated: true },
];

export function isPsxRamadan(date: string): boolean {
  return PSX_RAMADAN.some((r) => date >= r.from && date <= r.to);
}

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number; // 0 = Sunday
}

export function zonedParts(tSec: number, tz: string): ZonedParts {
  const parts = fmt(tz).formatToParts(new Date(Math.floor(tSec) * 1000));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '0';
  return {
    year: Number(get('year')),
    month: Number(get('month')),
    day: Number(get('day')),
    hour: Number(get('hour')) % 24,
    minute: Number(get('minute')),
    second: Number(get('second')),
    weekday: WD[get('weekday')] ?? 0,
  };
}

/** Offset of tz from UTC in seconds at instant t (e.g. Karachi = +18000). */
export function tzOffset(tSec: number, tz: string): number {
  const p = zonedParts(tSec, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000;
  return asUtc - Math.floor(tSec);
}

/** Convert a wall-clock time in tz to a UTC unix timestamp. */
export function zonedToUtc(year: number, month: number, day: number, hour: number, minute: number, tz: string): number {
  const naive = Date.UTC(year, month - 1, day, hour, minute) / 1000;
  let guess = naive - tzOffset(naive, tz);
  guess = naive - tzOffset(guess, tz);
  return guess;
}

const NY = 'America/New_York';
const CHI = 'America/Chicago';
const KHI = 'Asia/Karachi';

// NYSE full-day holidays (2024–2027)
const US_HOLIDAYS = new Set([
  '2024-01-01', '2024-01-15', '2024-02-19', '2024-03-29', '2024-05-27', '2024-06-19', '2024-07-04', '2024-09-02', '2024-11-28', '2024-12-25',
  '2025-01-01', '2025-01-09', '2025-01-20', '2025-02-17', '2025-04-18', '2025-05-26', '2025-06-19', '2025-07-04', '2025-09-01', '2025-11-27', '2025-12-25',
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
]);

function ymd(p: ZonedParts) {
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

export type MarketPhase = 'open' | 'pre' | 'post' | 'closed';

export function marketPhase(session: SessionKind, tSec: number): MarketPhase {
  if (session === 'crypto') return 'open';
  const p = zonedParts(tSec, NY);
  const mins = p.hour * 60 + p.minute;
  if (session === 'forex') {
    // closed Fri 17:00 NY -> Sun 17:00 NY
    if (p.weekday === 6) return 'closed';
    if (p.weekday === 5 && mins >= 17 * 60) return 'closed';
    if (p.weekday === 0 && mins < 17 * 60) return 'closed';
    return 'open';
  }
  if (session === 'cme') {
    // CME Globex energy & metals: Sun 18:00 -> Fri 17:00 NY, daily maintenance break 17:00-18:00
    if (US_HOLIDAYS.has(ymd(p))) return 'closed';
    if (p.weekday === 6) return 'closed';
    if (p.weekday === 5 && mins >= 17 * 60) return 'closed';
    if (p.weekday === 0 && mins < 18 * 60) return 'closed';
    if (mins >= 17 * 60 && mins < 18 * 60) return 'closed';
    return 'open';
  }
  if (session === 'cbot_grains') {
    // CBOT grains (Chicago): Sun-Thu 19:00 -> 07:45 next day, and Mon-Fri 08:30-13:20
    const c = zonedParts(tSec, CHI);
    const m = c.hour * 60 + c.minute;
    if (US_HOLIDAYS.has(ymd(c))) return 'closed';
    const weekday = c.weekday >= 1 && c.weekday <= 5;
    if (weekday && (m < 7 * 60 + 45 || (m >= 8 * 60 + 30 && m < 13 * 60 + 20))) return 'open';
    if (c.weekday >= 0 && c.weekday <= 4 && m >= 19 * 60) return 'open';
    return 'closed';
  }
  if (session === 'ice_softs') {
    // ICE US softs (coffee/cocoa/sugar): roughly 04:15-13:30 New York, Mon-Fri
    if (p.weekday === 0 || p.weekday === 6 || US_HOLIDAYS.has(ymd(p))) return 'closed';
    return mins >= 4 * 60 + 15 && mins < 13 * 60 + 30 ? 'open' : 'closed';
  }
  if (session === 'psx') {
    // PSX regular market, continuous trading (psx.com.pk trading hours, checked Nov 2026):
    //   Mon–Thu 09:32–15:30; Friday 09:17–12:00 and 14:32–16:30 (Juma break), Asia/Karachi.
    // The pre-open auctions (09:15–09:30, Fri 09:00–09:15 / 14:15–14:30) read as 'pre'.
    // Ramadan: 09:17–13:30 (Fri 12:30), pre-open from 09:00.
    const k = zonedParts(tSec, KHI);
    if (k.weekday === 0 || k.weekday === 6 || PSX_HOLIDAYS.has(ymd(k))) return 'closed';
    const km = k.hour * 60 + k.minute;
    const at = (h: number, m: number) => h * 60 + m;
    if (isPsxRamadan(ymd(k))) {
      if (km >= at(9, 17) && km < (k.weekday === 5 ? at(12, 30) : at(13, 30))) return 'open';
      if (km >= at(9, 0) && km < at(9, 17)) return 'pre';
      return 'closed';
    }
    if (k.weekday === 5) {
      if ((km >= at(9, 17) && km < at(12, 0)) || (km >= at(14, 32) && km < at(16, 30))) return 'open';
      if ((km >= at(9, 0) && km < at(9, 17)) || (km >= at(14, 15) && km < at(14, 32))) return 'pre';
      return 'closed';
    }
    if (km >= at(9, 32) && km < at(15, 30)) return 'open';
    if (km >= at(9, 15) && km < at(9, 32)) return 'pre';
    return 'closed';
  }
  // us equity
  if (p.weekday === 0 || p.weekday === 6 || US_HOLIDAYS.has(ymd(p))) return 'closed';
  if (mins >= 9 * 60 + 30 && mins < 16 * 60) return 'open';
  if (mins >= 4 * 60 && mins < 9 * 60 + 30) return 'pre';
  if (mins >= 16 * 60 && mins < 20 * 60) return 'post';
  return 'closed';
}

export function isMarketOpen(session: SessionKind, tSec: number): boolean {
  return marketPhase(session, tSec) === 'open';
}

const closeCache = new Map<string, number | null>();
const CLOSE_CACHE_MAX = 256;

/**
 * Unix seconds of the last regular-session close at or before `tSec`.
 * Null when the session is open, or for crypto (no close).
 * The close is the first minute that is not open after a minute that is.
 */
export function lastSessionClose(session: SessionKind, tSec: number): number | null {
  if (session === 'crypto' || isMarketOpen(session, tSec)) return null;
  const minute = Math.floor(tSec / 60) * 60;
  const key = `${session}:${minute}`;
  const cached = closeCache.get(key);
  if (cached !== undefined) return cached;
  const cap = minute - 12 * 86400;
  let t = minute;
  while (t - 15 * 60 > cap && !isMarketOpen(session, t - 15 * 60)) t -= 15 * 60;
  while (t > cap && !isMarketOpen(session, t - 60)) t -= 60;
  const close = t > cap && isMarketOpen(session, t - 60) ? t : null;
  if (closeCache.size >= CLOSE_CACHE_MAX) {
    const oldest = closeCache.keys().next().value;
    if (oldest !== undefined) closeCache.delete(oldest);
  }
  closeCache.set(key, close);
  return close;
}

function nextDaily(tSec: number, hour: number, minute: number, tz: string, allowedWeekdays?: number[]): number {
  const p = zonedParts(tSec, tz);
  for (let i = 0; i < 10; i++) {
    const d = new Date(Date.UTC(p.year, p.month - 1, p.day + i));
    const cand = zonedToUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), hour, minute, tz);
    if (cand <= tSec) continue;
    if (allowedWeekdays && !allowedWeekdays.includes(zonedParts(cand, tz).weekday)) continue;
    return cand;
  }
  return tSec + 86400;
}

/** Forex rollover: 17:00 New York, Mon–Fri. Wednesday counts triple. */
export function nextForexRollover(tSec: number): number {
  return nextDaily(tSec, 17, 0, NY, [1, 2, 3, 4, 5]);
}
/** Commodity CFD financing: charged at 17:00 New York; Friday counts triple (covers the weekend). */
export function commodityRolloverDays(rolloverTime: number): number {
  return zonedParts(rolloverTime, NY).weekday === 5 ? 3 : 1;
}
export function rolloverDays(rolloverTime: number): number {
  return zonedParts(rolloverTime, NY).weekday === 3 ? 3 : 1;
}

/** Stock margin interest / borrow accrues at 16:00 NY on trading days. */
export function nextStockRollover(tSec: number): number {
  return nextDaily(tSec, 16, 0, NY, [1, 2, 3, 4, 5]);
}

/** Crypto perp funding every 8h: 00:00, 08:00, 16:00 UTC */
export function nextFunding(tSec: number): number {
  return Math.floor(tSec / 28800) * 28800 + 28800;
}

/** When a DAY order expires. */
export function dayOrderExpiry(session: SessionKind, tSec: number): number {
  if (session === 'crypto') return Math.floor(tSec / 86400) * 86400 + 86400;
  if (session === 'forex' || session === 'cme') return nextForexRollover(tSec);
  if (session === 'cbot_grains') return nextDaily(tSec, 13, 20, CHI, [1, 2, 3, 4, 5]);
  if (session === 'ice_softs') return nextDaily(tSec, 13, 30, NY, [1, 2, 3, 4, 5]);
  if (session === 'psx') {
    // the session close: 15:30 Mon–Thu, 16:30 Friday (Ramadan 13:30 / 12:30); skips weekends and holidays
    let t = tSec;
    for (let i = 0; i < 15; i++) {
      const k = zonedParts(t, KHI);
      const ram = isPsxRamadan(ymd(k));
      const close = ram
        ? zonedToUtc(k.year, k.month, k.day, k.weekday === 5 ? 12 : 13, 30, KHI)
        : zonedToUtc(k.year, k.month, k.day, k.weekday === 5 ? 16 : 15, 30, KHI);
      if (close > tSec && k.weekday !== 0 && k.weekday !== 6 && !PSX_HOLIDAYS.has(ymd(k))) return close;
      t = zonedToUtc(k.year, k.month, k.day, 12, 0, KHI) + 86400;
    }
    return tSec + 86400;
  }
  const p = zonedParts(tSec, NY);
  const close = zonedToUtc(p.year, p.month, p.day, 16, 0, NY);
  return close > tSec ? close : nextDaily(tSec, 16, 0, NY, [1, 2, 3, 4, 5]);
}

export interface FxSessionFlags {
  sydney: boolean;
  tokyo: boolean;
  london: boolean;
  newyork: boolean;
}

function within(tSec: number, tz: string, startH: number, endH: number) {
  const p = zonedParts(tSec, tz);
  if (p.weekday === 0 || p.weekday === 6) return false;
  const h = p.hour + p.minute / 60;
  return h >= startH && h < endH;
}

export function fxSessions(tSec: number): FxSessionFlags {
  return {
    sydney: within(tSec, 'Australia/Sydney', 7, 16),
    tokyo: within(tSec, 'Asia/Tokyo', 9, 18),
    london: within(tSec, 'Europe/London', 8, 17),
    newyork: within(tSec, NY, 8, 17),
  };
}

export function formatTime(tSec: number, tz = DEFAULT_TZ, withDate = true): string {
  const p = zonedParts(tSec, tz);
  const hm = `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
  if (!withDate) return hm;
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')} ${hm}`;
}

/** The next time (≥ t) the session's regular market is open, to the minute; t itself if open now. */
export function nextOpen(session: SessionKind, tSec: number): number {
  if (isMarketOpen(session, tSec)) return tSec;
  // coarse 15-minute scan up to 10 days ahead, then refine to the minute
  let t = Math.floor(tSec / 60) * 60;
  for (let i = 0; i < 960; i++) {
    const n = t + 900;
    if (isMarketOpen(session, n)) {
      for (let m = t + 60; m <= n; m += 60) if (isMarketOpen(session, m)) return Math.max(tSec, m);
      return n;
    }
    t = n;
  }
  return tSec;
}
