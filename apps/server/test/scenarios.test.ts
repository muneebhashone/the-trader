import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { registerScenarioRoutes } from '../src/scenario-routes.ts';

const candles = (scale = 1) => {
  let px = 100;
  return Array.from({ length: 101 }, (_, i) => {
    if (i) px *= 1 + Math.sin(i) * 0.01 * scale;
    return { time: i * 86400, open: px, high: px, low: px, close: px, volume: 1 };
  });
};

describe('POST /api/risk/scenarios', () => {
  it('shocks the FX base-minus-quote rates differential in bp, showing beta, R² and source', async () => {
    const app = Fastify();
    const bars = candles();
    let spread = -5;
    registerScenarioRoutes(app, {
      acct: () => 'active',
      broker: () => ({ account: { mode: 'live' }, positions: new Map(), summary: () => ({ equity: 10000 }) }),
      optionLegs: () => [], optionPositions: () => [],
      getCandles: async () => ({ candles: bars, source: 'mock' }),
      fxCloses: async () => ({ candles: bars, source: 'FX close mock', venue: 'dukascopy', transport: 'rest', warnings: [] }),
      fxRateSpread: async (base, quote, times) => {
        expect([base, quote]).toEqual(['USD', 'JPY']);
        return { basis: '2y-yield', sources: ['FRED DGS2', 'Japan MoF'], warnings: [],
          levels: times.map((time, i) => ({ time, value: spread += i ? Math.sin(i) * 5 : 0 })) };
      },
    });
    const response = await app.inject({ method: 'POST', url: '/api/risk/scenarios', payload: { add: [{ symbol: 'USDJPY', usd: 1000 }] } });
    expect(response.statusCode).toBe(200);
    const out = response.json();
    const fx = out.scenarios.find((s: any) => s.name === '2y spread -50bp');
    const row = fx.positions[0];
    expect(row).toMatchObject({ rateSpreadBasis: '2y-yield', factorMoves: { 'FX-RATE-SPREAD-BP': -50 } });
    expect(row.beta['FX-RATE-SPREAD-BP']).toBeCloseTo(0.002);
    expect(row.r2).toBeCloseTo(1);
    expect(row.pnl).toBeCloseTo(-100);
    expect(out.sources).toContainEqual(expect.objectContaining({ symbol: 'USDJPY', source: 'FRED DGS2' }));
    await app.close();
  });
  it('fits FX on synchronized closes, flags an implausible USD beta, and leaves an outage unmapped', async () => {
    const app = Fastify();
    const shifted = candles(0.4);
    let aligned: ReturnType<typeof candles> | undefined = candles(-1);
    registerScenarioRoutes(app, {
      acct: () => 'active',
      broker: () => ({ account: { mode: 'live' }, positions: new Map(), summary: () => ({ equity: 10000 }) }),
      optionLegs: () => [], optionPositions: () => [],
      getCandles: async symbol => ({ candles: symbol === 'UUP' ? candles() : shifted, source: 'daily mock' }),
      fxCloses: async () => {
        if (!aligned) throw new Error('archive offline');
        return { candles: aligned, source: 'FX close mock', venue: 'dukascopy', transport: 'rest', warnings: [] };
      },
    });
    const request = () => app.inject({ method: 'POST', url: '/api/risk/scenarios', payload: {
      includeBuiltins: false, add: [{ symbol: 'EURUSD', usd: 1000 }], shocks: [{ name: 'USD up', moves: { UUP: 0.03 } }],
    } });
    const result = (await request()).json();
    expect(result.sources).toContainEqual(expect.objectContaining({ symbol: 'EURUSD', venue: 'dukascopy' }));
    const row = result.scenarios[0].positions[0];
    expect(row.beta.UUP).toBeCloseTo(-1);
    expect(row.r2).toBeCloseTo(1);
    expect(row.alignment).toContain('16:00 New York');
    aligned = candles(1);
    const wrong = (await request()).json();
    expect(wrong.scenarios[0].positions[0]).toMatchObject({ betaQuality: 'weak', warning: expect.stringMatching(/implausible.*FX dollar fit/i) });
    aligned = undefined;
    const outage = (await request()).json();
    expect(outage.scenarios[0].positions[0]).toMatchObject({ method: 'unknown', pnl: null });
    expect(outage.warnings.join(' ')).toContain('archive offline');
    await app.close();
  });
  it('prices the active book, fetches factor histories, includes provenance and reports unknown positions', async () => {
    const app = Fastify();
    const seen: string[] = [];
    registerScenarioRoutes(app, {
      acct: (id) => id ?? 'active',
      broker: () => ({ account: { mode: 'live' }, positions: new Map([['AAPL', { symbol: 'AAPL', qty: 10 }], ['MISSING', { symbol: 'MISSING', qty: 1 }]]), summary: () => ({ equity: 10000 }) }),
      optionLegs: () => [],
      optionPositions: () => [{ symbol: 'AAPL-OPTION', contract: { underlying: 'AAPL' } }],
      getCandles: async (symbol, tf, range) => {
        seen.push(`${symbol}:${tf}:${range.limit}`);
        if (symbol === 'MISSING') throw new Error('source down');
        return { candles: candles(symbol === 'AAPL' ? 2 : 1), source: 'mock-yahoo' };
      },
    });
    const result = await app.inject({ method: 'POST', url: '/api/risk/scenarios', payload: { includeBuiltins: false, shocks: [{ name: 'test', moves: { SPY: -0.1 } }] } });
    expect(result.statusCode).toBe(200);
    const body = result.json();
    expect(body.accountId).toBe('active');
    expect(body.scenarios[0].positions.find((p: any) => p.symbol === 'AAPL').beta.SPY).toBeCloseTo(2, 8);
    expect(body.scenarios[0].positions.find((p: any) => p.symbol === 'MISSING').pnl).toBeNull();
    expect(body.scenarios[0].positions.find((p: any) => p.symbol === 'AAPL-OPTION').pnl).toBeNull();
    expect(body.scenarios[0].complete).toBe(false);
    expect(body.warnings.join(' ')).toContain('source down');
    expect(body.sources).toContainEqual(expect.objectContaining({ symbol: 'SPY', source: 'mock-yahoo' }));
    expect(seen).toContain('SPY:1d:501');
    const crypto = await app.inject({ method: 'POST', url: '/api/risk/scenarios',
      payload: { includeBuiltins: false, add: [{ symbol: 'BTCUSDT', usd: 1000 }], shocks: [{ name: 'equities', moves: { SPY: -0.1 } }] } });
    expect(seen).toContain('QQQ:1d:501');
    expect(crypto.json().sources).toContainEqual(expect.objectContaining({ symbol: 'QQQ', source: 'mock-yahoo' }));
    expect(crypto.json().scenarios[0].positions.find((p: any) => p.symbol === 'BTCUSDT')).toMatchObject({ factorMoves: { QQQ: -0.1 }, beta: { QQQ: 1 } });
    const defaults = await app.inject({ method: 'POST', url: '/api/risk/scenarios', payload: { add: [{ symbol: 'SPY', usd: 1000 }], shocks: [{ name: 'custom', moves: { SPY: -0.1 } }] } });
    expect(defaults.json().scenarios).toHaveLength(10);
    expect(defaults.json().scenarios.at(-1).positions.find((p: any) => p.symbol === 'SPY')).toMatchObject({ method: 'direct', pnl: -100 });
    expect((await app.inject({ method: 'POST', url: '/api/risk/scenarios', payload: { shocks: [{ name: 'bad', moves: { SPY: -2 } }] } })).statusCode).toBe(400);
    await app.close();
  });
});
