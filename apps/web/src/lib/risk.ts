import { resolveInstrument, type Quote } from '@trader/shared';
import type { AccountView } from './types';
import { usdPerQuote } from './money';

export interface RiskHud {
  equity: number;
  balance: number;
  unrealized: number;
  /** $ lost if every stop is hit from the current mark */
  openRisk: number;
  openRiskPct: number;
  /** positions with no stop loss: their risk is unbounded */
  unprotected: number;
  marginUsedPct: number;
  positions: number;
  /** % of starting balance gained/lost (all-time for this run) */
  runPct: number;
}

export function riskHud(acc: AccountView | undefined, quotes: Record<string, Quote>): RiskHud | null {
  if (!acc) return null;
  const s = acc.summary;
  let openRisk = 0;
  let unprotected = 0;
  for (const p of acc.positions) {
    if (p.stopLoss === undefined) {
      unprotected++;
      continue;
    }
    const inst = resolveInstrument(p.symbol);
    const loss = (p.side === 'long' ? p.mark - p.stopLoss : p.stopLoss - p.mark) * p.qty * usdPerQuote(inst, quotes);
    openRisk += Math.max(0, loss);
  }
  return {
    equity: s.equity,
    balance: s.balance,
    unrealized: s.unrealizedPnl,
    openRisk,
    openRiskPct: s.equity > 0 ? (openRisk / s.equity) * 100 : 0,
    unprotected,
    marginUsedPct: s.equity > 0 ? (s.usedMargin / s.equity) * 100 : 0,
    positions: acc.positions.length,
    runPct: s.startingBalance ? ((s.equity - s.startingBalance) / s.startingBalance) * 100 : 0,
  };
}
