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

// ------------------------------------------------------------------ edge library
//
// The unfair-advantage library. Every entry answers the same four questions, which
// is what separates it from a list of "tips":
//   1. who actually holds this edge,
//   2. the mechanism (why the money exists),
//   3. how you exploit it *or* defend against it,
//   4. why it decays and what kills you.
// `tier` is accessibility, not quality: 1 = anyone can act on it today,
// 5 = you need a legal entity, a broker relationship, or a jurisdiction.

export type EdgeCategory = 'data' | 'structure' | 'access' | 'flows' | 'playbooks' | 'china' | 'russia' | 'illegal';
export type EdgeTier = 1 | 2 | 3 | 4 | 5;
export type EdgeHalfLife = 'permanent' | 'years' | 'months' | 'weeks' | 'fragile';

export interface EdgeSource {
  label: string;
  url?: string;
}

/** Live panels an edge maps onto, so the library can point at current data. */
export type EdgeLiveKey = 'cot' | 'threshold' | 'ftd' | 'psx';

export interface EdgeEntry {
  id: string;
  title: string;
  subtitle: string;
  category: EdgeCategory;
  tier: EdgeTier;
  markets: string[];
  /** Who holds this edge in practice. */
  who: string;
  /** The one-sentence version. */
  gist: string;
  /** Why the money exists — the plumbing. Markdown. */
  mechanism: string;
  /** What you actually do with it, or how you defend against it. Markdown. */
  exploit: string;
  /** Why the edge erodes. Markdown. */
  decay: string;
  /** How it kills you. Markdown. */
  risk: string;
  difficulty: 'low' | 'medium' | 'high' | 'extreme';
  capital: 'none' | 'small' | 'medium' | 'large' | 'institutional';
  halfLife: EdgeHalfLife;
  tags?: string[];
  sources?: EdgeSource[];
  /** Which Live signals panel(s) show this edge's data right now. */
  live?: EdgeLiveKey[];
}

export const EDGE_CATEGORIES: { id: EdgeCategory; label: string; blurb: string }[] = [
  { id: 'data', label: 'Data', blurb: 'Public information nobody bothers to read — filings, positioning, fails, factor returns.' },
  { id: 'structure', label: 'Structure', blurb: 'Market plumbing: order flow, dark pools, rebalances, gamma, borrow, auctions.' },
  { id: 'access', label: 'Access', blurb: 'Capital, instruments and venues you are not offered: private markets, leverage, locates.' },
  { id: 'flows', label: 'Flows', blurb: 'Reading the crowd: positioning, forced sellers, passive inflows, squeezes.' },
  { id: 'playbooks', label: 'Playbooks', blurb: 'The professional strategies whose edge is structural: basis, carry, vol premium, arb.' },
  { id: 'china', label: 'China', blurb: 'The most engineered equity market on earth — and the grey channels around it.' },
  { id: 'russia', label: 'Russia', blurb: 'A severed market: blocked assets, Type-C accounts, stablecoin rails, mirror trades.' },
  { id: 'illegal', label: 'Illegal: recognise and defend', blurb: 'Against the rules. Learn the footprints so you are not the victim or the exit liquidity, and the line so you never cross it.' },
];

export const EDGE_TIERS: { tier: EdgeTier; label: string; blurb: string }[] = [
  { tier: 1, label: 'Open', blurb: 'Free data or a public filing. You can act this week.' },
  { tier: 2, label: 'Craft', blurb: 'Needs real work: a script, a database, a model, patience.' },
  { tier: 3, label: 'Structural', blurb: 'Gated by venue, account type, or a relationship.' },
  { tier: 4, label: 'Capital', blurb: 'Gated by the size of your balance sheet or your mandate.' },
  { tier: 5, label: 'Jurisdiction', blurb: 'Gated by where you live, what entity you own, or which rail you use.' },
];
