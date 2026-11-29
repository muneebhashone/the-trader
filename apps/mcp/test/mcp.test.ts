import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { compact, envelope, provenance } from '../src/provenance.ts';
import { ConfirmStore } from '../src/confirm.ts';
import { TraderApi } from '../src/api.ts';
import { zonedToUtc } from '@trader/shared';
import { annotateQuote, registerTools } from '../src/tools.ts';

describe('provenance', () => {
  it('collects sources, synthetic spreads, delays, stale quotes and warnings', () => {
    const now = 2_000_000_000;
    const p = provenance(
      'x',
      [
        { symbol: 'BTCUSDT', bid: 1, ask: 2, time: now - 1, source: 'binance' },
        { symbol: 'SPY', bid: 1, ask: 2, time: now - 10, source: 'yahoo', synthSpread: true, delayedSec: 900 },
        { symbol: 'EURUSD', bid: 1, ask: 2, time: now - 4000, source: 'tradingview' },
        { result: { warnings: ['Only 10 trades'] } },
      ],
      now,
    );
    expect(p.sources.sort()).toEqual(['binance', 'tradingview', 'yahoo']);
    expect(p.syntheticSpread).toEqual(['SPY']);
    expect(p.delayed).toEqual([{ symbol: 'SPY', sec: 900 }]);
    expect(p.stale).toEqual([{ symbol: 'EURUSD', ageSec: 4000 }]);
    expect(p.warnings).toEqual(['Only 10 trades']);
    expect(p.closedMarket).toBeUndefined();
    expect(p.wideSpread).toBeUndefined();
  });

  it('warns that a closed or wide quote is not a tradable price, and ignores a greek value', () => {
    const p = provenance('GET /api/quotes', [
      { symbol: 'SPY', bid: 100, ask: 108, spreadBp: 769.23, closedMarket: true, wideSpread: true },
      { symbol: 'EURUSD', bid: 1.1, ask: 1.1003, spreadBp: 2, closedMarket: true, wideSpread: false },
      { greeks: { value: -0.55, delta: 0.4 } },
    ]);
    expect(p.closedMarket).toEqual(['SPY', 'EURUSD']);
    expect(p.wideSpread).toEqual(['SPY']);
    expect(p.warnings).toEqual([
      'SPY: not a tradable price (session closed, wide spread 769bp)',
      'EURUSD: not a tradable price (session closed)',
    ]);
    expect(p.stale).toEqual([]);
  });

  it('downsamples long arrays (keeping first and last), drops only structured keys, and says so', () => {
    const c = compact({ equity: Array.from({ length: 1000 }, (_, i) => i), trades: [{ a: 1 }], metrics: { trades: 12 } }, { max: 10, drop: ['trades'] });
    const d = c.data as any;
    expect(d.equity).toHaveLength(10);
    expect(d.equity[0]).toBe(0);
    expect(d.equity[9]).toBe(999);
    expect(d.trades).toBeUndefined();
    expect(d.metrics.trades).toBe(12);
    expect(c.truncated.join(' ')).toMatch(/equity: 1000 items downsampled to 10/);
    expect(c.truncated.join(' ')).toMatch(/trades: omitted/);
  });

  it('preserves fractional timestamps at full precision', () => {
    expect(compact({ time: 1800000123.456 }).data).toEqual({ time: 1800000123.456 });
  });

  it('envelope puts provenance first', () => {
    expect(Object.keys(envelope('e', { a: 1 }))).toEqual(['provenance', 'data']);
  });
});

describe('confirmation tokens', () => {
  it('are single use and expire', () => {
    let t = 0;
    const s = new ConfirmStore<number>(120, () => t);
    const a = s.issue(1, 'one');
    expect(s.take(a.token).payload).toBe(1);
    expect(() => s.take(a.token)).toThrow(/already-used/);
    const b = s.issue(2, 'two');
    t = 121;
    expect(() => s.take(b.token)).toThrow(/expired/);
  });
});

/** A fake Trader server: records requests, answers from a table. */
function fakeServer(routes: Record<string, (body: any, url: URL) => unknown>) {
  const calls: { method: string; path: string; body: any; headers?: Record<string, string> }[] = [];
  const f = (async (input: any, init?: any) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: url.pathname, body, headers: init?.headers });
    const h = routes[`${method} ${url.pathname}`];
    if (!h) return new Response(JSON.stringify({ error: 'no route' }), { status: 404 });
    return new Response(JSON.stringify(h(body, url)), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { f, calls };
}

async function connect(api: TraderApi) {
  const server = new McpServer({ name: 'trader', version: 't' });
  registerTools(server, api);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 't', version: 't' });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args });
    return { error: !!r.isError, text: r.content[0].text as string, json: r.isError ? null : JSON.parse(r.content[0].text) };
  };
  return { client, call };
}

