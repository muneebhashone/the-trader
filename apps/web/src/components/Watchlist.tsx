import { useEffect, useRef, useState } from 'react';
import { fmtPct, marketPhase, resolveInstrument } from '@trader/shared';
import { put } from '../lib/api';
import { S, pushWatch, toast, useStore } from '../lib/store';
import { openSymbol } from '../lib/actions';

const GROUPS = [
  { market: 'crypto', label: 'Crypto' },
  { market: 'forex', label: 'Forex' },
  { market: 'commodity', label: 'Metals & Commodities' },
  { market: 'stock', label: 'Stocks & ETFs' },
] as const;

/** gold & silver trade like forex (spot) but belong with commodities on the list */
const groupOf = (sym: string) => {
  const i = resolveInstrument(sym);
  return i.base === 'XAU' || i.base === 'XAG' ? 'commodity' : i.market;
};

export function Watchlist({ onAdd }: { onAdd: () => void }) {
  const list = useStore((s) => s.watchlist);
  const current = useStore((s) => s.charts[s.activeChart]?.symbol);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});

  const remove = async (sym: string) => {
    const next = list.filter((s) => s !== sym);
    S().set({ watchlist: next });
    pushWatch();
    await put('/watchlist', next).catch((e) => toast(e.message, 'error'));
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center px-3 pb-1 pt-2.5">
        <span className="text-[12.5px] font-semibold tracking-tight">Watchlist</span>
        <span className="faint ml-2 text-[11px]">{list.length}</span>
        <button className="icon-btn ml-auto !p-1" title="Add symbol" onClick={onAdd}>
          <svg width="14" height="14" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <path d="M12 5v14M5 12h14" />
          </svg>
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
        {GROUPS.map((g) => {
          const syms = list.filter((s) => groupOf(s) === g.market);
          if (!syms.length) return null;
          const open = marketPhase(resolveInstrument(syms[0]).session, Date.now() / 1000) === 'open';
          return (
            <div key={g.market} className="mt-1">
              <button
                className="eyebrow flex w-full items-center gap-1.5 px-1.5 py-1 text-left"
                style={{ border: 'none', background: 'none' }}
                onClick={() => setCollapsed({ ...collapsed, [g.market]: !collapsed[g.market] })}
              >
                <svg width="8" height="8" viewBox="0 0 10 10" style={{ transform: collapsed[g.market] ? 'rotate(-90deg)' : undefined, transition: 'transform .15s' }}>
                  <path d="M1 3l4 4 4-4" stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round" />
                </svg>
                {g.label}
                {g.market !== 'commodity' && <span className="dot ml-0.5" style={{ background: open ? 'var(--up)' : 'var(--faint)' }} title={open ? 'Market open' : 'Market closed'} />}
              </button>
              {!collapsed[g.market] && syms.map((s) => <Row key={s} symbol={s} active={s === current} onRemove={() => remove(s)} />)}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function Row({ symbol, active, onRemove }: { symbol: string; active: boolean; onRemove: () => void }) {
  const q = useStore((s) => s.quotes[symbol]);
  const inst = resolveInstrument(symbol);
  const prev = useRef<number | null>(null);
  const [flash, setFlash] = useState<{ dir: 'up' | 'down'; n: number } | null>(null);
  useEffect(() => {
    if (!q) return;
    if (prev.current !== null && q.last !== prev.current) setFlash((f) => ({ dir: q.last > prev.current! ? 'up' : 'down', n: (f?.n ?? 0) + 1 }));
    prev.current = q.last;
  }, [q?.last]);
  const ch = q?.changePct;
  const closed = inst.market !== 'crypto' && marketPhase(inst.session, Date.now() / 1000) !== 'open';

  return (
    <div
      className="group relative flex cursor-pointer items-center gap-2 rounded-[8px] px-2 py-[5px] transition-colors"
      style={{ background: active ? 'var(--accent-soft)' : undefined }}
      onClick={() => openSymbol(symbol)}
      onMouseEnter={(e) => !active && (e.currentTarget.style.background = 'var(--hover)')}
      onMouseLeave={(e) => !active && (e.currentTarget.style.background = '')}
    >
      {active && <span className="absolute left-0 top-1.5 bottom-1.5 w-[2px] rounded-full" style={{ background: 'var(--accent)' }} />}
      <div className="min-w-0 flex-1 leading-tight">
        <div className="truncate text-[12.5px] font-medium" style={{ color: 'var(--text)' }}>
          {inst.display}
        </div>
        <div className="faint truncate text-[10.5px]">{inst.name}</div>
      </div>
      <button
        className="icon-btn invisible !p-0.5 text-[10px] group-hover:visible"
        title="Remove from watchlist"
        onClick={(e) => {
          e.stopPropagation();
          onRemove();
        }}
      >
        ✕
      </button>
      <span key={flash?.n} className={`num rounded-[5px] px-1 text-right text-[12.5px] ${flash ? (flash.dir === 'up' ? 'flash-up' : 'flash-down') : ''}`} style={{ color: closed ? 'var(--muted)' : 'var(--text)' }}>
        {q ? q.last.toFixed(inst.pricePrecision) : '—'}
      </span>
      <span
        className="num w-[58px] rounded-[6px] py-[2px] text-center text-[11px] font-medium"
        style={{
          background: ch === undefined ? 'var(--panel2)' : ch >= 0 ? 'var(--up-soft)' : 'var(--down-soft)',
          color: ch === undefined ? 'var(--faint)' : ch >= 0 ? 'var(--up)' : 'var(--down)',
        }}
      >
        {ch !== undefined ? fmtPct(ch, 2, true) : '—'}
      </span>
    </div>
  );
}
