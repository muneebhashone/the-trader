import { describe, expect, it } from 'vitest';
import { type OptionRiskLeg, baw, legDelta, legPnl, legValue, portfolioRisk, stressTest, vegaStress } from '../src/index.ts';

const DAY = 86400;
function history(n: number, seed = 3, vol = 0.03) {
  let s = seed;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  let p = 50000;
  return Array.from({ length: n }, (_, i) => {
    // fat-ish tails: a few big days
    const z = (rnd() - 0.5) * 2 * vol * (rnd() < 0.05 ? 4 : 1);
    p *= 1 + z;
    return { time: 1_700_000_000 + i * DAY, open: p, high: p, low: p, close: p, volume: 1 };
  });
}
const leg = (o: Partial<OptionRiskLeg>): OptionRiskLeg => ({ symbol: 'BTC-X', underlying: 'BTCUSDT', type: 'call', strike: 50000, T: 30 / 365, units: 1, S: 50000, sigma: 0.6, r: 0, style: 'crypto', ...o });

describe('options in VaR (full revaluation)', () => {
  it('a deep in-the-money call behaves like the underlying', () => {
    const l = leg({ strike: 10000 });
    expect(legDelta(l)).toBeCloseTo(1, 2);
    expect(legPnl(l, 0.05)).toBeCloseTo(2500, -1);
  });

  it('a short straddle: delta says flat, full revaluation finds the tail', () => {
    const h = history(400);
    const legs = [leg({ symbol: 'C', type: 'call', units: -2 }), leg({ symbol: 'P', type: 'put', units: -2 })];
    const r = portfolioRisk([], { BTCUSDT: h }, 100_000, legs);
    expect(r.options).not.toBeNull();
    expect(Math.abs(r.options!.groups[0].delta)).toBeLessThan(0.2); // ATM straddle ≈ delta-neutral
    expect(r.options!.var99DeltaOnly).toBeLessThan(r.var99 * 0.3); // delta badly understates it
    expect(r.var99).toBeGreaterThan(1000);
    expect(r.warnings.join(' ')).toMatch(/fatter than delta says/);
    expect(r.positions.map((p) => p.symbol)).toEqual(['BTCUSDT options']);
    // gross counts each leg's delta: a short straddle is not a zero-exposure book
    expect(r.grossExposure).toBeGreaterThan(80_000); // 4 legs × ~0.5 delta × 50k
    expect(r.positions[0].volAnn).toBeLessThan(5); // P&L per gross delta dollar, not raw dollars
  });

  it('a long call cannot lose more than its premium on any scenario', () => {
    const h = history(400, 9, 0.08);
    const l = leg({ units: 3, T: 2 / 365 });
    const r = portfolioRisk([], { BTCUSDT: h }, 100_000, [l]);
    expect(-r.options!.groups[0].worst).toBeLessThanOrEqual(r.options!.groups[0].value + 1e-6);
  });

  it('a covered call is less risky than the stock alone, and the hedge shows in the book', () => {
    const h = history(400);
    const stock = portfolioRisk([{ symbol: 'BTCUSDT', exposureUsd: 50000 }], { BTCUSDT: h }, 100_000);
    const covered = portfolioRisk([{ symbol: 'BTCUSDT', exposureUsd: 50000 }], { BTCUSDT: h }, 100_000, [leg({ units: -1, strike: 52000 })]);
    expect(covered.var95).toBeLessThan(stock.var95);
    expect(covered.netExposure).toBeLessThan(stock.netExposure);
  });

  it('vega stress: long options gain when vol rises, short lose; linear books are unchanged', () => {
    expect(vegaStress([leg({ units: 1 })], 0.1)).toBeGreaterThan(0);
    expect(vegaStress([leg({ units: -1 })], 0.1)).toBeLessThan(0);
    const r = portfolioRisk([{ symbol: 'BTCUSDT', exposureUsd: 10000 }], { BTCUSDT: history(300) }, 100_000);
    expect(r.options).toBeNull();
  });

  it('American equity puts are priced with early exercise (worth at least intrinsic)', () => {
    const l = leg({ underlying: 'SPY', style: 'equity', type: 'put', strike: 700, S: 500, r: 0.05, sigma: 0.2, T: 0.5 });
    expect(legPnl(l, 0)).toBeGreaterThan(-1); // one day of decay on a deep ITM American put is ~0
    expect(legPnl(l, -0.01)).toBeCloseTo(5, 0); // and it moves 1:1 with the stock
  });

  it('crisis stress reprices options along the path (a short put in a −40% crash)', () => {
    const t0 = Date.parse('2022-05-01T00:00:00Z') / 1000;
    // 60 flat days, then a 20-day slide to −40%
    const h = Array.from({ length: 90 }, (_, i) => {
      const p = i < 60 ? 50000 : Math.max(30000, 50000 * (1 - 0.02 * (i - 59)));
      return { time: t0 - 60 * DAY + i * DAY, open: p, high: p, low: p, close: p, volume: 1 };
    });
    const crisis = { id: 'x', name: 'test crash', from: '2022-05-01', to: '2022-05-25', note: '' };
    const put = leg({ type: 'put', units: -2, strike: 45000, T: 60 / 365 });
    const r = stressTest([], { BTCUSDT: h }, 100_000, [crisis], [put]);
    const row = r.results[0].positions.find((p) => p.symbol === 'BTCUSDT options')!;
    expect(row).toBeDefined();
    // at 30k the short 45k puts are worth ≥ 2 × 15k intrinsic: the loss is far beyond the delta estimate
    expect(row.pnl).toBeLessThan(-25000);
    expect(-row.pnl).toBeGreaterThan(Math.abs(row.exposureUsd) * 0.4);
    expect(r.warnings.join(' ')).toMatch(/implied vol/);
    // with a vol index that doubles through the slide, the short puts lose more
    const vi = new Map(h.map((c, i) => [Math.floor(c.time / DAY), i < 60 ? 50 : 50 + 2.5 * Math.min(20, i - 59)]));
    const co = stressTest([], { BTCUSDT: h }, 100_000, [crisis], [put], { BTCUSDT: vi });
    const row2 = co.results[0].positions.find((p) => p.symbol === 'BTCUSDT options')!;
    expect(row2.pnl).toBeLessThan(row.pnl);
    expect(co.warnings.join(' ')).toMatch(/DVOL/);
  });

  it('an option that expires inside a window settles then: later moves of the price do not reach it', () => {
    const t0 = Date.parse('2022-05-01T00:00:00Z') / 1000;
    // crash to 30k by day 10, then a full recovery to 60k by day 40
    const h = Array.from({ length: 41 }, (_, i) => {
      const p = i <= 10 ? 50000 - 2000 * i : 30000 + 1000 * (i - 10);
      return { time: t0 + (i - 1) * DAY, open: p, high: p, low: p, close: p, volume: 1 };
    });
    const crisis = { id: 'x', name: 'crash and recovery', from: '2022-05-01', to: '2022-06-10', note: '' };
    const put = leg({ type: 'put', units: -1, strike: 45000, T: 12 / 365 });
    const r = stressTest([], { BTCUSDT: h }, 100_000, [crisis], [put]);
    const row = r.results[0].positions.find((p) => p.symbol === 'BTCUSDT options')!;
    // settled around day 12 with BTC near 32k: about 13k intrinsic lost, not erased by the recovery to 60k
    expect(row.pnl).toBeLessThan(-10000);
    expect(r.warnings.join(' ')).toMatch(/held to expiry/);
  });

  it('roll keeps a short put on at constant tenor through a window longer than its life', () => {
    const t0 = Date.parse('2022-05-01T00:00:00Z') / 1000;
    // a steady 60-day decline from 50k to 26k: a held-to-expiry 12-day put stops losing after day 12, a rolled one keeps going
    const h = Array.from({ length: 62 }, (_, i) => {
      const p = 50000 * (1 - 0.008 * Math.max(0, i - 1));
      return { time: t0 + (i - 1) * DAY, open: p, high: p, low: p, close: p, volume: 1 };
    });
    const crisis = { id: 'r', name: 'long slide', from: '2022-05-01', to: '2022-06-30', note: '' };
    const put = leg({ type: 'put', units: -1, strike: 47500, S: 50000, T: 12 / 365, sigma: 0.6 });
    const held = stressTest([], { BTCUSDT: h }, 100_000, [crisis], [put]);
    const rolled = stressTest([], { BTCUSDT: h }, 100_000, [crisis], [put], {}, { roll: true });
    expect(rolled.results[0].pnl!).toBeLessThan(held.results[0].pnl!);
    expect(rolled.warnings.join(' ')).toMatch(/Rolled/);
    expect(held.warnings.join(' ')).toMatch(/held to expiry/);
  });

  it('without a vol index, IV follows the underlying’s realised vol through the window (labelled proxy)', () => {
    const t0 = Date.parse('2020-03-01T00:00:00Z') / 1000;
    // 40 calm days (±0.5%), then 15 days of ±8% swings drifting down
    const h = Array.from({ length: 56 }, (_, i) => {
      const p = i < 40 ? 9000 * (1 + (i % 2 ? 0.005 : -0.005)) : 9000 * (1 - 0.02 * (i - 39)) * (1 + (i % 2 ? 0.08 : -0.08));
      return { time: t0 - 41 * DAY + i * DAY, open: p, high: p, low: p, close: p, volume: 1 };
    });
    const crisis = { id: 'c', name: 'vol spike', from: '2020-03-01', to: '2020-03-14', note: '' };
    const put = leg({ type: 'put', units: -1, strike: 8000, S: 9000, T: 60 / 365, sigma: 0.5 });
    const r = stressTest([], { BTCUSDT: h }, 100_000, [crisis], [put]);
    expect(r.warnings.join(' ')).toMatch(/realised vol/);
    // the same window with no history before it cannot build the proxy: IV stays frozen and the loss is smaller
    const frozen = stressTest([], { BTCUSDT: h.slice(40) }, 100_000, [crisis], [put]);
    const lossP = r.results[0].positions[0].pnl;
    const lossF = frozen.results[0].positions[0].pnl;
    expect(lossP).toBeLessThan(lossF);
  });

  it('IV co-shock: a vol index that spikes on down days makes short-vol VaR worse than frozen IV', () => {
    const h = history(400, 21, 0.03);
    const DAYK = (t: number) => Math.floor(t / DAY);
    // DVOL rises 15% on every day BTC falls more than 3%, eases otherwise
    const vi = new Map<number, number>();
    let v = 50;
    vi.set(DAYK(h[0].time), v);
    for (let i = 1; i < h.length; i++) {
      const r = h[i].close / h[i - 1].close - 1;
      v = Math.max(20, v * (r < -0.03 ? 1.15 : 0.995));
      vi.set(DAYK(h[i].time), v);
    }
    const legs = [leg({ symbol: 'C', type: 'call', units: -2 }), leg({ symbol: 'P', type: 'put', units: -2 })];
    const frozen = portfolioRisk([], { BTCUSDT: h }, 100_000, legs);
    const co = portfolioRisk([], { BTCUSDT: h }, 100_000, legs, { BTCUSDT: vi });
    expect(co.options!.groups[0].ivCoShockDays).toBeGreaterThan(300);
    expect(co.var99).toBeGreaterThan(frozen.var99);
    expect(co.options!.method).toMatch(/DVOL/);
    expect(frozen.options!.method).toMatch(/frozen/);
  });

  it('labels the horizon, and an equity leg without a schedule revalues at the yield its IV was solved with', () => {
    const r = portfolioRisk([], { BTCUSDT: history(300) }, 100_000, [leg({})]);
    expect(r.horizon).toBe('calendar day');
    const l = leg({ underlying: 'SPY', style: 'equity', type: 'call', strike: 600, S: 600, r: 0.04, sigma: 0.2, T: 0.5, q: 0.013 });
    expect(legValue(l, 600, 0.5, 0.2)).toBeCloseTo(baw({ S: 600, K: 600, T: 0.5, r: 0.04, b: 0.04 - 0.013, sigma: 0.2, type: 'call' }), 10);
  });

  it('a crypto + stock book keeps the crypto weekend: it compounds into the Monday step', () => {
    const mon = Math.floor(Date.parse('2026-01-05T00:00:00Z') / 1000 / DAY); // a Monday
    const btc: any[] = [];
    const spy: any[] = [];
    for (let d = mon - 7 * 80; d < mon + 7; d++) {
      const dow = (d + 4) % 7; // 0 = Sunday
      // BTC is flat except a −20% Saturday in the last week; SPY is flat and trades weekdays only
      const px = d >= mon - 2 ? 40000 : 50000;
      btc.push({ time: d * DAY, open: px, high: px, low: px, close: px, volume: 1 });
      if (dow !== 0 && dow !== 6) spy.push({ time: d * DAY, open: 500, high: 500, low: 500, close: 500, volume: 1 });
    }
    const r = portfolioRisk([{ symbol: 'BTCUSDT', exposureUsd: 10_000 }, { symbol: 'SPY', exposureUsd: 10_000 }], { BTCUSDT: btc, SPY: spy }, 100_000);
    expect(r.horizon).toBe('trading day');
    expect(r.worstDays[0].pnl).toBeCloseTo(-2000, 0); // the Saturday drop lands on Monday, not lost
  });
});
