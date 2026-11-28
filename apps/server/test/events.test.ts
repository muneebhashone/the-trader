import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-events-'));
process.env.TRADER_ROOT = root;
process.env.TRADER_DB = path.join(root, 'test.db');
const calendar = vi.fn(async (input: unknown) => ({ input, events: [], warnings: [], sources: [], coverage: [] }));
vi.mock('@trader/data', async (original) => ({ ...(await original<typeof import('@trader/data')>()), eventCalendar: calendar }));
const { createServer } = await import('../src/index.ts');
const repo = await import('../src/repo.ts');

describe('GET /api/events', () => {
  it('defaults to the active account holdings and saved option underlyings, and accepts overrides', async () => {
    const server = await createServer({ port: 0, noStreams: true });
    try {
      const id = repo.kvGet<string>('activeAccount', '');
      const broker = server.brokers.get(id);
      broker.positions.set('AAPL', { symbol: 'AAPL' } as any);
      repo.kvSet(`options:${id}`, { positions: [{ contract: { underlying: 'MSFT' } }], orders: [], fills: [] });
      const res = await server.app.inject({ method: 'GET', url: '/api/events?from=2026-12-01&to=2026-12-31' });
      expect(res.statusCode).toBe(200);
      expect(res.json().input).toEqual({ from: Date.parse('2026-12-01T00:00:00Z') / 1000, to: Date.parse('2026-12-31T23:59:59Z') / 1000, symbols: ['AAPL', 'MSFT'] });
      const override = await server.app.inject({ method: 'GET', url: '/api/events?from=2026-12-01&to=2026-12-02&symbols=BTCUSDT,ETHUSDT' });
      expect(override.json().input.symbols).toEqual(['BTCUSDT', 'ETHUSDT']);
      expect((await server.app.inject({ method: 'GET', url: '/api/events?from=not-a-date' })).statusCode).toBe(400);
      broker.positions.delete('AAPL');
    } finally { await server.close(); }
  });
});
