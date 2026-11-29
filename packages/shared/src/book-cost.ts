export interface BookCostRung {
  notionalUsd: number;
  buyImpactBps: number | null;
  sellImpactBps: number | null;
}

/** Spread and additional VWAP impact beyond the best quote, in basis points. */
export interface BookCostCurve {
  halfSpreadBps: number;
  ladder: BookCostRung[];
}

export function bookImpactBps(curve: BookCostCurve, side: 'buy' | 'sell', notionalUsd: number): number | null {
  const key = side === 'buy' ? 'buyImpactBps' : 'sellImpactBps';
  let beforeUsd = 0;
  let beforeBps = 0;
  for (const rung of curve.ladder) {
    const impact = rung[key];
    if (impact === null) break;
    if (notionalUsd <= rung.notionalUsd) {
      const weight = (notionalUsd - beforeUsd) / (rung.notionalUsd - beforeUsd);
      return beforeBps + weight * (impact - beforeBps);
    }
    beforeUsd = rung.notionalUsd;
    beforeBps = impact;
  }
  return null;
}

export function lastMeasuredBookImpactBps(curve: BookCostCurve, side: 'buy' | 'sell'): number {
  const key = side === 'buy' ? 'buyImpactBps' : 'sellImpactBps';
  return curve.ladder.findLast(rung => rung[key] !== null)?.[key] ?? 0;
}

export function replaySpread(price: number, catalogSpread: number, override?: number, book?: BookCostCurve): number {
  return override ?? (book ? price * book.halfSpreadBps / 5000 : catalogSpread);
}
