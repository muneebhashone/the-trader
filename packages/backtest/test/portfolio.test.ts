import { describe, expect, it } from 'vitest';
import type { Candle } from '@trader/shared';
import { crossSectionalMomentum, equalWeight, optimizePortfolio, riskParity, runPortfolioBacktest, pairsSpread, portfolioLookaheadAudit, walkForwardPortfolio, type PortfolioStrategy } from '../src/index.ts';

const DAY = 86400;
const T0 = Date.UTC(2022, 0, 3) / 1000; // a Monday
function series(n: number, drift: number, opts: { start?: number; weekdaysOnly?: boolean; vol?: number; seed?: number } = {}): Candle[] {
  let p = opts.start ?? 100;
  let a = opts.seed ?? 1;
  const rnd = () => ((a = (a * 16807) % 2147483647) / 2147483647) - 0.5;
  const out: Candle[] = [];
  for (let i = 0; i < n; i++) {
    const t = T0 + i * DAY;
    const wd = new Date(t * 1000).getUTCDay();
    if (opts.weekdaysOnly && (wd === 0 || wd === 6)) continue;
    const o = p;
    p = p * (1 + drift + (opts.vol ?? 0.01) * rnd());
    out.push({ time: t, open: o, high: Math.max(o, p) * 1.002, low: Math.min(o, p) * 0.998, close: p, volume: 1e9 });
  }
  return out;
}

