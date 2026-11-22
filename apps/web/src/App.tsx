import { useEffect, useState } from 'react';
import { S, activeChartCfg, pushWatch, removeDrawing, savePrefsSoon, undoDrawing, useStore, type BottomTab, type RightTab, type Tool } from './lib/store';
import { replayControl } from './lib/actions';
import { post } from './lib/api';
import { TopBar } from './components/TopBar';
import { DrawingToolbar } from './components/DrawingToolbar';
import { ChartPane } from './chart/ChartPane';
import { Watchlist } from './components/Watchlist';
import { OrderPanel } from './components/OrderPanel';
import { OrderBook } from './components/OrderBook';
import { ReplayBar } from './components/ReplayBar';
import { SymbolSearch } from './components/SymbolSearch';
import { PositionsTab, OrdersTab } from './components/bottom/PositionsTab';
import { HistoryTab } from './components/bottom/HistoryTab';
import { JournalTab } from './components/bottom/JournalTab';
import { StatsTab } from './components/bottom/StatsTab';
import { AccountTab } from './components/bottom/AccountTab';
import { LearnPanel } from './components/learn/LearnPanel';
import { CoachPanel } from './components/learn/CoachPanel';
import { ensureGlossary } from './components/learn/Term';
import { Icons } from './components/icons';
import { ErrorBoundary } from './components/ErrorBoundary';

const TOOL_KEYS: Record<string, Tool> = { t: 'trend', h: 'hline', j: 'hray', v: 'vline', r: 'rect', c: 'channel', f: 'fib', l: 'long', s: 'short', x: 'text', m: 'measure' };

