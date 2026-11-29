import { describe, expect, it } from 'vitest';
import {
  black76,
  blackScholes,
  bsm,
  buildSmile,
  termSummary,
  volSurface,
  futuresCarry,
  impliedVol,
  nakedMargin,
  nyCloseUtc,
  optionSymbol,
  parseDeribit,
  parseLegs,
  realizedVol,
  parseOcc,
  payoff,
  type OptionQuote,
} from '../src/index.ts';

describe('pricing (textbook references)', () => {
  it('Hull, Example 15.6: S=42 K=40 r=10% σ=20% T=0.5 → call 4.76, put 0.81', () => {
    expect(blackScholes(42, 40, 0.5, 0.1, 0.2, 'call')).toBeCloseTo(4.76, 2);
    expect(blackScholes(42, 40, 0.5, 0.1, 0.2, 'put')).toBeCloseTo(0.81, 2);
  });

  it('Hull, Ch. 19 running example: S=49 K=50 r=5% σ=20% T=20 weeks → price 2.40 and its greeks', () => {
    const g = bsm({ S: 49, K: 50, T: 0.3846, r: 0.05, sigma: 0.2, type: 'call' });
    expect(g.price).toBeCloseTo(2.4, 2);
    expect(g.delta).toBeCloseTo(0.522, 3);
    expect(g.gamma).toBeCloseTo(0.066, 3);
    expect(g.vega).toBeCloseTo(12.1, 1);
    expect(g.theta).toBeCloseTo(-4.31, 2);
    expect(g.rho).toBeCloseTo(8.91, 2);
  });

  it('Hull, Example 18.? (Black-76): F=20 K=20 r=9% σ=25% T=4 months → put 1.12', () => {
    expect(black76(20, 20, 4 / 12, 0.09, 0.25, 'put')).toBeCloseTo(1.12, 2);
  });

  it('Haug: generalised BSM with carry b=5% (S=75 K=70 T=0.5 r=10% σ=35%) → put 4.0870', () => {
    expect(bsm({ S: 75, K: 70, T: 0.5, r: 0.1, b: 0.05, sigma: 0.35, type: 'put' }).price).toBeCloseTo(4.087, 3);
  });

  it('put–call parity holds for every carry', () => {
    for (const b of [0.05, 0, -0.02]) {
      const S = 100, K = 95, T = 0.7, r = 0.04, sigma = 0.3;
      const c = bsm({ S, K, T, r, b, sigma, type: 'call' }).price;
      const p = bsm({ S, K, T, r, b, sigma, type: 'put' }).price;
      expect(c - p).toBeCloseTo(S * Math.exp((b - r) * T) - K * Math.exp(-r * T), 10);
    }
  });

  it('greeks match finite differences', () => {
    const base = { S: 100, K: 105, T: 0.4, r: 0.03, b: 0.01, sigma: 0.35, type: 'put' as const };
    const g = bsm(base);
    const h = 1e-4;
    const v = (p: Partial<typeof base>) => bsm({ ...base, ...p }).price;
    expect(g.delta).toBeCloseTo((v({ S: 100 + h }) - v({ S: 100 - h })) / (2 * h), 6);
    expect(g.gamma).toBeCloseTo((v({ S: 100 + 1e-2 }) - 2 * g.price + v({ S: 100 - 1e-2 })) / 1e-4, 5);
    expect(g.vega).toBeCloseTo((v({ sigma: 0.35 + h }) - v({ sigma: 0.35 - h })) / (2 * h), 5);
    expect(g.theta).toBeCloseTo(-(v({ T: 0.4 + h }) - v({ T: 0.4 - h })) / (2 * h), 5);
  });

  it('expiry and zero vol fall back to intrinsic', () => {
    expect(bsm({ S: 110, K: 100, T: 0, r: 0.05, sigma: 0.2, type: 'call' }).price).toBe(10);
    expect(bsm({ S: 90, K: 100, T: 0, r: 0.05, sigma: 0.2, type: 'call' }).price).toBe(0);
  });
});

