/**
 * Coach analysis tools: fixed-range volume profile and liquidity pools.
 */
import { type Candle, atr, findPivots } from '@trader/shared';

export { volumeProfile, type VolumeProfile } from '@trader/shared';

export interface LiquidityPool {
  side: 'buy-side' | 'sell-side';
  price: number;
  /** number of swing points resting at this level (equal highs/lows = more stops) */
  touches: number;
  firstTime: number;
  lastTime: number;
  /** swept = price traded through it after it formed; rejected = the sweeping bar closed back inside */
  status: 'untouched' | 'swept-rejected' | 'swept-accepted';
  sweptAt?: number;
  sweepExtreme?: number;
  distance: number;
  distanceAtr: number;
}

/**
 * Liquidity pools: clusters of swing highs (buy-side: buy stops of shorts + breakout buy orders rest above)
 * and swing lows (sell-side: long stops rest below).
 */
export function liquidityPools(candles: Candle[], swing = 5, tolAtr = 0.3): { atr: number; last: number; pools: LiquidityPool[] } {
  const a = atr(candles, 14);
  const A = a[a.length - 1] ?? 0;
  const last = candles[candles.length - 1].close;
  const piv = findPivots(candles, swing, swing);
  const tol = A * tolAtr;
  const pools: LiquidityPool[] = [];
  for (const kind of ['high', 'low'] as const) {
    const pts = piv.filter((p) => p.kind === kind);
    const groups: { price: number; idx: number[]; times: number[] }[] = [];
    for (const p of pts) {
      const g = groups.find((x) => Math.abs(x.price - p.price) <= tol);
      if (g) {
        g.price = kind === 'high' ? Math.max(g.price, p.price) : Math.min(g.price, p.price);
        g.idx.push(p.index);
        g.times.push(p.time);
      } else groups.push({ price: p.price, idx: [p.index], times: [p.time] });
    }
    for (const g of groups) {
      const lastIdx = Math.max(...g.idx);
      let status: LiquidityPool['status'] = 'untouched';
      let sweptAt: number | undefined;
      let sweepExtreme: number | undefined;
      for (let i = lastIdx + 1; i < candles.length; i++) {
        const c = candles[i];
        const through = kind === 'high' ? c.high > g.price : c.low < g.price;
        if (!through) continue;
        sweptAt = c.time;
        sweepExtreme = kind === 'high' ? c.high : c.low;
        const closedBack = kind === 'high' ? c.close < g.price : c.close > g.price;
        // accepted if this bar or any later bar closes beyond
        let accepted = !closedBack;
        for (let j = i + 1; j < candles.length && !accepted; j++) accepted = kind === 'high' ? candles[j].close > g.price : candles[j].close < g.price;
        status = accepted ? 'swept-accepted' : 'swept-rejected';
        break;
      }
      pools.push({
        side: kind === 'high' ? 'buy-side' : 'sell-side',
        price: g.price,
        touches: g.idx.length,
        firstTime: Math.min(...g.times),
        lastTime: Math.max(...g.times),
        status,
        sweptAt,
        sweepExtreme,
        distance: g.price - last,
        distanceAtr: A ? (g.price - last) / A : 0,
      });
    }
  }
  pools.sort((p, q) => Math.abs(p.distance) - Math.abs(q.distance));
  return { atr: A, last, pools };
}
