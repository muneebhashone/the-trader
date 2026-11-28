import { useEffect, useState } from 'react';
import { resolveInstrument, type CallScore, type DeskCall, type DeskView, type Scorecard } from '@trader/shared';
import { get } from '../../lib/api';
import { openSymbol } from '../../lib/actions';

type Desk = { views: DeskView[]; calls: (DeskCall & { score: CallScore })[]; scorecard: Scorecard };

const biasChip = (b: DeskView['bias']) => (b === 'bullish' ? 'chip-up' : b === 'bearish' ? 'chip-down' : 'chip-warn');
const statusChip = (s: string) => (s === 'hit' ? 'chip-up' : s === 'miss' ? 'chip-down' : s === 'void' ? '' : 'chip-coach');
const pct = (x: number) => `${Math.round(x * 100)}%`;

/** The coach's market views and its scored calls (from .claude/skills/trading-coach/desk). */
export function DeskSection() {
  const [desk, setDesk] = useState<Desk | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    const load = (fresh = false) =>
      get<Desk>(`/desk${fresh ? '?fresh=1' : ''}`)
        .then((d) => {
          setDesk(d);
          setErr(null);
        })
        .catch((e) => setErr((e as Error).message));
    load();
    const t = setInterval(() => load(), 300_000);
    return () => clearInterval(t);
  }, []);

  if (err) return <div className="muted px-1">Desk unavailable: {err}</div>;
  if (!desk) return <div className="muted px-1">Loading the desk…</div>;
  if (!desk.views.length && !desk.calls.length) return <div className="muted px-1">No market views yet. Ask your coach “what do you think of gold?”</div>;

  const s = desk.scorecard;
  const open = desk.calls.filter((c) => c.score.status === 'open');
  const done = desk.calls.filter((c) => c.score.status !== 'open').reverse();
  const calls = showAll ? [...open, ...done] : [...open, ...done.slice(0, 3)];

  return (
    <div className="flex flex-col gap-2">
      <div className="rounded border bd px-2 py-1.5">
        <div className="flex items-center gap-2">
          <span className="font-semibold">Coach track record</span>
          <span className="muted ml-auto num">
            {s.resolved ? `${s.hits}/${s.resolved} hit` : 'no calls resolved yet'}
            {s.brier !== null && ` · Brier ${s.brier.toFixed(2)}`}
          </span>
        </div>
        <div className="muted mt-0.5 text-[11px]">
          {s.resolved
            ? `Expected ${s.expectedHits.toFixed(1)} hits from the stated odds. Brier: 0.25 = coin flip, lower is better.`
            : `${s.open} open call${s.open === 1 ? '' : 's'}. Every call is scored automatically against real candles, including misses.`}
        </div>
      </div>

      {desk.views.map((v) => (
        <div key={v.symbol} className="rounded border bd px-2 py-1.5">
          <div className="flex items-center gap-2">
            <span className="font-semibold">{resolveInstrument(v.symbol).display}</span>
            <span className={`chip ${biasChip(v.bias)}`}>{v.bias}</span>
            <span className="muted ml-auto text-[10px]">{v.updated.slice(0, 10)}</span>
            <button className="btn shrink-0" onClick={() => void openSymbol(v.symbol)}>
              Show
            </button>
          </div>
          <div className="mt-1">{v.summary}</div>
          {v.flip && (
            <div className="muted mt-0.5">
              <span className="font-semibold">Wrong if:</span> {v.flip}
            </div>
          )}
          {!!v.levels?.length && (
            <div className="mt-1 flex flex-wrap gap-1">
              {v.levels.map((l) => (
                <span key={`${l.price}-${l.label}`} className="chip num" title={l.label}>
                  {l.price} {l.label}
                </span>
              ))}
            </div>
          )}
        </div>
      ))}

      {calls.length > 0 && (
        <div className="flex flex-col gap-1">
          <div className="muted text-[11px] font-semibold uppercase tracking-wide">Calls</div>
          {calls.map((c) => (
            <div key={c.id} className="rounded border bd px-2 py-1" title={c.reasoning}>
              <div className="flex items-center gap-2">
                <span className="muted num">#{c.id}</span>
                <span className="font-semibold">{resolveInstrument(c.symbol).display}</span>
                <span className="chip num">{pct(c.prob)}</span>
                <span className={`chip ${statusChip(c.score.status)} ml-auto`}>{c.score.status}</span>
              </div>
              <div className="mt-0.5">{c.claim}</div>
              <div className="muted mt-0.5 flex items-center gap-2 text-[11px]">
                <span>due {c.deadline}</span>
                {c.score.last !== undefined && <span className="num">last {+c.score.last.toPrecision(6)}</span>}
                {c.score.status !== 'open' && <span className="truncate">{c.score.resolution}</span>}
              </div>
              {c.score.status === 'open' && c.score.progress !== undefined && (
                <div className="mt-1 h-1 w-full rounded" style={{ background: 'var(--panel2)' }} title={`${pct(c.score.progress)} of the way to target`}>
                  <div className="h-1 rounded" style={{ width: pct(Math.max(0, c.score.progress)), background: 'var(--coach)' }} />
                </div>
              )}
              {c.lesson && <div className="muted mt-0.5 italic">Lesson: {c.lesson}</div>}
            </div>
          ))}
          {done.length > 3 && (
            <button className="btn self-start" onClick={() => setShowAll((x) => !x)}>
              {showAll ? 'Show fewer' : `Show all ${done.length} resolved`}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