describe('implied volatility', () => {
  it('round-trips across moneyness, maturity and carry', () => {
    for (const K of [50, 80, 100, 130, 200])
      for (const T of [0.01, 0.25, 2])
        for (const sigma of [0.05, 0.3, 1.2, 3])
          for (const type of ['call', 'put'] as const) {
            const p = { S: 100, K, T, r: 0.03, b: 0, type };
            const price = bsm({ ...p, sigma }).price;
            if (price - Math.max(0, type === 'call' ? (100 - K) * Math.exp(-0.03 * T) : (K - 100) * Math.exp(-0.03 * T)) < 1e-9) continue; // no time value
            const iv = impliedVol(price, p);
            expect(iv).not.toBeNull();
            expect(Math.abs(bsm({ ...p, sigma: iv! }).price - price)).toBeLessThan(1e-6 * Math.max(1, price));
          }
  });

  it('refuses arbitrageable prices', () => {
    expect(impliedVol(0.5, { S: 110, K: 100, T: 0.5, r: 0, type: 'call' })).toBeNull(); // below intrinsic
    expect(impliedVol(101, { S: 100, K: 100, T: 0.5, r: 0, type: 'call' })).toBeNull(); // above spot
  });
});

describe('contracts', () => {
  it('parses Deribit names (08:00 UTC expiry, decimal strikes)', () => {
    const c = parseDeribit('BTC-27DEC26-100000-C')!;
    expect(c).toMatchObject({ root: 'BTC', underlying: 'BTCUSDT', type: 'call', strike: 100000, multiplier: 1, style: 'crypto', settlement: 'cash' });
    expect(new Date(c.expiry * 1000).toISOString()).toBe('2026-12-27T08:00:00.000Z');
    expect(parseDeribit('SOL_USDC-5DEC26-150d5-P')!.strike).toBe(150.5);
    expect(optionSymbol(c)).toBe('BTC-27DEC26-100000-C');
  });

  it('parses OCC symbols with a DST-aware 16:00 New York expiry', () => {
    const c = parseOcc('SPY261218C00600000')!;
    expect(c).toMatchObject({ root: 'SPY', type: 'call', strike: 600, multiplier: 100, style: 'equity', settlement: 'physical' });
    expect(new Date(c.expiry * 1000).toISOString()).toBe('2026-12-18T21:00:00.000Z'); // EST
    expect(new Date(nyCloseUtc(2026, 7, 17) * 1000).toISOString()).toBe('2026-07-17T20:00:00.000Z'); // EDT
    expect(optionSymbol(c)).toBe('SPY261218C00600000');
  });
});