const PREVIEW_OK = (body: any) => ({
  ok: true,
  symbol: 'BTCUSDT',
  side: body.side,
  type: body.type,
  qty: body.qty,
  leverage: 1,
  refPrice: 50000,
  quoteTime: Date.now() / 1000,
  marketOpen: true,
  rulesEnabled: true,
  equity: 10000,
  freeMargin: 10000,
  notionalUsd: body.qty * 50000,
  riskUsd: body.qty * 1000,
  riskPct: (body.qty * 1000) / 10000,
});

describe('annotateQuote', () => {
  afterEach(() => vi.useRealTimers());
  const at = (iso: string) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(iso));
    return Date.parse(iso) / 1000;
  };
  const q = (symbol: string, bid: number, ask: number, now: number) => annotateQuote({ symbol, bid, ask, time: now }, now);
  const fresh = (row: object) => row as { ageSec?: number; closedSince?: string };

  it('flags a shut equity session and a spread past the equity or major-FX line', () => {
    const sat = at('2026-11-28T15:00:00Z');
    const spySat = q('SPY', 96, 104, sat);
    expect(spySat.spreadBp).toBeCloseTo(800, 6);
    expect(spySat.closedMarket).toBe(true);
    expect(spySat.wideSpread).toBe(true);
    expect(spySat).not.toHaveProperty('ageSec');
    const equityClose = new Date(zonedToUtc(2026, 11, 27, 16, 0, 'America/New_York') * 1000).toISOString();
    expect(fresh(spySat).closedSince).toBe(equityClose);
    expect(fresh(q('QQQ', 96, 104, sat)).closedSince).toBe(equityClose);
    expect(q('NVDA', 96, 104, sat)).toMatchObject({ closedMarket: true, wideSpread: true, closedSince: equityClose });
    expect(fresh(q('EURUSD', 1.1, 1.1002, sat)).closedSince).toBe(new Date(zonedToUtc(2026, 11, 27, 17, 0, 'America/New_York') * 1000).toISOString());
    expect(q('EURUSD', 1.1, 1.104, sat).wideSpread).toBe(true);
    expect(q('EURUSD', 1.1, 1.104, sat).closedMarket).toBe(true);
    const btc = q('BTCUSDT', 95000, 105000, sat);
    expect(btc.spreadBp).toBeCloseTo(1000, 6);
    expect(btc.closedMarket).toBe(false);
    expect(btc.wideSpread).toBe(true); // 1000bp on crypto is past its 50bp line
    expect(btc).not.toHaveProperty('closedSince');
    expect(fresh(btc).ageSec).toBe(0);
    expect(q('XAUUSD', 2000, 2200, sat)).toMatchObject({ closedMarket: true, wideSpread: true });
    expect(q('BTCUSDT', 99990, 100010, sat).wideSpread).toBe(false);
    expect(q('OGDC', 200, 300, sat).wideSpread).toBe(true); // PSX stock: the stock line applies on every exchange
    expect(q('SPY', 199, 201, sat)).toMatchObject({ closedMarket: true, wideSpread: false });
    expect(q('EURUSD', 1997, 2003, sat).spreadBp).toBeCloseTo(30, 6);
    expect(q('EURUSD', 1997, 2003, sat).wideSpread).toBe(false);
    expect(q('ZZZZ', 96, 104, sat)).toMatchObject({ closedMarket: true, wideSpread: true });

    const wed = at('2026-11-25T15:00:00Z');
    const spyWed = q('SPY', 96, 104, wed);
    expect(spyWed).toMatchObject({ closedMarket: false, wideSpread: true, ageSec: 0 });
    expect(spyWed).not.toHaveProperty('closedSince');
    expect(q('SPY', 100, 100.02, wed)).toMatchObject({ closedMarket: false, wideSpread: false });
    expect(q('EURUSD', 1.1, 1.1002, wed)).toMatchObject({ closedMarket: false, wideSpread: false });

    const pre = at('2026-11-25T12:00:00Z');
    expect(q('SPY', 100, 100.02, pre).closedMarket).toBe(true);
    expect(q('SPY', 108, 100, sat)).toMatchObject({ wideSpread: false, spreadBp: expect.any(Number) });
    expect(annotateQuote({ symbol: 'SPY', bid: 0, ask: 108, time: sat }, sat).spreadBp).toBeNull();
    expect(annotateQuote({ symbol: 'SPY', bid: 0, ask: 108, time: sat }, sat).wideSpread).toBe(false);
  });
});

