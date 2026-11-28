import { useEffect, useState } from 'react';
import { S, activeChartCfg, effectiveAccountId, pushWatch, removeDrawing, savePrefsSoon, undoDrawing, useStore, type BottomTab, type RightTab, type Tool } from './lib/store';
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
import { CommandPalette } from './components/CommandPalette';
import { StatusBar } from './components/StatusBar';
import { PositionsTab, OrdersTab } from './components/bottom/PositionsTab';
import { RiskTab } from './components/bottom/RiskTab';
import { RunsTab } from './components/bottom/RunsTab';
import { HistoryTab } from './components/bottom/HistoryTab';
import { JournalTab } from './components/bottom/JournalTab';
import { StatsTab } from './components/bottom/StatsTab';
import { AccountTab } from './components/bottom/AccountTab';
import { LearnPanel } from './components/learn/LearnPanel';
import { EdgeLibrary } from './components/edge/EdgeLibrary';
import { BacktestPanel } from './components/backtest/BacktestPanel';
import { OptionsPanel } from './components/options/OptionsPanel';
import { CoachPanel } from './components/learn/CoachPanel';
import { ensureGlossary } from './components/learn/Term';
import { Icons } from './components/icons';
import { ErrorBoundary } from './components/ErrorBoundary';

const TOOL_KEYS: Record<string, Tool> = { t: 'trend', h: 'hline', j: 'hray', v: 'vline', r: 'rect', c: 'channel', f: 'fib', l: 'long', s: 'short', x: 'text', m: 'measure' };
const GAP = 6;

