import { useEffect, useMemo, useState } from 'react';
import { resolveInstrument, type Mission } from '@trader/shared';
import { get, post } from '../../lib/api';
import { openSymbol } from '../../lib/actions';
import { S, toast, useStore } from '../../lib/store';
import type { CoachState } from '../../lib/types';
import { Md } from './LearnPanel';
import { DeskSection } from './DeskSection';

function when(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const diff = (Date.now() - d.getTime()) / 1000;
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function Section({ title, count, children, defaultOpen = true }: { title: string; count?: number; children: React.ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="border-b bd">
      <button className="flex w-full items-center gap-2 px-2 py-1.5 text-left text-[11px] font-semibold uppercase tracking-wide muted" onClick={() => setOpen((v) => !v)}>
        <svg width="10" height="10" viewBox="0 0 10 10" style={{ transform: open ? 'rotate(90deg)' : undefined }}>
          <path d="M3 1.5 7 5 3 8.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
        </svg>
        <span className="flex-1">{title}</span>
        {count !== undefined && <span className="chip num">{count}</span>}
      </button>
      {open && <div className="px-2 pb-2">{children}</div>}
    </div>
  );
}

const levelColor = (level?: string) => (level === 'warning' ? 'var(--warn)' : level === 'praise' ? 'var(--up)' : 'var(--coach)');

export function CoachPanel() {
  const coach = useStore((s) => s.coach);
  const storeMissions = useStore((s) => s.missions);
  const progress = useStore((s) => s.progress);
  const [openMsg, setOpenMsg] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    get<CoachState>('/coach')
      .then((c) => S().set({ coach: { ...S().coach, ...c } }))
      .catch(() => {})
      .finally(() => setLoaded(true));
  }, []);

  const messages = useMemo(
    () => [...coach.messages].sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '')),
    [coach.messages],
  );
  const missions = useMemo(() => {
    const m = new Map<string, Mission>();
    for (const x of [...storeMissions, ...coach.missions]) if (!m.has(x.id)) m.set(x.id, x);
    return [...m.values()];
  }, [storeMissions, coach.missions]);
  const unread = messages.filter((m) => !m.read).length;

  const toggleMsg = (id: string, read?: boolean) => {
    setOpenMsg((cur) => (cur === id ? null : id));
    if (!read) {
      const c = S().coach;
      S().set({ coach: { ...c, messages: c.messages.map((m) => (m.id === id ? { ...m, read: true } : m)) } });
      post(`/coach/messages/${encodeURIComponent(id)}/read`).catch(() => {});
    }
  };

  const openMission = (id: string) => S().set({ activeLesson: id, rightTab: 'learn' });

  const dismiss = (id: string) => {
    const c = S().coach;
    S().set({ coach: { ...c, annotations: c.annotations.filter((a) => a.id !== id) } });
    post(`/coach/annotations/${encodeURIComponent(id)}/dismiss`).catch((e) => toast(`Could not dismiss: ${(e as Error).message}`, 'error'));
  };

  const empty = !messages.length && !missions.length && !coach.annotations.length;

  return (
    <div className="flex h-full min-h-0 w-full flex-col text-xs" style={{ background: 'var(--panel)' }}>
      <div className="flex shrink-0 items-center gap-2 border-b bd px-3 py-2">
        <span className="h-2 w-2 rounded-full" style={{ background: 'var(--coach)' }} />
        <span className="coach font-semibold">Coach</span>
        {unread > 0 && <span className="chip chip-coach">{unread} new</span>}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {coach.errors.length > 0 && (
          <div className="m-2 rounded-md border p-2" style={{ borderColor: 'var(--warn)', background: 'color-mix(in srgb, var(--warn) 10%, transparent)' }}>
            <div className="warn mb-1 font-semibold">Some coach files could not be read</div>
            {coach.errors.slice(-5).map((e, i) => (
              <div key={`${e.file}-${i}`} className="mb-0.5">
                <span className="font-mono text-[11px]">{e.file}</span>
                <span className="muted"> — {e.error}</span>
              </div>
            ))}
          </div>
        )}

        {!loaded && empty && <div className="muted p-3">Loading…</div>}
        {loaded && empty && <div className="muted px-3 pt-3">Nothing from your coach yet. Ask for a review or a mission in Claude Code (see below).</div>}

        <Section title="Desk: market views & calls">
          <DeskSection />
        </Section>

        {messages.length > 0 && (
          <Section title="Messages" count={messages.length}>
            <div className="flex flex-col gap-1">
              {messages.map((m) => {
                const isOpen = openMsg === m.id;
                const first = m.body.split('\n').find((l) => l.trim()) ?? '';
                return (
                  <div key={m.id} className="rounded border bd" style={{ borderLeft: `3px solid ${levelColor(m.level)}` }}>
                    <button className="flex w-full items-start gap-2 px-2 py-1.5 text-left" style={{ background: 'none', border: 'none' }} onClick={() => toggleMsg(m.id, m.read)}>
                      {!m.read && <span className="mt-1 h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: 'var(--coach)' }} aria-label="unread" />}
                      <span className="min-w-0 flex-1">
                        <span className={`block truncate ${m.read ? '' : 'font-semibold'}`}>{m.title ?? first.replace(/[#*_`>]/g, '').slice(0, 80)}</span>
                        {!isOpen && m.title && <span className="muted block truncate">{first.replace(/[#*_`>]/g, '')}</span>}
                      </span>
                      <span className="muted shrink-0 text-[10px]">{when(m.createdAt)}</span>
                    </button>
                    {isOpen && <Md text={m.body} className="px-2 pb-1" />}
                  </div>
                );
              })}
            </div>
          </Section>
        )}

        {missions.length > 0 && (
          <Section title="Missions" count={missions.length}>
            <div className="flex flex-col gap-1">
              {missions.map((m) => {
                const done = progress.find((p) => p.lessonId === m.id)?.status === 'completed';
                return (
                  <button key={m.id} className="rounded border bd px-2 py-1.5 text-left hover:bg-[var(--hover)]" style={{ background: 'none' }} onClick={() => openMission(m.id)}>
                    <div className="flex items-center gap-2">
                      <span className={`min-w-0 flex-1 truncate font-semibold ${done ? 'muted line-through' : ''}`}>{m.title}</span>
                      {done ? <span className="chip chip-up">done</span> : <span className="chip chip-coach">open</span>}
                    </div>
                    {(m.goal ?? m.task) && <div className="muted mt-0.5 line-clamp-2">{m.goal ?? m.task}</div>}
                    {m.expires && <div className="muted mt-0.5 text-[10px]">Expires {m.expires.slice(0, 10)}</div>}
                  </button>
                );
              })}
            </div>
          </Section>
        )}

        {coach.annotations.length > 0 && (
          <Section title="Chart annotations" count={coach.annotations.length}>
            <div className="flex flex-col gap-1">
              {coach.annotations.map((a) => (
                <div key={a.id} className="flex items-center gap-2 rounded border bd px-2 py-1">
                  <span className="chip chip-coach shrink-0">{a.type}</span>
                  <span className="min-w-0 flex-1">
                    <span className="font-semibold">{resolveInstrument(a.symbol).display}</span>
                    {a.text && <span className="muted block truncate">{a.text}</span>}
                  </span>
                  <button className="btn shrink-0" onClick={() => void openSymbol(a.symbol)}>
                    Show
                  </button>
                  <button className="icon-btn muted shrink-0" title="Dismiss" onClick={() => dismiss(a.id)}>
                    ✕
                  </button>
                </div>
              ))}
            </div>
          </Section>
        )}

        <div className="m-2 rounded-md border p-2" style={{ borderColor: 'var(--coach)', background: 'color-mix(in srgb, var(--coach) 7%, transparent)' }}>
          <div className="coach mb-1 font-semibold">Talk to your coach</div>
          <div className="mb-1">
            Your coach is Claude, running in Claude Code in this project folder. Ask it things like:
          </div>
          <ul className="mb-1 flex flex-col gap-0.5 pl-0" style={{ listStyle: 'none' }}>
            {['brief me on the markets', 'what do you think of gold?', 'review my last 5 trades', 'what am I looking at?', 'give me a mission', 'how am I doing?'].map((q) => (
              <li key={q}>
                <span className="rounded px-1 font-mono text-[11px]" style={{ background: 'var(--panel2)' }}>
                  “{q}”
                </span>
              </li>
            ))}
          </ul>
          <div className="muted">
            It reads <span className="font-mono">bridge/state.json</span>, your journal and chart snapshots, then writes messages, missions, trade feedback and
            chart annotations back here.
          </div>
        </div>
      </div>
    </div>
  );
}