describe('trader-mcp tools', () => {
  it('forwards a market_bars venue preference and exposes the actual venue and failover', async () => {
    const { f } = fakeServer({ 'GET /api/candles': (_, url) => {
      expect(url.searchParams.get('prefer')).toBe('binance');
      return { symbol: 'BTCUSDT', candles: [], source: 'bybit', venue: 'bybit', transport: 'rest', failover: 'failover from binance to bybit' };
    } });
    const { client, call } = await connect(new TraderApi('http://t', f));
    const result = await call('market_bars', { symbol: 'BTCUSDT', prefer: 'binance' });
    expect(result.error).toBe(false);
    expect(result.json.data).toMatchObject({ venue: 'bybit', transport: 'rest' });
    expect(result.json.provenance.warnings).toContain('failover from binance to bybit');
    await client.close();
  });

  it('returns package rows from reset runs via journal_trades', async () => {
    const row = { id: 'package', kind: 'options-package', run: 0, side: 'credit', entryNetPremium: -100, rMultiple: 0.5 };
    const { f } = fakeServer({ 'GET /api/trades': (_, url) => {
      expect(url.searchParams.get('run')).toBe('all');
      return [row];
    } });
    const { client, call } = await connect(new TraderApi('http://t', f));
    const result = await call('journal_trades', { allRuns: true });
    expect(result.error).toBe(false);
    expect(result.json.provenance.endpoint).toBe('GET /api/trades');
    expect(result.json.data).toEqual([row]);
    await client.close();
  });

  it('shows and refreshes research costs with venue provenance', async () => {
    const data = { source: 'public-book snapshot', snapshot: { venue: 'deribit', asOf: 1_800_000_000, sampleCount: 2 } };
    const symbol = 'BTC-25DEC26-70000-C';
    const { f } = fakeServer({
      'GET /api/research/costs': (_body, url) => {
        expect(url.searchParams.get('symbol')).toBe(symbol);
        return data;
      },
      'POST /api/research/costs': body => {
        expect(body).toMatchObject({ symbol, venue: 'deribit' });
        return data;
      },
    });
    const { client, call } = await connect(new TraderApi('http://t', f));
    expect((await call('research_costs', { symbol })).json.data).toEqual(data);
    const result = await call('research_costs', { symbol, venue: 'deribit', refresh: true });
    expect(result.json.provenance.endpoint).toBe('POST /api/research/costs');
    expect(result.json.provenance.sources).toContain('deribit');
    await client.close();
  });

  it('forwards research optimisation filters without changing omitted defaults', async () => {
    const bodies: any[] = [];
    const { f } = fakeServer({ 'POST /api/backtest': body => { bodies.push(body); return { result: {} }; } });
    const { client, call } = await connect(new TraderApi('http://t', f));
    expect((await call('research_run', { mode: 'walkforward', strategy: 'slow', symbol: 'SPY', minTrades: 0, maxDrawdown: 0.3, oosFraction: 0.2, anchored: true, purge: 10, embargo: 0.05, costMultiplier: 1.5 })).error).toBe(false);
    expect(bodies[0]).toMatchObject({ minTrades: 0, maxDrawdown: 0.3, oosFraction: 0.2, anchored: true, purge: 10, embargo: 0.05, costMultiplier: 1.5 });
    expect((await call('research_walkforward', { strategy: 'slow', symbol: 'SPY', minTrades: 1, maxDrawdown: 0.2, costMultiplier: 2 })).error).toBe(false);
    expect(bodies[1]).toMatchObject({ mode: 'walkforward', minTrades: 1, maxDrawdown: 0.2, costMultiplier: 2 });
    expect((await call('research_run', { mode: 'optimize', strategy: 'slow', symbol: 'SPY' })).error).toBe(false);
    expect(bodies[2].minTrades).toBeUndefined();
    await client.close();
  });
  it('forwards registered hypotheses and perpetual exposure resets', async () => {
    const preRegistered = { hypothesis: 'Trend persists', config: { fast: 8, slow: 21, allowShort: true }, declaredAt: '2024-01-01' };
    const { f } = fakeServer({ 'POST /api/backtest': body => {
      expect(body).toMatchObject({ mode: 'cpcv', preRegistered, perp: true, rebalance: 'daily' });
      return { result: { preRegistered: { declaredOnly: { rawTrials: 1 } }, walkForwardBootstrap: { folds: 4 }, fallbackAlpha: { effectiveAdjustedPValue: 0.4 } } };
    } });
    const { client, call } = await connect(new TraderApi('http://t', f));
    const res = await call('research_run', { mode: 'cpcv', strategy: 'ema-trend', symbol: 'BTCUSDT', perp: true, rebalance: 'daily', preRegistered });
    expect(res.error).toBe(false);
    expect(res.json.data.result).toMatchObject({ preRegistered: { declaredOnly: { rawTrials: 1 } }, walkForwardBootstrap: { folds: 4 }, fallbackAlpha: { effectiveAdjustedPValue: 0.4 } });
    await client.close();
  });

  it('passes through a research ledger audit and the optional loaded-strategy sensitivity', async () => {
    const audit = { runId: 'abc', priorRuns: [{ strategySource: 'not loaded', trials: 4 }] };
    const { f } = fakeServer({
      'GET /api/research/trials': (_, url) => {
        expect(url.searchParams.get('explain')).toBe('1');
        expect(url.searchParams.get('runId')).toBe('abc');
        return { audit };
      },
      'POST /api/backtest': body => {
        expect(body.excludeNotLoadedTrials).toBe(true);
        return { result: { headline: { deflation: { loadedStrategiesOnly: { excludedInheritedTrials: 4 } } }, fallbackAlpha: { pValue: 0.02, adjustedPValue: 0.1 } } };
      },
    });
    const { client, call } = await connect(new TraderApi('http://t', f));
    const explain = await call('research_trials', { explain: true, runId: 'abc' });
    expect(explain.json.data.audit).toEqual(audit);
    expect(explain.json.provenance.endpoint).toBe('GET /api/research/trials');
    const run = await call('research_run', { strategy: 'slow', mode: 'cpcv', symbol: 'BTCUSDT', excludeNotLoadedTrials: true });
    expect(run.json.data.result).toMatchObject({
      headline: { deflation: { loadedStrategiesOnly: { excludedInheritedTrials: 4 } } },
      fallbackAlpha: { pValue: 0.02, adjustedPValue: 0.1 },
    });
    await client.close();
  });

  it('returns a compact research decision with a full-detail opt-in', async () => {
    const equity = Array.from({ length: 75 }, (_, i) => ({ time: i, equity: 1000 }));
    const headline = { deflation: { deskLedger: { value: 0.066, rawTrials: 1000 }, runOnly: { value: 0.997, rawTrials: 25 } },
      pboAssessment: { status: 'diagnostic' }, verdict: 'inconclusive' };
    const { f } = fakeServer({ 'POST /api/backtest': body => {
      expect(body.full).toBeUndefined();
      return { trials: { thisRun: 25 }, result: { headline, equity, trials: [{ params: {} }], metrics: { trades: 34 }, bestResult: { equity } } };
    } });
    const { client, call } = await connect(new TraderApi('http://t', f));
    const args = { strategy: 'slow', mode: 'cpcv', symbol: 'SPY' };
    const brief = (await call('research_run', args)).json;
    expect(brief.data).toMatchObject({ trials: { thisRun: 25 }, result: { headline, metrics: { trades: 34 } } });
    expect(brief.data.result.equity).toBeUndefined();
    expect(brief.data.result.trials).toBeUndefined();
    expect(brief.data.result.bestResult.equity).toBeUndefined();
    expect(brief.provenance.truncated).toContain('result.equity: omitted');
    const full = (await call('research_run', { ...args, full: true })).json;
    expect(full.data.result.equity).toHaveLength(75);
    expect(full.data.result.bestResult.equity).toHaveLength(75);
    expect(full.data.result.trials).toHaveLength(1);
    await client.close();
  });
  it('summarises scenario contributions and retains the full leg rows on request', async () => {
    const positions = Array.from({ length: 7 }, (_, i) => ({
      symbol: `leg-${i}`, pnl: -i - 1, method: 'beta', r2: 0.25, betaQuality: 'weak', factorMoves: { QQQ: -0.1 }, beta: { QQQ: 0.4 },
    }));
    const { f } = fakeServer({ 'POST /api/risk/scenarios': body => {
      expect(body.full).toBeUndefined();
      return { scenarios: [{ name: 'equities', pnl: -28, pnlExcludingWeakFit: null, weakFit: { count: 7, pnl: -28, allBetaFitsWeak: true }, positions }] };
    } });
    const { client, call } = await connect(new TraderApi('http://t', f));
    const brief = (await call('risk_scenarios', {})).json.data.scenarios[0];
    expect(brief).toMatchObject({ pnl: -28, pnlExcludingWeakFit: null, weakFit: { count: 7, pnl: -28, allBetaFitsWeak: true }, positionCount: 7 });
    expect(brief.positions).toBeUndefined();
    expect(brief.largestContributors[0]).toMatchObject({ factorMoves: { QQQ: -0.1 }, beta: { QQQ: 0.4 }, r2: 0.25 });
    expect(brief.largestWeakContributors.map((p: { symbol: string }) => p.symbol)).toEqual(['leg-6', 'leg-5', 'leg-4']);
    expect((await call('risk_scenarios', { full: true })).json.data.scenarios[0].positions).toHaveLength(7);
    await client.close();
  });

  it('returns modelled scenario results with provenance and forwards custom shocks', async () => {
    const { f } = fakeServer({
      'POST /api/risk/scenarios': (body) => {
        expect(body.shocks[0].moves.SPY).toBe(-0.1);
        expect(body.shocks[0].ivShift).toBe(20);
        return { scenarios: [{ label: 'modelled shock, not a historical observation', warnings: ['ABC: history unavailable'] }], sources: [{ source: 'yahoo', symbol: 'SPY' }] };
      },
    });
    const { client, call } = await connect(new TraderApi('http://t', f));
    const result = await call('risk_scenarios', { includeBuiltins: false, shocks: [{ name: 'test', moves: { SPY: -0.1 }, ivShift: 20 }] });
    expect(result.error).toBe(false);
    expect(result.json.provenance.endpoint).toBe('POST /api/risk/scenarios');
    expect(result.json.provenance.sources).toContain('yahoo');
    expect(result.json.provenance.warnings).toContain('ABC: history unavailable');
    await client.close();
  });
  it('returns calendar sources and outages through the provenance envelope', async () => {
    const { f } = fakeServer({
      'GET /api/events': (_body, url) => {
        expect(url.searchParams.get('symbols')).toBe('AAPL,BTCUSDT');
        expect(url.searchParams.get('to')).toBe('2026-12-31');
        return { events: [{ source: 'BLS', kind: 'cpi' }], warnings: ['Yahoo unavailable'] };
      },
    });
    const { client, call } = await connect(new TraderApi('http://t', f));
    const result = await call('market_events', { symbols: ['AAPL', 'BTCUSDT'], to: '2026-12-31' });
    expect(result.error).toBe(false);
    expect(result.json.provenance.sources).toContain('BLS');
    expect(result.json.provenance.warnings).toContain('Yahoo unavailable');
    await client.close();
  });
  it('returns edge-live positioning from any folder, with no credentials', async () => {
    const seen: URL[] = [];
    const { f, calls } = fakeServer({
      'GET /api/edge-data': (_body, url) => {
        seen.push(url);
        return { cot: { asOf: '2026-11-24', rows: [{ market: 'GOLD', net: 1 }] }, threshold: { count: 2 }, ftd: { total: 3 }, psx: { indices: [] }, notes: [] };
      },
    });
    const { client, call } = await connect(new TraderApi('http://t', f));
    const spec = (await client.listTools()).tools.find((tool) => tool.name === 'market_positioning');
    expect(spec?.description).toMatch(/no API key/i);
    expect(spec?.description).toMatch(/no credentials/i);
    expect(spec?.description).toMatch(/CFTC/);
    expect(JSON.stringify(spec?.inputSchema ?? {})).not.toMatch(/api_key|apiKey|secret|password/);
    const result = await call('market_positioning');
    expect(result.error).toBe(false);
    expect(result.json.provenance.endpoint).toBe('GET /api/edge-data');
    expect(result.json.data.cot.asOf).toBe('2026-11-24');
    expect(seen[0].pathname).toBe('/api/edge-data');
    expect(seen[0].search).not.toMatch(/api_key|apiKey|token|secret/i);
    expect(seen[0].searchParams.get('refresh')).toBeNull();
    expect(calls[0].headers?.authorization).toBeUndefined();
    const again = await call('market_positioning', { refresh: true });
    expect(again.error).toBe(false);
    expect(seen[1].searchParams.get('refresh')).toBe('1');
    expect(spec?.description).toMatch(/freshness|delayed-by-holiday/);
    expect(spec?.description).toMatch(/relevant/);
    const ranked = await call('market_positioning', { relevantTo: ['BTCUSDT', 'ETHUSDT'] });
    expect(ranked.error).toBe(false);
    expect(seen[2].searchParams.get('relevantTo')).toBe('BTCUSDT,ETHUSDT');
    expect(seen[2].searchParams.get('refresh')).toBeNull();
    await client.close();
  });
  it('asks the shared server to score this process desk, not whatever desk the server was started in', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-mcp-desk-'));
    const legacy = path.join(dir, '.claude', 'skills', 'trading-coach', 'desk');
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'calls.json'), '[]\n');
    const prev = process.env.TRADER_ROOT;
    process.env.TRADER_ROOT = dir;
    const seen: URL[] = [];
    try {
      const { f } = fakeServer({
        'GET /api/desk': (_body, url) => {
          seen.push(url);
          return { deskDir: url.searchParams.get('deskDir'), deskSource: url.searchParams.get('deskSource'), calls: [{ id: 7, claim: 'plugin desk' }] };
        },
      });
      const { client, call } = await connect(new TraderApi('http://t', f));
      const result = await call('desk_snapshot', { fresh: true });
      expect(result.error).toBe(false);
      expect(seen[0].searchParams.get('deskDir')).toBe(legacy);
      expect(seen[0].searchParams.get('deskSource')).toBe('TRADER_ROOT');
      expect(seen[0].searchParams.get('fresh')).toBe('1');
      expect(result.json.data.calls).toEqual([{ id: 7, claim: 'plugin desk' }]);
      expect(result.json.data.deskDir).toBe(legacy);
      await client.close();
    } finally {
      if (prev === undefined) delete process.env.TRADER_ROOT;
      else process.env.TRADER_ROOT = prev;
    }
  });
  it('labels a stored live account as paper on live prices and keeps the stored mode', async () => {
    const { f } = fakeServer({
      'GET /api/accounts': () => ({
        active: 'main',
        accounts: [
          { accountId: 'main', account: { name: 'Main', mode: 'live' }, summary: { equity: 10000 }, positions: [], orders: [] },
          { accountId: 'rep', account: { name: 'Replay', mode: 'replay' }, summary: { equity: 5000 } },
        ],
      }),
    });
    const { client, call } = await connect(new TraderApi('http://t', f));
    const live = await call('account_state');
    expect(live.error).toBe(false);
    expect(live.json.data.account.mode).toBe('paper (live market data)');
    expect(live.json.data.account.storedMode).toBe('live');
    expect(live.json.data.modeLabel).toBe('paper (live market data)');
    expect(live.json.data.otherAccounts[0]).toMatchObject({ mode: 'replay', storedMode: 'replay' });
    expect(live.json.provenance.notes.join(' ')).toMatch(/paper on live prices/);
    expect(live.json.provenance.notes.join(' ')).toMatch(/not real money/);
    const replay = await call('account_state', { accountId: 'rep' });
    expect(replay.json.data.account.mode).toBe('replay');
    expect(replay.json.data.account.storedMode).toBe('replay');
    expect(replay.json.provenance.notes ?? []).toEqual([]);
    await client.close();
  });
  it('sets, lists and deletes price alerts without an order confirmation token', async () => {
    const { f, calls } = fakeServer({
      'GET /api/price-alerts': () => ({ alerts: [] }),
      'POST /api/price-alerts': body => ({ alert: { id: 'a1', ...body } }),
      'DELETE /api/price-alerts/a1': () => ({ deleted: true }),
    });
    const { client, call } = await connect(new TraderApi('http://t', f));
    expect((await call('alerts_list')).error).toBe(false);
    expect((await call('alerts_set', { symbol: 'AAPL', price: 100, direction: 'up' })).error).toBe(false);
    expect((await call('alerts_delete', { id: 'a1' })).error).toBe(false);
    expect(calls.map(c => c.method)).toEqual(['GET', 'POST', 'DELETE']);
    await client.close();
  });
  it('asks the chain for a compact page around spot unless told otherwise', async () => {
    const seen: URL[] = [];
    const { f } = fakeServer({
      'GET /api/options/chain': (_body, url) => {
        seen.push(url);
        return { root: url.searchParams.get('root'), quotes: [], total: 0, page: Number(url.searchParams.get('page')), fields: url.searchParams.get('fields') };
      },
    });
    const { call } = await connect(new TraderApi('http://t', f));
    const d = await call('deriv_chain', { root: 'BTC' });
    expect(d.error).toBe(false);
    expect(seen[0].searchParams.get('pct')).toBe('25');
    expect(seen[0].searchParams.get('page')).toBe('1');
    expect(seen[0].searchParams.get('limit')).toBe('40');
    expect(seen[0].searchParams.get('fields')).toBe('compact');
    expect(seen[0].searchParams.get('expiry')).toBeNull();
    const full = await call('deriv_chain', { root: 'SPY', expiry: '2026-12-18', pct: 0, page: 2, limit: 10, fields: 'full' });
    expect(full.error).toBe(false);
    expect(seen[1].searchParams.get('root')).toBe('SPY');
    expect(seen[1].searchParams.get('expiry')).toBe('2026-12-18');
    expect(seen[1].searchParams.get('pct')).toBe('0');
    expect(seen[1].searchParams.get('page')).toBe('2');
    expect(seen[1].searchParams.get('limit')).toBe('10');
    expect(seen[1].searchParams.get('fields')).toBe('full');
  });
  it('exposes the desk toolset, and nothing that sends an order to a real broker', async () => {
    const { client } = await connect(new TraderApi('http://t', fakeServer({}).f));
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const n of ['account_state', 'market_quotes', 'research_run', 'risk_book', 'exec_preview', 'exec_place', 'route_kill', 'journal_stats']) expect(names).toContain(n);
    expect(names.some((n) => /route_(order|submit|place|rearm)/.test(n))).toBe(false);
  });

  it('preview → place: places exactly the previewed order, once; sizes from riskPct', async () => {
    const { f, calls } = fakeServer({
      'GET /api/instrument/BTCUSDT': () => ({ minQty: 0.00001, qtyStep: 0.00001 }),
      'POST /api/orders/preview': PREVIEW_OK,
      'GET /api/risk': () => ({ var95: 50, equity: 10000, warnings: [] }),
      'POST /api/orders': (b) => ({ order: { id: 'o1', ...b, status: 'open' } }),
    });
    const { call } = await connect(new TraderApi('http://t', f));
    const p = await call('exec_preview', { symbol: 'BTCUSDT', side: 'buy', type: 'market', riskPct: 0.005, stopLoss: 49000 });
    expect(p.error).toBe(false);
    expect(p.json.data.preview.qty).toBeCloseTo(0.05, 8); // 0.5% of 10k = $50 at $1000 risk per unit
    const token = p.json.data.confirm.token;
    expect(calls.some((c) => c.method === 'POST' && c.path === '/api/orders')).toBe(false); // the preview placed nothing
    const placed = await call('exec_place', { token });
    expect(placed.json.data.order.qty).toBeCloseTo(0.05, 8);
    expect(placed.json.data.order.stopLoss).toBe(49000);
    const again = await call('exec_place', { token });
    expect(again.error).toBe(true);
    expect(calls.filter((c) => c.method === 'POST' && c.path === '/api/orders')).toHaveLength(1);
  });

  it('a refused preview issues no token and says why', async () => {
    const { f } = fakeServer({
      'POST /api/orders/preview': () => ({ ok: false, error: 'Rule: every new position needs a stop loss.', symbol: 'BTCUSDT', marketOpen: true, equity: 1, freeMargin: 1, rulesEnabled: true }),
    });
    const { call } = await connect(new TraderApi('http://t', f));
    const p = await call('exec_preview', { symbol: 'BTCUSDT', side: 'buy', qty: 1 });
    expect(p.json.data.confirm).toBeUndefined();
    expect(p.json.data.flags.join(' ')).toMatch(/REFUSED: Rule: every new position needs a stop loss/);
    expect(p.json.data.flags.join(' ')).toMatch(/No stop loss/);
  });

  it('puts closedMarket and wideSpread on the quote and says it is not a tradable price', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-28T15:00:00Z'));
    try {
      const { f } = fakeServer({
        'GET /api/quotes': () => [{ symbol: 'SPY', bid: 100, ask: 108, last: 104, time: Date.now() / 1000, source: 'alpaca' }],
      });
      const { client, call } = await connect(new TraderApi('http://t', f));
      const r = await call('market_quotes', { symbols: ['SPY'] });
      expect(r.error).toBe(false);
      expect(r.json.data[0].closedMarket).toBe(true);
      expect(r.json.data[0].wideSpread).toBe(true);
      expect(r.json.data[0].ageSec).toBeUndefined();
      expect(r.json.data[0].closedSince).toBe(new Date(zonedToUtc(2026, 11, 27, 16, 0, 'America/New_York') * 1000).toISOString());
      expect(r.json.provenance.warnings.join(' ')).toMatch(/not a tradable price/);
      expect(r.json.provenance.closedMarket).toEqual(['SPY']);
      expect(r.json.provenance.wideSpread).toEqual(['SPY']);
      await client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('marks a shut scan by the last close and reports change in percent', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-28T15:00:00Z'));
    try {
      const now = Date.now() / 1000;
      const { f } = fakeServer({
        'GET /api/watchlist': () => ['SPY', 'QQQ', 'NVDA', 'BTCUSDT'],
        'GET /api/quotes': () => [
          { symbol: 'SPY', bid: 100, ask: 108, last: 104, changePct: 0.0123, time: now - 8, source: 'yahoo' },
          { symbol: 'QQQ', bid: 100, ask: 106, last: 103, changePct: -0.01, time: now - 8, source: 'yahoo' },
          { symbol: 'NVDA', bid: 100, ask: 110, last: 105, changePct: 0.02, time: now - 8, source: 'alpaca' },
          { symbol: 'BTCUSDT', bid: 95000, ask: 95010, last: 95005, changePct: 0.015, time: now - 8, source: 'binance' },
        ],
      });
      const { client, call } = await connect(new TraderApi('http://t', f));
      const r = await call('market_scan');
      expect(r.error).toBe(false);
      const closed = new Date(zonedToUtc(2026, 11, 27, 16, 0, 'America/New_York') * 1000).toISOString();
      const bySymbol = Object.fromEntries(r.json.data.map((row: { symbol: string }) => [row.symbol, row]));
      for (const symbol of ['SPY', 'QQQ', 'NVDA']) {
        expect(bySymbol[symbol].closedMarket).toBe(true);
        expect(bySymbol[symbol].wideSpread).toBe(true);
        expect(bySymbol[symbol].closedSince).toBe(closed);
        expect(bySymbol[symbol].ageSec).toBeUndefined();
        expect(bySymbol[symbol].changeUnit).toBe('percent');
        expect(bySymbol[symbol].changeBasis).toBe('previous daily close');
      }
      expect(bySymbol.SPY.changePct).toBeCloseTo(1.23, 6);
      expect(bySymbol.BTCUSDT.closedMarket).toBe(false);
      expect(bySymbol.BTCUSDT.ageSec).toBe(8);
      expect(bySymbol.BTCUSDT.changePct).toBeCloseTo(1.5, 6);
      expect(bySymbol.BTCUSDT.changeBasis).toBe('24h rolling');
      expect(bySymbol.BTCUSDT.closedSince).toBeUndefined();
      expect(r.json.provenance.closedMarket.sort()).toEqual(['NVDA', 'QQQ', 'SPY']);
      await client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports macro price changes in percent and yield changes in basis points', async () => {
    const { f } = fakeServer({
      'GET /api/tv/macro': () => ({
        rows: [
          { key: 'SPX500', last: 100, changePct: 0.0123, ageSec: 10 },
          { key: 'US10Y', last: 4.2, changeBps: 5, changePct: null, ageSec: 10, unit: '%' },
        ],
      }),
    });
    const { client, call } = await connect(new TraderApi('http://t', f));
    const r = await call('market_macro');
    expect(r.error).toBe(false);
    expect(r.json.data.rows[0]).toMatchObject({
      key: 'SPX500',
      changePct: 1.23,
      changeUnit: 'percent',
      changeBasis: 'previous daily close (TradingView session)',
    });
    expect(r.json.data.rows[1]).toMatchObject({
      key: 'US10Y',
      changeBps: 5,
      changeUnit: 'basis points',
      unit: '%',
      changeBasis: 'previous daily close (TradingView session)',
    });
    await client.close();
  });

  it('reports a stopped server as a readable tool error', async () => {
    const down = (async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    }) as unknown as typeof fetch;
    const { call } = await connect(new TraderApi('http://t', down));
    const r = await call('market_quotes');
    expect(r.error).toBe(true);
    expect(r.text).toMatch(/not running.*npm run dev/);
  });
});

