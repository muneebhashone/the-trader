import { useEffect, useRef, useState } from 'react';
import { CATALOG, type Market } from '@trader/shared';
import { get, put } from '../lib/api';
import { S, pushWatch, toast, useStore } from '../lib/store';
import { openSymbol } from '../lib/actions';
import { Modal } from './Modal';

interface Result {
  symbol: string;
  name: string;
  market: Market;
  exchange?: string;
}

export function SymbolSearch({ onClose, initial = '' }: { onClose: () => void; initial?: string }) {
  const [q, setQ] = useState(initial);
  const [market, setMarket] = useState<Market | 'all'>('all');
  const [results, setResults] = useState<Result[]>(CATALOG.map((i) => ({ symbol: i.symbol, name: i.name, market: i.market })));
  const [loading, setLoading] = useState(false);
  const [sel, setSel] = useState(0);
  const watchlist = useStore((s) => s.watchlist);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => inputRef.current?.focus(), []);
  useEffect(() => {
    const h = setTimeout(async () => {
      setLoading(true);
      try {
        setResults(await get<Result[]>(`/search?q=${encodeURIComponent(q)}`));
        setSel(0);
      } catch {
        /* keep */
      } finally {
        setLoading(false);
      }
    }, 220);
    return () => clearTimeout(h);
  }, [q]);

  const shown = results.filter((r) => market === 'all' || r.market === market);
  const pick = (r: Result) => {
    openSymbol(r.symbol);
    onClose();
  };
  const toggleWatch = async (r: Result) => {
    const list = watchlist.includes(r.symbol) ? watchlist.filter((s) => s !== r.symbol) : [...watchlist, r.symbol];
    S().set({ watchlist: list });
    pushWatch();
    try {
      await put('/watchlist', list);
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  return (
    <Modal title="Symbol search" onClose={onClose} width={560}>
      <input
        ref={inputRef}
        className="mb-2 w-full"
        placeholder="BTC, EURUSD, gold, AAPL, Tesla…"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') setSel((s) => Math.min(s + 1, shown.length - 1));
          if (e.key === 'ArrowUp') setSel((s) => Math.max(s - 1, 0));
          if (e.key === 'Enter') {
            if (shown[sel]) pick(shown[sel]);
            else if (q.trim()) pick({ symbol: q.trim().toUpperCase(), name: q, market: 'stock' });
          }
        }}
      />
      <div className="mb-2 flex gap-1">
        {(['all', 'crypto', 'forex', 'commodity', 'stock'] as const).map((m) => (
          <button key={m} className={`tab ${market === m ? 'active' : ''}`} onClick={() => setMarket(m)}>
            {m === 'all' ? 'All' : m === 'stock' ? 'Stocks' : m === 'commodity' ? 'Commodities' : m[0].toUpperCase() + m.slice(1)}
          </button>
        ))}
        {loading && <span className="muted ml-auto self-center text-[11px]">searching…</span>}
      </div>
      <div>
        {shown.map((r, i) => (
          <div
            key={r.symbol + i}
            className="flex cursor-pointer items-center gap-3 rounded px-2 py-1.5"
            style={{ background: i === sel ? 'var(--hover)' : undefined }}
            onMouseEnter={() => setSel(i)}
            onClick={() => pick(r)}
          >
            <span className="w-24 font-semibold">{r.symbol}</span>
            <span className="muted flex-1 truncate">{r.name}</span>
            <span className="chip">{r.market}</span>
            {r.exchange && <span className="muted text-[11px]">{r.exchange}</span>}
            <button
              className="icon-btn"
              title={watchlist.includes(r.symbol) ? 'Remove from watchlist' : 'Add to watchlist'}
              onClick={(e) => {
                e.stopPropagation();
                toggleWatch(r);
              }}
            >
              {watchlist.includes(r.symbol) ? '★' : '☆'}
            </button>
          </div>
        ))}
        {!shown.length && !loading && <div className="muted p-2">No matches. Press Enter to try “{q.toUpperCase()}” anyway.</div>}
      </div>
    </Modal>
  );
}
