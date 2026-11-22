import type { Trade } from './types.ts';
import { zonedParts, DEFAULT_TZ } from './time.ts';

export interface GroupStat {
  key: string;
  trades: number;
  wins: number;
  winRate: number;
  netPnl: number;
  avgR: number | null;
}

export interface Stats {
  trades: number;
  wins: number;
  losses: number;
  breakeven: number;
  winRate: number;
  netPnl: number;
  grossProfit: number;
  grossLoss: number;
  fees: number;
  swap: number;
  avgWin: number;
  avgLoss: number;
  largestWin: number;
  largestLoss: number;
  profitFactor: number | null;
  expectancy: number; // $ per trade
  avgR: number | null;
  expectancyR: number | null;
  tradesWithR: number;
  maxDrawdown: number; // $
  maxDrawdownPct: number;
  avgHoldSec: number;
  longestWinStreak: number;
  longestLossStreak: number;
  stopUsageRate: number;
  flagCounts: Record<string, number>;
  equityCurve: { time: number; equity: number }[];
  bySymbol: GroupStat[];
  bySetup: GroupStat[];
  byWeekday: GroupStat[];
  byHour: GroupStat[];
  bySide: GroupStat[];
}

function group(trades: Trade[], keyFn: (t: Trade) => string): GroupStat[] {
  const m = new Map<string, Trade[]>();
  for (const t of trades) {
    const k = keyFn(t);
    if (!m.has(k)) m.set(k, []);
    m.get(k)!.push(t);
  }
  return [...m.entries()].map(([key, ts]) => {
    const wins = ts.filter((t) => t.pnl > 0).length;
    const rs = ts.filter((t) => t.rMultiple !== undefined && t.rMultiple !== null).map((t) => t.rMultiple as number);
    return {
      key,
      trades: ts.length,
      wins,
      winRate: ts.length ? wins / ts.length : 0,
      netPnl: ts.reduce((a, t) => a + t.pnl, 0),
      avgR: rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : null,
    };
  });
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export function computeStats(
  allTrades: Trade[],
  startingBalance: number,
  setupOf: (tradeId: string) => string | undefined = () => undefined,
  tz = DEFAULT_TZ,
): Stats {
  const trades = allTrades.filter((t) => t.status === 'closed').sort((a, b) => (a.closedAt ?? 0) - (b.closedAt ?? 0));
  const wins = trades.filter((t) => t.pnl > 0);
  const losses = trades.filter((t) => t.pnl < 0);
  const grossProfit = wins.reduce((a, t) => a + t.pnl, 0);
  const grossLoss = losses.reduce((a, t) => a + t.pnl, 0);
  const netPnl = grossProfit + grossLoss;
  const rs = trades.filter((t) => typeof t.rMultiple === 'number').map((t) => t.rMultiple as number);

  let equity = startingBalance;
  let peak = equity;
  let maxDd = 0;
  let maxDdPct = 0;
  const curve = [{ time: trades[0]?.openedAt ?? 0, equity }];
  for (const t of trades) {
    equity += t.pnl;
    curve.push({ time: t.closedAt ?? t.openedAt, equity });
    peak = Math.max(peak, equity);
    const dd = peak - equity;
    if (dd > maxDd) maxDd = dd;
    if (peak > 0 && dd / peak > maxDdPct) maxDdPct = dd / peak;
  }

  let ws = 0,
    ls = 0,
    maxWs = 0,
    maxLs = 0;
  for (const t of trades) {
    if (t.pnl > 0) {
      ws++;
      ls = 0;
    } else if (t.pnl < 0) {
      ls++;
      ws = 0;
    }
    maxWs = Math.max(maxWs, ws);
    maxLs = Math.max(maxLs, ls);
  }

  const flagCounts: Record<string, number> = {};
  for (const t of trades) for (const f of t.flags) flagCounts[f] = (flagCounts[f] ?? 0) + 1;

  return {
    trades: trades.length,
    wins: wins.length,
    losses: losses.length,
    breakeven: trades.length - wins.length - losses.length,
    winRate: trades.length ? wins.length / trades.length : 0,
    netPnl,
    grossProfit,
    grossLoss,
    fees: trades.reduce((a, t) => a + t.fees, 0),
    swap: trades.reduce((a, t) => a + t.swap, 0),
    avgWin: wins.length ? grossProfit / wins.length : 0,
    avgLoss: losses.length ? grossLoss / losses.length : 0,
    largestWin: wins.length ? Math.max(...wins.map((t) => t.pnl)) : 0,
    largestLoss: losses.length ? Math.min(...losses.map((t) => t.pnl)) : 0,
    profitFactor: grossLoss < 0 ? grossProfit / -grossLoss : null,
    expectancy: trades.length ? netPnl / trades.length : 0,
    avgR: rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : null,
    expectancyR: rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : null,
    tradesWithR: rs.length,
    maxDrawdown: maxDd,
    maxDrawdownPct: maxDdPct,
    avgHoldSec: trades.length ? trades.reduce((a, t) => a + ((t.closedAt ?? t.openedAt) - t.openedAt), 0) / trades.length : 0,
    longestWinStreak: maxWs,
    longestLossStreak: maxLs,
    stopUsageRate: trades.length ? trades.filter((t) => t.initialStop !== undefined).length / trades.length : 0,
    flagCounts,
    equityCurve: curve,
    bySymbol: group(trades, (t) => t.symbol),
    bySetup: group(trades, (t) => setupOf(t.id) || 'untagged'),
    byWeekday: group(trades, (t) => WEEKDAYS[zonedParts(t.openedAt, tz).weekday]),
    byHour: group(trades, (t) => String(zonedParts(t.openedAt, tz).hour).padStart(2, '0') + ':00'),
    bySide: group(trades, (t) => t.side),
  };
}
