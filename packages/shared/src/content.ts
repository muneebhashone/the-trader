/** Lesson / mission / coach file formats (shared by app, server, CLI and the coach skill). */
import type { DrawingPoint, DrawingType, IndicatorType, OrderType, Side, ChartType } from './types.ts';

export type LevelRef = number | 'auto:last_swing_high' | 'auto:last_swing_low';

export type Check =
  | { type: 'drawing_exists'; tool?: DrawingType | DrawingType[]; count?: number }
  | { type: 'drawing_near_level'; tool?: DrawingType | DrawingType[]; level: LevelRef; tolerance_pct?: number }
  | { type: 'trendline_touches'; min_touches?: number; tolerance_pct?: number; direction?: 'up' | 'down' }
  | { type: 'indicator_added'; indicator: IndicatorType; params?: Record<string, number> }
  | { type: 'timeframe_is'; tf: string }
  | { type: 'chart_type_is'; chart: ChartType }
  | { type: 'symbol_is'; symbol: string }
  | { type: 'market_is'; market: 'crypto' | 'forex' | 'stock' | 'commodity' }
  | { type: 'order_placed'; order_type?: OrderType | OrderType[]; side?: Side; with_stop?: boolean; with_tp?: boolean }
  | { type: 'order_has_stop' }
  | { type: 'risk_below_pct'; pct: number }
  | { type: 'rr_at_least'; rr: number }
  | { type: 'position_opened'; side?: 'long' | 'short' }
  | { type: 'trade_count'; count: number; mode?: 'live' | 'replay' }
  | { type: 'trades_with_rules'; count: number; symbol?: string; mode?: 'live' | 'replay'; max_risk_pct?: number; require_stop?: boolean; min_rr?: number; net_positive?: boolean }
  | { type: 'replay_bars_advanced'; count: number }
  | { type: 'replay_active' }
  | { type: 'leverage_used'; min: number }
  | { type: 'quiz'; question: string; options: string[]; answer: number; explanation?: string }
  | { type: 'all_of'; checks: Check[] }
  | { type: 'manual'; label?: string };

export interface LessonSetup {
  symbol?: string;
  tf?: string;
  chart?: ChartType;
  replay_from?: string; // ISO date
  indicators?: { type: IndicatorType; params?: Record<string, number> }[];
}

export interface Lesson {
  id: string;
  track: string;
  order: number;
  title: string;
  card: string; // one-paragraph glimpse (markdown allowed)
  visual?: string; // optional inline SVG or markdown snippet
  setup?: LessonSetup;
  task: string;
  check: Check;
  hint?: string;
  reveal?: string;
  deeper?: string; // markdown body (inline)
  minutes?: number;
  tags?: string[];
  source?: 'builtin' | 'coach';
}

export interface Mission extends Lesson {
  goal?: string;
  createdBy?: 'coach';
  createdAt?: string;
  expires?: string;
}

export interface CoachAnnotation {
  id: string;
  symbol: string;
  type: DrawingType | 'zone' | 'label';
  points: DrawingPoint[];
  text?: string;
  color?: string;
  createdAt?: string;
}

export interface CoachFeedback {
  id: string;
  tradeId: string;
  grade?: 'A' | 'B' | 'C' | 'D' | 'F';
  summary: string;
  good?: string[];
  improve?: string[];
  scores?: Record<string, number>; // rubric dimension -> 1..5
  createdAt?: string;
}

export interface CoachMessage {
  id: string;
  title?: string;
  body: string; // markdown
  createdAt?: string;
  level?: 'info' | 'praise' | 'warning';
}

export interface Scenario {
  id: string;
  title: string;
  symbol: string;
  tf: string;
  from: string;
  description: string;
  lesson: string;
  market: 'crypto' | 'forex' | 'stock' | 'commodity';
}

export interface GlossaryEntry {
  term: string;
  short: string;
  long?: string;
  aliases?: string[];
}

export const TRACKS = ['Foundations', 'Price Action', 'Indicators', 'Risk', 'Markets', 'Strategy', 'Psychology'] as const;
