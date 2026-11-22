/**
 * Lesson check evaluation.
 *
 * `evaluateCheck` is pure: everything it needs arrives in a `CheckContext`.
 * `buildContext` gathers that context from the store plus a few module-level
 * caches the Learn panel feeds (trades, quiz answers, manual completions).
 */
import {
  type Candle,
  type Check,
  type Drawing,
  type DrawingType,
  type IndicatorConfig,
  type OrderType,
  type Trade,
  lastSwing,
  resolveInstrument,
} from '@trader/shared';
import { S, activeChartCfg, chartBars, effectiveAccountId, type ChartConfig, type LessonBaseline } from '../lib/store';
import type { OrderLogEntry, PositionView, ReplayState } from '../lib/types';

export interface CheckContext {
  lessonId: string;
  chart: ChartConfig;
  bars: Candle[];
  /** user drawings on the active chart's symbol created since the baseline */
  drawings: Drawing[];
  /** orders placed since the baseline */
  orders: OrderLogEntry[];
  positions: PositionView[];
  equity: number;
  /** all known trades (live + replay accounts); "new" ones are filtered via baseline.tradeIds */
  trades: Trade[];
  replay: ReplayState | null;
  baseline: LessonBaseline | null;
  quizAnswers: Record<string, number>;
  manualDone: boolean;
}

export interface CheckResult {
  done: boolean;
  progress?: string;
}

// ------------------------------------------------------------------ module caches fed by the panel

let tradesCache: Trade[] = [];
const quizAnswers: Record<string, number> = {};
const manualDone = new Set<string>();

export function setCheckTrades(trades: Trade[]) {
  tradesCache = trades;
}
export function getCheckTrades(): Trade[] {
  return tradesCache;
}
export function setQuizAnswer(lessonId: string, answer: number) {
  quizAnswers[lessonId] = answer;
}
export function getQuizAnswer(lessonId: string): number | undefined {
  return quizAnswers[lessonId];
}
export function setManualDone(lessonId: string, done = true) {
  if (done) manualDone.add(lessonId);
  else manualDone.delete(lessonId);
}

/** Snapshot the store into a CheckContext for the active lesson. */
export function buildContext(override: Partial<CheckContext> = {}): CheckContext {
  const s = S();
  const chart = activeChartCfg(s);
  const baseline = s.baseline;
  const lessonId = override.lessonId ?? s.activeLesson ?? baseline?.lessonId ?? '';
  const since = baseline && baseline.lessonId === lessonId ? baseline.time : 0;
  const baseIds = new Set(baseline?.drawingIds ?? []);
  const drawings = (s.drawings[chart.symbol] ?? []).filter(
    (d) => d.author !== 'coach' && !baseIds.has(d.id) && d.createdAt >= since - 2,
  );
  const orders = s.orderLog.filter((o) => o.time >= since - 1);
  const acc = s.accounts[effectiveAccountId(s)];
  return {
    lessonId,
    chart,
    bars: chartBars.get(chart.id) ?? [],
    drawings,
    orders,
    positions: acc?.positions ?? [],
    equity: acc?.summary.equity ?? 0,
    trades: tradesCache,
    replay: s.replay,
    baseline: baseline && baseline.lessonId === lessonId ? baseline : null,
    quizAnswers: { ...quizAnswers },
    manualDone: manualDone.has(lessonId),
    ...override,
  };
}

// ------------------------------------------------------------------ helpers

const asArray = <T,>(v: T | T[] | undefined): T[] | undefined => (v === undefined ? undefined : Array.isArray(v) ? v : [v]);
const fmtPct = (v: number) => `${v < 10 ? v.toFixed(2).replace(/\.?0+$/, '') : v.toFixed(1)}%`;
const fmtNum = (v: number) => (Math.abs(v) >= 100 ? v.toFixed(2) : v.toPrecision(5)).replace(/\.?0+$/, '');
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

function toolMatches(d: Drawing, tool: DrawingType | DrawingType[] | undefined) {
  const tools = asArray(tool);
  return !tools || tools.includes(d.type);
}

function drawingPrices(d: Drawing): number[] {
  if (!d.points.length) return [];
  if (d.type === 'hline' || d.type === 'hray') return [d.points[0].p];
  if (d.type === 'rect') return d.points.slice(0, 2).map((p) => p.p);
  return d.points.map((p) => p.p);
}

