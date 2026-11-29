import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { parseOption } from '@trader/shared';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-option-journal-'));
process.env.TRADER_ROOT = root;
process.env.TRADER_DB = path.join(root, 'test.db');
const quotes = vi.hoisted(() => new Map<string, unknown>());
vi.mock('@trader/data', async importOriginal => ({
  ...await importOriginal<typeof import('@trader/data')>(),
  optionChain: async (root: string) => ({ root, spot: 600, quotes: [...quotes.values()] }),
}));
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


it('lists marked packages and keeps option round trips in their original run after a reset', async () => {
  const server = await createServer({ port: 0, noStreams: true });
  try {
    const created = await server.app.inject({ method: 'POST', url: '/api/accounts', payload: { name: 'Package test', mode: 'live', balance: 100_000 } });
    const id = created.json().account.id as string;
    const day = new Date(Date.now() + 30 * 86400e3).toISOString().slice(2, 10).replaceAll('-', '');
    const long = `SPY${day}C00600000`, short = `SPY${day}C00620000`;
    const setQuotes = (bid: number) => {
      for (const [symbol, price] of [[long, bid], [short, 2]] as const) {
        quotes.set(symbol, { contract: parseOption(symbol), mark: price, mid: price, bid: price, ask: price, indexPrice: 600, underlyingPrice: 600, time: Date.now() / 1000 });
      }
    };
    const combo = (reverse = false) => server.app.inject({ method: 'POST', url: '/api/options/combo', payload: {
      accountId: id, legs: [{ symbol: long, side: reverse ? 'sell' : 'buy', qty: 1 }, { symbol: short, side: reverse ? 'buy' : 'sell', qty: 1 }],
    } });
    const trades = async (q = '') => {
      const res = await server.app.inject({ url: `/api/trades?accountId=${id}${q}` });
      expect(res.statusCode).toBe(200);
      return res.json();
    };
    setQuotes(5);
    const opening = await combo();
    expect(opening.statusCode, opening.body).toBe(200);
    const [open] = await trades('&status=open&symbol=SPY&limit=1');
    expect(open).toMatchObject({ kind: 'options-package', side: 'debit', entryNetPremium: 300, maxLossAtEntry: 301.3, realized: 0, unrealized: 0, status: 'open', run: 0 });
    expect(open.symbol).toContain(long);
    expect(open.symbol).toContain(short);
    expect(open.rMultiple).toBeCloseTo(-1.3 / 301.3);
    expect(await trades('&kind=linear')).toEqual([]);
    expect((await server.app.inject({ url: `/api/trades/${open.id}` })).json().id).toBe(open.id);

    setQuotes(7);
    const closing = await combo(true);
    expect(closing.statusCode, closing.body).toBe(200);
    const [closed] = await trades('&status=closed');
    expect(closed).toMatchObject({ id: open.id, realized: 200, unrealized: 0, fees: 2.6, status: 'closed', run: 0 });
    expect(closed.pnl).toBeCloseTo(197.4);
    expect(closed.closedAt).toBeGreaterThanOrEqual(closed.openedAt);
    expect(repo.optionJournalFills(id)).toHaveLength(4);

    const reset = await server.app.inject({ method: 'POST', url: `/api/accounts/${id}/reset`, payload: { reason: 'journal test' } });
    expect(reset.statusCode).toBe(200);
    expect(await trades()).toEqual([]);
    const next = await combo();
    expect(next.statusCode, next.body).toBe(200);
    const afterReset = await trades('&run=all');
    expect(afterReset.map((p: { run: number; status: string }) => [p.run, p.status])).toEqual([[1, 'open'], [0, 'closed']]);
    expect(afterReset[1].pnl).toBeCloseTo(197.4);
    expect((await trades('&run=0'))[0].id).toBe(open.id);
  } finally { await server.close(); }
});