export function App() {
  const layout = useStore((s) => s.layout);
  const charts = useStore((s) => s.charts);
  const rightTab = useStore((s) => s.rightTab);
  const bottomTab = useStore((s) => s.bottomTab);
  const bottomHeight = useStore((s) => s.bottomHeight);
  const ready = useStore((s) => s.ready);
  const connected = useStore((s) => s.connected);
  const positions = useStore((s) => s.accounts[s.replay ? Object.values(s.accounts).find((a) => a.account.mode === 'replay')?.accountId ?? '' : s.activeAccountId]?.positions.length ?? 0);
  const orders = useStore((s) => s.accounts[s.replay ? Object.values(s.accounts).find((a) => a.account.mode === 'replay')?.accountId ?? '' : s.activeAccountId]?.orders.length ?? 0);
  const unread = useStore((s) => s.coach.messages.filter((m) => !m.read).length);
  const [search, setSearch] = useState<string | null>(null);

  useEffect(() => {
    pushWatch();
  }, [charts.map((c) => c.symbol).join(), layout]);

  useEffect(() => {
    ensureGlossary();
  }, []);

  // hotkeys
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)) return;
      const s = S();
      if (e.altKey && TOOL_KEYS[e.key.toLowerCase()]) {
        e.preventDefault();
        s.set({ tool: TOOL_KEYS[e.key.toLowerCase()], selectedDrawing: null });
        return;
      }
      if (e.key === 'Escape') return s.set({ tool: 'cursor', selectedDrawing: null });
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        return undoDrawing();
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && s.selectedDrawing) {
        const sym = activeChartCfg().symbol;
        const d = (s.drawings[sym] ?? []).find((x) => x.id === s.selectedDrawing);
        if (d) removeDrawing(d);
        else if (s.coach.annotations.some((a) => a.id === s.selectedDrawing)) post(`/coach/annotations/${s.selectedDrawing}/dismiss`).catch(() => {});
        return;
      }
      if (s.replay) {
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          return replayControl('step', e.shiftKey ? 10 : 1);
        }
        if (e.key === ' ') {
          e.preventDefault();
          return replayControl(s.replay.playing ? 'pause' : 'play');
        }
      }
      // TradingView-style: start typing a symbol anywhere
      if (!e.ctrlKey && !e.metaKey && !e.altKey && /^[a-zA-Z]$/.test(e.key)) {
        setSearch(e.key.toUpperCase());
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const setRight = (t: RightTab) => (S().set({ rightTab: t }), savePrefsSoon());
  const setBottom = (t: BottomTab) => {
    const s = S();
    if (s.bottomTab === t && s.bottomHeight <= 36) s.set({ bottomHeight: 230 });
    s.set({ bottomTab: t });
    savePrefsSoon();
  };
  const grid = layout === 1 ? 'grid-cols-1 grid-rows-1' : layout === 2 ? 'grid-cols-2 grid-rows-1' : 'grid-cols-2 grid-rows-2';
  const collapsed = bottomHeight <= 36;

  return (
    <div className="flex h-full flex-col">
      <TopBar onSearch={(q) => setSearch(q ?? '')} />
      {!connected && ready && <div className="py-0.5 text-center text-[12px]" style={{ background: 'var(--down)', color: '#fff' }}>Lost connection to the local server — reconnecting…</div>}
      {!ready && !connected && <div className="py-0.5 text-center text-[12px]" style={{ background: 'var(--warn)', color: '#000' }}>Connecting to the local server (npm run dev)…</div>}
      <div className="flex min-h-0 flex-1">
        <DrawingToolbar />
        <div className="flex min-w-0 flex-1 flex-col">
          <div className={`grid min-h-0 flex-1 gap-px ${grid}`} style={{ background: 'var(--border)' }}>
            {charts.slice(0, layout).map((c, i) => (
              <div key={c.id} className="min-h-0 min-w-0" style={{ background: 'var(--bg)' }}>
                <ErrorBoundary label="Chart">
                  <ChartPane index={i} />
                </ErrorBoundary>
              </div>
            ))}
          </div>
          <ReplayBar />
          <Resizer />
          <div className="panel flex shrink-0 flex-col" style={{ height: bottomHeight }}>
            <div className="bd flex items-center border-b px-1">
              {(
                [
                  ['positions', `Positions${positions ? ` (${positions})` : ''}`],
                  ['orders', `Orders${orders ? ` (${orders})` : ''}`],
                  ['history', 'History'],
                  ['journal', 'Journal'],
                  ['stats', 'Stats'],
                  ['account', 'Account'],
                ] as [BottomTab, string][]
              ).map(([k, label]) => (
                <button key={k} className={`tab ${bottomTab === k ? 'active' : ''}`} onClick={() => setBottom(k)}>
                  {label}
                </button>
              ))}
              <div className="ml-auto flex">
                <button className="icon-btn" title="Maximize" onClick={() => (S().set({ bottomHeight: Math.round(window.innerHeight * 0.62) }), savePrefsSoon())}>
                  {Icons.maximize}
                </button>
                <button className="icon-btn" title={collapsed ? 'Expand' : 'Collapse'} onClick={() => (S().set({ bottomHeight: collapsed ? 230 : 34 }), savePrefsSoon())}>
                  {collapsed ? Icons.chevronUp : Icons.chevronDown}
                </button>
              </div>
            </div>
            {!collapsed && (
              <div className="min-h-0 flex-1 overflow-auto">
                <ErrorBoundary key={bottomTab} label="Panel">
                {bottomTab === 'positions' && <PositionsTab />}
                {bottomTab === 'orders' && <OrdersTab />}
                {bottomTab === 'history' && <HistoryTab />}
                {bottomTab === 'journal' && <JournalTab />}
                {bottomTab === 'stats' && <StatsTab />}
                {bottomTab === 'account' && <AccountTab />}
                </ErrorBoundary>
              </div>
            )}
          </div>
        </div>
        <div className="panel bd flex w-[330px] shrink-0 flex-col border-l">
          <div className="h-[34%] min-h-[150px]">
            <Watchlist onAdd={() => setSearch('')} />
          </div>
          <div className="bd flex border-y">
            {(
              [
                ['trade', 'Trade'],
                ['book', 'Book'],
                ['learn', 'Learn'],
                ['coach', unread ? `Coach (${unread})` : 'Coach'],
              ] as [RightTab, string][]
            ).map(([k, label]) => (
              <button key={k} className={`tab flex-1 ${rightTab === k ? 'active' : ''} ${k === 'coach' && unread ? 'coach' : ''}`} onClick={() => setRight(k)}>
                {label}
              </button>
            ))}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            <ErrorBoundary key={rightTab} label="Panel">
            {rightTab === 'trade' && <OrderPanel />}
            {rightTab === 'book' && <OrderBook />}
            {rightTab === 'learn' && <LearnPanel />}
            {rightTab === 'coach' && <CoachPanel />}
            </ErrorBoundary>
          </div>
        </div>
      </div>
      {search !== null && <SymbolSearch initial={search} onClose={() => setSearch(null)} />}
      <Toasts />
    </div>
  );
}

function Resizer() {
  return (
    <div
      className="h-1 shrink-0 cursor-ns-resize"
      style={{ background: 'var(--border)' }}
      onPointerDown={(e) => {
        const startY = e.clientY;
        const start = S().bottomHeight;
        const move = (ev: PointerEvent) => S().set({ bottomHeight: Math.max(34, Math.min(window.innerHeight - 200, start - (ev.clientY - startY))) });
        const up = () => {
          window.removeEventListener('pointermove', move);
          savePrefsSoon();
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up, { once: true });
      }}
    />
  );
}

function Toasts() {
  const toasts = useStore((s) => s.toasts);
  const color = { info: 'var(--accent)', warn: 'var(--warn)', error: 'var(--down)', success: 'var(--up)', coach: 'var(--coach)' };
  return (
    <div className="pointer-events-none fixed bottom-4 right-[346px] z-[200] flex w-80 flex-col gap-2">
      {toasts.map((t) => (
        <div key={t.id} className="card pointer-events-auto text-[12px] shadow-lg" style={{ borderLeft: `3px solid ${color[t.level]}` }} onClick={() => S().set({ toasts: S().toasts.filter((x) => x.id !== t.id) })}>
          {t.title && <div className="font-semibold" style={{ color: color[t.level] }}>{t.title}</div>}
          <div>{t.message}</div>
        </div>
      ))}
    </div>
  );
}
