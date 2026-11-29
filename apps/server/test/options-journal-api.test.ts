import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { parseOption } from '@trader/shared';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-option-journal-'));
process.env.TRADER_ROOT = root;
process.env.TRADER_DB = path.join(root, 'test.db');
const { createServer } = await import('../src/index.ts');
const repo = await import('../src/repo.ts');

it('returns option packages and puts held rule breaches ahead of trading advice', async () => {
  const server = await createServer({ port: 0, noStreams: true });
  try {
    const id = repo.kvGet<string>('activeAccount', '');
    const broker = server.brokers.get(id);
    broker.account.settings.rules = { ...broker.account.settings.rules!, enabled: true, requireStop: true };
    const symbol = 'SPY261218C00600000';
    const contract = parseOption(symbol)!;
    const time = Math.floor(Date.now() / 1000) - 3600;
    repo.kvSet(`options:${id}`, { positions: [{ symbol, contract, qty: -1, avgPrice: 5, openedAt: time, realized: 0, fees: 1 }], orders: [], fills: [{ id: 'first', symbol, side: 'sell', qty: 1, price: 5, fee: 1, realized: 0, time, kind: 'trade' }] });
    const response = await server.app.inject({ method: 'GET', url: '/api/stats' });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.options.trades).toBe(1);
    expect(body.options.packages[0]).toMatchObject({ status: 'open', maxLossAtEntry: null, mae: null, mfe: null, pnl: null });
    expect(body.options.ruleBreaches).toHaveLength(1);
    expect(body.readiness.next).toMatch(/resolve the rule breach first/i);
    expect(body.readiness.ready).toBe(false);
  } finally { await server.close(); }
});
