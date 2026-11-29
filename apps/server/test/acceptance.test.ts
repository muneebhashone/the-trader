/**
 * Pro Day acceptance, end to end through the real server with every external feed mocked, so CI can run it.
 * One desk day:
 *   open an account → preview and place a trade → book risk (VaR with its backtest) → crisis stress
 *   → a CPCV study with its run manifest → replay that run → engage the kill switch → a routed order is refused and
 *   audited → restart on the same database → the book, the manifest and the kill switch all survive.
 * The market is a deterministic synthetic BTC history served as Binance klines; everything else 404s, so the
 * server's degraded paths run too.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-acceptance-'));
process.env.TRADER_DB = path.join(dir, 'test.db');
process.env.TRADER_NO_TRADINGVIEW = '1';
process.env.TRADER_NO_INFISICAL = '1';
process.env.TRADER_NO_ROUTE_STREAMS = '1';
process.env.ALPACA_KEY_ID = 'test-key';
process.env.ALPACA_SECRET = 'test-secret';
delete process.env.OANDA_TOKEN;

const DAY = 86400;
// deterministic daily closes: a random walk with a few fat-tailed days, the same for any request window
function closeAt(dayIndex: number) {
  let p = 9000;
  let s = 12345;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  const start = Math.floor(Date.parse('2017-08-17') / 1000 / DAY);
  for (let d = start; d <= dayIndex; d++) p *= 1 + (rnd() - 0.495) * 0.06 * (rnd() < 0.04 ? 4 : 1);
  return p;
}
const closes = new Map<number, number>();
const close = (d: number) => {
  if (!closes.has(d)) {
    // fill forward from the last cached day so the walk stays O(n)
    closes.set(d, closeAt(d));
  }
  return closes.get(d)!;
};
const TF: Record<string, number> = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1d': DAY };

let alpacaOrderPosts = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(input?.url ?? input);
  if (url.includes('/api/v3/depth') && url.includes('ETHUSDT')) {
    return Response.json({ lastUpdateId: 123, bids: [['1999', '100']], asks: [['2001', '100']] });
  }
  if (url.includes('/api/v3/klines')) {
    const u = new URL(url);
    const step = TF[u.searchParams.get('interval') ?? '1d'] ?? DAY;
    const limit = Number(u.searchParams.get('limit') ?? 500);
    const nowSec = Math.floor(Date.now() / 1000 / DAY) * DAY - DAY;
    const end = Math.min(nowSec, u.searchParams.get('endTime') ? Number(u.searchParams.get('endTime')) / 1000 : nowSec);
    const startQ = u.searchParams.get('startTime') ? Number(u.searchParams.get('startTime')) / 1000 : end - (limit - 1) * step;
    const first = Math.max(Math.ceil(startQ / step) * step, Date.parse('2017-08-17') / 1000);
    const rows: any[] = [];
    for (let t = first; t <= end && rows.length < limit; t += step) {
      const c = close(Math.floor(t / DAY));
      const o = close(Math.floor(t / DAY) - 1);
      rows.push([t * 1000, String(o), String(Math.max(o, c) * 1.01), String(Math.min(o, c) * 0.99), String(c), '100', (t + step) * 1000 - 1]);
    }
    return new Response(JSON.stringify(rows), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (url.includes('alpaca.markets') && (init?.method ?? 'GET') === 'POST' && url.includes('/orders')) alpacaOrderPosts++;
  return new Response('{"error":"offline in tests"}', { status: 404, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

const { createServer } = await import('../src/index.ts');

let server = await createServer({ port: 0, noStreams: true, logger: false });
const call = async (method: 'GET' | 'POST', url: string, body?: unknown) => {
  const r = await server.app.inject({ method, url, payload: body as any });
  return { status: r.statusCode, json: r.json() as any };
};

afterAll(async () => {
  await server.close();
  globalThis.fetch = realFetch;
});

describe('Pro Day acceptance (mocked feeds)', () => {
  let accountId = '';
  let runId = '';

  it('shows and refreshes the public cost ladder through the research API', async () => {
    const empty = await call('GET', '/api/research/costs?symbol=ETHUSDT');
    expect(empty.json.snapshot).toBeNull();
    const fresh = await call('POST', '/api/research/costs', { symbol: 'ETHUSDT' });
    expect(fresh.status).toBe(200);
    expect(fresh.json).toMatchObject({
      source: 'public-book snapshot', product: 'spot',
      snapshot: { venue: 'binance', halfSpreadBps: 5, asOf: expect.any(Number), sampleCount: 1 },
    });
    const cached = await call('GET', '/api/research/costs?symbol=ETHUSDT');
    expect(cached.json.snapshot).toEqual(fresh.json.snapshot);
    expect((await call('GET', '/api/research/costs?symbol=ETHUSDT&venue=unknown')).status).toBe(400);
  });

  it('opens an account; a trade without a stop is refused, one with a stop fills', async () => {
    const a = await call('POST', '/api/accounts', { name: 'Acceptance', mode: 'live', balance: 100_000 });
    expect(a.status).toBe(200);
    accountId = a.json.account?.id ?? a.json.accountId ?? a.json.id;
    expect(accountId).toBeTruthy();
    const emptyRisk = await call('GET', `/api/risk?accountId=${accountId}`);
    expect(emptyRisk.json).toMatchObject({ headline: null, headlineNote: expect.stringMatching(/no validated VaR/i),
      volatility: { fractionOfGrossExposure: null, grossExposureUsd: 0 } });
    expect((await call('POST', `/api/accounts/${accountId}/activate`)).json.ok).toBe(true);
    const px = close(Math.floor(Date.now() / 1000 / DAY) - 1);
    (server.brokers as any).onLiveQuote({ symbol: 'BTCUSDT', bid: px - 1, ask: px + 1, last: px, time: Math.floor(Date.now() / 1000), source: 'test' });
    // the desk's discipline rule: no stop, no trade
    const naked = { accountId, symbol: 'BTCUSDT', side: 'buy', type: 'market', qty: 0.5 };
    const refused = await call('POST', '/api/orders/preview', naked);
    expect(refused.json.ok).toBe(false);
    expect(refused.json.error).toMatch(/stop loss/);
    const order = { ...naked, stopLoss: Math.round(px * 0.9) };
    const pv = await call('POST', '/api/orders/preview', order);
    expect(pv.json.ok).toBe(true);
    const placed = await call('POST', '/api/orders', order);
    expect(placed.json.order.status).toBe('filled');
  });

  it('book risk: VaR from history, validated by its own backtest', async () => {
    const r = await call('GET', `/api/risk?accountId=${accountId}`);
    expect(r.json.volatility).toMatchObject({ denominator: expect.stringMatching(/gross USD exposure/i) });
    expect(r.json.volatility.fractionOfGrossExposure).toBeCloseTo(r.json.volUsd / r.json.grossExposure);
    expect(r.json.sources).toContainEqual(expect.objectContaining({ symbol: 'BTCUSDT', venue: 'binance', transport: 'rest' }));
    expect(r.status).toBe(200);
    expect(r.json.var95).toBeGreaterThan(0);
    expect(r.json.var99).toBeGreaterThanOrEqual(r.json.var95);
    expect(r.json.positions.map((p: any) => p.symbol)).toContain('BTCUSDT');
    expect(r.json.horizon).toBe('calendar day');
  });

  it('crisis stress replays the book through named windows', async () => {
    const r = await call('GET', `/api/stress?accountId=${accountId}`);
    expect(r.json.sources).toContainEqual(expect.objectContaining({ symbol: 'BTCUSDT', venue: 'binance', transport: 'rest' }));
    expect(r.status).toBe(200);
    const covid = r.json.results.find((x: any) => (x.crisis?.id ?? x.id) === 'covid-2020');
    expect(covid).toBeDefined();
    expect(covid.pnl).not.toBe(0);
  });

  it('a CPCV study gives one verdict, is recorded, and replays to the same result', async () => {
    const r = await call('POST', '/api/backtest', { mode: 'cpcv', strategy: 'donchian-breakout', symbol: 'BTCUSDT', tf: '1d', from: Date.parse('2019-01-01') / 1000, groups: 6, testGroups: 2, maxTrials: 12, folds: 6, anchored: true });
    expect(r.status).toBe(200);
    const res = r.json.result?.cpcv ?? r.json.result ?? r.json;
    expect(['likely-real', 'inconclusive', 'likely-overfit', 'no-edge']).toContain(res.headline.verdict);
    expect(res.pathSharpes.length).toBeGreaterThanOrEqual(6);
    expect(res.walkForward).toHaveProperty('oosSharpe');
    expect(res.walkForward).toHaveProperty('efficiency');
    expect(res.walkForward.setup).toMatchObject({ folds: 6, window: 'anchored', anchored: true, maxTrials: 12 });
    expect(res.walkForward.comparisonToDefault.differs).toBe(true);
    expect(res.walkForward.comparisonToDefault.differences.join(' ')).toMatch(/folds 6 vs 5.*anchored vs rolling/);
    const wf = await call('POST', '/api/backtest', { mode: 'walkforward', strategy: 'donchian-breakout', symbol: 'BTCUSDT', tf: '1d', from: Date.parse('2019-01-01') / 1000, maxTrials: 12, folds: 6, anchored: true });
    expect(wf.status).toBe(200);
    expect(wf.json.result.setup).toEqual(res.walkForward.setup);
    expect(wf.json.result.oosSharpe).toBeCloseTo(res.walkForward.oosSharpe, 10);
    expect(wf.json.result.efficiency).toEqual(res.walkForward.efficiency);
    expect(res.headline).toHaveProperty('walkForwardOosSharpe');
    expect(res.headline.reasons.join(' ')).toMatch(/Walk-forward OOS Sharpe/);
    if (!res.oosBandIsDistribution) expect(res.headline.reasons.join(' ')).not.toMatch(/5–95%/);
    if (!res.oosBandIsDistribution) expect(res.warnings.join(' ')).toMatch(/not a distribution/);
    runId = r.json.manifest?.id ?? r.json.manifest;
    expect(runId).toBeTruthy();
    const audit = await call('GET', `/api/research/trials?explain=1&runId=${runId}`);
    expect(audit.status).toBe(200);
    expect(audit.json.audit).toMatchObject({ runId, available: true, complete: true });
    const ledger = await call('GET', '/api/research/trials?explain=1');
    expect(ledger.status).toBe(200);
    expect(ledger.json.datasets.flatMap((d: any) => d.priorRuns)).toContainEqual(
      expect.objectContaining({ runId, strategy: 'donchian-breakout', configurations: expect.arrayContaining([expect.any(Object)]) }),
    );
    const rp = await call('POST', `/api/lab-runs/${runId}/replay`);
    expect(rp.status).toBe(200);
    expect(rp.json.match ?? rp.json.verdict).toBeTruthy();
    expect(JSON.stringify(rp.json)).toMatch(/match/i);
  }, 120_000);

  it('the kill switch blocks routed orders, and both are audited', async () => {
    await call('POST', '/api/route/kill', { reason: 'acceptance drill' });
    const st = await call('GET', '/api/route/status');
    expect(JSON.stringify(st.json)).toMatch(/kill/i);
    expect(st.json.liveAllowed).toBe(false);
    const before = alpacaOrderPosts;
    const r = await call('POST', '/api/route/orders', { venue: 'alpaca', symbol: 'BTCUSDT', side: 'buy', qty: 0.001, type: 'market', clientId: 'acc-1' });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(r.json)).toMatch(/kill/i);
    expect(alpacaOrderPosts).toBe(before); // nothing reached the broker
    const audit = await call('GET', '/api/route/audit?limit=50');
    const actions = JSON.stringify(audit.json);
    expect(actions).toMatch(/"kill"/);
    expect(actions).toMatch(/"refused"/);
  });

  it('after a restart on the same database the book, the run and the kill switch survive', async () => {
    await server.close();
    server = await createServer({ port: 0, noStreams: true, logger: false });
    const acc = await call('GET', '/api/accounts');
    expect(acc.json.active).toBe(accountId);
    const st = await call('GET', `/api/state?accountId=${accountId}`);
    expect(JSON.stringify(st.json)).toMatch(/BTCUSDT/);
    const run = await call('GET', `/api/lab-runs/${runId}`);
    expect(run.status).toBe(200);
    const k = await call('GET', '/api/route/status');
    expect(k.json.liveAllowed).toBe(false);
    expect(JSON.stringify(k.json)).toMatch(/kill/i);
  });
});
