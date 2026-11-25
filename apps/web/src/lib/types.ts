import type { Account, AccountSummary, CoachAnnotation, CoachMessage, Fill, Mission, Order, Trade } from '@trader/shared';

export interface PositionView {
  symbol: string;
  side: 'long' | 'short';
  qty: number;
  avgPrice: number;
  mark: number;
  unrealizedPnl: number;
  margin: number;
  leverage: number;
  openedAt: number;
  tradeId: string;
  fees: number;
  swap: number;
  stopLoss?: number;
  takeProfit?: number;
  slOrderId?: string;
  tpOrderId?: string;
  initialRisk?: number;
  rNow?: number;
}

export interface AccountView {
  accountId: string;
  account: Account & { run: number };
  summary: AccountSummary;
  positions: PositionView[];
  orders: Order[];
  time: number;
}

export interface ReplayState {
  id: string;
  symbol: string;
  tf: string;
  index: number;
  total: number;
  cursorTime: number;
  startTime: number;
  playing: boolean;
  speed: number;
  barsAdvanced: number;
  ended: boolean;
  intrabar?: { tf: string; realBars: number; syntheticBars: number };
}

export interface CoachState {
  annotations: CoachAnnotation[];
  missions: Mission[];
  messages: (CoachMessage & { read?: boolean })[];
  errors: { file: string; error: string; time: number }[];
}

export interface JournalNote {
  tradeId: string;
  setup?: string;
  reason?: string;
  emotion?: number;
  lesson?: string;
  notes?: string;
}

export interface TradeRow extends Trade {
  run: number;
  note: JournalNote | null;
  feedback: import('@trader/shared').CoachFeedback[];
  snapshots: { kind: string; path: string; time: number }[];
  fills?: Fill[];
}

export interface FeedStatus {
  providers: Record<string, { ok: boolean; lastError?: string; active: boolean }>;
  cryptoStream: string | null;
  binanceWs: boolean;
}

export interface OrderLogEntry {
  time: number; // wall clock seconds
  accountId: string;
  symbol: string;
  side: 'buy' | 'sell';
  type: string;
  qty: number;
  refPrice: number;
  stopLoss?: number;
  takeProfit?: number;
  leverage?: number;
  status: string;
  equity: number;
  usdPerQuote: number;
}

export interface Toast {
  id: string;
  level: 'info' | 'warn' | 'error' | 'success' | 'coach';
  title?: string;
  message: string;
  time: number;
}
