import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { registerAnalyticsRoutes } from '../src/analytics-routes.ts';
import type { OptionRiskLeg } from '@trader/shared';

it('labels held and constant-tenor stress, including the cost assumption', async () => {
  const app = Fastify();
  const leg: OptionRiskLeg = { symbol: 'SPY-P', underlying: 'SPY', S: 100, strike: 95, T: 2 / 365, sigma: 0.3, r: 0, units: 100, type: 'put', style: 'equity' };
  registerAnalyticsRoutes(app, {
    acct: () => 'test', run: () => 0,
    broker: () => ({ positions: new Map(), summary: () => ({ equity: 10_000 }), account: { startingBalance: 10_000 } }),
    optionLegs: () => [leg],
    getCandles: async (_symbol, _tf, range) => {
      const from = range.from!, to = range.to!;
      return { candles: Array.from({ length: Math.floor((to - from) / 86400) + 1 }, (_, i) => {
        const close = 100 + Math.sin(i / 4) * 3;
        return { time: from + i * 86400, open: close, high: close, low: close, close, volume: 1 };
      }) };
    },
  });
  try {
    const response = await app.inject({ url: '/api/stress' });
    expect(response.statusCode).toBe(200);
    const result = response.json();
    expect(result.optionTreatment).toMatchObject({
      mode: 'held',
      note: expect.stringMatching(/settles expiring legs at intrinsic.*reopens.*model mid.*without roll fees or spread/i),
    });
    expect(result.rolled.note).toBe(result.optionTreatment.note);
    expect(result.rolled.results.length).toBeGreaterThan(0);
    expect((await app.inject({ url: '/api/stress?roll=1' })).json().optionTreatment.mode).toBe('constant-tenor');
    expect((await app.inject({ url: '/api/stress?roll=0' })).json().rolled).toBeUndefined();
  } finally { await app.close(); }
});
