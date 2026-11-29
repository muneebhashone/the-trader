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
