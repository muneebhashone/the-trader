import { create } from 'zustand';
import {
  type Candle,
  type ChartType,
  type Drawing,
  type DrawingType,
  type GlossaryEntry,
  type IndicatorConfig,
  type Lesson,
  type Mission,
  type Quote,
  type Scenario,
  DEFAULT_WATCHLIST,
  uid,
} from '@trader/shared';
import { del, get, put, socket } from './api';
import type { AccountView, CoachState, FeedStatus, OrderLogEntry, ReplayState, Toast } from './types';

export interface ChartConfig {
  id: string;
  symbol: string;
  tf: string;
  chartType: ChartType;
  indicators: IndicatorConfig[];
  visibleProfile?: boolean;
}

export type Tool = 'cursor' | DrawingType | 'eraser';
export type RightTab = 'trade' | 'book';
/** desk: the book, risk, today and research on one screen (home); chart: the trading screen */
export type View = 'desk' | 'chart';
export type BottomTab = 'positions' | 'orders' | 'history' | 'journal' | 'stats' | 'risk' | 'runs' | 'account';

export interface OrderDraft {
  side?: 'buy' | 'sell';
  type?: 'market' | 'limit' | 'stop';
  price?: number;
  stopLoss?: number;
  takeProfit?: number;
  nonce: number;
}

export interface LessonProgressRow {
  lessonId: string;
  status: 'started' | 'completed';
  startedAt?: number;
  completedAt?: number;
  attempts: number;
}

export interface LessonBaseline {
  lessonId: string;
  time: number;
  tradeIds: string[];
  replayId?: string;
  barsAdvanced: number;
  drawingIds: string[];
}

interface UiPrefs {
  view: View;
  charts: ChartConfig[];
  layout: 1 | 2 | 4;
  activeChart: number;
  theme: 'dark' | 'light';
  tz: string;
  rightTab: RightTab;
  bottomTab: BottomTab;
  bottomHeight: number;
  magnet: boolean;
  showSessions: boolean;
  showBidAsk: boolean;
}

interface State extends UiPrefs {
  ready: boolean;
  connected: boolean;
  quotes: Record<string, Quote>;
  accounts: Record<string, AccountView>;
  activeAccountId: string;
  replay: ReplayState | null;
  replayChartId: string | null;
  coach: CoachState;
  feeds: FeedStatus | null;
  watchlist: string[];
  drawings: Record<string, Drawing[]>;
  tool: Tool;
  selectedDrawing: string | null;
  toasts: Toast[];
  orderDraft: OrderDraft | null;
  orderLog: OrderLogEntry[];
  lessons: Lesson[];
  missions: Mission[];
  progress: LessonProgressRow[];
  activeLesson: string | null;
  baseline: LessonBaseline | null;
  glossary: GlossaryEntry[];
  scenarios: Scenario[];
  tradesVersion: number;
  undo: { type: 'add' | 'delete' | 'update'; drawing: Drawing; prev?: Drawing }[];
  /** chart-only mode: hides side and bottom panels */
  focus: boolean;
  palette: boolean;
  /** The unfair-advantage library overlay. */
  edgeOpen: boolean;
  /** Strategy Lab: backtest / optimise / walk-forward */
  backtestOpen: boolean;
  optionsOpen: boolean;
  /** bumped on every execution-algo event (TWAP/VWAP progress) */
  algosVersion: number;
  set: (p: Partial<State>) => void;
}

const defaultCharts = (): ChartConfig[] => [
  { id: 'c1', symbol: 'BTCUSDT', tf: '4h', chartType: 'candles', indicators: [{ id: 'i1', type: 'volume', params: {} }] },
  { id: 'c2', symbol: 'EURUSD', tf: '1h', chartType: 'candles', indicators: [] },
  { id: 'c3', symbol: 'XAUUSD', tf: '4h', chartType: 'candles', indicators: [] },
  { id: 'c4', symbol: 'SPY', tf: '1d', chartType: 'candles', indicators: [] },
];

export const useStore = create<State>((set) => ({
  ready: false,
  connected: false,
  quotes: {},
  accounts: {},
  activeAccountId: '',
  replay: null,
  replayChartId: null,
  coach: { annotations: [], missions: [], messages: [], errors: [] },
  feeds: null,
  watchlist: DEFAULT_WATCHLIST,
  drawings: {},
  tool: 'cursor',
  selectedDrawing: null,
  toasts: [],
  orderDraft: null,
  orderLog: [],
  lessons: [],
  missions: [],
  progress: [],
  activeLesson: null,
  baseline: null,
  glossary: [],
  scenarios: [],
  tradesVersion: 0,
  undo: [],
  focus: false,
  palette: false,
  edgeOpen: false,
  backtestOpen: false,
  optionsOpen: false,
  algosVersion: 0,
  charts: defaultCharts(),
  layout: 1,
  activeChart: 0,
  theme: 'dark',
  tz: 'Asia/Karachi',
  rightTab: 'trade',
  view: 'desk',
  bottomTab: 'positions',
  bottomHeight: 230,
  magnet: false,
  showSessions: true,
  showBidAsk: true,
  set: (p) => set(p),
}));