export function App() {
  const layout = useStore((s) => s.layout);
  const charts = useStore((s) => s.charts);
  const rightTab = useStore((s) => s.rightTab);
  const bottomTab = useStore((s) => s.bottomTab);
  const bottomHeight = useStore((s) => s.bottomHeight);
  const focus = useStore((s) => s.focus);
  const ready = useStore((s) => s.ready);
  const connected = useStore((s) => s.connected);
  const positions = useStore((s) => s.accounts[effectiveAccountId(s)]?.positions.length ?? 0);
  const orders = useStore((s) => s.accounts[effectiveAccountId(s)]?.orders.length ?? 0);
  const unread = useStore((s) => s.coach.messages.filter((m) => !m.read).length);
  const edgeOpen = useStore((s) => s.edgeOpen);
  const backtestOpen = useStore((s) => s.backtestOpen);
  const optionsOpen = useStore((s) => s.optionsOpen);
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
      const s = S();
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        return s.set({ palette: !s.palette });
      }
      const el = e.target as HTMLElement;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)) return;
      if (s.palette) return;
      if (e.altKey && TOOL_KEYS[e.key.toLowerCase()]) {
        e.preventDefault();
        s.set({ tool: TOOL_KEYS[e.key.toLowerCase()], selectedDrawing: null });
        return;
      }
      if (e.shiftKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        return s.set({ focus: !s.focus });
      }
      if (e.key === 'Escape') return s.set({ tool: 'cursor', selectedDrawing: null, ...(s.focus && s.tool === 'cursor' && !s.selectedDrawing ? { focus: false } : {}) });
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
      if (!e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && /^[a-zA-Z]$/.test(e.key)) {
        setSearch(e.key.toUpperCase());
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const setRight = (t: RightTab) => (S().set({ rightTab: t }), savePrefsSoon());
  const setBottom = (t: BottomTab) => {
    const s = S();
    if (s.bottomHeight <= 44) s.set({ bottomHeight: 240 });
    s.set({ bottomTab: t });
    savePrefsSoon();
  };
  const grid = layout === 1 ? 'grid-cols-1 grid-rows-1' : layout === 2 ? 'grid-cols-2 grid-rows-1' : 'grid-cols-2 grid-rows-2';
  const collapsed = bottomHeight <= 44;

  return (
    <div className="flex h-full flex-col" style={{ background: 'var(--app)' }}>
      <TopBar onSearch={(q) => setSearch(q ?? '')} />
      {!connected && ready && <Banner tone="down">Lost connection to the local server — reconnecting…</Banner>}
      {!ready && !connected && <Banner tone="warn">Connecting to the local server… (is `npm run dev` running?)</Banner>}

      <div className="flex min-h-0 flex-1 px-1.5" style={{ gap: GAP }}>
        <DrawingToolbar />

        <div className="flex min-w-0 flex-1 flex-col">
          <div className={`grid min-h-0 flex-1 ${grid}`} style={{ gap: GAP }}>
            {charts.slice(0, layout).map((c, i) => (
              <div key={c.id} className="surface min-h-0 min-w-0">
                <ErrorBoundary label="Chart">
                  <ChartPane index={i} />
                </ErrorBoundary>
              </div>
            ))}
          </div>
          <ReplayBar />
          {!focus && (
            <>
              <Resizer />
              <div className="surface flex shrink-0 flex-col" style={{ height: bottomHeight }}>
                <div className="flex items-center px-2 hair-b">
                  {(
                    [
                      ['positions', 'Positions', positions],
                      ['orders', 'Orders', orders],
                      ['history', 'History', 0],
                      ['journal', 'Journal', 0],
                      ['stats', 'Stats', 0],
                      ['risk', 'Risk', 0],
                      ['runs', 'Runs', 0],
                      ['account', 'Account', 0],
                    ] as [BottomTab, string, number][]
                  ).map(([k, label, n]) => (
                    <button key={k} className={`tab ${bottomTab === k && !collapsed ? 'active' : ''}`} onClick={() => setBottom(k)}>
                      {label}
                      {n > 0 && <span className="count num">{n}</span>}
                    </button>
                  ))}
                  <div className="ml-auto flex">
                    <button className="icon-btn" title="Expand" onClick={() => (S().set({ bottomHeight: Math.round(window.innerHeight * 0.6) }), savePrefsSoon())}>
                      {Icons.maximize}
                    </button>
                    <button className="icon-btn" title={collapsed ? 'Open panel' : 'Minimise panel'} onClick={() => (S().set({ bottomHeight: collapsed ? 240 : 38 }), savePrefsSoon())}>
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
                      {bottomTab === 'risk' && <RiskTab />}
                      {bottomTab === 'runs' && <RunsTab />}
                      {bottomTab === 'account' && <AccountTab />}
                    </ErrorBoundary>
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        {!focus && (
          <div className="flex w-[340px] shrink-0 flex-col" style={{ gap: GAP }}>
            <div className="surface h-[36%] min-h-[170px]">
              <Watchlist onAdd={() => setSearch('')} />
            </div>
            <div className="surface flex min-h-0 flex-1 flex-col">
              <div className="flex px-2 hair-b">
                {(
                  [
                    ['trade', 'Trade'],
                    ['book', 'Book'],
                    ['learn', 'Learn'],
                    ['coach', 'Coach'],
                  ] as [RightTab, string][]
                ).map(([k, label]) => (
                  <button key={k} className={`tab flex-1 ${rightTab === k ? 'active' : ''}`} onClick={() => setRight(k)}>
                    {label}
                    {k === 'coach' && unread > 0 && (
                      <span className="count num" style={{ background: 'var(--coach-soft)', color: 'var(--coach)' }}>
                        {unread}
                      </span>
                    )}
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
        )}
      </div>

      <StatusBar />
      {search !== null && <SymbolSearch initial={search} onClose={() => setSearch(null)} />}
      <CommandPalette />
      {edgeOpen && <EdgeLibrary />}
      {backtestOpen && <BacktestPanel />}
      {optionsOpen && <OptionsPanel />}
      <Toasts />
      {focus && (
        <button className="toast fixed bottom-10 left-1/2 z-[150] -translate-x-1/2 px-3 py-1.5 text-[11.5px]" onClick={() => S().set({ focus: false })}>
          Focus mode · <span className="muted">Shift+F or Esc to exit</span>
        </button>
      )}
    </div>
  );
}

function Banner({ tone, children }: { tone: 'down' | 'warn'; children: React.ReactNode }) {
  return (
    <div className="mx-1.5 mb-1.5 rounded-[10px] px-3 py-1.5 text-center text-[12px] font-medium" style={{ background: `var(--${tone}-soft)`, color: `var(--${tone})` }}>
      {children}
    </div>
  );
}

function Resizer() {
  return (
    <div
      className="group flex h-[6px] shrink-0 cursor-ns-resize items-center justify-center"
      onPointerDown={(e) => {
        const startY = e.clientY;
        const start = S().bottomHeight;
        const move = (ev: PointerEvent) => S().set({ bottomHeight: Math.max(38, Math.min(window.innerHeight - 220, start - (ev.clientY - startY))) });
        const up = () => {
          window.removeEventListener('pointermove', move);
          savePrefsSoon();
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up, { once: true });
      }}
    >
      <div className="h-[3px] w-10 rounded-full opacity-0 transition-opacity group-hover:opacity-100" style={{ background: 'var(--border2)' }} />
    </div>
  );
}

function Toasts() {
  const toasts = useStore((s) => s.toasts);
  const color = { info: 'var(--accent)', warn: 'var(--warn)', error: 'var(--down)', success: 'var(--up)', coach: 'var(--coach)' };
  return (
    <div className="pointer-events-none fixed bottom-10 right-4 z-[200] flex w-[330px] flex-col gap-2">
      {toasts.map((t) => (
        <div key={t.id} className="toast pointer-events-auto flex cursor-pointer gap-2.5 px-3.5 py-3 text-[12px]" onClick={() => S().set({ toasts: S().toasts.filter((x) => x.id !== t.id) })}>
          <span className="dot mt-[5px]" style={{ background: color[t.level] }} />
          <div className="min-w-0">
            {t.title && <div className="mb-0.5 font-semibold">{t.title}</div>}
            <div style={{ color: 'var(--text2)' }}>{t.message}</div>
          </div>
        </div>
      ))}
    </div>
  );
}
