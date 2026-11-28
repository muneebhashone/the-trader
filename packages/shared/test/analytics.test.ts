import { describe, expect, it } from 'vitest';
import type { Candle, Fill } from '../src/types.ts';
import { benchmarkStats, blendLevels, buildFactorData, CRISES, factorAttribution, fillCost, invert, isLongTerm, ols, parseFrenchCsv, seededRng, solve, stressTest, taxLots, transactionCosts } from '../src/index.ts';

const DAY = 86400;
const T0 = Date.UTC(2020, 0, 6) / 1000; // a Monday

let fid = 0;
const fill = (p: Partial<Fill> & Pick<Fill, 'side' | 'qty' | 'price' | 'time'>): Fill => ({
  id: `f${++fid}`,
  accountId: 'a',
  orderId: `o${fid}`,
  symbol: 'XYZ',
  fee: 0,
  liquidity: 'taker',
  realizedPnl: 0,
  kind: 'entry',
  tradeId: 't',
  ...p,
});

describe('regression', () => {
  it('solves and inverts', () => {
    expect(solve([[2, 1], [1, 3]], [3, 5]).map((x) => +x.toFixed(10))).toEqual([0.8, 1.4]);
    const inv = invert([[4, 7], [2, 6]]);
    expect(inv[0][0]).toBeCloseTo(0.6);
    expect(inv[0][1]).toBeCloseTo(-0.7);
    expect(inv[1][0]).toBeCloseTo(-0.2);
    expect(inv[1][1]).toBeCloseTo(0.4);
  });

  it('OLS matches the hand-computed line and classical SE', () => {
    // x̄ = 3, ȳ = 6.12, Sxy = 19.6, Sxx = 10 → slope 1.96, intercept 0.24, SSR 0.072, se(slope) = √(0.024/10)
    const r = ols([2.2, 4.1, 6.3, 7.9, 10.1], [[1], [2], [3], [4], [5]], { lags: 0 });
    expect(r.beta[0]).toBeCloseTo(0.24, 10);
    expect(r.beta[1]).toBeCloseTo(1.96, 10);
    expect(r.se[1]).toBeCloseTo(Math.sqrt(0.024 / 10), 10);
    expect(r.r2).toBeCloseTo(1 - 0.072 / 38.488, 10);
  });

  it('recovers exact multi-factor coefficients; Newey–West runs', () => {
    const rnd = seededRng(3);
    const X = Array.from({ length: 300 }, () => [rnd() - 0.5, rnd() - 0.5]);
    const y = X.map(([a, b]) => 0.5 + 1.5 * a - 0.7 * b);
    const r = ols(y, X, { lags: 'auto' });
    expect(r.beta.map((v) => +v.toFixed(8))).toEqual([0.5, 1.5, -0.7]);
    expect(r.lags).toBe(5); // floor(4·3^(2/9))
    expect(r.r2).toBeCloseTo(1, 10);
  });
});

/** A level series from daily returns on consecutive days. */
const levels = (rets: number[], start = 0): Map<number, number> => {
  const m = new Map<number, number>();
  let v = 100;
  m.set(start, v);
  rets.forEach((r, i) => m.set(start + i + 1, (v *= 1 + r)));
  return m;
};

describe('benchmark stats', () => {
  it('a 2× levered copy has beta 2, zero alpha, capture 2', () => {
    const rnd = seededRng(5);
    const b = Array.from({ length: 300 }, () => (rnd() - 0.5) * 0.02);
    const s = benchmarkStats(levels(b.map((x) => 2 * x)), levels(b), 'B', 252)!;
    expect(s.beta).toBeCloseTo(2, 8);
    expect(s.alphaAnn).toBeCloseTo(0, 8);
    expect(s.correlation).toBeCloseTo(1, 8);
    expect(s.upCapture).toBeCloseTo(2, 8);
    expect(s.downCapture).toBeCloseTo(2, 8);
    // active = b, so TE = sd(b)·√252
    const m = b.reduce((a, x) => a + x, 0) / b.length;
    const sd = Math.sqrt(b.reduce((a, x) => a + (x - m) ** 2, 0) / (b.length - 1));
    expect(s.trackingError).toBeCloseTo(sd * Math.sqrt(252), 8);
  });

  it('aligns a 7-day series with a 5-day benchmark on common days', () => {
    // benchmark only on weekdays; strategy every day but identical to the benchmark on weekdays
    const bench = new Map<number, number>();
    const strat = new Map<number, number>();
    const rnd = seededRng(9);
    let v = 100;
    for (let d = 0; d < 200; d++) {
      v *= 1 + (rnd() - 0.5) * 0.02;
      strat.set(d, v);
      if (d % 7 < 5) bench.set(d, v);
    }
    const s = benchmarkStats(strat, bench, 'B')!;
    expect(s.beta).toBeCloseTo(1, 8);
    expect(s.trackingError).toBeCloseTo(0, 8);
  });

  it('blends levels by weight', () => {
    const a = levels([0.1, 0.1]);
    const b = levels([0, 0]);
    const x = blendLevels([{ levels: a, weight: 3 }, { levels: b, weight: 1 }]);
    expect(x.get(1)).toBeCloseTo(1.075);
    expect(x.get(2)).toBeCloseTo(1.075 * 1.075);
  });
});