describe('portfolio backtest', () => {
  it('pairs spread trades both legs and supports portfolio research modes', () => {
    const b = series(500, 0.0001, { seed: 47 });
    const a = b.map((c, i) => {
      const factor = Math.exp(0.025 * Math.sin(i * 1.37));
      return { ...c, open: c.open * factor, high: c.high * factor, low: c.low * factor, close: c.close * factor };
    });
    const data = { ETHUSDT: a, BTCUSDT: b };
    const params = { lookback: 30, entryZ: 1, exitZ: 0.3, gate: true, maxHoldBars: 10 };
    const opts = { tf: '1d', params, config: { slippage: 'off' as const, spread: 0 } };
    const r = runPortfolioBacktest(data, pairsSpread, opts);
    expect(r.weights.some(({ w }) => w.ETHUSDT * w.BTCUSDT < 0)).toBe(true);
    expect(r.plots.gateOpenShare.at(-1)!.value).toBeGreaterThan(0);
    expect(portfolioLookaheadAudit(data, pairsSpread, opts).ok).toBe(true);
    const search = { ...opts, space: { entryZ: [1, 1.5] }, minTrades: 0 };
    expect(optimizePortfolio(data, pairsSpread, search).trials.length).toBeGreaterThan(0);
    expect(walkForwardPortfolio(data, pairsSpread, { ...search, folds: 2 }).folds.length).toBeGreaterThan(0);
  });

  it('excludes the gap from the formation fit', () => {
    const b = series(100, 0, { seed: 47 });
    const a = b.map((c, i) => {
      const factor = Math.exp(0.025 * Math.sin(i * 1.37));
      return { ...c, open: c.open * factor, high: c.high * factor, low: c.low * factor, close: c.close * factor };
    });
    const changed = a.map((c, i) => i >= 95 && i < 99 ? { ...c, close: c.close * 1.2 } : c);
    const opts = { tf: '1d', params: { lookback: 30, formationGap: 5, refit: 1, gate: false } };
    const one = runPortfolioBacktest({ ETHUSDT: a, BTCUSDT: b }, pairsSpread, opts);
    const two = runPortfolioBacktest({ ETHUSDT: changed, BTCUSDT: b }, pairsSpread, opts);
    for (const plot of ['spreadZ', 'beta', 'adf']) expect(two.plots[plot].at(-1)!.value).toBeCloseTo(one.plots[plot].at(-1)!.value!, 10);
  });

  it('orders on a closed market wait for its next open (crypto 24/7 vs a weekday stock)', () => {
    const fills: { sym: string; wd: number }[] = [];
    const s: PortfolioStrategy = {
      name: 't',
      kind: 'portfolio',
      description: '',
      params: {},
      onRebalance(ctx) {
        // decide on Saturday's close: both symbols should be bought
        const d = new Date(ctx.time * 1000).getUTCDay();
        if (d === 0 && !ctx.state.done) {
          ctx.state.done = true;
          ctx.target({ BTCUSDT: 0.4, AAPL: 0.4 });
        }
        for (const v of ctx.all()) if (v.qty && !fills.some((f) => f.sym === v.symbol)) fills.push({ sym: v.symbol, wd: d });
      },
    };
    const r = runPortfolioBacktest({ BTCUSDT: series(30, 0), AAPL: series(30, 0, { weekdaysOnly: true }) }, s, { tf: '1d', config: { slippage: 'off', spread: 0 } });
    // decision at Sunday 00:00 (Saturday bar close): BTC fills at Sunday's open, AAPL waits for Monday
    const btc = r.trades.find((t) => t.symbol === 'BTCUSDT')!;
    const aapl = r.trades.find((t) => t.symbol === 'AAPL')!;
    expect(new Date(btc.openedAt * 1000).getUTCDay()).toBe(0);
    expect(new Date(aapl.openedAt * 1000).getUTCDay()).toBe(1);
  });

  it('stale symbols are visible as stale', () => {
    const ages: number[] = [];
    const s: PortfolioStrategy = {
      name: 't',
      kind: 'portfolio',
      description: '',
      params: {},
      onRebalance(ctx) {
        if (new Date(ctx.time * 1000).getUTCDay() === 0) ages.push(ctx.sym('AAPL').age);
      },
    };
    runPortfolioBacktest({ BTCUSDT: series(20, 0), AAPL: series(20, 0, { weekdaysOnly: true }) }, s, { tf: '1d' });
    expect(ages.length).toBeGreaterThan(0);
    expect(Math.min(...ages)).toBe(DAY); // Saturday close vs Friday's last stock bar
  });

  it('momentum holds the winner and avoids the loser', () => {
    const data = { UP: series(500, 0.002, { seed: 2 }), FLAT: series(500, 0, { seed: 3 }), DOWN: series(500, -0.002, { seed: 4 }) };
    const r = runPortfolioBacktest(data, crossSectionalMomentum, { tf: '1d', params: { top: 1, lookback: 63, skip: 0 } });
    const by = Object.fromEntries(r.bySymbol.map((b) => [b.symbol, b]));
    expect(by.UP.exposure).toBeGreaterThan(0.8);
    expect(by.DOWN.exposure).toBe(0);
    expect(r.metrics.totalReturn).toBeGreaterThan(0);
  });

  it('shares one account: equal weight across symbols is roughly the average', () => {
    const data = { A: series(300, 0.001, { seed: 5 }), B: series(300, -0.0005, { seed: 6 }) };
    const r = runPortfolioBacktest(data, equalWeight, { tf: '1d', config: { slippage: 'off', spread: 0 } });
    const last = r.equity[r.equity.length - 1];
    expect(r.metrics.endEquity).toBeGreaterThan(last.hold * 0.97);
    expect(r.metrics.endEquity).toBeLessThan(last.hold * 1.03);
    const w = r.weights[r.weights.length - 1].w;
    expect(w.A).toBeCloseTo(0.5, 6);
  });

  it('risk parity gives the calmer asset the bigger weight', () => {
    const data = { CALM: series(300, 0, { vol: 0.005, seed: 7 }), WILD: series(300, 0, { vol: 0.04, seed: 8 }) };
    const r = runPortfolioBacktest(data, riskParity, { tf: '1d', params: { targetVol: 0.5 } });
    const w = r.weights[r.weights.length - 1].w;
    expect(w.CALM).toBeGreaterThan(w.WILD * 4);
  });

  it('a rebalancing book is judged by its orders, not by the few positions it ever closes', () => {
    const data = { CALM: series(400, 0.0004, { vol: 0.005, seed: 7 }), WILD: series(400, 0.0002, { vol: 0.03, seed: 8 }) };
    const r = runPortfolioBacktest(data, riskParity, { tf: '1d', params: {} });
    expect(r.metrics.trades).toBeLessThan(10);
    expect(r.orders).toBeGreaterThan(10);
    const o = optimizePortfolio(data, riskParity, { tf: '1d', space: { window: [21, 42] }, minTrades: 10 });
    expect(o.best).not.toBeNull();
  });

  it('rotating a fully invested book sells first, so the buy is not refused for margin', () => {
    const s: PortfolioStrategy = {
      name: 't',
      kind: 'portfolio',
      description: '',
      params: {},
      onRebalance(ctx) {
        const d = Math.floor((ctx.time - T0) / DAY);
        if (d === 5) ctx.target({ A: 1 });
        if (d === 10) ctx.target({ B: 1 });
      },
    };
    const r = runPortfolioBacktest({ A: series(20, 0, { seed: 1 }), B: series(20, 0, { seed: 2 }) }, s, { tf: '1d', config: { slippage: 'off', spread: 0 } });
    expect(r.warnings.join(' ')).not.toMatch(/Insufficient margin/);
    const b = r.bySymbol.find((x) => x.symbol === 'B')!;
    expect(b.avgWeight).toBeGreaterThan(0.95);
  });
});