export const S = () => useStore.getState();

// ------------------------------------------------------------------ derived helpers

/** Replay account while replaying, otherwise the selected live account. */
export function effectiveAccountId(s = S()): string {
  if (s.replay) {
    const r = Object.values(s.accounts).find((a) => a.account.mode === 'replay');
    if (r) return r.accountId;
  }
  return s.activeAccountId;
}
export function useEffectiveAccount(): AccountView | undefined {
  return useStore((s) => s.accounts[effectiveAccountId(s)]);
}

export function activeChartCfg(s = S()): ChartConfig {
  return s.charts[Math.min(s.activeChart, s.layout - 1)] ?? s.charts[0];
}

export function updateChart(index: number, patch: Partial<ChartConfig>) {
  const charts = S().charts.map((c, i) => (i === index ? { ...c, ...patch } : c));
  S().set({ charts });
  savePrefsSoon();
}

/** Non-reactive registry of bars currently on each chart (for checkers & tools). */
export const chartBars = new Map<string, Candle[]>();

// ------------------------------------------------------------------ toasts

export function toast(message: string, level: Toast['level'] = 'info', title?: string) {
  const t: Toast = { id: uid('t'), level, message, title, time: Date.now() };
  S().set({ toasts: [...S().toasts.slice(-5), t] });
  setTimeout(() => S().set({ toasts: S().toasts.filter((x) => x.id !== t.id) }), level === 'error' ? 8000 : 5000);
}

// ------------------------------------------------------------------ prefs persistence

let prefTimer: ReturnType<typeof setTimeout> | null = null;
export function savePrefsSoon() {
  if (prefTimer) clearTimeout(prefTimer);
  prefTimer = setTimeout(() => {
    const s = S();
    const prefs: UiPrefs = {
      charts: s.charts,
      layout: s.layout,
      activeChart: s.activeChart,
      theme: s.theme,
      tz: s.tz,
      rightTab: s.rightTab,
      view: s.view,
      bottomTab: s.bottomTab,
      bottomHeight: s.bottomHeight,
      magnet: s.magnet,
      showSessions: s.showSessions,
      showBidAsk: s.showBidAsk,
    };
    put('/kv/prefs', prefs).catch(() => {});
    try {
      localStorage.setItem('trader:prefs', JSON.stringify(prefs));
    } catch {
      /* ignore */
    }
  }, 600);
}

export async function loadPrefs() {
  let prefs: Partial<UiPrefs> | null = null;
  try {
    prefs = await get<Partial<UiPrefs> | null>('/kv/prefs');
  } catch {
    /* offline */
  }
  if (!prefs) {
    try {
      prefs = JSON.parse(localStorage.getItem('trader:prefs') ?? 'null');
    } catch {
      prefs = null;
    }
  }
  if (prefs) {
    const charts = prefs.charts?.length === 4 ? prefs.charts : defaultCharts();
    S().set({ ...prefs, charts } as Partial<State>);
  }
  document.documentElement.dataset.theme = S().theme;
}

// ------------------------------------------------------------------ drawings

export async function loadDrawings(symbol: string) {
  const list = await get<Drawing[]>(`/drawings?symbol=${encodeURIComponent(symbol)}`);
  S().set({ drawings: { ...S().drawings, [symbol]: list } });
}

export function upsertDrawing(d: Drawing, recordUndo = true) {
  const s = S();
  const list = s.drawings[d.symbol] ?? [];
  const prev = list.find((x) => x.id === d.id);
  const next = prev ? list.map((x) => (x.id === d.id ? d : x)) : [...list, d];
  s.set({
    drawings: { ...s.drawings, [d.symbol]: next },
    undo: recordUndo ? [...s.undo.slice(-50), { type: prev ? 'update' : 'add', drawing: d, prev }] : s.undo,
  });
  put(`/drawings/${d.id}`, d).catch((e) => toast(`Could not save drawing: ${e.message}`, 'error'));
}

export function removeDrawing(d: Drawing, recordUndo = true) {
  const s = S();
  s.set({
    drawings: { ...s.drawings, [d.symbol]: (s.drawings[d.symbol] ?? []).filter((x) => x.id !== d.id) },
    selectedDrawing: s.selectedDrawing === d.id ? null : s.selectedDrawing,
    undo: recordUndo ? [...s.undo.slice(-50), { type: 'delete', drawing: d }] : s.undo,
  });
  del(`/drawings/${d.id}`).catch(() => {});
}

export function undoDrawing() {
  const s = S();
  const last = s.undo[s.undo.length - 1];
  if (!last) return;
  s.set({ undo: s.undo.slice(0, -1) });
  if (last.type === 'add') removeDrawing(last.drawing, false);
  else if (last.type === 'delete') upsertDrawing(last.drawing, false);
  else if (last.prev) upsertDrawing(last.prev, false);
}

// ------------------------------------------------------------------ watch symbols

export function pushWatch() {
  const s = S();
  const syms = new Set<string>(s.watchlist);
  for (const c of s.charts.slice(0, s.layout)) syms.add(c.symbol);
  socket.sendPersistent('watch', { t: 'watch', symbols: [...syms] });
}
