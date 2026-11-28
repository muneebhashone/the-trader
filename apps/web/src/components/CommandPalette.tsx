import { useEffect, useMemo, useRef, useState } from 'react';
import { CATALOG, type Market } from '@trader/shared';
import { get } from '../lib/api';
import { S, savePrefsSoon, undoDrawing, useStore, type BottomTab, type RightTab } from '../lib/store';
import { openSymbol, replayControl } from '../lib/actions';

interface Item {
  id: string;
  group: 'Symbols' | 'Actions' | 'Go to';
  label: string;
  hint?: string;
  keys?: string;
  run: () => void;
}

const MARKET_LABEL: Record<Market, string> = { crypto: 'Crypto', forex: 'Forex', stock: 'Stock', commodity: 'Commodity' };

export function CommandPalette() {
  const open = useStore((s) => s.palette);
  if (!open) return null;
  return <Palette onClose={() => S().set({ palette: false })} />;
}

function Palette({ onClose }: { onClose: () => void }) {
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const [remote, setRemote] = useState<{ symbol: string; name: string; market: Market }[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const replay = useStore((s) => s.replay);
  const theme = useStore((s) => s.theme);
  useEffect(() => inputRef.current?.focus(), []);

  useEffect(() => {
    if (q.trim().length < 2) return setRemote([]);
    const h = setTimeout(() => get<typeof remote>(`/search?q=${encodeURIComponent(q)}`).then(setRemote).catch(() => {}), 200);
    return () => clearTimeout(h);
  }, [q]);

  const actions: Item[] = useMemo(() => {
    const goBottom = (t: BottomTab) => () => S().set({ bottomTab: t, focus: false, bottomHeight: Math.max(S().bottomHeight, 230) });
    const goRight = (t: RightTab) => () => (S().set({ rightTab: t, focus: false }), savePrefsSoon());
    const list: Item[] = [
      { id: 'focus', group: 'Actions', label: 'Toggle focus mode', hint: 'Chart only, no distractions', keys: 'Shift F', run: () => S().set({ focus: !S().focus }) },
      {
        id: 'theme',
        group: 'Actions',
        label: `Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`,
        run: () => {
          const t = S().theme === 'dark' ? 'light' : 'dark';
          document.documentElement.dataset.theme = t;
          S().set({ theme: t });
          savePrefsSoon();
        },
      },
      { id: 'l1', group: 'Actions', label: 'Layout: 1 chart', run: () => (S().set({ layout: 1, activeChart: 0 }), savePrefsSoon()) },
      { id: 'l2', group: 'Actions', label: 'Layout: 2 charts', run: () => (S().set({ layout: 2 }), savePrefsSoon()) },
      { id: 'l4', group: 'Actions', label: 'Layout: 4 charts', run: () => (S().set({ layout: 4 }), savePrefsSoon()) },
      { id: 'undo', group: 'Actions', label: 'Undo last drawing', keys: 'Ctrl Z', run: undoDrawing },
      ...(replay
        ? [
            { id: 'rp-play', group: 'Actions' as const, label: replay.playing ? 'Pause replay' : 'Play replay', keys: 'Space', run: () => replayControl(replay.playing ? 'pause' : 'play') },
            { id: 'rp-stop', group: 'Actions' as const, label: 'Exit replay', run: () => replayControl('stop') },
          ]
        : []),
      { id: 'g-lab', group: 'Go to', label: 'Strategy Lab — backtest a strategy', hint: 'Backtest · optimise · walk-forward', run: () => S().set({ backtestOpen: true }) },
      { id: 'g-options', group: 'Go to', label: 'Options & futures', hint: 'Chain · smile · curve · payoff · paper options', run: () => S().set({ optionsOpen: true }) },
      { id: 'g-edge', group: 'Go to', label: 'Edge library — unfair advantages', hint: 'Mechanism, exploit, decay, risk', run: () => S().set({ edgeOpen: true }) },
      { id: 'g-trade', group: 'Go to', label: 'Order ticket', run: goRight('trade') },
      { id: 'g-learn', group: 'Go to', label: 'Lessons', run: goRight('learn') },
      { id: 'g-coach', group: 'Go to', label: 'Coach', run: goRight('coach') },
      { id: 'g-book', group: 'Go to', label: 'Order book', run: goRight('book') },
      { id: 'g-pos', group: 'Go to', label: 'Positions', run: goBottom('positions') },
      { id: 'g-ord', group: 'Go to', label: 'Working orders', run: goBottom('orders') },
      { id: 'g-hist', group: 'Go to', label: 'Trade history', run: goBottom('history') },
      { id: 'g-jour', group: 'Go to', label: 'Journal', run: goBottom('journal') },
      { id: 'g-stats', group: 'Go to', label: 'Performance stats', run: goBottom('stats') },
      { id: 'g-acc', group: 'Go to', label: 'Account & settings', run: goBottom('account') },
    ];
    return list;
  }, [replay, theme]);

  const items: Item[] = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const match = (s: string) => !needle || s.toLowerCase().includes(needle);
    const local = CATALOG.filter((i) => match(i.symbol) || match(i.name) || match(i.display));
    const seen = new Set(local.map((i) => i.symbol));
    const syms: Item[] = [
      ...local.map((i) => ({ symbol: i.symbol, name: i.name, market: i.market })),
      ...remote.filter((r) => !seen.has(r.symbol)),
    ]
      .slice(0, needle ? 12 : 6)
      .map((r) => ({ id: `s:${r.symbol}`, group: 'Symbols' as const, label: r.symbol, hint: `${r.name} · ${MARKET_LABEL[r.market]}`, run: () => openSymbol(r.symbol) }));
    const acts = actions.filter((a) => match(a.label) || match(a.hint ?? ''));
    return needle && /^[a-z0-9=./]+$/i.test(needle) && !syms.length ? [...acts] : [...syms, ...acts];
  }, [q, remote, actions]);

  useEffect(() => setSel(0), [q]);
  useEffect(() => {
    listRef.current?.querySelector('.sel')?.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  const run = (it: Item | undefined) => {
    if (!it) return;
    onClose();
    it.run();
  };

  let lastGroup = '';
  return (
    <div className="backdrop fixed inset-0 z-[120] flex items-start justify-center pt-[14vh]" onMouseDown={onClose}>
      <div className="pop flex max-h-[62vh] w-[580px] max-w-[94vw] flex-col overflow-hidden" onMouseDown={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-3 px-4 py-3 hair-b">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--muted)" strokeWidth="2" strokeLinecap="round">
            <path d="M11 4a7 7 0 100 14 7 7 0 000-14zM20 20l-4-4" />
          </svg>
          <input
            ref={inputRef}
            className="flex-1 !border-none !bg-transparent !p-0 text-[15px] !shadow-none !outline-none"
            placeholder="Search symbols, actions, pages…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') onClose();
              if (e.key === 'ArrowDown') (e.preventDefault(), setSel((s) => Math.min(s + 1, items.length - 1)));
              if (e.key === 'ArrowUp') (e.preventDefault(), setSel((s) => Math.max(s - 1, 0)));
              if (e.key === 'Enter') run(items[sel] ?? (q.trim() ? { id: 'raw', group: 'Symbols', label: q, run: () => openSymbol(q.trim().toUpperCase()) } : undefined));
            }}
          />
          <span className="kbd">Esc</span>
        </div>
        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {items.map((it, i) => {
            const header = it.group !== lastGroup ? it.group : null;
            lastGroup = it.group;
            return (
              <div key={it.id}>
                {header && <div className="eyebrow px-2.5 pb-1 pt-2.5">{header}</div>}
                <button className={`menu-item ${i === sel ? 'sel' : ''}`} onMouseEnter={() => setSel(i)} onClick={() => run(it)}>
                  <span className={`text-[13px] ${it.group === 'Symbols' ? 'font-semibold' : ''}`}>{it.label}</span>
                  {it.hint && <span className="faint truncate text-[12px]">{it.hint}</span>}
                  {it.keys && <span className="kbd ml-auto">{it.keys}</span>}
                </button>
              </div>
            );
          })}
          {!items.length && <div className="muted p-4 text-center">Nothing found. Press Enter to open “{q.toUpperCase()}”.</div>}
        </div>
        <div className="faint flex gap-4 px-4 py-2 text-[11px] hair-t">
          <span>
            <span className="kbd">↑</span> <span className="kbd">↓</span> navigate
          </span>
          <span>
            <span className="kbd">Enter</span> open
          </span>
          <span className="ml-auto">Tip: start typing anywhere to jump to a symbol</span>
        </div>
      </div>
    </div>
  );
}