describe('Fama–French attribution', () => {
  const ymd = (d: number) => new Date(d * DAY * 1000).toISOString().slice(0, 10).replace(/-/g, '');
  const day0 = Math.floor(Date.UTC(2015, 0, 2) / 1000 / DAY);
  const rnd = seededRng(21);
  const rows: { d: number; f: number[] }[] = [];
  for (let i = 0; i < 400; i++) {
    const d = day0 + i;
    if (new Date(d * DAY * 1000).getUTCDay() % 6 === 0) continue; // weekdays only
    rows.push({ d, f: [0, 0, 0, 0, 0, 0].map(() => +((rnd() - 0.5) * 2).toFixed(2)) });
  }
  const ff5 = `This file was created by CMPT_ME_BEME_OP_INV_RETS_DAILY.\n\n,Mkt-RF,SMB,HML,RMW,CMA,RF\n${rows.map((r) => `${ymd(r.d)},${r.f.slice(0, 5).map((x) => x.toFixed(2).padStart(7)).join(',')},   0.01`).join('\n')}\n\nCopyright 2026 Kenneth R. French\n`;
  const mom = `Missing data are indicated by -99.99 or -999.\n\n,Mom   \n${rows.map((r) => `${ymd(r.d)},${r.f[5].toFixed(2).padStart(7)}`).join('\n')}\n`;

  it('parses the French CSV format (percent → decimal)', () => {
    const p = parseFrenchCsv(ff5);
    expect(p.columns).toEqual(['Mkt-RF', 'SMB', 'HML', 'RMW', 'CMA', 'RF']);
    expect(p.rows.size).toBe(rows.length);
    expect(p.rows.get(rows[0].d)![0]).toBeCloseTo(rows[0].f[0] / 100, 12);
  });

  it('recovers alpha and loadings of a synthetic strategy', () => {
    const data = buildFactorData(ff5, mom);
    // excess return = 2bp/day + 1.2·MKT − 0.4·SMB + 0.3·MOM
    const lv = new Map<number, number>();
    let v = 100;
    lv.set(rows[0].d - 1, v);
    let prev = rows[0].d - 1;
    for (const r of rows) {
      if (r.d - prev > 4) lv.clear();
      const f = r.f.map((x) => x / 100);
      v *= 1 + 0.0001 + 0.0002 + 1.2 * f[0] - 0.4 * f[1] + 0.3 * f[5];
      lv.set(r.d, v);
      prev = r.d;
    }
    const a = factorAttribution(lv, data)!;
    expect(a.alphaAnn).toBeCloseTo(0.0002 * 252, 6);
    const L = Object.fromEntries(a.loadings.map((l) => [l.factor, l.beta]));
    expect(L.MKT).toBeCloseTo(1.2, 6);
    expect(L.SMB).toBeCloseTo(-0.4, 6);
    expect(L.MOM).toBeCloseTo(0.3, 6);
    expect(L.HML).toBeCloseTo(0, 6);
    expect(a.r2).toBeCloseTo(1, 6);
  });
});

