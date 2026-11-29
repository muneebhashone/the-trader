import { useEffect, useMemo, useRef, useState } from 'react';
import { marked } from 'marked';
import {
  type Check,
  type GlossaryEntry,
  type IndicatorConfig,
  type Lesson,
  type Scenario,
  type Trade,
  INDICATORS,
  TRACKS,
  resolveInstrument,
  uid,
} from '@trader/shared';
import { get, put } from '../../lib/api';
import { openSymbol, refreshLessons, startReplay } from '../../lib/actions';
import { S, activeChartCfg, toast, updateChart, useStore, type LessonProgressRow } from '../../lib/store';
import type { TradeRow } from '../../lib/types';
import {
  type CheckResult,
  buildContext,
  describeCheck,
  evaluateCheck,
  findQuiz,
  getCheckTrades,
  getQuizAnswer,
  hasManual,
  setCheckTrades,
  setManualDone,
  setQuizAnswer,
} from '../../lessons/checker';
import { ensureGlossary } from './Term';

// ------------------------------------------------------------------ shared bits

const mdCache = new Map<string, string>();
function renderMd(md: string): string {
  let html = mdCache.get(md);
  if (html === undefined) {
    html = marked.parse(md, { async: false }) as string;
    if (mdCache.size > 300) mdCache.clear();
    mdCache.set(md, html);
  }
  return html;
}

/** Rendered markdown (trusted local content). */
export function Md({ text, className = '' }: { text: string; className?: string }) {
  const html = useMemo(() => renderMd(text), [text]);
  return <div className={`md ${className}`} dangerouslySetInnerHTML={{ __html: html }} />;
}

function Visual({ visual }: { visual: string }) {
  const trimmed = visual.trim();
  if (trimmed.startsWith('<')) return <div className="md my-2" dangerouslySetInnerHTML={{ __html: trimmed }} />;
  return <Md text={trimmed} className="my-2" />;
}

type ProgressRow = LessonProgressRow & { data?: { quiz?: number } };

const progressOf = (progress: LessonProgressRow[], id: string) => progress.find((p) => p.lessonId === id) as ProgressRow | undefined;

function sortLessons(lessons: Lesson[]): Lesson[] {
  const rank = (t: string) => {
    const i = (TRACKS as readonly string[]).indexOf(t);
    return i < 0 ? TRACKS.length : i;
  };
  return [...lessons].sort((a, b) => rank(a.track) - rank(b.track) || a.track.localeCompare(b.track) || a.order - b.order);
}

/** Every lesson the panel knows about: builtin lessons, server missions, coach-inbox missions. */
function useAllLessons() {
  const lessons = useStore((s) => s.lessons);
  const missions = useStore((s) => s.missions);
  const coachMissions = useStore((s) => s.coach.missions);
  return useMemo(() => {
    const map = new Map<string, Lesson>();
    for (const l of [...lessons, ...missions, ...coachMissions]) if (!map.has(l.id)) map.set(l.id, l);
    return map;
  }, [lessons, missions, coachMissions]);
}

function upsertProgress(row: LessonProgressRow) {
  const list = S().progress;
  S().set({ progress: list.some((p) => p.lessonId === row.lessonId) ? list.map((p) => (p.lessonId === row.lessonId ? row : p)) : [...list, row] });
}

async function putProgress(id: string, body: { status?: 'started' | 'completed'; attempt?: true; data?: unknown }) {
  try {
    const row = await put<LessonProgressRow>(`/progress/${encodeURIComponent(id)}`, body);
    upsertProgress(row);
  } catch {
    /* offline: progress will sync next time */
  }
}

async function fetchAllTrades(): Promise<Trade[]> {
  const ids = Object.keys(S().accounts);
  const lists = await Promise.all(
    (ids.length ? ids : ['']).map((id) =>
      get<TradeRow[]>(`/trades?${id ? `accountId=${encodeURIComponent(id)}&` : ''}limit=200&kind=linear`).catch(() => [] as TradeRow[]),
    ),
  );
  const seen = new Map<string, Trade>();
  for (const l of lists) for (const t of l) seen.set(t.id, t);
  return [...seen.values()];
}

