import { useState } from 'react';
import { fmtPct, resolveInstrument } from '@trader/shared';
import { put } from '../lib/api';
import { S, pushWatch, toast, useStore } from '../lib/store';
import { openSymbol } from '../lib/actions';

const GROUPS = [
  { market: 'crypto', label: 'Crypto' },
  { market: 'forex', label: 'Forex & Metals' },
  { market: 'stock', label: 'Stocks & ETFs' },
] as const;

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
      <div className="bd flex items-center border-b px-2 py-1">
        <span className="font-semibold">Watchlist</span>
        <button className="icon-btn ml-auto text-[16px] leading-none" title="Add symbol" onClick={onAdd}>
          +
        </button>
      </div>
      <div className="grid grid-cols-[1fr_auto_auto] px-2 py-0.5 text-[11px]">
        <span className="muted">Symbol</span>
        <span className="muted w-20 text-right">Last</span>
        <span className="muted w-16 text-right">Chg%</span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {GROUPS.map((g) => {
          const syms = list.filter((s) => resolveInstrument(s).market === g.market);
          if (!syms.length) return null;
          return (
            <div key={g.market}>
              <button className="muted flex w-full items-center gap-1 px-2 py-0.5 text-left text-[11px] uppercase tracking-wide" style={{ border: 'none', background: 'none' }} onClick={() => setCollapsed({ ...collapsed, [g.market]: !collapsed[g.market] })}>
                {collapsed[g.market] ? '▸' : '▾'} {g.label}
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
  const [flash, setFlash] = useState<{ last: number; dir: 0 | 1 | -1 }>({ last: 0, dir: 0 });
  if (q && q.last !== flash.last) {
    setFlash({ last: q.last, dir: flash.last === 0 ? 0 : q.last > flash.last ? 1 : -1 });
  }
  return (
    <div
      className="group grid cursor-pointer grid-cols-[1fr_auto_auto] items-center px-2 py-1"
      style={{ background: active ? 'var(--accent-soft)' : undefined }}
      onClick={() => openSymbol(symbol)}
      onMouseEnter={(e) => !active && (e.currentTarget.style.background = 'var(--hover)')}
      onMouseLeave={(e) => !active && (e.currentTarget.style.background = '')}
    >
      <span className="flex min-w-0 items-center gap-1">
        <span className="font-medium">{inst.display}</span>
        <button
          className="icon-btn hidden px-1 py-0 text-[10px] group-hover:inline"
          title="Remove"
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
        >
          ✕
        </button>
      </span>
      <span className={`num w-20 text-right ${flash.dir === 1 ? 'up' : flash.dir === -1 ? 'down' : ''}`}>{q ? q.last.toFixed(inst.pricePrecision) : '…'}</span>
      <span className={`num w-16 text-right ${q?.changePct === undefined ? 'muted' : q.changePct >= 0 ? 'up' : 'down'}`}>{q?.changePct !== undefined ? fmtPct(q.changePct, 2, true) : '—'}</span>
    </div>
  );
}
