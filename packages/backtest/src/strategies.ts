/**
 * Built-in strategies. Each is a well-known published system, written plainly so it doubles as an
 * example of the strategy API. None is presented as profitable: run them, then run walk-forward.
 */
import type { Strategy } from './types.ts';

const shortsSpec = { default: 0, min: 0, max: 1, step: 1, label: '1 = also trade the short side' };

export const buyAndHold: Strategy<{}> = {
  name: 'buy-and-hold',
  description: 'Buy on the first bar and hold. The benchmark every strategy has to beat after costs.',
  params: {},
  warmup: () => 1,
  onBar(ctx) {
    if (!ctx.position && !ctx.state.done) {
      ctx.buy({ notional: 1, tag: 'hold' });
      ctx.state.done = true;
    }
  },
};

type TrendParams = { fast: number; slow: number; shorts: number };
function stateTrend(kind: 'ema' | 'sma'): Strategy<TrendParams> {
  return {
    name: `${kind}-trend`, description: `State-based ${kind.toUpperCase()} trend: hold long above the slow average, optionally short below.`,
    params: {
      fast: { type: 'number', default: 20, min: 5, max: 50, step: 5 },
      slow: { type: 'number', default: 100, min: 50, max: 250, step: 25 },
      shorts: { type: 'number', ...shortsSpec },
    },
    warmup: p => Math.max(p.fast, p.slow) + 2,
    onBar(ctx) {
      const { fast, slow, shorts } = ctx.params;
      if (fast >= slow) return;
      const f = ctx.ind[kind](fast), s = ctx.ind[kind](slow);
      if (f === null || s === null) return;
      if (f > s && ctx.position?.side !== 'long') ctx.buy({ notional: 1, tag: 'trend long' });
      else if (f < s && ctx.position?.side !== 'short') {
        if (shorts) ctx.sell({ notional: 1, tag: 'trend short' });
        else if (ctx.position?.side === 'long') ctx.exit();
      }
    },
  };
}
export const emaTrend = stateTrend('ema');
export const smaTrend = stateTrend('sma');

export const smaCross: Strategy<{ fast: number; slow: number; atrStop: number; shorts: number }> = {
  name: 'sma-cross',
  description: 'Moving-average crossover: long when the fast SMA crosses above the slow, out (or short) on the cross back. ATR stop as a disaster stop.',
  params: {
    fast: { default: 20, min: 5, max: 50, step: 5, label: 'fast SMA length' },
    slow: { default: 100, min: 50, max: 250, step: 25, label: 'slow SMA length' },
    atrStop: { default: 3, min: 1, max: 6, step: 0.5, label: 'stop distance in ATR(14)' },
    shorts: shortsSpec,
  },
  warmup: (p) => Math.max(p.fast, p.slow) + 2,
  onBar(ctx) {
    const { fast, slow, atrStop, shorts } = ctx.params;
    if (fast >= slow) return;
    const f0 = ctx.ind.sma(fast);
    const s0 = ctx.ind.sma(slow);
    const f1 = ctx.ind.sma(fast, 1);
    const s1 = ctx.ind.sma(slow, 1);
    const a = ctx.ind.atr(14);
    if (f0 === null || s0 === null || f1 === null || s1 === null || a === null) return;
    const up = f1 <= s1 && f0 > s0;
    const down = f1 >= s1 && f0 < s0;
    const c = ctx.close();
    if (up) ctx.buy({ stop: c - atrStop * a, tag: 'cross up' });
    else if (down) {
      if (shorts) ctx.sell({ stop: c + atrStop * a, tag: 'cross down' });
      else if (ctx.position?.side === 'long') ctx.exit();
    }
  },
};

export const donchianBreakout: Strategy<{ entry: number; exit: number; atrStop: number; shorts: number }> = {
  name: 'donchian-breakout',
  description: 'Turtle-style channel breakout (Dennis/Eckhardt System 1): buy a close above the prior N-bar high, exit on a close below the prior M-bar low, 2N (ATR) stop.',
  params: {
    entry: { default: 20, min: 10, max: 60, step: 5, label: 'breakout channel length' },
    exit: { default: 10, min: 5, max: 30, step: 5, label: 'exit channel length' },
    atrStop: { default: 2, min: 1, max: 4, step: 0.5, label: 'stop distance in ATR(20)' },
    shorts: shortsSpec,
  },
  warmup: (p) => Math.max(p.entry, p.exit, 20) + 2,
  onBar(ctx) {
    const { entry, exit, atrStop, shorts } = ctx.params;
    const ch = ctx.ind.donchian(entry);
    const ex = ctx.ind.donchian(exit);
    const a = ctx.ind.atr(20);
    if (!ch || !ex || a === null) return;
    const c = ctx.close();
    const pos = ctx.position;
    if (pos?.side === 'long' && c < ex.lower) return ctx.exit();
    if (pos?.side === 'short' && c > ex.upper) return ctx.exit();
    if (!pos) {
      if (c > ch.upper) ctx.buy({ stop: c - atrStop * a, tag: `${entry}-bar high` });
      else if (shorts && c < ch.lower) ctx.sell({ stop: c + atrStop * a, tag: `${entry}-bar low` });
    }
  },
};

