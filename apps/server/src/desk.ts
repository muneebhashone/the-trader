import fs from 'node:fs';
import path from 'node:path';
import type { MarketHub } from '@trader/data';
import { type CallScore, type DeskCall, type DeskView, deadlineEnd, scoreCall, scorecard } from '@trader/shared';
import { DESK_DIR } from './paths.ts';

export const CALLS_FILE = path.join(DESK_DIR, 'calls.json');
export const VIEWS_FILE = path.join(DESK_DIR, 'views.json');

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

export const loadCalls = () => readJson<DeskCall[]>(CALLS_FILE, []);
export const loadViews = () => readJson<DeskView[]>(VIEWS_FILE, []);

export type ScoredCall = DeskCall & { score: CallScore };

/** Score every call against real candles. Resolved calls keep their stored result (scores never change after the fact). */
export async function scoreAll(hub: MarketHub, calls = loadCalls()): Promise<ScoredCall[]> {
  const now = Math.floor(Date.now() / 1000);
  const out: ScoredCall[] = [];
  for (const call of calls) {
    if (call.status && call.status !== 'open') {
      out.push({ ...call, score: { status: call.status, resolvedAt: call.resolvedAt, resolution: call.resolution ?? '' } });
      continue;
    }
    const from = Math.floor(Date.parse(call.made) / 1000);
    const to = Math.min(now, deadlineEnd(call.deadline));
    const span = Math.max(1, Math.ceil((to - from) / 3600) + 2);
    try {
      const [hourly, daily] = await Promise.all([
        call.kind === 'touch' ? hub.getCandles(call.symbol, '1h', { from, limit: span }).then((r) => r.candles) : Promise.resolve([]),
        call.kind !== 'touch' ? hub.getCandles(call.symbol, '1d', { from: from - 86400, limit: Math.ceil(span / 24) + 3 }).then((r) => r.candles) : Promise.resolve([]),
      ]);
      out.push({ ...call, score: scoreCall(call, { hourly, daily }, now) });
    } catch (e) {
      out.push({ ...call, score: { status: 'open', resolution: `no data: ${(e as Error).message}` } });
    }
  }
  return out;
}

/** Persist newly resolved results into calls.json. Returns the ids that changed. */
export function saveResolutions(scored: ScoredCall[]): number[] {
  const calls = loadCalls();
  const changed: number[] = [];
  for (const c of calls) {
    const s = scored.find((x) => x.id === c.id)?.score;
    if (!s || s.status === 'open' || (c.status && c.status !== 'open')) continue;
    c.status = s.status;
    c.resolvedAt = s.resolvedAt;
    c.resolution = s.resolution;
    changed.push(c.id);
  }
  if (changed.length) fs.writeFileSync(CALLS_FILE, JSON.stringify(calls, null, 2) + '\n');
  return changed;
}

export async function deskSnapshot(hub: MarketHub) {
  const calls = await scoreAll(hub);
  const effective = calls.map((c) => ({ ...c, status: c.score.status }));
  return { views: loadViews(), calls, scorecard: scorecard(effective) };
}