function resolveLevel(level: Check & { type: 'drawing_near_level' }, bars: Candle[]): number | undefined {
  const l = level.level;
  if (typeof l === 'number') return l;
  const p = lastSwing(bars, l === 'auto:last_swing_high' ? 'high' : 'low', 3, 3);
  return p?.price;
}

/** New trades = not present when the lesson baseline was taken. Without a baseline, everything counts. */
function newTrades(ctx: CheckContext): Trade[] {
  if (!ctx.baseline) return ctx.trades;
  const old = new Set(ctx.baseline.tradeIds);
  return ctx.trades.filter((t) => !old.has(t.id));
}

function orderRiskPct(o: OrderLogEntry): number | undefined {
  if (o.stopLoss === undefined || !o.refPrice || !o.equity) return undefined;
  const risk = Math.abs(o.refPrice - o.stopLoss) * o.qty * (o.usdPerQuote || 1);
  return (risk / o.equity) * 100;
}

function rr(entry: number, stop: number | undefined, tp: number | undefined): number | undefined {
  if (stop === undefined || tp === undefined || !entry) return undefined;
  const risk = Math.abs(entry - stop);
  if (risk <= 0) return undefined;
  return Math.abs(tp - entry) / risk;
}

interface TouchResult {
  touches: number;
  bars: number;
}

/** Count separate touches of a sloped line by bar lows (rising) or highs (falling). */
export function countTouches(d: Drawing, bars: Candle[], tolPct: number, direction?: 'up' | 'down'): TouchResult | null {
  if (d.points.length < 2) return null;
  const [a, b] = [...d.points.slice(0, 2)].sort((x, y) => x.t - y.t);
  if (a.t === b.t) return null;
  const slope = (b.p - a.p) / (b.t - a.t);
  if (direction === 'up' && slope <= 0) return null;
  if (direction === 'down' && slope >= 0) return null;
  const useLows = direction ? direction === 'up' : slope > 0;
  const end = d.type === 'trend' ? b.t : Infinity;
  let touches = 0;
  let lastIdx = -Infinity;
  let considered = 0;
  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    if (bar.time < a.t || bar.time > end) continue;
    considered++;
    const line = a.p + slope * (bar.time - a.t);
    if (line <= 0) continue;
    const px = useLows ? bar.low : bar.high;
    if ((Math.abs(px - line) / line) * 100 <= tolPct) {
      if (i - lastIdx >= 3) touches++;
      lastIdx = i;
    }
  }
  return { touches, bars: considered };
}

// ------------------------------------------------------------------ evaluator

