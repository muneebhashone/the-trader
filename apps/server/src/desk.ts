import fs from 'node:fs';
import path from 'node:path';
import { MACRO_SYMBOLS, macroSnapshot, staticMacroInstants, type MarketHub } from '@trader/data';
import { compareFeeds, deadlineEnd, describeScoringFeed, deskContradictions, resolveInstrument, scoreCall, scorecard, type BoardPrint, type CallScore, type DeskCall, type DeskContradiction, type DeskView, type FeedCompare } from '@trader/shared';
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

export type ScoredCall = DeskCall & { score: CallScore };
/** Scored call plus the provider id of the candles. Null when the call was not re-fetched. */
type ScoredLive = ScoredCall & { scoringSource: string | null };

/** Feed the macro board (or the instrument's TradingView symbol) uses for this name. */
export function boardFeedFor(symbol: string): string | null {
  const inst = resolveInstrument(symbol);
  const macro = MACRO_SYMBOLS.find((m) => m.key.toUpperCase() === inst.symbol || m.tv === inst.sources.tradingview);
  if (macro) return `tradingview ${macro.tv}`;
  if (inst.sources.tradingview) return `tradingview ${inst.sources.tradingview}`;
  return null;
}

/** Score every call against real candles. Resolved calls keep their stored result (scores never change after the fact). */
export async function scoreAll(hub: MarketHub, calls = loadCalls()): Promise<ScoredLive[]> {
  const now = Math.floor(Date.now() / 1000);
  const out: ScoredLive[] = [];
  for (const call of calls) {
    if (call.status && call.status !== 'open') {
      out.push({ ...call, score: { status: call.status, resolvedAt: call.resolvedAt, resolution: call.resolution ?? '' }, scoringSource: null });
      continue;
    }
    const from = Math.floor(Date.parse(call.made) / 1000);
    const to = Math.min(now, deadlineEnd(call.deadline));
    const span = Math.max(1, Math.ceil((to - from) / 3600) + 2);
    try {
      const [hourly, daily] = await Promise.all([
        call.kind === 'touch' ? hub.getCandles(call.symbol, '1h', { from, limit: span }) : Promise.resolve(null),
        call.kind !== 'touch' ? hub.getCandles(call.symbol, '1d', { from: from - 86400, limit: Math.ceil(span / 24) + 3 }) : Promise.resolve(null),
      ]);
      const scoringSource = (call.kind === 'touch' ? hourly?.source : daily?.source) ?? null;
      out.push({ ...call, score: scoreCall(call, { hourly: hourly?.candles ?? [], daily: daily?.candles ?? [] }, now), scoringSource });
    } catch (e) {
      out.push({ ...call, score: { status: 'open', resolution: `no data: ${(e as Error).message}` }, scoringSource: null });
    }
  }
  return out;
}

/** Persist newly resolved results into that desk's calls.json. Returns the ids that changed. */
export function saveResolutions(scored: ScoredCall[], dir = DESK_DIR): number[] {
  const file = path.join(dir, 'calls.json');
  const calls = readJson<DeskCall[]>(file, []);
  const changed: number[] = [];
  for (const c of calls) {
    const s = scored.find((x) => x.id === c.id)?.score;
    if (!s || s.status === 'open' || (c.status && c.status !== 'open')) continue;
    c.status = s.status;
    c.resolvedAt = s.resolvedAt;
    c.resolution = s.resolution;
    changed.push(c.id);
  }
  if (changed.length) fs.writeFileSync(file, JSON.stringify(calls, null, 2) + '\n');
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
          out.push({ key: r.key, last: r.last, asOf, unit: r.unit, feed: `tradingview ${r.tv}` });
        }
      }
    } catch { /* no board */ }
    finally { if (timer) clearTimeout(timer); }
  }
  for (const q of hub.allQuotes()) {
    if (!Number.isFinite(q.last) || out.some((r) => r.key === q.symbol)) continue;
    out.push({ key: q.symbol, last: q.last, asOf: Number.isFinite(q.time) ? new Date(q.time * 1000).toISOString() : null });
  }
  return out;
}

function feedsFor(call: ScoredLive): FeedCompare {
  const stored = !!(call.status && call.status !== 'open');
  const scoring = stored ? null : describeScoringFeed(call.scoringSource, call.symbol);
  const failed = !stored && call.scoringSource == null && call.score.resolution.startsWith('no data');
  return compareFeeds(scoring, boardFeedFor(call.symbol), { resolved: stored, failed });
}

export async function deskSnapshot(hub: MarketHub, opts: { dir?: string; source?: string } = {}) {
  const dir = opts.dir ? path.resolve(opts.dir) : DESK_DIR;
  const source = opts.source || (opts.dir ? 'deskDir' : 'server');
  const [scored, board] = await Promise.all([scoreAll(hub, loadCalls(dir)), loadBoard(hub).catch(() => [] as BoardPrint[])]);
  const calls = scored.map(({ scoringSource: _source, ...call }) => ({ ...call, feeds: feedsFor({ ...call, scoringSource: _source }) }));
  const views = loadViews(dir);
  const effective = calls.map((c) => ({ ...c, status: c.score.status }));
  let contradictions: DeskContradiction[] = [];
  try { contradictions = deskContradictions({ views, calls: effective, board, events: staticMacroInstants(), zone: 'Asia/Karachi' }); }
  catch { /* a bad sentence must not take down the snapshot */ }
  return { deskDir: dir, deskSource: source, deskNote: deskSourceNote(source), views, calls, scorecard: scorecard(effective), contradictions };
}
