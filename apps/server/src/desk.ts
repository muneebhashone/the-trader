import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { MACRO_SYMBOLS, macroSnapshot, staticMacroInstants, type MarketHub } from '@trader/data';
import { candleFeed, compareFeeds, deadlineEnd, describeScoringFeed, deskContradictions, resolveInstrument, scoreCall, scorecard, venueFailover, venueOf, type BoardPrint, type CallScore, type CandleFeed, type DeskCall, type DeskContradiction, type DeskView, type FeedCompare } from '@trader/shared';
import { DESK_DIR, deskSourceNote } from './paths.ts';

export const CALLS_FILE = path.join(DESK_DIR, 'calls.json');
export const VIEWS_FILE = path.join(DESK_DIR, 'views.json');

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

export const loadCalls = (dir = DESK_DIR) => readJson<DeskCall[]>(path.join(dir, 'calls.json'), []);
export const loadViews = (dir = DESK_DIR) => readJson<DeskView[]>(path.join(dir, 'views.json'), []);

export type ScoredCall = Omit<DeskCall, 'scoringVenue'> & { scoringVenue?: string | null } & { score: CallScore; scoringFeed?: CandleFeed | null };

/** Feed the macro board (or the instrument's TradingView symbol) uses for this name. */
export function boardFeedFor(symbol: string): string | null {
  const inst = resolveInstrument(symbol);
  const macro = MACRO_SYMBOLS.find((m) => m.key.toUpperCase() === inst.symbol || m.tv === inst.sources.tradingview);
  if (macro) return `tradingview ${macro.tv}`;
  if (inst.sources.tradingview) return `tradingview ${inst.sources.tradingview}`;
  return null;
}

/** Score every call against real candles. Resolved calls keep their stored result (scores never change after the fact). */
export async function scoreAll(hub: MarketHub, calls = loadCalls()): Promise<ScoredCall[]> {
  const now = Math.floor(Date.now() / 1000);
  const out: ScoredCall[] = [];
  for (const call of calls) {
    if (call.status && call.status !== 'open') {
      out.push({ ...call, score: { status: call.status, resolvedAt: call.resolvedAt, resolution: call.resolution ?? '' }, scoringFeed: null });
      continue;
    }
    const from = Math.floor(Date.parse(call.made) / 1000);
    const to = Math.min(now, deadlineEnd(call.deadline));
    const span = Math.max(1, Math.ceil((to - from) / 3600) + 2);
    const touch = call.kind === 'touch';
    const prefer = venueOf(call.scoringVenue);
    try {
      const used = await hub.getCandles(call.symbol, touch ? '1h' : '1d', {
        from: touch ? from : from - 86400, to, limit: touch ? span : Math.ceil(span / 24) + 3,
        ...(prefer ? { prefer } : {}),
      });
      if (!used.candles.length) throw new Error('no candles in scoring window');
      const feed = candleFeed(used, call.symbol);
      if (prefer && feed && feed.venue !== prefer && !feed.failover) feed.failover = venueFailover(prefer, feed.venue, feed.source);
      const score = scoreCall(call, touch ? { hourly: used.candles } : { daily: used.candles }, now);
      if (feed?.failover) score.resolution += ` (${feed.failover})`;
      const scoringVenue = call.scoringVenue ?? feed?.venue ?? undefined;
      out.push({ ...call, scoringVenue, score, scoringFeed: feed });
    } catch (e) {
      out.push({ ...call, score: { status: 'open', resolution: `no data: ${(e as Error).message}` }, scoringFeed: null });
    }
  }
  return out;
}

/** Persist venue locks and, when requested, newly resolved outcomes for the same call. */
export function saveResolutions(scored: ScoredCall[], dir = DESK_DIR, locksOnly = false): number[] {
  const file = path.join(dir, 'calls.json');
  const calls = readJson<DeskCall[]>(file, []);
  const changed: number[] = [];
  for (const c of calls) {
    const scoredCall = scored.find(x => x.id === c.id && x.made === c.made && x.symbol === c.symbol);
    if (!scoredCall) continue;
    const { score, scoringVenue, scoringFeed } = scoredCall;
    if (c.status && c.status !== 'open') continue;
    // A concurrent scorer or the author may already have selected a reference.
    if (c.scoringVenue && c.scoringVenue !== scoringVenue && scoringFeed) continue;
    if (!c.scoringVenue && scoringVenue) {
      c.scoringVenue = scoringVenue;
      changed.push(c.id);
    }
    if (locksOnly || score.status === 'open') continue;
    c.status = score.status;
    c.resolvedAt = score.resolvedAt;
    c.resolution = score.resolution;
    if (scoringFeed) {
      c.resolvedVenue = scoringFeed.venue;
      c.resolvedFailover = scoringFeed.failover;
    }
    if (!changed.includes(c.id)) changed.push(c.id);
  }
  if (changed.length) {
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(calls, null, 2) + '\n', { flag: 'wx' });
      fs.renameSync(temporary, file);
    } finally { fs.rmSync(temporary, { force: true }); }
  }
  return changed;
}