describe('payoff builder', () => {
  const now = Date.UTC(2026, 10, 1) / 1000;
  const exp = now + 30 * 86400;
  const k = (type: 'call' | 'put', strike: number) => ({ type, strike, expiry: exp, multiplier: 1 });

  it('bull call spread: capped both ways, breakeven at lower strike + debit', () => {
    const r = payoff(
      [
        { kind: 'option', contract: k('call', 100), qty: 1, price: 5 },
        { kind: 'option', contract: k('call', 110), qty: -1, price: 2 },
      ],
      { spot: 100, now, iv: 0.4 },
    );
    expect(r.netPremium).toBe(3);
    expect(r.maxLoss).toBeCloseTo(-3, 9);
    expect(r.maxProfit).toBeCloseTo(7, 9);
    expect(r.breakevens[0]).toBeCloseTo(103, 6);
    expect(r.greeks.delta).toBeGreaterThan(0);
  });

  it('short straddle has unbounded loss and two breakevens', () => {
    const r = payoff(
      [
        { kind: 'option', contract: k('call', 100), qty: -1, price: 6 },
        { kind: 'option', contract: k('put', 100), qty: -1, price: 6 },
      ],
      { spot: 100, now, iv: 0.5 },
    );
    expect(r.maxLoss).toBeNull();
    expect(r.maxProfit).toBeCloseTo(12, 9);
    expect(r.breakevens.map((x) => Math.round(x))).toEqual([88, 112]);
    expect(r.greeks.theta).toBeGreaterThan(0); // collects decay
    expect(r.greeks.gamma).toBeLessThan(0);
  });

  it('covered call: underlying leg plus a short call caps the upside', () => {
    const r = payoff(
      [
        { kind: 'underlying', qty: 1, price: 100 },
        { kind: 'option', contract: k('call', 110), qty: -1, price: 3 },
      ],
      { spot: 100, now, iv: 0.3 },
    );
    expect(r.maxProfit).toBeCloseTo(13, 9);
    expect(r.maxLoss).toBeCloseTo(-97, 9);
  });

  it('marks a 100-multiplier option in USD and names the per-share price', () => {
    const contract = { type: 'call' as const, strike: 100, expiry: exp, multiplier: 100 };
    const probe = payoff([{ kind: 'option', contract, qty: 1, price: 0 }], { spot: 100, now, r: 0.01, b: 0.01, iv: 0.2 });
    const per = probe.greeks.valuePerUnit[0];
    const r = payoff([{ kind: 'option', contract, qty: 1, price: per }], { spot: 100, now, r: 0.01, b: 0.01, iv: 0.2 });
    expect(per).toBeGreaterThan(1);
    expect(r.netPremium).toBeCloseTo(r.greeks.value, 6);
    expect(r.greeks.value).toBeGreaterThan(100);
    expect(Math.abs(r.greeks.pnl)).toBeLessThan(1);
    expect(r.greeks.value).toBeCloseTo(r.greeks.valuePerUnit[0] * 100, 6);
  });

  it('parses a leg string, converting BTC-quoted premiums', () => {
    const legs = parseLegs('long 1 BTC-27DEC26-100000-C @0.02, short 2 BTC-27DEC26-110000-C, long 0.5 BTC @60000', (c) => (c.strike === 110000 ? 300 : undefined), 60000);
    expect(legs).toHaveLength(3);
    expect(legs[0]).toMatchObject({ kind: 'option', qty: 1, price: 1200 });
    expect(legs[1]).toMatchObject({ kind: 'option', qty: -2, price: 300 });
    expect(legs[2]).toMatchObject({ kind: 'underlying', qty: 0.5, price: 60000 });
  });
});