describe('tax lots', () => {
  const d = (iso: string) => Date.parse(iso + 'T15:00:00Z') / 1000;

  it('FIFO / LIFO / HIFO pick different lots', () => {
    const fills = [fill({ side: 'buy', qty: 10, price: 100, time: d('2024-01-02') }), fill({ side: 'buy', qty: 10, price: 120, time: d('2024-02-01') }), fill({ side: 'buy', qty: 10, price: 90, time: d('2024-03-01') }), fill({ side: 'sell', qty: 10, price: 110, time: d('2024-06-03') })];
    expect(taxLots(fills, { method: 'fifo' }).disposals[0].gain).toBeCloseTo(100);
    expect(taxLots(fills, { method: 'lifo' }).disposals[0].gain).toBeCloseTo(200);
    expect(taxLots(fills, { method: 'hifo' }).disposals[0].gain).toBeCloseTo(-100);
  });

  it('holding period: long-term only after more than one year', () => {
    expect(isLongTerm(d('2020-01-15'), d('2021-01-15'))).toBe(false);
    expect(isLongTerm(d('2020-01-15'), d('2021-01-16'))).toBe(true);
  });

  it('IRS Pub. 550 example: the $250 loss is disallowed and added to the new shares (basis $1,050)', () => {
    const fills = [fill({ side: 'buy', qty: 100, price: 10, time: d('2024-01-02') }), fill({ side: 'sell', qty: 100, price: 7.5, time: d('2024-05-01') }), fill({ side: 'buy', qty: 100, price: 8, time: d('2024-05-20') })];
    const r = taxLots(fills);
    expect(r.disposals[0].gain).toBeCloseTo(-250);
    expect(r.disposals[0].washDisallowed).toBeCloseTo(250);
    expect(r.disposals[0].reportableGain).toBeCloseTo(0);
    expect(r.open[0].basis).toBeCloseTo(1050);
    // holding period of the replacement includes the sold shares' (Jan 2 → May 1)
    expect(r.open[0].holdingFrom).toBeCloseTo(d('2024-05-20') - (d('2024-05-01') - d('2024-01-02')));
  });

  it('partial replacement washes only the matching share of the loss', () => {
    const fills = [fill({ side: 'buy', qty: 100, price: 20, time: d('2024-01-02') }), fill({ side: 'buy', qty: 50, price: 16, time: d('2024-04-20') }), fill({ side: 'sell', qty: 100, price: 15, time: d('2024-05-01') })];
    const r = taxLots(fills, { method: 'fifo' });
    const loss = r.disposals[0];
    expect(loss.gain).toBeCloseTo(-500);
    expect(loss.washDisallowed).toBeCloseTo(250);
    expect(r.open[0].basis).toBeCloseTo(50 * 16 + 250);
  });

  it('shares sold in the same sale are not each other’s replacement; outside 30 days is no wash', () => {
    const fills = [fill({ side: 'buy', qty: 100, price: 10, time: d('2024-01-02') }), fill({ side: 'buy', qty: 100, price: 10, time: d('2024-01-22') }), fill({ side: 'sell', qty: 200, price: 8, time: d('2024-01-27') }), fill({ side: 'buy', qty: 100, price: 8, time: d('2024-03-15') })];
    const r = taxLots(fills);
    expect(r.disposals.reduce((a, x) => a + x.washDisallowed, 0)).toBe(0);
    expect(r.totals.shortTerm).toBeCloseTo(-400);
  });

  it('crypto (USDT pairs) is not subject to wash sales by default; fees go into basis and proceeds', () => {
    const fills = [fill({ symbol: 'BTCUSDT', side: 'buy', qty: 1, price: 100, fee: 1, time: d('2024-01-02') }), fill({ symbol: 'BTCUSDT', side: 'sell', qty: 1, price: 80, fee: 1, time: d('2024-01-10') }), fill({ symbol: 'BTCUSDT', side: 'buy', qty: 1, price: 81, time: d('2024-01-11') })];
    const r = taxLots(fills);
    expect(r.disposals[0].gain).toBeCloseTo(79 - 101);
    expect(r.disposals[0].washDisallowed).toBe(0);
  });
});