/** Macro board first, then any live quote whose symbol is not already a board key. A stuck TradingView socket must not hang the desk brief. */
async function loadBoard(hub: MarketHub): Promise<BoardPrint[]> {
  const out: BoardPrint[] = [];
  if (hub.tv) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const pending = macroSnapshot(hub.tv).catch(() => null);
      const m = await Promise.race([
        pending,
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 3000); }),
      ]);
      if (m) {
        for (const r of m.rows) {
          if (r.last == null || !Number.isFinite(r.last)) continue;
          const asOf = r.ageSec != null ? new Date((m.time - r.ageSec) * 1000).toISOString() : new Date(m.time * 1000).toISOString();
          out.push({ key: r.key, last: r.last, asOf, unit: r.unit, feed: `tradingview ${r.tv}`, venue: r.venue });
        }
      }
    } catch { /* no board */ }
    finally { if (timer) clearTimeout(timer); }
  }
  for (const q of hub.allQuotes()) {
    if (!Number.isFinite(q.last) || out.some((r) => r.key === q.symbol)) continue;
    out.push({ key: q.symbol, last: q.last, asOf: Number.isFinite(q.time) ? new Date(q.time * 1000).toISOString() : null, feed: q.source, venue: q.venue ?? venueOf(q.source) });
  }
  return out;
}

function feedsFor(call: ScoredCall, board: BoardPrint[]): FeedCompare {
  const stored = !!(call.status && call.status !== 'open');
  const symbol = resolveInstrument(call.symbol).symbol;
  const print = board.find(r => r.key.toUpperCase() === symbol);
  const boardFeed = print?.feed ?? boardFeedFor(symbol);
  const feed = call.scoringFeed;
  const display = feed?.source === 'tradingview' ? `tradingview ${feed.venue ?? 'unknown venue'}` : describeScoringFeed(feed?.source, symbol);
  return compareFeeds(display, boardFeed, {
    resolved: stored, failed: !stored && !feed && call.score.resolution.startsWith('no data'),
    scoringVenue: feed?.venue ?? call.resolvedVenue ?? null,
    boardVenue: print?.venue ?? venueOf(boardFeed),
  });
}

export async function deskSnapshot(hub: MarketHub, opts: { dir?: string; source?: string } = {}) {
  const dir = opts.dir ? path.resolve(opts.dir) : DESK_DIR;
  const source = opts.source || (opts.dir ? 'deskDir' : 'server');
  const [scored, board] = await Promise.all([scoreAll(hub, loadCalls(dir)), loadBoard(hub).catch(() => [] as BoardPrint[])]);
  const warnings: string[] = [];
  try { saveResolutions(scored, dir, true); }
  catch (e) { warnings.push(`Could not persist scoring venue locks: ${(e as Error).message}`); }
  const calls = scored.map(call => {
    const feeds = feedsFor(call, board);
    return { ...call, scoringVenue: call.scoringVenue ?? null, boardVenue: feeds.boardVenue, feeds };
  });
  const views = loadViews(dir);
  const effective = calls.map((c) => ({ ...c, scoringVenue: c.scoringVenue ?? undefined, status: c.score.status }));
  let contradictions: DeskContradiction[] = [];
  try { contradictions = deskContradictions({ views, calls: effective, board, events: staticMacroInstants(), zone: 'Asia/Karachi' }); }
  catch { /* a bad sentence must not take down the snapshot */ }
  return { deskDir: dir, deskSource: source, deskNote: deskSourceNote(source), memoryScope: 'Desk memory (views, calls, lessons, reports) belongs to this desk folder, not to an account: every account and reset on this install shares it. Calls are market calls scored on market data; a lesson may come from a trade on another account.', warnings, views, calls, scorecard: scorecard(effective), contradictions };
}