/** Snapshot "where the learner is now" so checks only count what happens next. */
async function recordBaseline(lessonId: string) {
  let trades = getCheckTrades();
  try {
    trades = await fetchAllTrades();
    setCheckTrades(trades);
  } catch {
    /* keep cached */
  }
  const s = S();
  const cfg = activeChartCfg(s);
  s.set({
    baseline: {
      lessonId,
      time: Date.now() / 1000,
      tradeIds: trades.map((t) => t.id),
      replayId: s.replay?.id,
      barsAdvanced: s.replay?.barsAdvanced ?? 0,
      drawingIds: (s.drawings[cfg.symbol] ?? []).map((d) => d.id),
    },
  });
}

async function applySetup(lesson: Lesson) {
  const setup = lesson.setup;
  if (!setup) return;
  const s = S();
  const index = Math.min(s.activeChart, s.layout - 1);
  const cfg = activeChartCfg(s);
  const symbol = setup.symbol ? resolveInstrument(setup.symbol).symbol : cfg.symbol;
  const tf = setup.tf ?? cfg.tf;
  try {
    if (setup.replay_from) await startReplay(symbol, tf, setup.replay_from);
    else if (symbol !== cfg.symbol || tf !== cfg.tf) await openSymbol(symbol, tf);
    const patch: Parameters<typeof updateChart>[1] = {};
    if (setup.chart) patch.chartType = setup.chart;
    if (setup.indicators?.length) {
      const existing = activeChartCfg().indicators;
      const added: IndicatorConfig[] = [];
      for (const ind of setup.indicators) {
        const params = { ...(INDICATORS.find((m) => m.type === ind.type)?.defaults ?? {}), ...(ind.params ?? {}) };
        const dup = existing.some((e) => e.type === ind.type && Object.entries(params).every(([k, v]) => e.params?.[k] === v));
        if (!dup) added.push({ id: uid('i'), type: ind.type, params });
      }
      if (added.length) patch.indicators = [...existing, ...added];
    }
    if (Object.keys(patch).length) updateChart(index, patch);
  } catch (e) {
    toast(`Could not set up the chart: ${(e as Error).message}`, 'error');
    return;
  }
  await recordBaseline(lesson.id);
  const row = progressOf(S().progress, lesson.id);
  if (row?.status !== 'completed') void putProgress(lesson.id, { status: 'started' });
  toast('Chart ready. Your task starts now.', 'info', lesson.title);
}

const Chevron = ({ open }: { open: boolean }) => (
  <svg width="10" height="10" viewBox="0 0 10 10" className="shrink-0 transition-transform" style={{ transform: open ? 'rotate(90deg)' : undefined }}>
    <path d="M3 1.5 7 5 3 8.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
  </svg>
);

function StatusDot({ status }: { status?: 'started' | 'completed' }) {
  if (status === 'completed')
    return (
      <svg width="14" height="14" viewBox="0 0 14 14" className="shrink-0" aria-label="completed">
        <circle cx="7" cy="7" r="6" fill="var(--up)" />
        <path d="M4 7.2 6 9.2 10 5" fill="none" stroke="#fff" strokeWidth="1.6" />
      </svg>
    );
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" className="shrink-0" aria-label={status ?? 'not started'}>
      <circle cx="7" cy="7" r="5.5" fill="none" stroke={status === 'started' ? 'var(--warn)' : 'var(--border2)'} strokeWidth="1.5" />
      {status === 'started' && <circle cx="7" cy="7" r="2.5" fill="var(--warn)" />}
    </svg>
  );
}

// ------------------------------------------------------------------ panel

type Sub = 'lessons' | 'scenarios' | 'glossary';