describe('provenance: observation time, sample, assumptions, gaps', () => {
  const now = 1_800_000_000;
  it('reports the newest observation, the sample span, the model labels and what did not answer', () => {
    const p = provenance('GET /api/risk', {
      days: 500,
      from: now - 500 * 86400,
      to: now - 86400,
      horizon: 'calendar day',
      options: { method: 'full revaluation, frozen IV' },
      coverage: [{ source: 'https://bls.gov/x.ics', status: 'fallback', detail: 'snapshot' }, { source: 'yahoo', status: 'answered' }],
      missing: ['XYZ'],
      positions: [{ symbol: 'BTCUSDT', time: now - 3600, bid: 1, ask: 2 }],
    }, now);
    expect(p.asOf).toBe(new Date((now - 3600) * 1000).toISOString());
    expect(p.sample).toMatchObject({ n: 500, unit: 'days' });
    expect(p.assumptions).toEqual(expect.arrayContaining(['horizon: calendar day', 'options.method: full revaluation, frozen IV']));
    expect(p.unavailable).toEqual(expect.arrayContaining(['https://bls.gov/x.ics: fallback (snapshot)', 'XYZ: no data']));
    expect(p.complete).toBe(false); // something is unavailable, so the answer is not complete
    expect(p.scanTruncated).toBeUndefined();
    expect(provenance('GET /x', { positions: [{ symbol: 'BTCUSDT', time: now - 10, bid: 1, ask: 2 }] }, now).complete).toBe(true);
  });
  it('future events are not observations, and a scan that hits its limit says it is incomplete', () => {
    expect(provenance('GET /api/events', { events: [{ time: now + 10 * 86400, title: 'CPI' }] }, now).asOf).toBeUndefined();
    const huge = { rows: Array.from({ length: 300 }, (_, i) => ({ a: Array.from({ length: 40 }, (_, j) => ({ i, j })) })) };
    expect(provenance('GET /x', huge, now).complete).toBe(false);
    expect(provenance('GET /x', huge, now).scanTruncated).toBe(true);
  });
  it('macro and FX rows without a bid are still flagged stale', () => {
    const p = provenance('GET /api/macro', { board: [{ symbol: 'DXY', last: 104, time: now - 22 * 3600 }, { symbol: 'EURUSD', price: 1.08, ageSec: 90000 }, { symbol: 'BTCUSDT', last: 1, time: now - 5 }] }, now);
    expect(p.stale.map((s) => s.symbol).sort()).toEqual(['DXY', 'EURUSD']);
    // the macro board keys rows by `key`; fills are events, not quotes
    const m = provenance('GET /api/tv/macro', { rows: [{ key: 'US10Y', last: 4.9, ageSec: 80000 }], fills: [{ symbol: 'BTC-1', side: 'buy', price: 5, fee: 1, time: now - 7000 }] }, now);
    expect(m.stale.map((s) => s.symbol)).toEqual(['US10Y']);
  });
});

describe('strict tool arguments', () => {
  it('rejects an argument the tool does not take instead of silently using a default', async () => {
    const { f, calls } = fakeServer({ 'GET /api/candles': () => ({ symbol: 'BTCUSDT', candles: [] }) });
    const { client, call } = await connect(new TraderApi('http://t', f));
    const r = await call('market_bars', { symbol: 'BTCUSDT', interval: '1d' });
    expect(r.error).toBe(true);
    expect(r.text).toMatch(/interval/);
    expect(calls.length).toBe(0);
    await client.close();
  });
});

describe('preview VaR headline', () => {
  it('quotes the same VaR level before and after', async () => {
    const { sameLevelHeadline } = await import('../src/tools.ts');
    const h = sameLevelHeadline({ headline: 'var99', quoted: { var95: 1, var99: 2 }, validated: { var95: false, var99: true } }, { headline: 'var95', quoted: { var95: 0.5, var99: 0.9 }, validated: { var95: true, var99: false } });
    expect(h.headline).toMatchObject({ level: 'var99', before: 2, after: 0.9, validatedBefore: true, validatedAfter: false });
    expect(h.headlineNote).toMatch(/diagnostic/);
  });
});