export const rsiReversion: Strategy<{ rsiLen: number; buyBelow: number; trend: number; exitSma: number; atrStop: number }> = {
  name: 'rsi2-reversion',
  description: "Connors RSI(2) pullback: in an uptrend (close above the 200 SMA) buy when RSI(2) is deeply oversold, sell on a close above the 5 SMA. Long only.",
  params: {
    rsiLen: { default: 2, min: 2, max: 5, step: 1, label: 'RSI length' },
    buyBelow: { default: 10, min: 5, max: 30, step: 5, label: 'buy when RSI is below' },
    trend: { default: 200, min: 100, max: 250, step: 50, label: 'trend filter SMA' },
    exitSma: { default: 5, min: 3, max: 10, step: 1, label: 'exit on a close above this SMA' },
    atrStop: { default: 3, min: 1.5, max: 5, step: 0.5, label: 'disaster stop in ATR(14)' },
  },
  warmup: (p) => p.trend + 2,
  onBar(ctx) {
    const { rsiLen, buyBelow, trend, exitSma, atrStop } = ctx.params;
    const r = ctx.ind.rsi(rsiLen);
    const t = ctx.ind.sma(trend);
    const x = ctx.ind.sma(exitSma);
    const a = ctx.ind.atr(14);
    if (r === null || t === null || x === null || a === null) return;
    const c = ctx.close();
    if (ctx.position) {
      if (c > x) ctx.exit();
      return;
    }
    if (c > t && r < buyBelow) ctx.buy({ stop: c - atrStop * a, tag: 'oversold in uptrend' });
  },
};

export const bollingerReversion: Strategy<{ len: number; mult: number; atrStop: number; shorts: number }> = {
  name: 'bollinger-reversion',
  description: 'Fade closes outside the Bollinger Bands back to the middle band. Works in ranges, bleeds in trends — the regime is the whole game.',
  params: {
    len: { default: 20, min: 10, max: 50, step: 5, label: 'band length' },
    mult: { default: 2, min: 1.5, max: 3, step: 0.25, label: 'band width in standard deviations' },
    atrStop: { default: 2, min: 1, max: 4, step: 0.5, label: 'stop beyond entry in ATR(14)' },
    shorts: shortsSpec,
  },
  warmup: (p) => p.len + 15,
  onBar(ctx) {
    const { len, mult, atrStop, shorts } = ctx.params;
    const b = ctx.ind.bb(len, mult);
    const a = ctx.ind.atr(14);
    if (!b || a === null) return;
    const c = ctx.close();
    const pos = ctx.position;
    if (pos) {
      if ((pos.side === 'long' && c >= b.middle) || (pos.side === 'short' && c <= b.middle)) ctx.exit();
      return;
    }
    if (c < b.lower) ctx.buy({ stop: c - atrStop * a, tag: 'below lower band' });
    else if (shorts && c > b.upper) ctx.sell({ stop: c + atrStop * a, tag: 'above upper band' });
  },
};

export const macdTrend: Strategy<{ fast: number; slow: number; signal: number; trend: number; atrStop: number; shorts: number }> = {
  name: 'macd-trend',
  description: 'MACD signal-line cross in the direction of the 200 EMA trend; exit on the opposite cross.',
  params: {
    fast: { default: 12, min: 6, max: 20, step: 2, label: 'MACD fast EMA' },
    slow: { default: 26, min: 20, max: 40, step: 2, label: 'MACD slow EMA' },
    signal: { default: 9, min: 5, max: 12, step: 1, label: 'signal EMA' },
    trend: { default: 200, min: 100, max: 250, step: 50, label: 'trend filter EMA' },
    atrStop: { default: 2.5, min: 1, max: 5, step: 0.5, label: 'stop in ATR(14)' },
    shorts: shortsSpec,
  },
  warmup: (p) => Math.max(p.trend, p.slow + p.signal) + 2,
  onBar(ctx) {
    const { fast, slow, signal, trend, atrStop, shorts } = ctx.params;
    if (fast >= slow) return;
    const m0 = ctx.ind.macd(fast, slow, signal);
    const m1 = ctx.ind.macd(fast, slow, signal, 1);
    const t = ctx.ind.ema(trend);
    const a = ctx.ind.atr(14);
    if (!m0 || !m1 || t === null || a === null) return;
    const c = ctx.close();
    const crossUp = m1.hist <= 0 && m0.hist > 0;
    const crossDown = m1.hist >= 0 && m0.hist < 0;
    const pos = ctx.position;
    if (pos?.side === 'long' && crossDown) ctx.exit();
    if (pos?.side === 'short' && crossUp) ctx.exit();
    if (!pos || (pos.side === 'long' && crossDown) || (pos.side === 'short' && crossUp)) {
      if (crossUp && c > t) ctx.buy({ stop: c - atrStop * a, tag: 'macd up, above trend' });
      else if (shorts && crossDown && c < t) ctx.sell({ stop: c + atrStop * a, tag: 'macd down, below trend' });
    }
  },
};