export function evaluateCheck(check: Check, ctx: CheckContext): CheckResult {
  switch (check.type) {
    case 'drawing_exists': {
      const need = check.count ?? 1;
      const n = ctx.drawings.filter((d) => toolMatches(d, check.tool)).length;
      const what = asArray(check.tool)?.join('/') ?? 'drawing';
      return { done: n >= need, progress: need > 1 ? `${n}/${need} ${what}` : n ? `${what} drawn` : `No ${what} yet` };
    }

    case 'drawing_near_level': {
      if (!ctx.bars.length) return { done: false, progress: 'Waiting for chart data…' };
      const level = resolveLevel(check, ctx.bars);
      if (level === undefined || !level) return { done: false, progress: 'No swing found on the visible bars yet' };
      const tol = check.tolerance_pct ?? 0.5;
      const cands = ctx.drawings.filter((d) => toolMatches(d, check.tool));
      if (!cands.length) {
        const what = asArray(check.tool)?.join('/') ?? 'line';
        return { done: false, progress: `Draw a ${what}` };
      }
      let best = Infinity;
      for (const d of cands) for (const p of drawingPrices(d)) best = Math.min(best, (Math.abs(p - level) / level) * 100);
      if (best <= tol) return { done: true, progress: `Within ${fmtPct(best)} of the level` };
      return { done: false, progress: best === Infinity ? 'No usable drawing' : `Closest is ${fmtPct(best)} away — needs ≤ ${fmtPct(tol)}` };
    }

    case 'trendline_touches': {
      const need = check.min_touches ?? 3;
      const tol = check.tolerance_pct ?? 0.3;
      if (!ctx.bars.length) return { done: false, progress: 'Waiting for chart data…' };
      const lines = ctx.drawings.filter((d) => d.type === 'trend' || d.type === 'ray' || d.type === 'extended');
      if (!lines.length) return { done: false, progress: `Draw a ${check.direction === 'down' ? 'falling' : check.direction === 'up' ? 'rising' : ''} trendline`.replace('  ', ' ') };
      let best = 0;
      let wrongDir = 0;
      for (const d of lines) {
        const r = countTouches(d, ctx.bars, tol, check.direction);
        if (!r) {
          wrongDir++;
          continue;
        }
        best = Math.max(best, r.touches);
      }
      if (best >= need) return { done: true, progress: `${best} touches` };
      if (wrongDir === lines.length && check.direction) return { done: false, progress: `Line must slope ${check.direction === 'up' ? 'upward' : 'downward'}` };
      return { done: false, progress: `${best}/${need} touches` };
    }

    case 'indicator_added': {
      const match = (i: IndicatorConfig) =>
        i.type === check.indicator && (!check.params || Object.entries(check.params).every(([k, v]) => i.params?.[k] === v));
      const ok = ctx.chart.indicators.some(match);
      if (ok) return { done: true, progress: `${check.indicator.toUpperCase()} on chart` };
      const sameType = ctx.chart.indicators.some((i) => i.type === check.indicator);
      const want = check.params ? ` (${Object.entries(check.params).map(([k, v]) => `${k} ${v}`).join(', ')})` : '';
      return { done: false, progress: sameType ? `${check.indicator.toUpperCase()} needs settings${want}` : `Add ${check.indicator.toUpperCase()}${want}` };
    }

    case 'timeframe_is':
      return { done: ctx.chart.tf === check.tf, progress: ctx.chart.tf === check.tf ? `Timeframe ${check.tf}` : `Timeframe is ${ctx.chart.tf} — switch to ${check.tf}` };

    case 'chart_type_is':
      return { done: ctx.chart.chartType === check.chart, progress: ctx.chart.chartType === check.chart ? `Chart type ${check.chart}` : `Chart type is ${ctx.chart.chartType} — needs ${check.chart}` };

    case 'symbol_is': {
      const want = resolveInstrument(check.symbol).symbol;
      const ok = resolveInstrument(ctx.chart.symbol).symbol === want;
      return { done: ok, progress: ok ? `On ${want}` : `Open ${want}` };
    }

    case 'market_is': {
      const m = resolveInstrument(ctx.chart.symbol).market;
      return { done: m === check.market, progress: m === check.market ? `${ctx.chart.symbol} is ${m}` : `${ctx.chart.symbol} is ${m} — open a ${check.market} symbol` };
    }

    case 'order_placed': {
      const types = asArray(check.order_type);
      const ok = ctx.orders.filter(
        (o) =>
          o.status !== 'rejected' &&
          (!types || types.includes(o.type as OrderType)) &&
          (!check.side || o.side === check.side) &&
          (!check.with_stop || o.stopLoss !== undefined) &&
          (!check.with_tp || o.takeProfit !== undefined),
      );
      if (ok.length) return { done: true, progress: 'Order placed' };
      const parts = [check.side, types?.join('/').replace('_', '-'), 'order'].filter(Boolean).join(' ');
      const extra = [check.with_stop && 'stop loss', check.with_tp && 'take profit'].filter(Boolean).join(' + ');
      const near = ctx.orders.length ? ` (${plural(ctx.orders.length, 'order')} so far, none match)` : '';
      return { done: false, progress: `Place a ${parts}${extra ? ` with ${extra}` : ''}${near}` };
    }

    case 'order_has_stop': {
      const ok = ctx.orders.some((o) => o.stopLoss !== undefined) || ctx.positions.some((p) => p.stopLoss !== undefined);
      return { done: ok, progress: ok ? 'Stop loss set' : ctx.orders.length || ctx.positions.length ? 'No stop loss yet' : 'Place an order with a stop loss' };
    }

    case 'risk_below_pct': {
      const limit = check.pct * 1.02;
      const risks: number[] = [];
      for (const o of ctx.orders) {
        const r = orderRiskPct(o);
        if (r !== undefined && r > 0) risks.push(r);
      }
      for (const p of ctx.positions) {
        if (p.stopLoss !== undefined && p.initialRisk && p.initialRisk > 0 && ctx.equity > 0) risks.push((p.initialRisk / ctx.equity) * 100);
      }
      if (!risks.length) return { done: false, progress: `Place an order with a stop loss (risk ≤ ${fmtPct(check.pct)})` };
      const ok = risks.find((r) => r <= limit);
      if (ok !== undefined) return { done: true, progress: `Risk ${fmtPct(ok)} ≤ ${fmtPct(check.pct)}` };
      return { done: false, progress: `Risk ${fmtPct(Math.min(...risks))} — needs ≤ ${fmtPct(check.pct)}` };
    }

    case 'rr_at_least': {
      const rrs: number[] = [];
      for (const o of ctx.orders) {
        const v = rr(o.refPrice, o.stopLoss, o.takeProfit);
        if (v !== undefined) rrs.push(v);
      }
      for (const p of ctx.positions) {
        const v = rr(p.avgPrice, p.stopLoss, p.takeProfit);
        if (v !== undefined) rrs.push(v);
      }
      if (!rrs.length) return { done: false, progress: 'Needs an order or position with both stop loss and take profit' };
      const best = Math.max(...rrs);
      const ok = best >= check.rr - 0.02;
      return { done: ok, progress: ok ? `R:R 1:${best.toFixed(2)}` : `Best R:R 1:${best.toFixed(2)} — needs ≥ 1:${check.rr}` };
    }

    case 'position_opened': {
      const pos = ctx.positions.some((p) => !check.side || p.side === check.side);
      const tr = newTrades(ctx).some((t) => !check.side || t.side === check.side);
      const ok = pos || tr;
      return { done: ok, progress: ok ? `${check.side ? `${check.side[0].toUpperCase()}${check.side.slice(1)} p` : 'P'}osition opened` : `Open a ${check.side ?? ''} position`.replace('  ', ' ') };
    }

    case 'trade_count': {
      const n = newTrades(ctx).filter((t) => t.status === 'closed' && (!check.mode || t.mode === check.mode)).length;
      return { done: n >= check.count, progress: `${Math.min(n, check.count)}/${check.count} closed ${check.mode ?? ''} trades`.replace('  ', ' ') };
    }

    case 'trades_with_rules': {
      const want = check.symbol ? resolveInstrument(check.symbol).symbol : undefined;
      const pool = newTrades(ctx).filter(
        (t) => t.status === 'closed' && (!check.mode || t.mode === check.mode) && (!want || resolveInstrument(t.symbol).symbol === want),
      );
      const fails = { stop: 0, risk: 0, rr: 0 };
      const good = pool.filter((t) => {
        let ok = true;
        if (check.require_stop && t.initialStop === undefined) {
          fails.stop++;
          ok = false;
        }
        if (check.max_risk_pct !== undefined) {
          const pct = t.initialRisk && t.equityAtOpen ? (t.initialRisk / t.equityAtOpen) * 100 : undefined;
          if (pct === undefined || pct <= 0 || pct > check.max_risk_pct * 1.02) {
            fails.risk++;
            ok = false;
          }
        }
        if (check.min_rr !== undefined) {
          const planned = rr(t.entryPrice, t.initialStop, t.takeProfit);
          const realized = t.rMultiple;
          if (!((realized !== undefined && realized >= check.min_rr) || (planned !== undefined && planned >= check.min_rr - 0.02))) {
            fails.rr++;
            ok = false;
          }
        }
        return ok;
      });
      const net = pool.reduce((a, t) => a + t.pnl, 0);
      const netOk = !check.net_positive || net > 0;
      const done = good.length >= check.count && netOk;
      const scope = [check.mode, want].filter(Boolean).join(' ');
      let progress = `${Math.min(good.length, check.count)}/${check.count} ${scope ? `${scope} ` : ''}trades meet the rules`;
      const why = [
        fails.stop && `${fails.stop} without stop`,
        fails.risk && `${fails.risk} risk > ${fmtPct(check.max_risk_pct ?? 0)}`,
        fails.rr && `${fails.rr} R:R < ${check.min_rr}`,
      ].filter(Boolean);
      if (why.length) progress += ` (${why.join(', ')})`;
      if (check.net_positive) progress += ` · net ${net >= 0 ? '+' : '−'}$${Math.abs(net).toFixed(2)}${netOk ? '' : ' (needs > 0)'}`;
      return { done, progress };
    }

    case 'replay_bars_advanced': {
      if (!ctx.replay) return { done: false, progress: `Start bar replay, then step ${check.count} bars` };
      const n =
        ctx.baseline?.replayId && ctx.replay.id === ctx.baseline.replayId
          ? ctx.replay.barsAdvanced - ctx.baseline.barsAdvanced
          : ctx.replay.barsAdvanced;
      const v = Math.max(0, n);
      return { done: v >= check.count, progress: `${Math.min(v, check.count)}/${check.count} bars` };
    }

    case 'replay_active':
      return { done: !!ctx.replay, progress: ctx.replay ? `Replaying ${ctx.replay.symbol} ${ctx.replay.tf}` : 'Start bar replay' };

    case 'leverage_used': {
      const levs = [...ctx.orders.map((o) => o.leverage ?? 1), ...ctx.positions.map((p) => p.leverage)];
      const max = levs.length ? Math.max(...levs) : 0;
      const ok = max >= check.min;
      return { done: ok, progress: ok ? `Used ${max}x leverage` : levs.length ? `Max leverage ${max}x — needs ≥ ${check.min}x` : `Open a trade with ≥ ${check.min}x leverage` };
    }

    case 'quiz': {
      const a = ctx.quizAnswers[ctx.lessonId];
      const ok = a === check.answer;
      return { done: ok, progress: ok ? 'Correct' : a === undefined ? 'Answer the question' : 'Not quite — try again' };
    }

    case 'all_of': {
      const rs = check.checks.map((c) => evaluateCheck(c, ctx));
      const n = rs.filter((r) => r.done).length;
      const next = rs.find((r) => !r.done);
      return { done: n === rs.length, progress: n === rs.length ? 'All steps done' : `${n}/${rs.length} steps${next?.progress ? ` · ${next.progress}` : ''}` };
    }

    case 'manual':
      return { done: ctx.manualDone, progress: ctx.manualDone ? 'Marked done' : check.label ?? 'Mark done when finished' };

    default: {
      const never: never = check;
      return { done: false, progress: `Unknown check ${(never as { type: string }).type}` };
    }
  }
}

