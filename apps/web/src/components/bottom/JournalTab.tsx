import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { type CoachFeedback, fmtDuration, fmtPct, formatTime } from '@trader/shared';
import { get, put } from '../../lib/api';
import { openSymbol } from '../../lib/actions';
import { effectiveAccountId, toast, useStore } from '../../lib/store';
import type { JournalNote, TradeRow } from '../../lib/types';
import { EXIT_REASON, errMsg, flagChipClass, flagLabel, flagText, fmtPx, fmtR, fmtSize, pnlClass, snapshotUrl, useAsync, usd } from './util';

type Filter = 'all' | 'winners' | 'losers' | 'flagged';
const SETUPS = ['breakout', 'pullback', 'range', 'trend-follow', 'reversal', 'news', 'other'];
const EMOTIONS: { v: number; label: string }[] = [
  { v: 1, label: 'Very stressed / impulsive' },
  { v: 2, label: 'Anxious' },
  { v: 3, label: 'Neutral' },
  { v: 4, label: 'Calm' },
  { v: 5, label: 'Calm & following the plan' },
];

export function JournalTab() {
  const accountId = useStore((s) => effectiveAccountId(s));
  const run = useStore((s) => s.accounts[effectiveAccountId(s)]?.account.run);
  const tradesVersion = useStore((s) => s.tradesVersion);
  const tz = useStore((s) => s.tz);
  const [filter, setFilter] = useState<Filter>('all');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<string | null>(null);

  const list = useAsync(
    () => get<TradeRow[]>(`/trades?accountId=${encodeURIComponent(accountId)}&limit=500&kind=linear`),
    [accountId, run, tradesVersion],
    !!accountId,
  );

  const rows = useMemo(() => {
    const q = search.trim().toUpperCase();
    const all = (list.data ?? []).filter((t) => {
      if (q && !t.symbol.toUpperCase().includes(q)) return false;
      if (filter === 'winners') return t.status === 'closed' && t.pnl > 0;
      if (filter === 'losers') return t.status === 'closed' && t.pnl < 0;
      if (filter === 'flagged') return t.flags.length > 0;
      return true;
    });
    const open = all.filter((t) => t.status === 'open').sort((a, b) => b.openedAt - a.openedAt);
    const closed = all.filter((t) => t.status !== 'open').sort((a, b) => (b.closedAt ?? b.openedAt) - (a.closedAt ?? a.openedAt));
    return [...open, ...closed];
  }, [list.data, filter, search]);

  // auto-select first row when nothing (valid) is selected
  useEffect(() => {
    if (!rows.length) return;
    if (!selected || !(list.data ?? []).some((t) => t.id === selected)) setSelected(rows[0].id);
  }, [rows, selected, list.data]);

  return (
    <div className="flex h-full min-h-0">
      <div className="flex min-h-0 flex-col border-r bd" style={{ width: 300, minWidth: 240 }}>
        <div className="flex items-center gap-1 border-b px-2 py-1 bd">
          <select value={filter} onChange={(e) => setFilter(e.target.value as Filter)} style={{ padding: '1px 4px' }}>
            <option value="all">All</option>
            <option value="winners">Winners</option>
            <option value="losers">Losers</option>
            <option value="flagged">Flagged</option>
          </select>
          <input placeholder="Symbol…" value={search} onChange={(e) => setSearch(e.target.value)} style={{ flex: 1, padding: '1px 6px' }} />
          <button className="icon-btn" title="Refresh" onClick={list.reload}>
            ↻
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto">
          {list.error && <div className="p-2 down">Could not load: {list.error}</div>}
          {!list.loading && rows.length === 0 && (
            <div className="p-3 muted">{(list.data ?? []).length ? 'No trades match this filter.' : 'No trades in this run yet. Place a trade — or use Bar Replay to practice fast.'}</div>
          )}
          {rows.map((t) => (
            <button
              key={t.id}
              onClick={() => setSelected(t.id)}
              className="flex w-full items-center gap-2 border-b px-2 py-1 text-left bd"
              style={{ background: selected === t.id ? 'var(--accent-soft)' : 'transparent', borderLeft: 'none', borderRight: 'none', borderTop: 'none' }}
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1">
                  <span style={{ fontWeight: 500 }}>{t.symbol}</span>
                  <span className={t.side === 'long' ? 'up' : 'down'} style={{ fontSize: 11 }}>
                    {t.side === 'long' ? 'L' : 'S'}
                  </span>
                  {t.status === 'open' && <span className="chip chip-up">open</span>}
                  {t.flags.length > 0 && (
                    <span className="chip chip-warn" title={t.flags.map(flagLabel).join(', ')}>
                      ⚑{t.flags.length}
                    </span>
                  )}
                  {t.feedback.length > 0 && (
                    <span className="chip chip-coach" title="Coach feedback">
                      coach{t.feedback[t.feedback.length - 1].grade ? ` ${t.feedback[t.feedback.length - 1].grade}` : ''}
                    </span>
                  )}
                  {t.note && (t.note.setup || t.note.reason || t.note.lesson || t.note.notes) && (
                    <span className="label" title="Has notes">
                      ✎
                    </span>
                  )}
                </div>
                <div className="label num">{formatTime(t.closedAt ?? t.openedAt, tz)}</div>
              </div>
              <div className="text-right">
                <div className={`num ${pnlClass(t.pnl)}`}>{t.status === 'open' ? '—' : usd(t.pnl, true)}</div>
                <div className={`num label ${pnlClass(t.rMultiple)}`}>{fmtR(t.rMultiple)}</div>
              </div>
            </button>
          ))}
        </div>
      </div>
      <div className="min-h-0 min-w-0 flex-1 overflow-auto">
        {selected ? <TradeDetail id={selected} version={tradesVersion} onSaved={list.reload} /> : <div className="p-4 muted">Select a trade.</div>}
      </div>
    </div>
  );
}