describe('smile, term structure, carry, margin', () => {
  const now = Date.UTC(2026, 10, 1) / 1000;
  const exp = now + 60 * 86400;
  const row = (type: 'call' | 'put', strike: number, iv: number): OptionQuote => ({
    contract: { symbol: `X-${strike}-${type}`, root: 'BTC', underlying: 'BTCUSDT', type, strike, expiry: exp, multiplier: 1, style: 'crypto', settlement: 'cash', exercise: 'european' },
    bid: null, ask: null, mark: 1, markIv: iv, bidIv: null, askIv: null, underlyingPrice: 100, indexPrice: 99, openInterest: 0, volume: 0, source: 'deribit', time: now,
  });

  it('uses OTM options and reads ATM, 25Δ risk reversal and butterfly', () => {
    const q = [70, 80, 90, 95, 100, 105, 110, 120, 140].flatMap((K) => [row('call', K, 0.5 + 0.0005 * Math.abs(K - 100)), row('put', K, 0.5 + 0.004 * Math.abs(K - 100))]);
    const s = buildSmile(q, exp, now)!;
    expect(s.forward).toBe(100);
    expect(s.points.every((p) => (p.type === 'call' ? p.strike >= 100 : p.strike < 100))).toBe(true);
    expect(s.atmIv).toBeCloseTo(0.5, 6);
    expect(s.rr25!).toBeLessThan(0); // puts richer
    expect(s.bf25!).toBeGreaterThan(0); // a smile, not a frown
    expect(s.expectedMove).toBeCloseTo(s.atmIv! * Math.sqrt(s.days / 365), 12);
    expect(s.excluded).toBe(0);
    expect(s.points.every((p) => p.suspect === undefined)).toBe(true);
  });

  it('drops a broken ATM print from ATM, 25Δ and the expected move and keeps it on the smile', () => {
    const q = [row('put', 90, 0.74), row('call', 100, 0.30), row('call', 110, 0.62), row('put', 80, 0.74), row('call', 120, 0.62)];
    const s = buildSmile(q, exp, now)!;
    const broken = s.points.find((p) => p.strike === 100)!;
    expect(broken.suspect).toBe(true);
    expect(broken.reason).toMatch(/30\.0%/);
    expect(s.excluded).toBe(1);
    expect(s.atmIv).toBeGreaterThan(0.6);
    expect(s.atmIv).toBeLessThan(0.74);
    expect(s.expectedMove).toBeCloseTo(s.atmIv! * Math.sqrt(s.days / 365), 12);
    const surface = volSurface(q, now, [0], 0);
    expect(surface.rows[0].excluded).toBe(1);
    expect(surface.rows[0].iv[0]).toBeCloseTo(s.atmIv!, 8);
    expect(surface.rows[0].iv[0]).not.toBeCloseTo(0.3, 2);
  });

  it('leaves a one-point bump and a convex wing, and flags a rich middle and two adjacent bad prints', () => {
    const flat = [80, 90, 100, 110, 120].flatMap((K) => [row('call', K, K === 100 ? 0.51 : 0.5), row('put', K, K === 100 ? 0.51 : 0.5)]);
    const bump = buildSmile(flat, exp, now)!;
    expect(bump.excluded).toBe(0);
    expect(bump.points.every((p) => !p.suspect)).toBe(true);

    const wing = buildSmile([row('put', 70, 0.8), row('call', 100, 0.55), row('call', 140, 0.5)], exp, now)!;
    expect(wing.excluded).toBe(0);
    expect(wing.points[0].suspect).toBeUndefined();

    const rich = buildSmile([row('put', 90, 0.2), row('call', 100, 0.9), row('call', 110, 0.2)], exp, now)!;
    expect(rich.points.find((p) => p.strike === 100)?.suspect).toBe(true);
    expect(rich.points.find((p) => p.strike === 100)?.reason).toMatch(/butterfly|local fit/);
    expect(rich.atmIv).toBeLessThan(0.4);
    expect(rich.excluded).toBe(1);

    const adjacent = buildSmile([row('put', 80, 0.7), row('put', 90, 0.3), row('call', 100, 0.31), row('call', 110, 0.72)], exp, now)!;
    expect(adjacent.points.filter((p) => p.suspect).map((p) => p.strike).sort((a, b) => a - b)).toEqual([90, 100]);
    expect(adjacent.excluded).toBe(2);
    expect(adjacent.points[0].suspect).toBeUndefined();
    expect(adjacent.points[3].suspect).toBeUndefined();
  });

  it('flags a 0.33-day ATM hole in total variance, takes ATM from the fit, and notes thin 0DTE quotes', () => {
    const exp0 = now + 0.33 * 86400;
    const ks = [-0.2, -0.1, -0.05, -0.02, 0, 0.02, 0.05, 0.1, 0.2];
    // w = 0.49 + 56.8 k² is 70% at the money and 79.5% at 5% moneyness. Huge wings, smooth in total variance.
    const smoothIv = (k: number) => Math.sqrt(0.49 + 56.8 * k * k);
    const quote = (k: number, iv: number): OptionQuote => {
      const strike = 100 * Math.exp(k);
      const type = k < 0 ? 'put' : 'call';
      return {
        ...row(type, strike, iv),
        contract: { ...row(type, strike, iv).contract, expiry: exp0 },
      };
    };
    const cleanQ = ks.map((k) => quote(k, smoothIv(k)));
    const clean = buildSmile(cleanQ, exp0, now)!;
    expect(clean.days).toBeCloseTo(0.33, 8);
    expect(clean.excluded).toBe(0);
    expect(clean.atmSource).toBeUndefined();
    expect(clean.atmIv).toBeCloseTo(0.7, 2);
    expect(clean.points.find((p) => Math.abs(p.logMoneyness + 0.05) < 1e-9)!.iv).toBeCloseTo(0.795, 3);
    expect(clean.note).toBe('0DTE quotes are thin');

    // The bottom is a hole: 31.5% at the money, with the ±2% quotes pulled down so the neighbour-band test stays quiet.
    // The −5% wing stays on the smooth curve at 79.5%.
    const hole = new Set([-0.02, 0, 0.02]);
    const holedQ = ks.map((k) => quote(k, hole.has(k) ? (k === 0 ? 0.315 : 0.4) : smoothIv(k)));
    const s = buildSmile(holedQ, exp0, now)!;
    const atm = s.points.find((p) => Math.abs(p.logMoneyness) < 1e-9)!;
    const wing = s.points.find((p) => Math.abs(p.logMoneyness + 0.05) < 1e-9)!;
    expect(atm.iv).toBeCloseTo(0.315, 6);
    expect(wing.iv).toBeCloseTo(0.795, 3);
    expect(wing.suspect).toBeUndefined();
    expect(atm.suspect).toBe(true);
    expect(atm.reason).toMatch(/31\.5%/);
    expect(atm.reason).toMatch(/local fit/);
    expect(s.excluded).toBeGreaterThan(0);
    expect(s.atmSource).toBe('atmFromFit');
    expect(s.atmIv).toBeGreaterThan(0.55);
    expect(s.atmIv).toBeLessThan(0.9);
    expect(s.atmIv).not.toBeCloseTo(0.315, 2);
    expect(s.note).toBe('0DTE quotes are thin');
    expect(s.expectedMove).toBeCloseTo(s.atmIv! * Math.sqrt(s.days / 365), 12);
    const surface = volSurface(holedQ, now, [0, -0.05], 0);
    expect(surface.rows[0].atmSource).toBe('atmFromFit');
    expect(surface.rows[0].iv[0]).toBeCloseTo(s.atmIv!, 8);
    expect(surface.rows[0].note).toBe('0DTE quotes are thin');
  });

  it('gives the surface the same ATM, 25Δ and expected move as the chain term, per expiry', () => {
    const later = now + 120 * 86400;
    const wing = (expiry: number, atm: number) => [70, 80, 90, 95, 100, 105, 110, 120, 140].flatMap((K) => [
      { ...row('call', K, atm + 0.0005 * Math.abs(K - 100)), contract: { ...row('call', K, atm).contract, expiry } },
      { ...row('put', K, atm + 0.004 * Math.abs(K - 100)), contract: { ...row('put', K, atm).contract, expiry } },
    ]);
    const quotes = [...wing(exp, 0.5), ...wing(later, 0.4)];
    const term = termSummary(quotes, now, 0);
    const surface = volSurface(quotes, now, undefined, 0);
    expect(term).toHaveLength(2);
    expect(surface.rows.map(({ iv, ...s }) => s)).toEqual(term);
    for (const s of term) expect(s.rr25).not.toBeNull();
  });

  it('flags a negative IV butterfly and excludes adjacent ATM term spikes from the surface', () => {
    const strikes = [65, 70, 80, 85, 90, 95, 100, 105, 110, 115, 120, 130, 145, 160, 200];
    const make = (days: number, iv: number, slope = 0) => strikes.map(k => {
      const q = row(k < 100 ? 'put' : 'call', k, iv + slope * Math.abs(k - 100));
      return { ...q, contract: { ...q.contract, expiry: now + days * 86400 } };
    });
    const frown = buildSmile(make(60, 0.52, -0.0005), exp, now)!;
    expect(frown.bf25).toBeLessThan(0);
    expect(frown.qualityWarnings).toContainEqual(expect.stringContaining('Negative 25-delta IV butterfly'));
    const q = [...make(210, 0.26), ...make(292, 0.65), ...make(383, 0.63), ...make(450, 0.28)];
    const term = termSummary(q, now);
    const surface = volSurface(q, now, [-0.05, 0, 0.05]);
    for (const i of [1, 2]) {
      expect(term[i]).toMatchObject({ atmIv: null, expectedMove: null, excludedAtmIv: expect.any(Number) });
      expect(term[i].qualityWarnings?.join(' ')).toMatch(/total variance/);
      expect(surface.rows[i].iv).toEqual([null, null, null]);
    }
    expect(term[0].atmIv).toBeCloseTo(0.26);
    expect(term[3].atmIv).toBeCloseTo(0.28);
  });

  it('annualises close-to-close and Parkinson realised vol and subtracts RV20 from 30-day ATM', () => {
    const closes = [100];
    for (let i = 0; i < 60; i++) closes.push(closes[i] * 1.01);
    const candles = closes.map((close, i) => ({ time: 1_700_000_000 + i * 86400, open: close, high: close * 1.02, low: close / 1.02, close, volume: 1 }));
    const rv = Math.abs(Math.log(1.01)) * Math.sqrt(252);
    const park = Math.abs(2 * Math.log(1.02)) * Math.sqrt(252 / (4 * Math.LN2));
    const out = realizedVol({ candles, smiles: [{ days: 20, atmIv: 0.4 }, { days: 40, atmIv: 0.6 }], annualization: 252, source: 'yahoo' });
    expect(out.rv10).toBeCloseTo(rv, 10);
    expect(out.rv20).toBeCloseTo(rv, 10);
    expect(out.rv60).toBeCloseTo(rv, 10);
    expect(out.parkinson20).toBeCloseTo(park, 10);
    const variance = 0.4 ** 2 * 20 * 0.5 + 0.6 ** 2 * 40 * 0.5;
    const atm30 = Math.sqrt(variance / 30);
    expect(out.atm30).toBeCloseTo(atm30, 10);
    expect(out.ivRv).toBeCloseTo(atm30 - rv, 10);
    expect(out.annualization).toBe(252);
    expect(out.source).toBe('yahoo');
    expect(out.asOf).toBe(new Date(candles[candles.length - 1].time * 1000).toISOString());
    expect(out.bars).toBe(61);
    expect(realizedVol({ candles: candles.slice(0, 15), smiles: [{ days: 10, atmIv: 0.5 }], annualization: 365 }).rv20).toBeNull();
    expect(realizedVol({ candles: [], smiles: [{ days: 40, atmIv: 0.5 }], unavailable: 'down' }).unavailable).toBe('down');
    expect(realizedVol({ candles, smiles: [{ days: 40, atmIv: 0.5 }], annualization: 365 }).atm30).toBeNull();
    expect(realizedVol({ candles, smiles: [{ days: 25, atmIv: 0.42 }], annualization: 365 }).atm30).toBeCloseTo(0.42, 10);
  });

  it('futures carry annualises the basis', () => {
    const c = futuresCarry(102, 100, now + 365 * 86400, now);
    expect(c.basis).toBeCloseTo(0.02, 10);
    expect(c.annualized).toBeCloseTo(0.02, 10);
    expect(futuresCarry(100.5, 100, null, now).annualized).toBeNull();
  });

  it('naked margin follows the CBOE and Deribit-style formulas', () => {
    // CBOE: 20%·100 − 10 OTM = 10 vs 10% floor 10 → 10 + 1 premium
    expect(nakedMargin({ type: 'call', strike: 110, style: 'equity' }, 100, 1)).toBeCloseTo(11, 10);
    // deep OTM put hits the 10%-of-strike floor
    expect(nakedMargin({ type: 'put', strike: 50, style: 'equity' }, 100, 0.05)).toBeCloseTo(5.05, 10);
    // Deribit-style: max(0.15 − 0.1, 0.1)·S + mark
    expect(nakedMargin({ type: 'call', strike: 110, style: 'crypto' }, 100, 1)).toBeCloseTo(11, 10);
  });
});