export function LearnPanel() {
  const activeLesson = useStore((s) => s.activeLesson);
  const lessonsLoaded = useStore((s) => s.lessons.length > 0);
  const [sub, setSub] = useState<Sub>('lessons');
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    if (!lessonsLoaded) refreshLessons().catch((e) => setLoadError((e as Error).message));
  }, [lessonsLoaded]);

  return (
    <div className="flex h-full min-h-0 w-full flex-col" style={{ background: 'var(--panel)' }}>
      {!activeLesson && (
        <div className="flex shrink-0 border-b bd px-1">
          {(['lessons', 'scenarios', 'glossary'] as Sub[]).map((t) => (
            <button key={t} className={`tab capitalize ${sub === t ? 'active' : ''}`} onClick={() => setSub(t)}>
              {t}
            </button>
          ))}
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {activeLesson ? (
          <LessonView id={activeLesson} />
        ) : sub === 'lessons' ? (
          <LessonList error={loadError} onRetry={() => { setLoadError(null); refreshLessons().catch((e) => setLoadError((e as Error).message)); }} />
        ) : sub === 'scenarios' ? (
          <ScenarioList />
        ) : (
          <GlossaryList />
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ lesson list

function LessonList({ error, onRetry }: { error: string | null; onRetry: () => void }) {
  const lessons = useStore((s) => s.lessons);
  const missions = useStore((s) => s.missions);
  const progress = useStore((s) => s.progress);
  const sorted = useMemo(() => sortLessons(lessons), [lessons]);
  const status = (id: string) => progressOf(progress, id)?.status;
  const suggested = sorted.find((l) => status(l.id) !== 'completed');
  const [openTracks, setOpenTracks] = useState<Set<string> | null>(null);

  const tracks = useMemo(() => {
    const m = new Map<string, Lesson[]>();
    for (const l of sorted) m.set(l.track, [...(m.get(l.track) ?? []), l]);
    return [...m.entries()];
  }, [sorted]);

  const open = openTracks ?? new Set(suggested ? [suggested.track] : tracks.slice(0, 1).map(([t]) => t));
  const toggle = (t: string) => {
    const n = new Set(open);
    if (n.has(t)) n.delete(t);
    else n.add(t);
    setOpenTracks(n);
  };
  const openLesson = (id: string) => S().set({ activeLesson: id });

  if (error && !lessons.length)
    return (
      <div className="p-3 text-xs">
        <div className="down mb-2">Could not load lessons: {error}</div>
        <button className="btn" onClick={onRetry}>
          Retry
        </button>
      </div>
    );
  if (!lessons.length) return <div className="muted p-3 text-xs">Loading lessons…</div>;

  const doneCount = lessons.filter((l) => status(l.id) === 'completed').length;
  const activeMissions = missions.filter((m) => status(m.id) !== 'completed');
  const doneMissions = missions.filter((m) => status(m.id) === 'completed');

  return (
    <div className="flex flex-col gap-2 p-2">
      <div className="px-1">
        <div className="mb-1 flex items-baseline justify-between text-xs">
          <span className="font-semibold">Learning path</span>
          <span className="muted num">
            {doneCount}/{lessons.length} done
          </span>
        </div>
        <div className="h-1 overflow-hidden rounded" style={{ background: 'var(--panel2)' }}>
          <div className="h-full" style={{ width: `${(doneCount / lessons.length) * 100}%`, background: 'var(--up)' }} />
        </div>
        <div className="muted mt-1 text-[11px]">Everything is open — take lessons in any order.</div>
      </div>

      {missions.length > 0 && (
        <div className="rounded-md border p-2" style={{ borderColor: 'var(--coach)', background: 'color-mix(in srgb, var(--coach) 7%, transparent)' }}>
          <div className="coach mb-1 flex items-center gap-1 text-xs font-semibold">
            <span>From your coach</span>
            {activeMissions.length > 0 && <span className="chip chip-coach">{activeMissions.length} open</span>}
          </div>
          {[...activeMissions, ...doneMissions].map((m) => (
            <button key={m.id} className="flex w-full items-center gap-2 rounded px-1 py-1 text-left text-xs hover:bg-[var(--hover)]" onClick={() => openLesson(m.id)}>
              <StatusDot status={status(m.id)} />
              <span className="min-w-0 flex-1 truncate">{m.title}</span>
              {m.expires && <span className="muted shrink-0 text-[10px]">until {m.expires.slice(0, 10)}</span>}
            </button>
          ))}
        </div>
      )}

      {tracks.map(([track, list]) => {
        const done = list.filter((l) => status(l.id) === 'completed').length;
        const isOpen = open.has(track);
        return (
          <div key={track} className="rounded-md border bd">
            <button className="flex w-full items-center gap-2 px-2 py-1.5 text-left text-xs font-semibold" onClick={() => toggle(track)}>
              <Chevron open={isOpen} />
              <span className="flex-1">{track}</span>
              <span className={`chip num ${done === list.length ? 'chip-up' : ''}`}>
                {done}/{list.length}
              </span>
            </button>
            {isOpen && (
              <div className="border-t bd py-0.5">
                {list.map((l) => {
                  const next = suggested?.id === l.id;
                  return (
                    <button
                      key={l.id}
                      className="flex w-full items-center gap-2 px-2 py-1 text-left text-xs hover:bg-[var(--hover)]"
                      style={next ? { background: 'var(--accent-soft)', boxShadow: 'inset 2px 0 0 var(--accent)' } : undefined}
                      onClick={() => openLesson(l.id)}
                    >
                      <StatusDot status={status(l.id)} />
                      <span className="min-w-0 flex-1 truncate">{l.title}</span>
                      {next && <span className="chip" style={{ background: 'var(--accent)', color: '#fff' }}>Next</span>}
                      {l.minutes !== undefined && <span className="muted shrink-0 text-[10px]">{l.minutes}m</span>}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ------------------------------------------------------------------ lesson view

function LessonView({ id }: { id: string }) {
  const all = useAllLessons();
  const lessons = useStore((s) => s.lessons);
  const progress = useStore((s) => s.progress);
  const tradesVersion = useStore((s) => s.tradesVersion);
  const replayActive = useStore((s) => !!s.replay);
  const lesson = all.get(id);
  const row = progressOf(progress, id);
  const isMission = lesson?.source === 'coach' || (!!lesson && !lessons.some((l) => l.id === lesson.id));

  const [result, setResult] = useState<CheckResult>({ done: false });
  const [subResults, setSubResults] = useState<CheckResult[]>([]);
  const [showHint, setShowHint] = useState(false);
  const [showDeeper, setShowDeeper] = useState(false);
  const [busy, setBusy] = useState(false);
  const [, force] = useState(0);
  const completedRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  const back = () => S().set({ activeLesson: null });

  // open: restore quiz answer, take a baseline if this lesson has none yet
  useEffect(() => {
    if (!lesson) return;
    completedRef.current = row?.status === 'completed';
    setShowHint(false);
    setShowDeeper(false);
    if (row?.data?.quiz !== undefined && row.status === 'completed') setQuizAnswer(id, row.data.quiz);
    if (S().baseline?.lessonId !== id) void recordBaseline(id);
    scrollRef.current?.scrollIntoView({ block: 'start' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, !!lesson]);

  // trades: every 4s and on tradesVersion bumps
  useEffect(() => {
    let alive = true;
    const load = () =>
      fetchAllTrades()
        .then((t) => alive && setCheckTrades(t))
        .catch(() => {});
    load();
    const h = setInterval(load, 4000);
    return () => {
      alive = false;
      clearInterval(h);
    };
  }, [id, tradesVersion]);

  // live check
  useEffect(() => {
    if (!lesson) return;
    const tick = () => {
      const ctx = buildContext({ lessonId: id });
      const r = evaluateCheck(lesson.check, ctx);
      setResult((prev) => (prev.done === r.done && prev.progress === r.progress ? prev : r));
      if (lesson.check.type === 'all_of') {
        const subs = lesson.check.checks.map((c) => evaluateCheck(c, ctx));
        setSubResults((prev) => (JSON.stringify(prev) === JSON.stringify(subs) ? prev : subs));
      }
      if (r.done && !completedRef.current) {
        completedRef.current = true;
        const quiz = findQuiz(lesson.check);
        void putProgress(id, { status: 'completed', data: quiz ? { quiz: getQuizAnswer(id) } : undefined });
        toast(`${lesson.title} — done`, 'success', isMission ? 'Mission complete' : 'Lesson complete');
      }
    };
    tick();
    const h = setInterval(tick, 1000);
    return () => clearInterval(h);
  }, [id, lesson, isMission]);

  if (!lesson)
    return (
      <div className="p-3 text-xs">
        <button className="btn mb-2" onClick={back}>
          ← Lessons
        </button>
        <div className="muted">{all.size ? 'This lesson or mission no longer exists.' : 'Loading…'}</div>
      </div>
    );

  const completed = row?.status === 'completed' || result.done;
  const quiz = findQuiz(lesson.check);
  const manual = hasManual(lesson.check);
  const sorted = sortLessons(lessons);
  const nextLesson = isMission
    ? undefined
    : sorted.slice(sorted.findIndex((l) => l.id === id) + 1).find((l) => progressOf(progress, l.id)?.status !== 'completed') ??
      sorted.find((l) => l.id !== id && progressOf(progress, l.id)?.status !== 'completed');
  const setup = lesson.setup;
  const setupBits = setup
    ? [setup.symbol && resolveInstrument(setup.symbol).display, setup.tf, setup.chart && setup.chart !== 'candles' && setup.chart, setup.replay_from && `replay from ${setup.replay_from}`, setup.indicators?.length && setup.indicators.map((i) => i.type.toUpperCase()).join(', ')].filter(Boolean)
    : [];

  return (
    <div ref={scrollRef} className="flex flex-col gap-2 p-2 text-xs">
      <div className="flex items-center gap-2">
        <button className="icon-btn muted" onClick={back} title="Back to lessons">
          ← {isMission ? 'Back' : 'Lessons'}
        </button>
        <span className="flex-1" />
        <span className={`chip ${isMission ? 'chip-coach' : ''}`}>{isMission ? 'Coach mission' : lesson.track}</span>
        {lesson.minutes !== undefined && <span className="muted">{lesson.minutes} min</span>}
      </div>

      <div className="flex items-start gap-2 px-1">
        <h2 className="m-0 flex-1 text-[15px] font-semibold leading-tight">{lesson.title}</h2>
        {completed && <span className="chip chip-up shrink-0">Completed</span>}
      </div>
      {isMission && (lesson as { goal?: string }).goal && <div className="coach px-1">{(lesson as { goal?: string }).goal}</div>}

      <div className="card">
        <Md text={lesson.card} />
        {lesson.visual && <Visual visual={lesson.visual} />}
      </div>

      {setup && (
        <div className="flex items-center gap-2 px-1">
          <div className="muted min-w-0 flex-1 truncate" title={setupBits.join(' · ')}>
            {setupBits.join(' · ')}
          </div>
          <button
            className="btn btn-primary shrink-0"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await applySetup(lesson);
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? 'Setting up…' : 'Set up chart'}
          </button>
        </div>
      )}

      {/* task */}
      <div
        className="rounded-md border p-2"
        style={{
          borderColor: completed ? 'var(--up)' : 'var(--accent)',
          background: completed ? 'color-mix(in srgb, var(--up) 8%, transparent)' : 'var(--accent-soft)',
        }}
      >
        <div className="mb-1 flex items-center gap-2">
          <span className="label font-semibold uppercase tracking-wide" style={{ color: completed ? 'var(--up)' : 'var(--accent)' }}>
            {completed ? 'Done' : 'Your task'}
          </span>
          <span className="flex-1" />
          {!result.done && result.progress && <span className="muted truncate text-[11px]">{result.progress}</span>}
        </div>
        <Md text={lesson.task} />

        {lesson.check.type === 'all_of' && (
          <div className="mb-1 flex flex-col gap-0.5">
            {lesson.check.checks.map((c, i) => (
              <CheckRow key={i} check={c} result={subResults[i]} />
            ))}
          </div>
        )}
        {lesson.check.type !== 'all_of' && lesson.check.type !== 'quiz' && lesson.check.type !== 'manual' && (
          <CheckRow check={lesson.check} result={result} />
        )}

        {quiz && <QuizBox lessonId={id} quiz={quiz} completed={row?.status === 'completed'} onAnswer={() => force((n) => n + 1)} />}

        {manual && !result.done && (
          <button
            className="btn mt-1"
            onClick={() => {
              setManualDone(id);
              force((n) => n + 1);
            }}
          >
            {manual.label ?? 'Mark done'}
          </button>
        )}

        {!completed && lesson.hint && (
          <div className="mt-1">
            <button className="muted text-[11px] underline decoration-dotted" style={{ background: 'none', border: 'none', padding: 0 }} onClick={() => setShowHint((v) => !v)}>
              {showHint ? 'Hide hint' : 'Show hint'}
            </button>
            {showHint && <Md text={lesson.hint} className="mt-1 muted" />}
          </div>
        )}
        {!completed && setup?.replay_from && !replayActive && <div className="warn mt-1 text-[11px]">This lesson uses bar replay — press “Set up chart”.</div>}
      </div>

      {completed && (
        <div className="card" style={{ borderColor: 'var(--up)' }}>
          <div className="up mb-1 font-semibold">{result.done ? 'Nice work.' : 'You completed this before.'}</div>
          {lesson.reveal && <Md text={lesson.reveal} />}
          <div className="mt-1 flex gap-2">
            {nextLesson && (
              <button className="btn btn-primary" onClick={() => S().set({ activeLesson: nextLesson.id })}>
                Next: {nextLesson.title} →
              </button>
            )}
            <button className="btn" onClick={back}>
              {isMission ? 'Back' : 'All lessons'}
            </button>
          </div>
        </div>
      )}

      {lesson.deeper && (
        <div className="rounded-md border bd">
          <button className="flex w-full items-center gap-2 px-2 py-1.5 text-left font-semibold" onClick={() => setShowDeeper((v) => !v)}>
            <Chevron open={showDeeper} />
            Go deeper
          </button>
          {showDeeper && <Md text={lesson.deeper} className="border-t bd px-2 pt-2" />}
        </div>
      )}
    </div>
  );
}

function CheckRow({ check, result }: { check: Check; result?: CheckResult }) {
  if (check.type === 'quiz') return null;
  const done = !!result?.done;
  return (
    <div className="flex items-center gap-1.5">
      <StatusDot status={done ? 'completed' : undefined} />
      <span className={done ? 'muted line-through' : ''}>{describeCheck(check)}</span>
      {!done && result?.progress && <span className="muted ml-auto truncate pl-2 text-[11px]">{result.progress}</span>}
    </div>
  );
}

function QuizBox({
  lessonId,
  quiz,
  completed,
  onAnswer,
}: {
  lessonId: string;
  quiz: Extract<Check, { type: 'quiz' }>;
  completed: boolean;
  onAnswer: () => void;
}) {
  const [picked, setPicked] = useState<number | undefined>(() => getQuizAnswer(lessonId));
  const [wrong, setWrong] = useState<number[]>([]);
  useEffect(() => {
    setPicked(getQuizAnswer(lessonId));
    setWrong([]);
  }, [lessonId]);
  const solved = picked === quiz.answer;

  const choose = (i: number) => {
    if (solved) return;
    setPicked(i);
    if (i === quiz.answer) {
      setQuizAnswer(lessonId, i);
    } else {
      setWrong((w) => (w.includes(i) ? w : [...w, i]));
      void putProgress(lessonId, { attempt: true });
    }
    onAnswer();
  };

  return (
    <div className="mt-1 rounded border bd p-2" style={{ background: 'var(--panel)' }}>
      <Md text={quiz.question} className="font-medium" />
      <div className="flex flex-col gap-1">
        {quiz.options.map((o, i) => {
          const isRight = solved && i === quiz.answer;
          const isWrong = wrong.includes(i);
          return (
            <button
              key={i}
              disabled={solved || isWrong}
              onClick={() => choose(i)}
              className="rounded border px-2 py-1 text-left"
              style={{
                borderColor: isRight ? 'var(--up)' : isWrong ? 'var(--down)' : 'var(--border2)',
                background: isRight ? 'color-mix(in srgb, var(--up) 15%, transparent)' : isWrong ? 'color-mix(in srgb, var(--down) 10%, transparent)' : 'transparent',
                opacity: isWrong ? 0.75 : 1,
                cursor: solved || isWrong ? 'default' : 'pointer',
              }}
            >
              <span className="muted mr-1">{String.fromCharCode(65 + i)}.</span>
              {o}
            </button>
          );
        })}
      </div>
      {picked !== undefined && !solved && (
        <div className="mt-1.5">
          <div className="down font-semibold">Not quite — try again.</div>
          {quiz.explanation && <Md text={quiz.explanation} className="muted mt-1" />}
        </div>
      )}
      {(solved || (completed && picked === undefined)) && (
        <div className="mt-1.5">
          {solved && <div className="up font-semibold">Correct.</div>}
          {quiz.explanation && <Md text={quiz.explanation} className="muted mt-1" />}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ scenarios

function ScenarioList() {
  const scenarios = useStore((s) => s.scenarios);
  const replay = useStore((s) => s.replay);
  const [error, setError] = useState<string | null>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    if (scenarios.length) return;
    get<Scenario[]>('/scenarios')
      .then((s) => S().set({ scenarios: s }))
      .catch((e) => setError((e as Error).message));
  }, [scenarios.length]);

  if (error && !scenarios.length) return <div className="down p-3 text-xs">Could not load scenarios: {error}</div>;
  if (!scenarios.length) return <div className="muted p-3 text-xs">Loading scenarios…</div>;

  const run = async (s: Scenario) => {
    setBusy(s.id);
    try {
      await startReplay(s.symbol, s.tf, s.from);
      setOpened(s.id);
      toast(`Replaying ${s.title}. The future is hidden — step forward and trade it.`, 'info', 'Bar replay');
    } catch (e) {
      toast(`Could not start replay: ${(e as Error).message}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex flex-col gap-2 p-2 text-xs">
      <div className="muted px-1 text-[11px]">Historic moments to replay bar by bar. Trades here go to your replay account.</div>
      {scenarios.map((s) => {
        const live = replay && replay.symbol === resolveInstrument(s.symbol).symbol && opened === s.id;
        return (
          <div key={s.id} className="card" style={live ? { borderColor: 'var(--accent)' } : undefined}>
            <div className="mb-1 flex items-center gap-2">
              <span className="flex-1 font-semibold">{s.title}</span>
              <span className="chip">{s.market}</span>
            </div>
            <div className="muted num mb-1">
              {resolveInstrument(s.symbol).display} · {s.tf} · from {s.from}
            </div>
            <Md text={s.description} />
            <div className="flex items-center gap-2">
              <button className="btn btn-primary" disabled={busy === s.id} onClick={() => run(s)}>
                {busy === s.id ? 'Starting…' : live ? 'Restart replay' : 'Replay this'}
              </button>
              <button className="btn" onClick={() => setOpened(opened === s.id ? null : s.id)}>
                {opened === s.id ? 'Hide lesson' : 'Lesson'}
              </button>
            </div>
            {opened === s.id && (
              <div className="mt-2 rounded border p-2" style={{ borderColor: 'var(--accent)', background: 'var(--accent-soft)' }}>
                <div className="label mb-1 font-semibold uppercase" style={{ color: 'var(--accent)' }}>
                  What to watch
                </div>
                <Md text={s.lesson} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ------------------------------------------------------------------ glossary

function GlossaryList() {
  const glossary = useStore((s) => s.glossary);
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [loading, setLoading] = useState(!glossary.length);

  useEffect(() => {
    if (glossary.length) return;
    ensureGlossary().finally(() => setLoading(false));
  }, [glossary.length]);

  const list = useMemo(() => {
    const k = q.trim().toLowerCase();
    const sorted = [...glossary].sort((a, b) => a.term.localeCompare(b.term));
    if (!k) return sorted;
    const score = (g: GlossaryEntry) =>
      g.term.toLowerCase().startsWith(k) ? 0 : g.term.toLowerCase().includes(k) || g.aliases?.some((a) => a.toLowerCase().includes(k)) ? 1 : 2;
    return sorted
      .filter((g) => g.term.toLowerCase().includes(k) || g.aliases?.some((a) => a.toLowerCase().includes(k)) || g.short.toLowerCase().includes(k))
      .sort((a, b) => score(a) - score(b));
  }, [glossary, q]);

  return (
    <div className="flex flex-col text-xs">
      <div className="sticky top-0 z-10 border-b bd p-2" style={{ background: 'var(--panel)' }}>
        <input className="w-full" placeholder={`Search ${glossary.length || ''} terms…`} value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      {loading && !glossary.length ? (
        <div className="muted p-3">Loading glossary…</div>
      ) : !glossary.length ? (
        <div className="down p-3">Could not load the glossary.</div>
      ) : !list.length ? (
        <div className="muted p-3">No terms match “{q}”.</div>
      ) : (
        list.map((g) => {
          const isOpen = open === g.term;
          return (
            <button key={g.term} className="border-b bd px-3 py-1.5 text-left hover:bg-[var(--hover)]" style={{ background: 'none', borderLeft: 'none', borderRight: 'none', borderTop: 'none' }} onClick={() => setOpen(isOpen ? null : g.term)}>
              <div className="flex items-baseline gap-2">
                <span className="font-semibold">{g.term}</span>
                {g.aliases?.length ? <span className="muted truncate text-[10px]">{g.aliases.join(', ')}</span> : null}
              </div>
              <div className={isOpen ? '' : 'muted truncate'}>{g.short}</div>
              {isOpen && g.long && <div className="muted mt-1">{g.long}</div>}
            </button>
          );
        })
      )}
    </div>
  );
}
