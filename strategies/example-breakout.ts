/**
 * Your own strategy. Every .ts file in this folder with a default-exported Strategy shows up in
 * `npm run -s trader -- strategies` and in the app's Backtest tab. Files starting with _ are ignored.
 *
 *   npm run -s trader -- backtest example-breakout BTCUSDT 4h --from 2022-01-01 --audit
 *   npm run -s trader -- walkforward example-breakout BTCUSDT 4h --from 2020-01-01 --only lookback,squeeze
 *
 * Rules of the API:
 *  - onBar runs after each bar closes. ctx.close() is that bar; ctx.close(1) the one before. Nothing later.
 *  - buy()/sell()/exit() execute at the NEXT bar's open (gaps included). Stops and targets then fill
 *    intrabar through the same broker as the paper account: spread, fees, slippage, financing, stop-outs.
 *  - size with { stop, risk } (fraction of equity lost at the stop) or { notional } (fraction of equity).
 *  - ctx.ind.* are causal indicators. For your own, use ctx.ind.custom(name, candles => series) and run
 *    the backtest with --audit: it fails if the series repaints (changes its past when new bars arrive).
 *  - Params can be numbers (default), enum ({ type: 'enum', options: ['a', 'b'], default: 'a' }),
 *    or bool ({ type: 'bool', default: false }). The optimiser searches enum options and both booleans.
 *  - Declare assets: ['SPY'] to load another symbol. ctx.asset('SPY') exposes bars, OHLCV,
 *    highest/lowest and indicators, limited to bars closed by this bar's close. Check .bars first.
 *    These views are read-only; orders still trade the main symbol. See the pairs-zscore built-in.
 */
import type { Strategy } from '@trader/backtest';

type P = { lookback: number; squeeze: number; atrStop: number; rr: number };

const strategy: Strategy<P> = {
  name: 'example-breakout',
  description: 'Volatility-squeeze breakout: when the Bollinger width is in its lowest N% of the lookback, buy a close above the band. Stop in ATR, fixed reward:risk.',
  params: {
    lookback: { default: 100, min: 50, max: 200, step: 25, label: 'bars to rank the band width over' },
    squeeze: { default: 20, min: 10, max: 40, step: 5, label: 'width percentile that counts as a squeeze' },
    atrStop: { default: 1.5, min: 1, max: 3, step: 0.5, label: 'stop in ATR(14)' },
    rr: { default: 3, min: 1.5, max: 5, step: 0.5, label: 'target as a multiple of risk' },
  },
  warmup: (p) => p.lookback + 21,
  onBar(ctx) {
    const { lookback, squeeze, atrStop, rr } = ctx.params;
    if (ctx.position || ctx.pendingEntries) return;

    // custom causal series: Bollinger width as a fraction of price (value[i] uses bars <= i only)
    const width = (cs: readonly { close: number }[]) => {
      const out: (number | null)[] = [];
      for (let i = 0; i < cs.length; i++) {
        if (i < 19) {
          out.push(null);
          continue;
        }
        let s = 0;
        for (let j = i - 19; j <= i; j++) s += cs[j].close;
        const m = s / 20;
        let v = 0;
        for (let j = i - 19; j <= i; j++) v += (cs[j].close - m) ** 2;
        out.push((4 * Math.sqrt(v / 20)) / m);
      }
      return out;
    };
    const w = ctx.ind.custom('bbwidth', width);
    const bb = ctx.ind.bb(20, 2);
    const atr = ctx.ind.atr(14);
    if (w === null || !bb || atr === null) return;

    // percentile rank of today's width among the previous `lookback` widths
    let below = 0;
    let seen = 0;
    for (let k = 1; k <= lookback; k++) {
      const prev = ctx.ind.custom('bbwidth', width, k);
      if (prev === null) continue;
      seen++;
      if (prev < w) below++;
    }
    if (seen < lookback / 2) return;
    const wasSqueezed = (below / seen) * 100 <= squeeze;

    const c = ctx.close();
    ctx.plot('bbwidth', w);
    if (wasSqueezed && c > bb.upper) {
      const stop = c - atrStop * atr;
      ctx.buy({ stop, target: c + rr * (c - stop), tag: 'squeeze breakout' });
    }
  },
};

export default strategy;
