/**
 * Point-in-time index membership (pure part).
 *
 * A backtest of "the S&P 500" that uses today's 500 names buys, in 2008, the companies that *went on to*
 * survive and grow into the index — and never holds the ones that fell out. That survivorship bias is one of
 * the largest free lunches in backtesting. The fix is to trade, on each date, only the names that were in the
 * index on that date.
 *
 * Free source: github.com/fja05680/sp500 (MIT), `sp500_ticker_start_end.csv` — one row per membership interval
 * (a ticker can leave and rejoin), tickers as they were at the time. Built from Andreas Clenow's original list
 * (1996–2019) plus the index changes since, reconciled against Wikipedia.
 *
 * What stays out of reach for free: prices for members that were delisted or renamed (Yahoo keeps only current
 * listings). They are reported as missing — the coverage figure says how much of the index-history the test
 * could actually trade — never silently dropped.
 */
import { type Candle, type Instrument, registerInstrument, stockInstrument } from '@trader/shared';

export interface Membership {
  /** source and as-of, e.g. "fja05680/sp500 sp500_ticker_start_end.csv (fetched 2026-11-28)" */
  source: string;
  /** ticker → membership intervals [start, end) in unix seconds; end = Infinity while still a member */
  intervals: Map<string, [number, number][]>;
}

const day = (s: string) => Date.parse(s.trim() + 'T00:00:00Z') / 1000;

/** Parse `ticker,start_date,end_date` (end empty = still a member). The end date is the first day out. */
export function parseMembershipCsv(csv: string, source: string): Membership {
  const intervals = new Map<string, [number, number][]>();
  for (const line of csv.split(/\r?\n/)) {
    const [t, a, b] = line.split(',');
    if (!t || !a || t === 'ticker') continue;
    const start = day(a);
    const end = b && b.trim() ? day(b) : Infinity;
    if (!Number.isFinite(start)) continue;
    const k = t.trim().toUpperCase();
    (intervals.get(k) ?? intervals.set(k, []).get(k)!).push([start, end]);
  }
  for (const v of intervals.values()) v.sort((x, y) => x[0] - y[0]);
  return { source, intervals };
}

export function isMemberAt(m: Membership, ticker: string, t: number): boolean {
  const iv = m.intervals.get(ticker.toUpperCase());
  if (!iv) return false;
  for (const [a, b] of iv) if (t >= a && t < b) return true;
  return false;
}

/** Members at a single date. */
export function membersAt(m: Membership, t: number): string[] {
  return [...m.intervals.keys()].filter((k) => isMemberAt(m, k, t)).sort();
}

/** Every ticker that was a member at any time in [from, to] — the universe a point-in-time test must load. */
export function membersBetween(m: Membership, from: number, to: number): string[] {
  const out: string[] = [];
  for (const [k, iv] of m.intervals) if (iv.some(([a, b]) => a <= to && b > from)) out.push(k);
  return out.sort();
}

/**
 * Deterministic sample of `n` tickers from *everyone who was ever a member in the window* (not from today's
 * list) — an unbiased, cheaper universe. Seeded so a rerun loads the same names.
 */
export function sampleMembers(tickers: string[], n: number, seed = 1): string[] {
  if (n >= tickers.length) return [...tickers];
  const a = [...tickers];
  let s = seed >>> 0;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a.slice(0, n).sort();
}

/** Instrument for a historical ticker: class shares are BRK.B on TradingView but BRK-B on Yahoo. */
export function pitInstrument(ticker: string): Instrument {
  const inst = stockInstrument(ticker);
  if (ticker.includes('.')) inst.sources = { ...inst.sources, yahoo: ticker.replace(/\./g, '-') };
  registerInstrument(inst);
  return inst;
}

export interface MembershipCoverage {
  /** member-days in the window (sum over tickers of days in the index) */
  memberDays: number;
  /** of those, days on which the ticker also has a price bar within 5 days (i.e. could be traded) */
  coveredDays: number;
  fraction: number;
  /** members with no price data at all in their membership window (delisted / renamed / reused ticker) */
  missing: string[];
  /** members with data for only part of their membership window */
  partial: { ticker: string; fraction: number }[];
}

/**
 * How much of the index's history the price data can actually trade. Daily resolution; a member-day counts as
 * covered when the ticker has a bar on or within 5 days before it (weekends and holidays are not gaps).
 */
export function membershipCoverage(m: Membership, tickers: string[], data: Record<string, Candle[]>, from: number, to: number): MembershipCoverage {
  let memberDays = 0;
  let coveredDays = 0;
  const missing: string[] = [];
  const partial: { ticker: string; fraction: number }[] = [];
  for (const k of tickers) {
    const iv = m.intervals.get(k) ?? [];
    const cs = data[k] ?? [];
    let md = 0;
    let cd = 0;
    let j = 0;
    for (const [a, b] of iv) {
      const s = Math.max(a, from);
      const e = Math.min(b, to);
      for (let t = Math.floor(s / 86400) * 86400; t < e; t += 86400) {
        const dow = new Date(t * 1000).getUTCDay();
        if (dow === 0 || dow === 6) continue;
        md++;
        while (j + 1 < cs.length && cs[j + 1].time <= t + 86399) j++;
        if (cs.length && cs[j].time <= t + 86399 && t - cs[j].time <= 5 * 86400) cd++;
      }
    }
    memberDays += md;
    coveredDays += cd;
    if (md > 0 && cd === 0) missing.push(k);
    else if (md > 0 && cd < md * 0.95) partial.push({ ticker: k, fraction: cd / md });
  }
  return { memberDays, coveredDays, fraction: memberDays ? coveredDays / memberDays : 0, missing, partial: partial.sort((a, b) => a.fraction - b.fraction) };
}