export const trendPullback: Strategy<{ fastEma: number; slowEma: number; pullEma: number; atrStop: number; rr: number }> = {
  name: 'trend-pullback',
  description: 'Discretionary-style setup made mechanical: in an EMA50 > EMA200 uptrend, buy the first close back above the EMA20 after a dip below it. Stop 1.5 ATR, fixed reward:risk target.',
  params: {
    fastEma: { default: 50, min: 20, max: 100, step: 10, label: 'trend fast EMA' },
    slowEma: { default: 200, min: 100, max: 300, step: 50, label: 'trend slow EMA' },
    pullEma: { default: 20, min: 10, max: 30, step: 5, label: 'pullback EMA' },
    atrStop: { default: 1.5, min: 1, max: 3, step: 0.5, label: 'stop in ATR(14)' },
    rr: { default: 2, min: 1, max: 4, step: 0.5, label: 'target as a multiple of risk' },
  },
  warmup: (p) => Math.max(p.slowEma, p.fastEma) + 2,
  onBar(ctx) {
    const { fastEma, slowEma, pullEma, atrStop, rr } = ctx.params;
    if (fastEma >= slowEma) return;
    const f = ctx.ind.ema(fastEma);
    const s = ctx.ind.ema(slowEma);
    const p0 = ctx.ind.ema(pullEma);
    const p1 = ctx.ind.ema(pullEma, 1);
    const a = ctx.ind.atr(14);
    if (f === null || s === null || p0 === null || p1 === null || a === null || ctx.position) return;
    const c = ctx.close();
    if (f > s && ctx.close(1) < p1 && c > p0) {
      const stop = c - atrStop * a;
      ctx.buy({ stop, target: c + rr * (c - stop), tag: 'pullback reclaim' });
    }
  },
};

/** Example pair uses SPY as the reference; hedge is a reserved placeholder: only the main symbol is traded. */
export const pairsZscore: Strategy<{ lookback: number; entryZ: number; exitZ: number; hedge: string }> = {
  name: 'pairs-zscore',
  description: 'Trade the main symbol against a rolling log-price regression on SPY; no hedge leg is placed.',
  assets: ['SPY'],
  params: {
    lookback: { default: 30, min: 20, max: 60, step: 10 },
    entryZ: { default: 2, min: 1, max: 3, step: 0.5 },
    exitZ: { default: 0.5, min: 0, max: 1, step: 0.5 },
    hedge: { type: 'enum', default: 'none', options: ['none'], label: 'reserved; no hedge leg' },
  },
  warmup: () => 1,
  onBar(ctx) {
    const a = ctx.asset('SPY');
    if (!a.bars || ctx.close() <= 0 || a.close() <= 0) return;
    const pairs = (ctx.state.pairs ??= []) as [number, number][];
    pairs.push([Math.log(a.close()), Math.log(ctx.close())]);
    if (pairs.length > ctx.params.lookback) pairs.shift();
    if (pairs.length < ctx.params.lookback || pairs.length < 2) return;
    const mx = pairs.reduce((s, p) => s + p[0], 0) / pairs.length;
    const my = pairs.reduce((s, p) => s + p[1], 0) / pairs.length;
    const variance = pairs.reduce((s, p) => s + (p[0] - mx) ** 2, 0);
    if (variance <= 1e-15) return;
    const beta = pairs.reduce((s, p) => s + (p[0] - mx) * (p[1] - my), 0) / variance;
    const spreads = pairs.map(([x, y]) => y - beta * x);
    const mean = spreads.reduce((s, x) => s + x, 0) / spreads.length;
    const sd = Math.sqrt(spreads.reduce((s, x) => s + (x - mean) ** 2, 0) / spreads.length);
    if (sd <= 1e-15) return;
    const z = (spreads[spreads.length - 1] - mean) / sd;
    ctx.plot('zscore', z);
    ctx.plot('beta', beta);
    if (ctx.position && Math.abs(z) <= ctx.params.exitZ) ctx.exit();
    else if (!ctx.position && z <= -ctx.params.entryZ) ctx.buy();
    else if (!ctx.position && z >= ctx.params.entryZ) ctx.sell();
  },
};

export const BUILTIN_STRATEGIES: Strategy<any>[] = [buyAndHold, emaTrend, smaTrend, smaCross, donchianBreakout, rsiReversion, bollingerReversion, macdTrend, trendPullback, pairsZscore];
