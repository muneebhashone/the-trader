import { useEffect, useMemo, useRef, useState } from 'react';
import { type EdgeCategory, type EdgeEntry, type EdgeTier, EDGE_CATEGORIES, EDGE_TIERS } from '@trader/shared';
import { get, put } from '../../lib/api';
import { S } from '../../lib/store';
import { Md } from '../learn/LearnPanel';
import { EdgeLive } from './EdgeLive';

const CAT_LABEL = Object.fromEntries(EDGE_CATEGORIES.map((c) => [c.id, c.label])) as Record<EdgeCategory, string>;
const TIER_LABEL = Object.fromEntries(EDGE_TIERS.map((t) => [t.tier, t.label])) as Record<number, string>;

const TIER_COLOR: Record<number, string> = {
  1: 'var(--up)',
  2: 'var(--accent)',
  3: 'var(--warn)',
  4: 'var(--coach)',
  5: 'var(--down)',
};

const CAPITAL_LABEL: Record<string, string> = {
  none: 'no capital needed',
  small: 'small account',
  medium: 'real capital',
  large: 'large book',
  institutional: 'institutional only',
};

/** What an edge requires, ordered. Used by the "what applies to me" filter. */
const CAPITAL_RANK: Record<string, number> = { none: 0, small: 1, medium: 2, large: 3, institutional: 4 };
const CAPITAL_OPTIONS: { value: keyof typeof CAPITAL_LABEL; label: string }[] = [
  { value: 'none', label: 'No capital' },
  { value: 'small', label: 'Small account' },
  { value: 'medium', label: 'Real capital' },
  { value: 'large', label: 'Large book' },
  { value: 'institutional', label: 'Institutional' },
];
const MARKET_OPTIONS = ['stocks', 'crypto', 'forex', 'commodity'];

const LIVE_LABEL: Record<string, string> = {
  cot: 'CFTC positioning',
  threshold: 'threshold list',
  ftd: 'fails-to-deliver',
  psx: 'PSX indices',
};

const HALF_LABEL: Record<string, string> = {
  permanent: 'permanent',
  years: 'erodes over years',
  months: 'erodes in months',
  weeks: 'erodes in weeks',
  fragile: 'fragile',
};

interface EdgeProfile {
  on: boolean;
  capital: keyof typeof CAPITAL_LABEL;
  markets: string[];
}

const DEFAULT_PROFILE: EdgeProfile = { on: false, capital: 'small', markets: [...MARKET_OPTIONS] };

function loadProfile(): EdgeProfile {
  try {
    const raw = JSON.parse(localStorage.getItem('trader:edgeProfile') ?? 'null');
    if (raw && typeof raw === 'object') return { ...DEFAULT_PROFILE, ...raw };
  } catch {
    /* ignore */
  }
  return DEFAULT_PROFILE;
}