describe('TCA', () => {
  it('decomposes a taker buy into delay, half-spread, impact and fees', () => {
    const f = fill({ side: 'buy', qty: 10, price: 100.06, fee: 1, time: T0, mid: 100, spread: 0.1, arrivalMid: 99.9, orderType: 'market' });
    const c = fillCost(f)!;
    expect(c.spread * 1e4).toBeCloseTo(5, 8);
    expect(c.impact * 1e4).toBeCloseTo(1, 8);
    expect(c.delay * 1e4).toBeCloseTo((0.1 / 99.9) * 1e4, 8);
    const r = transactionCosts([f]);
    expect(r.total.feesBps).toBeCloseTo((1 / 1000.6) * 1e4, 6);
    expect(r.total.shortfallBps).toBeCloseTo(5 + 1 + (0.1 / 99.9) * 1e4 + (1 / 1000.6) * 1e4, 6);
    expect(r.exact).toBe(1);
  });

  it('a sell below mid is a cost; a maker fill pays no spread; reference prices count as estimated', () => {
    const sell = fill({ side: 'sell', qty: 1, price: 99.95, time: T0, mid: 100, spread: 0.1 });
    expect(fillCost(sell)!.spread * 1e4).toBeCloseTo(5, 8);
    const maker = fill({ side: 'buy', qty: 1, price: 99.95, time: T0, mid: 100, spread: 0.1, liquidity: 'maker' });
    const mc = fillCost(maker)!;
    expect(mc.spread).toBe(0);
    expect(mc.impact * 1e4).toBeCloseTo(-5, 8);
    const old = fill({ side: 'buy', qty: 1, price: 101, time: T0 + 3600 * 14 });
    const r = transactionCosts([sell, old], { ref: () => 100, adv: { XYZ: 100 } });
    expect(r.estimated).toBe(1);
    expect(r.bySize.map((b) => b.key)).toEqual(['1–5% ADV']);
    expect(r.byHour.map((b) => b.key)).toEqual(['00:00 UTC', '14:00 UTC']);
  });
});

describe('crisis stress', () => {
  const daily = (from: string, to: string, f: (i: number) => number): Candle[] => {
    const out: Candle[] = [];
    const a = Date.parse(from + 'T00:00:00Z') / 1000;
    const b = Date.parse(to + 'T00:00:00Z') / 1000;
    for (let t = a, i = 0; t <= b; t += DAY, i++) out.push({ time: t, open: f(i), high: f(i), low: f(i), close: f(i), volume: 1 });
    return out;
  };
  const covid = CRISES.filter((c) => c.id === 'covid-2020');

  it('replays the real window and proxies an alt-coin that did not exist yet', () => {
    // SPY falls linearly 100 → 70 from 2020-02-18 over 34 days; BTC halves; NEWCOIN only lists in 2024
    const spy = daily('2020-02-10', '2020-04-01', (i) => (i < 8 ? 100 : Math.max(70, 100 - (i - 8) * (30 / 34))));
    const btc = daily('2020-02-10', '2020-04-01', (i) => (i < 10 ? 10000 : 5000));
    const r = stressTest(
      [
        { symbol: 'SPY', exposureUsd: 10000 },
        { symbol: 'NEWCOINUSDT', exposureUsd: 2000 },
      ],
      { SPY: spy, BTCUSDT: btc, NEWCOINUSDT: daily('2024-01-01', '2024-02-01', () => 1) },
      20000,
      covid,
    ).results[0];
    const s = r.positions.find((p) => p.symbol === 'SPY')!;
    expect(s.proxied).toBe(false);
    // base = close on 2020-02-18 (100), end = close on 2020-03-23 (i = 42 → 100 − 34·30/34 = 70)
    expect(s.ret).toBeCloseTo(-0.3, 6);
    const n = r.positions.find((p) => p.symbol === 'NEWCOINUSDT')!;
    expect(n.used).toBe('BTCUSDT');
    expect(n.proxied).toBe(true);
    expect(n.pnl).toBeCloseTo(-1000);
    expect(r.pnl).toBeCloseTo(-4000);
    expect(r.pnlPct).toBeCloseTo(-0.2);
    expect(r.worstDrawdown).toBeCloseTo(4000);
  });

  it('a symbol with no data and no proxy is excluded, not assumed flat', () => {
    const r = stressTest([{ symbol: 'OGDC', exposureUsd: 1000 }], {}, 1000, covid).results[0];
    expect(r.missing).toEqual(['OGDC']);
    // nothing had data: no number (a 0 would read as 'no loss')
    expect(r.pnl).toBeNull();
    expect(r.covered).toBe(0);
    expect(r.note).toMatch(/not run/);
  });
});
