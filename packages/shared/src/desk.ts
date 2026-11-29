import type { Candle } from './types.ts';

/**
 * The coach's Desk: market views and probabilistic calls, scored against real candles.
 * Source of truth: .claude/skills/trading-coach/desk/calls.json and views.json.
 */

/**
 * - `touch`: price reaches `target` before `invalidation`, by `deadline` (checked on 1h bars; a bar that hits both counts as a miss).
 * - `hold`: no daily close beyond `level` (`side: 'below'` = stays below) until `deadline`.
 * - `close_at`: the last daily close on or before `deadline` is `side` of `level`.
 */
export type CallKind = 'touch' | 'hold' | 'close_at';
export type CallStatus = 'open' | 'hit' | 'miss' | 'void';

export interface DeskCall {
  id: number;
  /** ISO time the call was made */
  made: string;
  symbol: string;
  /** price when the call was made */
  ref: number;
  kind: CallKind;
  /** one-line claim, e.g. "Bounce to 3700 before 3400" */
  claim: string;
  /** probability the claim comes true, 0..1 */
  prob: number;
  target?: number;
  invalidation?: number;
  level?: number;
  side?: 'above' | 'below';
  /** YYYY-MM-DD, inclusive (UTC day) */
  deadline: string;
  reasoning?: string;
  status?: CallStatus;
  resolvedAt?: string;
  resolution?: string;
  /** Reference venue explicitly chosen when writing the call, or locked by its first scored candle series. */
  scoringVenue?: string;
  /** Actual venue used when the result was stored, including any failover. */
  resolvedVenue?: string | null;
  resolvedFailover?: string;
  /** what the coach learned when it resolved */
  lesson?: string;
}

export interface CallScore {
  status: CallStatus;
  resolvedAt?: string;
  resolution: string;
  /** latest price seen */
  last?: number;
  /** 0..1 how far price has travelled from ref toward target (touch calls) */
  progress?: number;
}

export interface DeskView {
  symbol: string;
  bias: 'bullish' | 'bearish' | 'neutral';
  /** one or two sentences */
  summary: string;
  /** what flips the view */
  flip?: string;
  levels?: { price: number; label: string }[];
  /** call ids backing this view */
  calls?: number[];
  updated: string;
}

const DAY = 86400;
const iso = (t: number) => new Date(t * 1000).toISOString();
export const deadlineEnd = (deadline: string) => Math.floor(Date.parse(`${deadline}T23:59:59Z`) / 1000);
const dayStart = (t: number) => Math.floor(t / DAY) * DAY;

/** Score one call. `hourly` should start at (or before) the call time; `daily` likewise. */
export function scoreCall(call: DeskCall, data: { hourly?: Candle[]; daily?: Candle[] }, nowSec = Math.floor(Date.now() / 1000)): CallScore {
  if (call.status === 'void') return { status: 'void', resolution: call.resolution ?? 'voided' };
  const made = Math.floor(Date.parse(call.made) / 1000);
  const end = deadlineEnd(call.deadline);
  const past = nowSec > end;

  if (call.kind === 'touch') {
    const { target, invalidation } = call;
    if (target === undefined || invalidation === undefined) return { status: 'void', resolution: 'touch call needs target and invalidation' };
    const up = target > invalidation;
    // the bar containing the call time can't be used for the part before the call; start at the next bar
    const after = (data.hourly ?? []).filter((c) => c.time >= made && c.time <= end);
    for (const c of after) {
      const hitT = up ? c.high >= target : c.low <= target;
      const hitI = up ? c.low <= invalidation : c.high >= invalidation;
      if (hitT && hitI) return { status: 'miss', resolvedAt: iso(c.time), resolution: `same 1h bar touched target ${target} and invalidation ${invalidation} (scored as miss)`, last: c.close };
      if (hitT) return { status: 'hit', resolvedAt: iso(c.time), resolution: `target ${target} touched`, last: c.close };
      if (hitI) return { status: 'miss', resolvedAt: iso(c.time), resolution: `invalidation ${invalidation} touched first`, last: c.close };
    }
    const last = after[after.length - 1]?.close;
    const progress = last === undefined ? undefined : Math.max(-1, Math.min(1, (last - call.ref) / (target - call.ref)));
    if (past) return { status: 'miss', resolvedAt: iso(end), resolution: 'expired: target not reached by deadline', last, progress };
    return { status: 'open', resolution: 'open', last, progress };
  }

  const { level, side } = call;
  if (level === undefined || !side) return { status: 'void', resolution: `${call.kind} call needs level and side` };
  const days = (data.daily ?? []).filter((c) => c.time >= dayStart(made) && c.time <= end);
  const last = days[days.length - 1]?.close;
  const beyond = (close: number) => (side === 'below' ? close > level : close < level);

  if (call.kind === 'hold') {
    const broke = days.find((c) => beyond(c.close));
    if (broke) return { status: 'miss', resolvedAt: iso(broke.time), resolution: `daily close ${broke.close.toFixed(2)} ${side === 'below' ? 'above' : 'below'} ${level}`, last };
    if (past) return { status: 'hit', resolvedAt: iso(end), resolution: `held ${side} ${level} on every daily close`, last };
    return { status: 'open', resolution: 'open', last };
  }

  // close_at
  if (!past) return { status: 'open', resolution: 'open', last };
  if (last === undefined) return { status: 'open', resolution: 'waiting for deadline candle', last };
  const ok = side === 'above' ? last > level : last < level;
  return { status: ok ? 'hit' : 'miss', resolvedAt: iso(end), resolution: `closed ${last.toFixed(2)} on deadline (${ok ? '' : 'not '}${side} ${level})`, last };
}

export interface Scorecard {
  made: number;
  open: number;
  resolved: number;
  hits: number;
  hitRate: number | null;
  /** mean (prob - outcome)^2; coin flip = 0.25, lower is better */
  brier: number | null;
  /** expected hits from stated probabilities, to compare with actual */
  expectedHits: number;
  buckets: { label: string; n: number; hits: number; avgProb: number }[];
}

export function scorecard(calls: DeskCall[]): Scorecard {
  const resolved = calls.filter((c) => c.status === 'hit' || c.status === 'miss');
  const hits = resolved.filter((c) => c.status === 'hit').length;
  const brier = resolved.length ? resolved.reduce((s, c) => s + (c.prob - (c.status === 'hit' ? 1 : 0)) ** 2, 0) / resolved.length : null;
  // Keep the stated outcome and probability; buckets cover each decile.
  const edges: [string, number, number][] = Array.from({ length: 10 }, (_, i) => [`${i * 10}-${(i + 1) * 10}%`, i / 10, (i + 1) / 10]);
  return {
    made: calls.filter((c) => c.status !== 'void').length,
    open: calls.filter((c) => !c.status || c.status === 'open').length,
    resolved: resolved.length,
    hits,
    hitRate: resolved.length ? hits / resolved.length : null,
    brier,
    expectedHits: resolved.reduce((s, c) => s + c.prob, 0),
    buckets: edges.map(([label, lo, hi]) => {
      const xs = resolved.filter((c) => c.prob >= lo && (c.prob < hi || (hi === 1 && c.prob === 1)));
      return { label, n: xs.length, hits: xs.filter((c) => c.status === 'hit').length, avgProb: xs.length ? xs.reduce((s, c) => s + c.prob, 0) / xs.length : 0 };
    }),
  };
}