export function EdgeLibrary() {
  const [edges, setEdges] = useState<EdgeEntry[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [cat, setCat] = useState<EdgeCategory | null>(null);
  const [tier, setTier] = useState<EdgeTier | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [view, setView] = useState<'library' | 'live'>('library');
  const [profile, setProfile] = useState<EdgeProfile>(loadProfile);
  const [showProfile, setShowProfile] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const close = () => S().set({ edgeOpen: false });

  // seed from the server's stored copy, then persist every change locally + server-side
  useEffect(() => {
    get<EdgeProfile | null>('/kv/edgeProfile')
      .then((p) => {
        if (p && typeof p === 'object') setProfile((cur) => ({ ...cur, ...p }));
      })
      .catch(() => {});
  }, []);

  const saveProfile = (next: EdgeProfile) => {
    setProfile(next);
    try {
      localStorage.setItem('trader:edgeProfile', JSON.stringify(next));
    } catch {
      /* ignore */
    }
    put('/kv/edgeProfile', next).catch(() => {});
  };

  useEffect(() => {
    get<EdgeEntry[]>('/edges')
      .then((e) => {
        setEdges(e);
        setSel((cur) => cur ?? e[0]?.id ?? null);
      })
      .catch((e) => setErr((e as Error).message));
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
      if (e.key === '/' && document.activeElement?.tagName !== 'INPUT' && view === 'library') {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [view]);

  /** Entries the profile says you cannot actually use. */
  const blocked = useMemo(() => {
    if (!profile.on) return new Set<string>();
    const mine = CAPITAL_RANK[profile.capital] ?? 0;
    const markets = new Set(profile.markets);
    return new Set(
      edges
        .filter((e) => (CAPITAL_RANK[e.capital] ?? 0) > mine || (markets.size > 0 && !e.markets.some((m) => markets.has(m))))
        .map((e) => e.id),
    );
  }, [edges, profile]);

  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return edges.filter((e) => {
      if (cat && e.category !== cat) return false;
      if (tier && e.tier !== tier) return false;
      if (blocked.has(e.id)) return false;
      if (!needle) return true;
      const hay = [e.title, e.subtitle, e.gist, e.who, e.mechanism, e.exploit, ...(e.tags ?? []), CAT_LABEL[e.category]].join(' ').toLowerCase();
      return hay.includes(needle);
    });
  }, [edges, q, cat, tier, blocked]);

  const active = useMemo(() => edges.find((e) => e.id === sel) ?? list[0], [edges, sel, list]);

  return (
    <div className="backdrop fixed inset-0 z-[130] flex items-stretch justify-center p-4" onMouseDown={close}>
      <div className="pop flex h-full w-full max-w-[1180px] flex-col overflow-hidden" onMouseDown={(e) => e.stopPropagation()}>
        {/* header */}
        <div className="flex shrink-0 items-center gap-3 px-4 py-3 hair-b">
          <div className="leading-tight">
            <div className="text-[15px] font-semibold tracking-tight">The Edge Library</div>
            <div className="faint text-[11px]">{edges.length} structural advantages — mechanism, exploit, decay and risk</div>
          </div>
          <div className="ml-4 flex">
            {(['library', 'live'] as const).map((v) => (
              <button key={v} className={`tab capitalize ${view === v ? 'active' : ''}`} onClick={() => setView(v)}>
                {v === 'live' ? 'Live signals' : 'Library'}
              </button>
            ))}
          </div>
          <div className="ml-auto flex items-center gap-2">
            {view === 'library' && (
              <div className="relative">
                <input ref={searchRef} className="w-[220px] pr-8" placeholder="Search mechanisms, tags…" value={q} onChange={(e) => setQ(e.target.value)} />
                <span className="kbd absolute right-1.5 top-1/2 -translate-y-1/2">/</span>
              </div>
            )}
            <button className="icon-btn" onClick={close} title="Close (Esc)">
              ✕
            </button>
          </div>
        </div>

        {view === 'live' ? (
          <EdgeLive />
        ) : (
          <>
            {/* filters */}
            <div className="flex shrink-0 flex-wrap items-center gap-1.5 px-4 py-2 hair-b">
              <button className={`chip ${!cat && !tier ? 'chip-up' : ''}`} onClick={() => (setCat(null), setTier(null))}>
                all
              </button>
              {EDGE_CATEGORIES.map((c) => (
                <button
                  key={c.id}
                  className={`chip ${cat === c.id ? '' : 'opacity-60 hover:opacity-100'}`}
                  style={cat === c.id ? { background: 'var(--accent)', color: '#fff' } : undefined}
                  onClick={() => setCat(cat === c.id ? null : c.id)}
                  title={c.blurb}
                >
                  {c.label}
                </button>
              ))}
              <span className="mx-1 h-4 w-px" style={{ background: 'var(--border)' }} />
              {EDGE_TIERS.map((t) => (
                <button
                  key={t.tier}
                  className={`chip ${tier === t.tier ? '' : 'opacity-60 hover:opacity-100'}`}
                  style={tier === t.tier ? { background: TIER_COLOR[t.tier], color: '#fff' } : undefined}
                  onClick={() => setTier(tier === t.tier ? null : t.tier)}
                  title={t.blurb}
                >
                  T{t.tier} {t.label}
                </button>
              ))}
              <button
                className={`chip ml-auto ${profile.on ? '' : 'opacity-60 hover:opacity-100'}`}
                style={profile.on ? { background: 'var(--coach)', color: '#fff' } : undefined}
                onClick={() => {
                  setShowProfile((v) => !v);
                  if (!profile.on) saveProfile({ ...profile, on: true });
                }}
                title="Hide edges your capital or markets cannot reach"
              >
                {profile.on ? `filtered${blocked.size ? ` · ${blocked.size} hidden` : ''}` : 'what applies to me'}
              </button>
            </div>

            {showProfile && (
              <div className="flex shrink-0 flex-wrap items-center gap-3 px-4 py-2 text-[11.5px] hair-b" style={{ background: 'var(--panel2)' }}>
                <label className="flex items-center gap-1.5">
                  <span className="muted">Capital</span>
                  <select value={profile.capital} onChange={(e) => saveProfile({ ...profile, on: true, capital: e.target.value as EdgeProfile['capital'] })}>
                    {CAPITAL_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </label>
                <span className="muted">Markets</span>
                {MARKET_OPTIONS.map((m) => (
                  <label key={m} className="flex items-center gap-1 capitalize">
                    <input
                      type="checkbox"
                      checked={profile.markets.includes(m)}
                      onChange={(e) =>
                        saveProfile({
                          ...profile,
                          on: true,
                          markets: e.target.checked ? [...profile.markets, m] : profile.markets.filter((x) => x !== m),
                        })
                      }
                    />
                    {m}
                  </label>
                ))}
                <span className="faint">{blocked.size ? `${blocked.size} hidden` : 'nothing hidden'}</span>
                <button className="btn !py-0.5 !text-[11px]" onClick={() => saveProfile({ ...profile, on: false })}>
                  Clear
                </button>
              </div>
            )}

            <div className="flex min-h-0 flex-1">
              {/* list */}
              <div className="w-[310px] shrink-0 overflow-y-auto hair-r">
                {err && <div className="down p-3 text-xs">Could not load edges: {err}</div>}
                {!err && !list.length && <div className="muted p-3 text-xs">Nothing matches. Clear a filter.</div>}
                {list.map((e) => {
                  const on = active?.id === e.id;
                  return (
                    <button
                      key={e.id}
                      className={`flex w-full flex-col gap-0.5 px-3 py-2 text-left ${on ? '' : 'hover:bg-[var(--hover)]'}`}
                      style={{ background: on ? 'var(--accent-soft)' : 'none', boxShadow: on ? 'inset 2px 0 0 var(--accent)' : undefined, border: 'none', borderBottom: '1px solid var(--border)' }}
                      onClick={() => setSel(e.id)}
                    >
                      <div className="flex items-center gap-1.5">
                        <span className="dot" style={{ background: TIER_COLOR[e.tier] }} />
                        <span className="min-w-0 flex-1 truncate text-[12px] font-semibold">{e.title}</span>
                      </div>
                      <div className="faint truncate text-[10.5px]">{e.subtitle}</div>
                      <div className="mt-0.5 flex gap-1">
                        <span className="chip !px-1 !py-0 text-[9.5px]">{CAT_LABEL[e.category]}</span>
                        <span className="chip !px-1 !py-0 text-[9.5px]">T{e.tier}</span>
                        <span className="chip !px-1 !py-0 text-[9.5px]">{e.difficulty}</span>
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* detail */}
              <div className="min-w-0 flex-1 overflow-y-auto">
                {!active ? (
                  <div className="muted p-6 text-xs">Select an entry.</div>
                ) : (
                  <div className="flex flex-col gap-3 p-5">
                    <div>
                      <div className="eyebrow mb-1">
                        {CAT_LABEL[active.category]} · Tier {active.tier} ({TIER_LABEL[active.tier]})
                      </div>
                      <h1 className="m-0 text-[19px] font-semibold leading-tight tracking-tight">{active.title}</h1>
                      <div className="muted mt-1 text-[12.5px]">{active.subtitle}</div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="chip" style={{ background: TIER_COLOR[active.tier], color: '#fff' }}>
                        T{active.tier} {TIER_LABEL[active.tier]}
                      </span>
                      <span className="chip">{active.difficulty}</span>
                      <span className="chip">{CAPITAL_LABEL[active.capital] ?? active.capital}</span>
                      <span className="chip">{HALF_LABEL[active.halfLife] ?? active.halfLife}</span>
                      {active.markets.map((m) => (
                        <span key={m} className="chip">
                          {m}
                        </span>
                      ))}
                    </div>

                    {active.live?.length ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="eyebrow">live now</span>
                        {active.live.map((k) => (
                          <button key={k} className="chip" style={{ background: 'var(--accent)', color: '#fff' }} onClick={() => setView('live')} title="Open the live signals tab">
                            {LIVE_LABEL[k]} →
                          </button>
                        ))}
                      </div>
                    ) : null}

                    <div className="rounded-md border p-3" style={{ borderColor: 'var(--accent)', background: 'var(--accent-soft)' }}>
                      <div className="label mb-1 font-semibold uppercase" style={{ color: 'var(--accent)' }}>
                        The gist
                      </div>
                      <div className="text-[12.5px] leading-relaxed">{active.gist}</div>
                    </div>

                    <div className="rounded-md border bd p-3">
                      <div className="label mb-1 uppercase">Who holds it</div>
                      <div className="text-[12.5px] leading-relaxed">{active.who}</div>
                    </div>

                    <Section title="The mechanism" tone="var(--text)" body={active.mechanism} />
                    <Section title="How you exploit it" tone="var(--up)" body={active.exploit} />
                    <Section title="Why it decays" tone="var(--warn)" body={active.decay} />
                    <Section title="How it kills you" tone="var(--down)" body={active.risk} />

                    {active.tags?.length ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="eyebrow">tags</span>
                        {active.tags.map((t) => (
                          <span key={t} className="chip !px-1.5 !py-0 text-[10px]">
                            {t}
                          </span>
                        ))}
                      </div>
                    ) : null}

                    {active.sources?.length ? (
                      <div className="rounded-md border bd p-3">
                        <div className="label mb-1 uppercase">Primary sources</div>
                        <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-[12px]">
                          {active.sources.map((s) => (
                            <li key={s.label}>
                              {s.url ? (
                                <a href={s.url} target="_blank" rel="noreferrer" style={{ color: 'var(--accent)' }}>
                                  {s.label}
                                </a>
                              ) : (
                                s.label
                              )}
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                  </div>
                )}
              </div>
            </div>
          </>
        )}

        <div className="faint flex shrink-0 items-center gap-4 px-4 py-2 text-[11px] hair-t">
          <span>
            <span className="kbd">/</span> search
          </span>
          <span>
            <span className="kbd">Esc</span> close
          </span>
          <span className="ml-auto">Tier = how you get access, not how good it is.</span>
        </div>
      </div>
    </div>
  );
}

function Section({ title, body, tone }: { title: string; body: string; tone: string }) {
  return (
    <div className="rounded-md border bd p-3">
      <div className="label mb-1 font-semibold uppercase" style={{ color: tone }}>
        {title}
      </div>
      <Md text={body} className="text-[12.5px]" />
    </div>
  );
}
