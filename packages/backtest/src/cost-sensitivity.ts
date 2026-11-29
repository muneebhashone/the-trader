import type { Fill } from '@trader/shared';
import type { BacktestTrade, EquityPoint } from './types.ts';

export const COST_SENSITIVITY_NOTE = 'Cost-only sensitivity on the default execution path: signals, accepted fills and quantities are fixed. Fees and adverse execution are repriced; financing and reference fill prices are held fixed. Sensitivity Sharpe uses default-path volatility and capital to isolate cost drag.';

export class ExecutionCostSensitivity {
  private byTrade = new Map<string, { fees: number; adverse: number }>();
  private paid = 0;
  constructor(readonly multiplier: number) {}

  record(fill: Fill, usdPerQuote: number, position?: { tradeId: string; qty: number } | null) {
    if (this.multiplier === 1) return;
    const adverse = fill.liquidity === 'taker' && fill.mid !== undefined
      ? Math.max(0, (fill.side === 'buy' ? 1 : -1) * (fill.price - fill.mid)) * fill.qty * usdPerQuote : 0;
    const fee = Math.max(0, fill.fee);
    // A reversal emits one fill keyed to the closed trade. The remaining quantity opens a new trade.
    const flipped = position && position.tradeId !== fill.tradeId ? Math.abs(position.qty) / fill.qty : 0;
    this.attribute(fill.tradeId, fee * (1 - flipped), adverse * (1 - flipped));
    if (flipped && position) this.attribute(position.tradeId, fee * flipped, adverse * flipped);
    this.paid += fee + adverse;
  }

  private attribute(id: string, fees: number, adverse: number) {
    const sums = this.byTrade.get(id) ?? { fees: 0, adverse: 0 };
    sums.fees += fees;
    sums.adverse += adverse;
    this.byTrade.set(id, sums);
  }

  mark(point: EquityPoint, reference = point.equity) {
    point.equity = reference + (1 - this.multiplier) * this.paid;
    if (this.multiplier !== 1) point.referenceEquity = reference;
  }

  trades(closed: BacktestTrade[]) {
    for (const trade of closed) {
      const cost = this.byTrade.get(trade.id);
      if (!cost) continue;
      const change = (1 - this.multiplier) * (cost.fees + cost.adverse);
      trade.pnl += change;
      trade.grossPnl += (1 - this.multiplier) * cost.adverse;
      trade.fees -= (1 - this.multiplier) * cost.fees;
      trade.ret = trade.equityAtOpen > 0 ? trade.pnl / trade.equityAtOpen : 0;
      if (trade.initialRisk && trade.initialRisk > 0) trade.rMultiple = trade.pnl / trade.initialRisk;
    }
  }
}

/** Evaluated bar P&L / default-path capital. The first bar starts from the pre-trade balance. */
export function barReturn(point: EquityPoint, prev: EquityPoint | undefined, balance: number) {
  const ref = prev?.referenceEquity ?? prev?.equity ?? balance;
  const prevNet = prev?.equity ?? balance;
  return {
    net: ref > 0 ? (point.equity - prevNet) / ref : 0,
    reference: ref > 0 ? ((point.referenceEquity ?? point.equity) - ref) / ref : 0,
    compounded: prevNet > 0 ? point.equity / prevNet - 1 : 0,
  };
}