/** Human label for a check (used in the task box step list). */
export function describeCheck(check: Check): string {
  switch (check.type) {
    case 'drawing_exists':
      return `Draw ${check.count && check.count > 1 ? `${check.count}× ` : 'a '}${asArray(check.tool)?.join('/') ?? 'drawing'}`;
    case 'drawing_near_level':
      return `Line at ${typeof check.level === 'number' ? fmtNum(check.level) : check.level === 'auto:last_swing_high' ? 'last swing high' : 'last swing low'}`;
    case 'trendline_touches':
      return `${check.direction === 'down' ? 'Falling' : check.direction === 'up' ? 'Rising' : ''} trendline, ${check.min_touches ?? 3}+ touches`.trim();
    case 'indicator_added':
      return `Add ${check.indicator.toUpperCase()}${check.params ? ` (${Object.values(check.params).join(', ')})` : ''}`;
    case 'timeframe_is':
      return `Timeframe ${check.tf}`;
    case 'chart_type_is':
      return `Chart type ${check.chart}`;
    case 'symbol_is':
      return `Open ${check.symbol}`;
    case 'market_is':
      return `Open a ${check.market} symbol`;
    case 'order_placed':
      return `Place ${[check.side, asArray(check.order_type)?.join('/')].filter(Boolean).join(' ') || 'an'} order${check.with_stop ? ' with stop' : ''}${check.with_tp ? ' + TP' : ''}`;
    case 'order_has_stop':
      return 'Order has a stop loss';
    case 'risk_below_pct':
      return `Risk ≤ ${check.pct}% of equity`;
    case 'rr_at_least':
      return `Reward:risk ≥ ${check.rr}`;
    case 'position_opened':
      return `Open a ${check.side ?? ''} position`.replace('  ', ' ');
    case 'trade_count':
      return `Close ${plural(check.count, `${check.mode ? `${check.mode} ` : ''}trade`)}`;
    case 'trades_with_rules':
      return `${plural(check.count, 'trade')} by the rules`;
    case 'replay_bars_advanced':
      return `Replay ${check.count} bars`;
    case 'replay_active':
      return 'Start bar replay';
    case 'leverage_used':
      return `Use ≥ ${check.min}x leverage`;
    case 'quiz':
      return 'Answer the quiz';
    case 'all_of':
      return `${check.checks.length} steps`;
    case 'manual':
      return check.label ?? 'Mark done';
  }
}

/** First quiz inside a check tree, if any. */
export function findQuiz(check: Check): Extract<Check, { type: 'quiz' }> | undefined {
  if (check.type === 'quiz') return check;
  if (check.type === 'all_of') for (const c of check.checks) {
    const q = findQuiz(c);
    if (q) return q;
  }
  return undefined;
}

export function hasManual(check: Check): Extract<Check, { type: 'manual' }> | undefined {
  if (check.type === 'manual') return check;
  if (check.type === 'all_of') for (const c of check.checks) {
    const q = hasManual(c);
    if (q) return q;
  }
  return undefined;
}