function KV({ k, v, cls = '' }: { k: string; v: ReactNode; cls?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <span className="label">{k}</span>
      <span className={`num ${cls}`} style={{ textAlign: 'right' }}>
        {v}
      </span>
    </div>
  );
}

function TradeDetail({ id, version, onSaved }: { id: string; version: number; onSaved: () => void }) {
  const tz = useStore((s) => s.tz);
  const d = useAsync(() => get<TradeRow>(`/trades/${encodeURIComponent(id)}`), [id, version]);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const t = d.data && d.data.id === id ? d.data : undefined;

  if (d.error) return <div className="p-3 down">Could not load trade: {d.error}</div>;
  if (!t) return <div className="p-3 muted">Loading…</div>;

  const hold = (t.closedAt ?? Date.now() / 1000) - t.openedAt;
  const riskPct = t.initialRisk && t.equityAtOpen ? t.initialRisk / t.equityAtOpen : undefined;
  const entrySnap = t.snapshots.filter((s) => s.kind === 'entry');
  const exitSnap = t.snapshots.filter((s) => s.kind === 'exit');
  const otherSnap = t.snapshots.filter((s) => s.kind !== 'entry' && s.kind !== 'exit');
  const snaps = [...entrySnap, ...exitSnap, ...otherSnap];

  return (
    <div className="flex flex-col gap-2 p-2">
      <div className="flex flex-wrap items-center gap-2">
        <button className="icon-btn" style={{ fontWeight: 600, fontSize: 14, padding: '0 2px' }} onClick={() => openSymbol(t.symbol)} title="Open on chart">
          {t.symbol}
        </button>
        <span className={`chip ${t.side === 'long' ? 'chip-up' : 'chip-down'}`}>{t.side}</span>
        <span className="chip">{fmtSize(t.symbol, t.qty)}</span>
        {t.status === 'open' ? <span className="chip chip-up">open</span> : <span className="chip">closed</span>}
        {t.mode === 'replay' && <span className="chip">replay</span>}
        <span className="label num">
          {formatTime(t.openedAt, tz)} → {t.closedAt ? formatTime(t.closedAt, tz) : 'now'} PKT
        </span>
        <div className="flex-1" />
        <span className={`num ${pnlClass(t.pnl)}`} style={{ fontSize: 15, fontWeight: 600 }}>
          {t.status === 'open' ? 'open' : usd(t.pnl, true)}
        </span>
        <span className={`num ${pnlClass(t.rMultiple)}`}>{fmtR(t.rMultiple)}</span>
      </div>

      <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))' }}>
        <div className="card flex flex-col gap-0.5" style={{ padding: 8 }}>
          <KV k="Entry" v={fmtPx(t.symbol, t.entryPrice)} />
          <KV k="Exit" v={fmtPx(t.symbol, t.exitPrice)} />
          <KV k="Initial stop" v={t.initialStop !== undefined ? fmtPx(t.symbol, t.initialStop) : 'none'} cls={t.initialStop === undefined ? 'down' : ''} />
          {t.currentStop !== undefined && t.currentStop !== t.initialStop && <KV k="Final stop" v={fmtPx(t.symbol, t.currentStop)} />}
          <KV k="Take profit" v={fmtPx(t.symbol, t.takeProfit)} />
        </div>
        <div className="card flex flex-col gap-0.5" style={{ padding: 8 }}>
          <KV k="Risk" v={t.initialRisk !== undefined ? usd(t.initialRisk) : '—'} />
          <KV k="Risk % of equity" v={fmtPct(riskPct)} cls={riskPct !== undefined && riskPct > 0.02 ? 'down' : ''} />
          <KV k="Equity at open" v={usd(t.equityAtOpen)} />
          <KV k="R multiple" v={fmtR(t.rMultiple)} cls={pnlClass(t.rMultiple)} />
          <KV k="Leverage" v={`${+t.leverage.toFixed(2)}×`} cls={t.leverage > 10 ? 'down' : ''} />
        </div>
        <div className="card flex flex-col gap-0.5" style={{ padding: 8 }}>
          <KV k="MAE (worst)" v={usd(t.mae)} cls={pnlClass(t.mae)} />
          <KV k="MFE (best)" v={usd(t.mfe)} cls={pnlClass(t.mfe)} />
          <KV k="Gross P&L" v={usd(t.grossPnl, true)} cls={pnlClass(t.grossPnl)} />
          <KV k="Fees" v={usd(-Math.abs(t.fees))} cls={t.fees ? 'down' : ''} />
          <KV k="Swap / funding" v={usd(t.swap, true)} cls={pnlClass(t.swap)} />
        </div>
        <div className="card flex flex-col gap-0.5" style={{ padding: 8 }}>
          <KV k="Hold time" v={fmtDuration(Math.max(0, hold))} />
          <KV k="Exit reason" v={t.exitReason ? EXIT_REASON[t.exitReason] ?? t.exitReason : '—'} cls={t.exitReason === 'liquidation' ? 'down' : ''} />
          <KV k="Net P&L" v={t.status === 'open' ? 'open' : usd(t.pnl, true)} cls={pnlClass(t.pnl)} />
          <KV k="Run" v={`#${t.run}`} />
        </div>
      </div>

      {t.flags.length > 0 && (
        <div className="card" style={{ padding: 8, borderColor: 'var(--warn)' }}>
          <div className="label mb-1">Auto-flags</div>
          {t.flags.map((f) => (
            <div key={f} className="flex items-start gap-2 py-0.5">
              <span className={flagChipClass(f)} style={{ flexShrink: 0 }}>
                {flagLabel(f)}
              </span>
              <span>{flagText(f)}</span>
            </div>
          ))}
        </div>
      )}

      {snaps.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {snaps.map((s) => (
            <figure key={s.path} className="m-0">
              <img
                src={snapshotUrl(s.path)}
                alt={`${s.kind} snapshot`}
                onClick={() => setLightbox(snapshotUrl(s.path))}
                className="cursor-zoom-in rounded border bd"
                style={{ width: 260, height: 150, objectFit: 'cover', display: 'block' }}
              />
              <figcaption className="label mt-0.5">
                {s.kind} · {formatTime(s.time, tz)}
              </figcaption>
            </figure>
          ))}
        </div>
      )}

      {t.feedback.map((f) => (
        <FeedbackCard key={f.id} f={f} />
      ))}

      <NotesForm key={t.id} tradeId={t.id} note={t.note} onSaved={onSaved} />

      {t.fills && t.fills.length > 0 && (
        <div className="card" style={{ padding: 0 }}>
          <div className="label px-2 pt-1">Fills</div>
          <table className="tbl">
            <thead>
              <tr>
                <th>Time (PKT)</th>
                <th>Side</th>
                <th>Kind</th>
                <th style={{ textAlign: 'right' }}>Size</th>
                <th style={{ textAlign: 'right' }}>Price</th>
                <th style={{ textAlign: 'right' }}>Fee</th>
                <th>Liq.</th>
                <th style={{ textAlign: 'right' }}>Realized</th>
              </tr>
            </thead>
            <tbody>
              {t.fills.map((f) => (
                <tr key={f.id}>
                  <td className="num muted">{formatTime(f.time, tz)}</td>
                  <td className={f.side === 'buy' ? 'up' : 'down'}>{f.side}</td>
                  <td className="muted">{f.kind}</td>
                  <td className="num" style={{ textAlign: 'right' }}>{fmtSize(f.symbol, f.qty)}</td>
                  <td className="num" style={{ textAlign: 'right' }}>{fmtPx(f.symbol, f.price)}</td>
                  <td className="num muted" style={{ textAlign: 'right' }}>{usd(f.fee)}</td>
                  <td className="muted">{f.liquidity}</td>
                  <td className={`num ${pnlClass(f.realizedPnl)}`} style={{ textAlign: 'right' }}>{f.realizedPnl ? usd(f.realizedPnl, true) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {lightbox && <Lightbox src={lightbox} onClose={() => setLightbox(null)} />}
    </div>
  );
}

function FeedbackCard({ f }: { f: CoachFeedback }) {
  const gradeCls = f.grade === 'A' || f.grade === 'B' ? 'up' : f.grade === 'D' || f.grade === 'F' ? 'down' : 'warn';
  return (
    <div className="card" style={{ padding: 8, borderColor: 'var(--coach)' }}>
      <div className="mb-1 flex items-center gap-2">
        <span className="coach" style={{ fontWeight: 600 }}>
          Coach feedback
        </span>
        {f.grade && (
          <span className={`${gradeCls}`} style={{ fontWeight: 700, fontSize: 15 }}>
            {f.grade}
          </span>
        )}
        <div className="flex-1" />
        {f.createdAt && <span className="label">{new Date(f.createdAt).toLocaleString()}</span>}
      </div>
      <div className="mb-1">{f.summary}</div>
      <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))' }}>
        {f.good && f.good.length > 0 && (
          <div>
            <div className="label up">What went well</div>
            <ul className="m-0 pl-4">
              {f.good.map((g, i) => (
                <li key={i}>{g}</li>
              ))}
            </ul>
          </div>
        )}
        {f.improve && f.improve.length > 0 && (
          <div>
            <div className="label warn">To improve</div>
            <ul className="m-0 pl-4">
              {f.improve.map((g, i) => (
                <li key={i}>{g}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
      {f.scores && Object.keys(f.scores).length > 0 && (
        <div className="mt-1 flex flex-wrap gap-1">
          {Object.entries(f.scores).map(([k, v]) => (
            <span key={k} className="chip chip-coach">
              {k.replace(/_/g, ' ')}: {v}/5
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function NotesForm({ tradeId, note, onSaved }: { tradeId: string; note: JournalNote | null; onSaved: () => void }) {
  const init = () => ({
    setup: note?.setup ?? '',
    reason: note?.reason ?? '',
    emotion: note?.emotion,
    lesson: note?.lesson ?? '',
    notes: note?.notes ?? '',
  });
  const [form, setForm] = useState(init);
  const [status, setStatus] = useState<'clean' | 'dirty' | 'saving' | 'saved'>('clean');
  const upd = (p: Partial<ReturnType<typeof init>>) => {
    setForm((f) => ({ ...f, ...p }));
    setStatus('dirty');
  };

  async function save() {
    setStatus('saving');
    try {
      await put<JournalNote>(`/trades/${encodeURIComponent(tradeId)}/notes`, {
        setup: form.setup.trim() || undefined,
        reason: form.reason,
        emotion: form.emotion,
        lesson: form.lesson,
        notes: form.notes,
      });
      setStatus('saved');
      onSaved();
    } catch (e) {
      setStatus('dirty');
      toast(`Could not save notes: ${errMsg(e)}`, 'error');
    }
  }

  const listId = `setups-${tradeId}`;
  return (
    <div className="card flex flex-col gap-1.5" style={{ padding: 8 }}>
      <div className="flex items-center gap-2">
        <span className="label" style={{ fontWeight: 600 }}>
          Your notes
        </span>
        <div className="flex-1" />
        {status === 'saved' && <span className="label up">✓ Saved</span>}
        {status === 'dirty' && <span className="label warn">Unsaved changes</span>}
        <button className="btn btn-primary" disabled={status === 'saving' || status === 'clean' || status === 'saved'} onClick={save}>
          {status === 'saving' ? 'Saving…' : 'Save'}
        </button>
      </div>
      <div className="grid gap-1.5" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))' }}>
        <label className="flex flex-col gap-0.5">
          <span className="label">Setup</span>
          <input list={listId} value={form.setup} placeholder="e.g. breakout" onChange={(e) => upd({ setup: e.target.value })} />
          <datalist id={listId}>
            {SETUPS.map((s) => (
              <option key={s} value={s} />
            ))}
          </datalist>
        </label>
        <div className="flex flex-col gap-0.5">
          <span className="label">Emotion {form.emotion ? `— ${EMOTIONS[form.emotion - 1]?.label ?? ''}` : ''}</span>
          <div className="flex gap-1">
            {EMOTIONS.map((e) => (
              <button
                key={e.v}
                type="button"
                className={`btn ${form.emotion === e.v ? 'btn-primary' : ''}`}
                title={e.label}
                onClick={() => upd({ emotion: form.emotion === e.v ? undefined : e.v })}
                style={{ minWidth: 28 }}
              >
                {e.v}
              </button>
            ))}
          </div>
        </div>
      </div>
      <label className="flex flex-col gap-0.5">
        <span className="label">Reason for entry</span>
        <textarea rows={2} value={form.reason} onChange={(e) => upd({ reason: e.target.value })} placeholder="Why did you take this trade?" />
      </label>
      <label className="flex flex-col gap-0.5">
        <span className="label">Lesson learned</span>
        <textarea rows={2} value={form.lesson} onChange={(e) => upd({ lesson: e.target.value })} placeholder="What will you do the same / differently next time?" />
      </label>
      <label className="flex flex-col gap-0.5">
        <span className="label">Notes</span>
        <textarea rows={2} value={form.notes} onChange={(e) => upd({ notes: e.target.value })} />
      </label>
    </div>
  );
}

function Lightbox({ src, onClose }: { src: string; onClose: () => void }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  return createPortal(
    <div
      onClick={onClose}
      className="fixed inset-0 flex items-center justify-center"
      style={{ zIndex: 1000, background: 'rgba(0,0,0,0.75)', cursor: 'zoom-out' }}
    >
      <img src={src} alt="Snapshot" style={{ maxWidth: '94vw', maxHeight: '92vh', border: '1px solid var(--border2)', borderRadius: 6, background: 'var(--panel)' }} />
      <button className="btn absolute" style={{ top: 12, right: 12, background: 'var(--panel)' }} onClick={onClose}>
        Close ✕
      </button>
    </div>,
    document.body,
  );
}
