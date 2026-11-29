import { parseOptionAdds } from '@trader/shared';
import { PriceAlerts } from './price-alerts.ts';
import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import { MarketHub, type MoverKind, deribitDvolHistory, dukascopyNewYorkCloses, eventCalendar, macroSnapshot, movers } from '@trader/data';
import { OrderError, netOptionLegs } from '@trader/engine';
import {
  type AccountMode,
  type Drawing,
  type OrderRequest,
  CATALOG,
  DEFAULT_WATCHLIST,
  bookRisk,
  computeReadiness,
  type AlgoRequest,
  type Fill,
  type CalibrationSample,
  calibrate,
  psxCapitalGainsTax,
  computeStats,
  isValidTf,
  resolveInstrument,
  tfSeconds,
} from '@trader/shared';
import { openDb } from './db.ts';
import { tradingViewCredentials } from './secrets.ts';
import { BRIDGE_DIR, DESK_DIR, SNAPSHOT_DIR, WEB_DIST, deskSourceNote, ensureDirs, resolveRequestedDesk } from './paths.ts';
import * as repo from './repo.ts';
import { trialAudit, trialsSummary } from './trials-ledger.ts';
import { Router, type ShadowRecord, type VenueOrder } from './routing.ts';
import { Oms, type RouteLimits } from './oms.ts';
import { Alerts } from './alerts.ts';
import { StrategyRunner } from './runner.ts';
import { registerAnalyticsRoutes } from './analytics-routes.ts';
import { Bus } from './bus.ts';
import { FinancingService } from './financing.ts';
import { BrokerManager } from './brokers.ts';
import { ReplayManager } from './replay.ts';
import { Bridge } from './bridge.ts';
import { deskSnapshot, saveResolutions } from './desk.ts';
import { listRuns, loadRun } from './manifest.ts';
import { loadEdges, loadGlossary, loadLessons, loadScenarios } from './content.ts';
import { edgeData, presentEdge } from './edgedata.ts';
import { BacktestService } from './backtest.ts';
import { optionPackagesByRun, queryJournalTrades } from './options-journal.ts';
import { registerDerivatives } from './derivatives-routes.ts';
import { registerScenarioRoutes } from './scenario-routes.ts';

export interface ServerOptions {
  port?: number;
  host?: string;
  noStreams?: boolean;
  logger?: boolean;
}

export interface TraderServer {
  app: FastifyInstance;
  hub: MarketHub;
  brokers: BrokerManager;
  replay: ReplayManager;
  bridge: Bridge;
  bus: Bus;
  close(): Promise<void>;
}

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function createServer(opts: ServerOptions = {}): Promise<TraderServer> {
  ensureDirs();
  openDb();
  const bus = new Bus();
  const hub = new MarketHub({
    oandaToken: process.env.OANDA_TOKEN || undefined,
    oandaEnv: process.env.OANDA_ENV || 'practice',
    alpacaKey: process.env.ALPACA_KEY_ID || undefined,
    alpacaSecret: process.env.ALPACA_SECRET || undefined,
    tradingview: tradingViewCredentials(),
    noTradingView: !!process.env.TRADER_NO_TRADINGVIEW,
    cache: { get: repo.cacheGet, put: repo.cachePut },
    noStreams: opts.noStreams,
    log: (m) => console.log(m),
  });
  // live financing (OANDA swap, OKX funding); brokers resolve instruments through it
  let brokersRef: BrokerManager | undefined;
  const financing = new FinancingService(
    hub,
    () => [...repo.kvGet<string[]>('watchlist', DEFAULT_WATCHLIST), ...(brokersRef?.positionSymbols() ?? []), 'XAUUSD', 'XAGUSD', 'USOIL', 'UKOIL', 'NATGAS', 'COPPER', 'XPTUSD', 'XPDUSD'],
    (m) => console.log(m),
  );
  const brokers = new BrokerManager(hub, bus, financing.resolve);
  brokersRef = brokers;
  brokers.init();
  if (!opts.noStreams) {
    financing.start();
    const bookTimer = setInterval(() => brokers.syncBooks(), 5000);
    bookTimer.unref?.();
    setTimeout(() => brokers.syncBooks(), 1500);
  }
  const replay = new ReplayManager(hub, brokers, bus);
  const bridge = new Bridge(bus, brokers, replay, hub);

  if (!repo.kvGet<string[] | null>('watchlist', null)) repo.kvSet('watchlist', DEFAULT_WATCHLIST);
  // v2: commodities were added — append them once to existing watchlists
  if (!repo.kvGet<boolean>('watchlist_v2', false)) {
    const wl = repo.kvGet<string[]>('watchlist', DEFAULT_WATCHLIST);
    repo.kvSet('watchlist', [...new Set([...wl, 'XAGUSD', 'USOIL', 'NATGAS', 'COPPER', 'WHEAT'])]);
    repo.kvSet('watchlist_v2', true);
  }

  // ---------------------------------------------------------------- quote routing
  let runnerRef: StrategyRunner | undefined;
  const lastQuote = new Map<string, { bid: number; ask: number; last?: number; time: number }>();
  const clientWatch = new Map<object, Set<string>>();
  const alerts = new Alerts();
  const priceAlerts = new PriceAlerts((a, price) => {
    const message = `${a.symbol} crossed ${a.direction} ${a.price} (last ${price})`;
    void alerts.send('info', 'Price alert', message);
    bus.broadcast({ t: 'event', e: { type: 'notice', level: 'info', message } });
  });
  const recomputeWanted = () => {
    const s = new Set<string>(repo.kvGet<string[]>('watchlist', []));
    for (const w of clientWatch.values()) for (const x of w) s.add(x);
    for (const x of brokers.symbolsInUse()) s.add(x);
    for (const x of runnerRef?.symbols() ?? []) s.add(x);
    for (const a of priceAlerts.list()) if (a.firedAt === undefined) s.add(a.symbol);
    // always subscribed: PSX instruments are quoted in PKR and the engine converts them to
    // the USD account via USD{ccy}. Without the rate it silently falls back to 1:1.
    s.add('USDPKR');
    hub.setWanted([...s]);
  };
  bus.on('accounts_changed', () => recomputeWanted());
  const lastSent = new Map<string, number>();
  hub.onQuote((q) => {
    lastQuote.set(q.symbol, { bid: q.bid, ask: q.ask, last: q.last, time: q.time > 1e11 ? q.time / 1000 : q.time });
    brokers.onLiveQuote(q);
    priceAlerts.quote(q.symbol, q.last ?? (q.bid + q.ask) / 2);
    const now = Date.now();
    if (now - (lastSent.get(q.symbol) ?? 0) < 200) return;
    lastSent.set(q.symbol, now);
    bus.broadcast({ t: 'quote', q });
  });

  // ---------------------------------------------------------------- http
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 25 * 1024 * 1024 });
  await app.register(websocket);

  app.setErrorHandler((err: any, _req, reply) => {
    const status = err instanceof HttpError ? err.status : err instanceof OrderError ? 400 : err.statusCode ?? 500;
    if (status >= 500) console.error(err);
    reply.status(status).send({ error: err.message ?? String(err) });
  });

  const acct = (id?: string) => id || repo.kvGet<string>('activeAccount', brokers.liveBrokers()[0].account.id);

  app.get('/api/health', async () => ({ ok: true, time: Date.now(), feeds: hub.status(), clients: bus.clientCount }));

  // instruments & data
  app.get('/api/instruments', async () => CATALOG);
  app.get('/api/instrument/:symbol', async (req: any) => financing.resolve(req.params.symbol));
  app.get('/api/financing', async () => ({ live: financing.snapshot(), lastError: financing.lastError }));
  app.get('/api/search', async (req: any) => hub.search(String(req.query.q ?? '')));
  app.get('/api/candles', async (req: any) => {
    const { symbol, tf = '1h' } = req.query;
    if (!symbol) throw new HttpError(400, 'symbol required');
    if (!isValidTf(tf)) throw new HttpError(400, `invalid timeframe ${tf}`);
    const r = await hub.getCandles(symbol, tf, {
      from: req.query.from ? Number(req.query.from) : undefined,
      to: req.query.to ? Number(req.query.to) : undefined,
      limit: req.query.limit ? Number(req.query.limit) : 500,
      prefer: typeof req.query.prefer === 'string' ? req.query.prefer : undefined,
    });
    return { symbol: resolveInstrument(symbol).symbol, tf, ...r };
  });
  app.get('/api/quotes', async () => hub.allQuotes());

  // TradingView extras for the coach and UI (ratings, macro board, movers, any TradingView indicator)
  const tvOrThrow = () => {
    if (!hub.tv) throw new HttpError(503, 'TradingView is disabled (TRADER_NO_TRADINGVIEW)');
    return hub.tv;
  };
  app.get('/api/tv/technicals/:symbol', async (req: any) => tvOrThrow().technicals(resolveInstrument(req.params.symbol)));
  app.get('/api/tv/macro', async () => macroSnapshot(tvOrThrow()));
  app.get('/api/tv/movers', async (req: any) => {
    const market = String(req.query.market ?? 'stocks');
    const kind = String(req.query.kind ?? 'gainers');
    if (!['stocks', 'crypto', 'forex'].includes(market)) throw new HttpError(400, 'market must be stocks, crypto or forex');
    if (!['gainers', 'losers', 'active', 'volume'].includes(kind)) throw new HttpError(400, 'kind must be gainers, losers, active or volume');
    return movers(tvOrThrow(), market as any, kind as MoverKind, Math.min(Number(req.query.limit ?? 15), 50));
  });
  app.get('/api/tv/indicator', async (req: any) => {
    const { symbol, tf = '1h', id, count } = req.query ?? {};
    if (!symbol || !id) throw new HttpError(400, 'symbol and id are required');
    let inputs: Record<string, unknown> = {};
    try {
      inputs = req.query.inputs ? JSON.parse(String(req.query.inputs)) : {};
    } catch {
      throw new HttpError(400, 'inputs must be JSON');
    }
    return tvOrThrow().indicator(resolveInstrument(symbol), tfSeconds(String(tf)), String(id), inputs, Math.min(Number(count ?? 300), 5000));
  });
  app.get('/api/feeds', async () => hub.status());

  // watchlist & kv
  app.get('/api/watchlist', async () => repo.kvGet<string[]>('watchlist', DEFAULT_WATCHLIST));
  app.put('/api/watchlist', async (req: any) => {
    const list = (req.body as string[]).map((s) => resolveInstrument(s).symbol);
    repo.kvSet('watchlist', [...new Set(list)]);
    recomputeWanted();
    return list;
  });
  app.get('/api/kv/:key', async (req: any) => repo.kvGet(`ui:${req.params.key}`, null));
  app.put('/api/kv/:key', async (req: any) => {
    repo.kvSet(`ui:${req.params.key}`, req.body);
    return { ok: true };
  });

  // accounts
  // each account with its options block and its last reset (a reset restarts the balance: P&L before it is in the
  // reset row, not in today's equity, and the view says so instead of letting it look like missing money)
  const accountExtras = (id: string) => {
    const last = repo.listResets(id)[0];
    const since = last?.time ?? 0;
    return {
      options: derivatives.optionsSummary(id, since),
      lastReset: last ? { time: new Date(last.time * 1000).toISOString(), finalBalance: last.finalBalance, finalEquity: last.finalEquity, runPnl: last.finalEquity - brokers.get(id).account.startingBalance, note: 'equity and P&L restart here; what happened before is in the reset row (GET /api/accounts/:id/resets)' } : null,
      acrossResets: (() => {
        const resets = repo.listResets(id);
        if (!resets.length) return null;
        const b = brokers.get(id);
        const start = b.account.startingBalance;
        const before = resets.reduce((a, r) => a + (r.finalEquity - start), 0);
        const now = b.summary().equity - start;
        return { resets: resets.length, pnlBeforeResets: before, pnlThisRun: now, total: before + now, note: 'every run on this account added up (each run measured from the starting balance); a reset never makes a loss disappear' };
      })(),
    };
  };
  app.get('/api/accounts', async () => ({
    active: acct(),
    accounts: repo.listAccounts().map((a) => ({ ...brokers.view(a.id), ...accountExtras(a.id) })),
  }));
  app.post('/api/accounts', async (req: any) => {
    const { name, mode = 'live', balance = 10000 } = req.body ?? {};
    if (!name) throw new HttpError(400, 'name required');
    const a = brokers.create(String(name), mode as AccountMode, Number(balance));
    return brokers.view(a.id);
  });
  app.post('/api/accounts/:id/activate', async (req: any) => {
    brokers.get(req.params.id);
    repo.kvSet('activeAccount', req.params.id);
    bridge.writeStateSoon();
    return { ok: true };
  });
  app.patch('/api/accounts/:id', async (req: any) => brokers.updateSettings(req.params.id, req.body ?? {}));
  app.post('/api/accounts/:id/reset', async (req: any) => {
    const { reason, balance } = req.body ?? {};
    return brokers.reset(req.params.id, String(reason ?? ''), balance ? Number(balance) : undefined);
  });
  app.get('/api/accounts/:id/resets', async (req: any) => repo.listResets(req.params.id));
  app.get('/api/accounts/:id/ledger', async (req: any) => repo.ledger(req.params.id));
  app.get('/api/accounts/:id/orders', async (req: any) => repo.orderHistory(req.params.id));
  app.get('/api/accounts/:id/fills', async (req: any) => repo.recentFills(req.params.id));

  // trading
  app.post('/api/orders', async (req: any) => {
    const { accountId, ...order } = req.body ?? {};
    const b = brokers.get(acct(accountId));
    const o = b.placeOrder(order as OrderRequest);
    recomputeWanted();
    if (o.status === 'rejected' || (o.status === 'cancelled' && o.rejectReason)) return { order: o, warning: o.rejectReason };
    return { order: o };
  });
  // what an order would do, checked by the broker's own validation, with nothing placed
  app.post('/api/orders/preview', async (req: any) => {
    const { accountId, ...order } = req.body ?? {};
    return brokers.get(acct(accountId)).previewOrder(order as OrderRequest);
  });
  app.patch('/api/orders/:id', async (req: any) => {
    const { accountId, ...patch } = req.body ?? {};
    return { order: brokers.get(acct(accountId)).modifyOrder(req.params.id, patch) };
  });
  app.delete('/api/orders/:id', async (req: any) => ({ order: brokers.get(acct(req.query.accountId)).cancelOrder(req.params.id) }));
  // broker bridge (Alpaca / OANDA; paper and practice unless TRADER_ROUTE_LIVE=1)
  const router = new Router({ get: () => repo.kvGet<ShadowRecord[]>('route:shadow', []), set: (r) => repo.kvSet('route:shadow', r) });
  bus.on('fill', (m: { accountId: string; fill: Fill; mode: string; route?: { shadow: boolean } }) => {
    if (m.mode !== 'live' || !m.route?.shadow || m.fill.kind === 'liquidation') return;
    router
      .shadow(m.accountId, { symbol: m.fill.symbol, side: m.fill.side, qty: m.fill.qty, price: m.fill.price, time: m.fill.time, simMid: mid(m.fill.symbol) })
      .then((r) => bus.broadcast({ t: 'event', accountId: m.accountId, e: { type: 'notice', level: r.error ? 'warn' : 'info', message: r.error ? `Shadow ${r.venue}: ${r.error}` : `Shadow ${r.venue} filled ${r.side} ${r.qty} ${r.symbol} at ${r.venuePrice} (sim ${r.simPrice}; execution gap ${r.diffBps! >= 0 ? '+' : ''}${r.diffBps!.toFixed(1)} bp after venue basis)` } }))
      .catch(() => {});
  });
  const mid = (sym: string) => {
    const q = lastQuote.get(sym);
    return q ? (q.bid + q.ask) / 2 : undefined;
  };
  const oms = new Oms(router, { quote: (sym) => lastQuote.get(sym), alerts, bus });
  if (!opts.noStreams && !process.env.TRADER_NO_ROUTE_STREAMS) {
    oms.startStreams();
    // reconcile with the brokers every 15 minutes (breaks raise a critical alert)
    const recTimer = setInterval(() => void oms.reconcile().catch(() => {}), 15 * 60 * 1000);
    recTimer.unref?.();
  }
  app.get('/api/route/status', async () => ({ ...(await router.status()), killed: oms.killed(), limits: oms.limits(), streams: oms.streamState, alertChannels: alerts.channels() }));
  app.get('/api/route/limits', async () => oms.limits());
  app.put('/api/route/limits', async (req: any) => oms.setLimits((req.body ?? {}) as Partial<RouteLimits>));
  app.post('/api/route/kill', async (req: any) => oms.kill(String(req.body?.reason ?? 'manual')));
  app.post('/api/route/rearm', async () => (oms.rearm(), { ok: true }));
  app.get('/api/route/audit', async (req: any) => ({ rows: oms.auditLog({ limit: Number(req.query.limit ?? 100), action: req.query.action, since: req.query.since ? Number(req.query.since) : undefined }) }));
  app.get('/api/route/reconcile', async () => oms.reconcile());
  app.post('/api/route/baseline', async () => ({ baseline: await oms.adoptBaseline() }));
  app.get('/api/route/open-orders', async (req: any) => {
    const v = router.venues.find((x) => x.id === (req.query.venue ?? 'alpaca'));
    if (!v?.configured()) throw new Error(`${req.query.venue ?? 'alpaca'} is not configured`);
    return { venue: v.id, env: v.env, orders: await v.openOrders() };
  });
  // cost calibration from real broker fills (shadow log + forward-test runs)
  const calibrationSamples = (): CalibrationSample[] => {
    const xs: CalibrationSample[] = router
      .shadowRows()
      .filter((r) => r.diffBps !== undefined)
      .map((r) => ({ market: resolveInstrument(r.symbol).market, symbol: r.symbol, env: r.env === 'paper' && r.venue === 'oanda' ? 'practice' : r.env, diffBps: r.diffBps!, time: r.time }));
    return [...xs, ...repo.kvGet<CalibrationSample[]>('route:live-calibration', [])];
  };
  app.get('/api/route/calibrate', async () => ({ ...calibrate(calibrationSamples()), applied: repo.kvGet('calibration', {}) }));
  app.post('/api/route/calibrate/apply', async () => {
    const r = calibrate(calibrationSamples());
    repo.kvSet('calibration', r.settings);
    repo.kvSet('calibration:evidence', r.evidence);
    for (const b of brokers.liveBrokers()) brokers.updateSettings(b.account.id, { settings: { calibration: r.settings } });
    oms.audit({ action: 'calibration', ok: true, response: r.settings });
    return { applied: r.settings, report: r };
  });
  app.get('/api/price-alerts', async () => ({ alerts: priceAlerts.list() }));
  app.post('/api/price-alerts', async (req: any) => {
    const { symbol, price, direction } = req.body ?? {};
    if (!symbol || !Number.isFinite(Number(price)) || Number(price) <= 0 || !['up', 'down'].includes(direction)) throw new HttpError(400, 'symbol, positive price and direction up/down required');
    const sym = resolveInstrument(String(symbol)).symbol;
    const q = lastQuote.get(sym);
    const alert = priceAlerts.set(sym, Number(price), direction, q ? q.last ?? (q.bid + q.ask) / 2 : undefined);
    recomputeWanted();
    return { alert };
  });
  app.delete('/api/price-alerts/:id', async (req: any) => { const deleted = priceAlerts.delete(req.params.id); recomputeWanted(); return { deleted }; });
  app.get('/api/alerts', async () => ({ channels: alerts.channels(), log: alerts.log.slice(-100).reverse() }));
  app.post('/api/alerts/test', async () => ({ sent: await alerts.send('info', 'The Trader test alert', 'If you can read this, alerts work.') }));

  // forward test: Lab strategies running live on paper
  const runner = new StrategyRunner(hub, brokers, bus);
  runnerRef = runner;
  if (!opts.noStreams) runner.startLoop();
  app.get('/api/runs', async () => ({ runs: runner.specs() }));
  app.post('/api/runs', async (req: any) => {
    const r = await runner.start(req.body ?? {});
    recomputeWanted();
    return { run: r };
  });
  app.post('/api/runs/:id/stop', async (req: any) => ({ run: runner.stop(req.params.id, req.body?.flatten !== false) }));
  app.get('/api/runs/:id/drift', async (req: any) => runner.drift(req.params.id));
  app.get('/api/route/shadow', async (req: any) => router.shadowLog(req.query.accountId));
  app.get('/api/route/positions', async (req: any) => {
    const v = router.venues.find((x) => x.id === (req.query.venue ?? 'alpaca'));
    if (!v?.configured()) throw new Error(`${req.query.venue ?? 'alpaca'} is not configured`);
    return { venue: v.id, env: v.env, positions: await v.positions() };
  });
  app.post('/api/route/orders', async (req: any) => {
    const { venue, ...o } = req.body ?? {};
    return { fill: await router.submit(o as VenueOrder, venue) };
  });
  app.delete('/api/route/orders/:id', async (req: any) => {
    const v = router.venues.find((x) => x.id === req.query.venue);
    if (!v) throw new Error('venue required (alpaca | oanda)');
    await v.cancel(req.params.id);
    return { ok: true };
  });

  const derivatives = registerDerivatives(app, { brokers, hub, bus, acct });

  // Scenario histories use only the public, key-free providers even when the main hub has broker credentials.
  const scenarioHub = new MarketHub({ noStreams: true, noTradingView: true });
  registerScenarioRoutes(app, { acct, broker: (id) => brokers.get(id), optionLegs: derivatives.scenarioOptionLegs, proposedOptionLegs: derivatives.proposedOptionLegs, optionPositions: derivatives.optionPositions, getCandles: (s, tf, range) => scenarioHub.getCandles(s, tf, range) });

  app.get('/api/events', async (req: any, reply) => {
    const q = req.query ?? {};
    const parse = (value: unknown, end: boolean) => {
      if (value === undefined || value === '') return undefined;
      const s = String(value);
      const n = /^\d+$/.test(s) ? Number(s) : Date.parse(s) / 1000 + (end && /^\d{4}-\d\d-\d\d$/.test(s) ? 86399 : 0);
      return Number.isFinite(n) ? n : NaN;
    };
    const nowSec = Math.floor(Date.now() / 1000);
    const from = parse(q.from, false) ?? nowSec;
    const id = acct(q.accountId);
    // with no `to`: 14 days, or through the last held option expiry when that is later (the book's own event risk)
    let held: any[] = [];
    try {
      held = derivatives.optionsSummary(id)?.positions ?? [];
    } catch {
      /* no options book: the 14-day default */
    }
    const lastExpiry = Math.max(0, ...held.map((p: any) => Date.parse(p.expiry) / 1000 + 86399).filter(Number.isFinite));
    const defaultTo = Math.max(from + 14 * 86400, lastExpiry > from && lastExpiry - from <= 120 * 86400 ? lastExpiry : 0);
    const to = parse(q.to, true) ?? defaultTo;
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < from || to - from > 5 * 366 * 86400) return reply.code(400).send({ error: 'Invalid event range (maximum five years)' });
    const symbols = q.symbols !== undefined ? String(q.symbols).split(',').map((s) => s.trim()).filter(Boolean) : [...brokers.get(id).positions.keys(), ...derivatives.optionUnderlyings(id)];
    const cal = await eventCalendar({ from, to, symbols });
    // an event already behind us (a notice published earlier, an expiry today that has passed) is marked, not mixed in
    // a date-only event (no published clock) is past only once its day is over; until then it is today, all day
    const events = cal.events.map((e: any) => {
      const end = e.allDay ? e.time + 86400 : e.time;
      if (end <= nowSec) return { ...e, past: true };
      return e.allDay && e.time <= nowSec ? { ...e, today: true, inDays: 0, note: 'date only (no published time): treated as all day today, not as past' } : e;
    });
    const farExpiry = q.to === undefined && lastExpiry - from > 120 * 86400;
    return { ...cal, events, window: { from: new Date(from * 1000).toISOString(), to: new Date(to * 1000).toISOString(), ...(q.to === undefined && to > from + 14 * 86400 ? { note: 'extended to the last held option expiry' } : farExpiry ? { note: `a held option expires ${new Date(lastExpiry * 1000).toISOString().slice(0, 10)}, beyond the 120-day default: pass \`to\` to cover it` } : {}) } };
  });

  // execution algos (TWAP / VWAP)
  app.post('/api/algos', async (req: any) => {
    const { accountId, ...algo } = req.body ?? {};
    const a = brokers.get(acct(accountId)).placeAlgo(algo as AlgoRequest);
    recomputeWanted();
    return { algo: a };
  });
  app.get('/api/algos', async (req: any) => ({ algos: [...brokers.get(acct(req.query.accountId)).algos.values()].sort((x, y) => y.createdAt - x.createdAt) }));
  app.delete('/api/algos/:id', async (req: any) => ({ algo: brokers.get(acct(req.query.accountId)).cancelAlgo(req.params.id) }));
  app.post('/api/positions/close', async (req: any) => {
    const { accountId, symbol, qty } = req.body ?? {};
    const b = brokers.get(acct(accountId));
    if (symbol === '*') {
      b.closeAll();
      return { ok: true };
    }
    return { order: b.closePosition(symbol, qty ? Number(qty) : undefined) };
  });
  app.post('/api/positions/stops', async (req: any) => {
    const { accountId, symbol, sl, tp } = req.body ?? {};
    brokers.get(acct(accountId)).setPositionStops(symbol, { sl, tp });
    return brokers.view(acct(accountId));
  });

  // journal & stats
  app.get('/api/trades', async (req: any) => {
    const q = req.query;
    const accountId = acct(q.accountId);
    const run = q.run === 'all' ? undefined : q.run !== undefined ? Number(q.run) : brokers.run(accountId);
    const trades = queryJournalTrades({ accountId: q.accountId === 'all' ? undefined : accountId, symbol: q.symbol, status: q.status, mode: q.mode, run, limit: q.limit ? Number(q.limit) : 500, linearOnly: q.kind === 'linear' }, derivatives.journalMarks);
    const notes = repo.allNotes();
    return trades.map((t) => ({ ...t, note: notes.get(t.id) ?? null, feedback: repo.feedbackFor(t.id), snapshots: repo.snapshotsFor(t.id) }));
  });
  app.get('/api/trades/:id', async (req: any) => {
    const linear = repo.getTrade(req.params.id);
    const t = linear ?? repo.listAccounts(true).flatMap(a => optionPackagesByRun(a.id, undefined, derivatives.journalMarks(a.id)).packages).find(p => p.id === req.params.id);
    if (!t) throw new HttpError(404, 'trade not found');
    return { ...t, note: repo.getNote(t.id) ?? null, fills: repo.fillsForTrade(t.id), feedback: repo.feedbackFor(t.id), snapshots: repo.snapshotsFor(t.id) };
  });
  app.put('/api/trades/:id/notes', async (req: any) => {
    repo.saveNote({ ...(req.body ?? {}), tradeId: req.params.id });
    return repo.getNote(req.params.id);
  });
  // multiple-testing ledger: every optimisation ever run, by dataset
  type TrialsQuery = { explain?: string; runId?: string };
  const researchTrials = async (req: { query: TrialsQuery }) => {
    const explain = req.query.explain === '1';
    if (explain && req.query.runId) {
      try { return { audit: await trialAudit(req.query.runId) }; }
      catch (e) { throw new HttpError(404, (e as Error).message); }
    }
    return { datasets: await trialsSummary(explain), ...(explain ? {
      overlapRule: 'For a given run, only same-dataset searches covering at least half its evaluated window qualify. Pass runId for the exact inherited searches used by a recorded run. Null configurations or run ID indicate legacy records without that metadata.',
    } : {}) };
  };
  app.get<{ Querystring: TrialsQuery }>('/api/trials', researchTrials);
  app.get<{ Querystring: TrialsQuery }>('/api/research/trials', researchTrials);
  app.get('/api/stats', async (req: any) => {
    const accountId = acct(req.query.accountId);
    const b = brokers.get(accountId);
    const run = req.query.run === 'all' ? undefined : req.query.run !== undefined ? Number(req.query.run) : brokers.run(accountId);
    const since = req.query.days ? Date.now() / 1000 - Number(req.query.days) * 86400 : undefined;
    const trades = repo.queryTrades({ accountId, run, since, mode: req.query.mode });
    const notes = repo.allNotes();
    const extras = accountExtras(accountId);
    const options = extras.options ? { ...derivatives.optionsJournal(accountId, since, run), realized: extras.options.realizedSinceReset, fees: extras.options.feesSinceReset, fills: extras.options.fillsSinceReset, openLegs: extras.options.positions.length, unrealized: extras.options.unrealized, attribution: extras.options.attribution, ruleBreaches: extras.options.ruleBreaches } : null;
    return { accountId, asOf: new Date().toISOString(), run, options, lastReset: extras.lastReset, acrossResets: extras.acrossResets, ...computeStats(trades, b.account.startingBalance, (id) => notes.get(id)?.setup), readiness: computeReadiness(trades, b.account.startingBalance, { ruleBreaches: extras.options?.ruleBreaches.length ?? 0 }), psxTax: psxCapitalGainsTax(trades, (sym) => resolveInstrument(sym).session === 'psx') };
  });

  // TCA, benchmark, factor attribution, tax lots, crisis stress (analytics-routes.ts)
  registerAnalyticsRoutes(app, { acct, broker: (id) => brokers.get(id) as any, run: (id) => brokers.run(id), getCandles: (s, tf, r) => hub.getCandles(s, tf, r), optionLegs: (id) => (brokers.get(id).account.mode === 'live' ? derivatives.optionLegs(id) : []), proposedOptionLegs: (id, extra) => derivatives.proposedOptionLegs(id, extra), optionsTca: (id) => accountExtras(id).options?.tca ?? null });

  // portfolio risk of the open book (historical VaR / ES, correlations, worst days); ?add=SYM:usd,… tests a trade
  app.get('/api/risk', async (req: any) => {
    const b = brokers.get(acct(req.query.accountId));
    const add = String(req.query.add ?? '')
      .split(',')
      .filter(Boolean)
      .map((x) => ({ symbol: x.split(':')[0], exposureUsd: Number(x.split(':')[1]) }))
      .filter((x) => x.symbol && Number.isFinite(x.exposureUsd));
    const positions = [...b.positions.values()].map((p) => ({ symbol: p.symbol, qty: p.qty }));
    const proposed = await derivatives.proposedOptionLegs(b.account.id, parseOptionAdds(req.query.addOptions));
    // proposed legs netted against the held ones: a buy-back shows as the leg gone, not as two offsetting legs
    const netted = netOptionLegs(b.account.mode === 'live' ? derivatives.optionLegs(b.account.id) : [], proposed.legs);
    const legs = netted.legs;
    const volIndex: Record<string, Map<number, number>> = {};
    const riskWarnings: string[] = [];
    if (b.account.mode === 'live') {
      for (const p of derivatives.optionPositions(b.account.id)) {
        // a held leg the proposal closes nets to zero: that is the trade working, not missing data
        if (netted.changes.some((c) => c.symbol === p.symbol && c.closed)) continue;
        if (!legs.some(l => l.symbol === p.symbol)) riskWarnings.push(`${p.symbol}: held option valuation inputs unavailable; omitted from option gap risk and historical VaR.`);
      }
    }
    for (const symbol of proposed.unpriced) riskWarnings.push(`${symbol}: proposed option could not be priced; omitted from option gap risk and historical VaR.`);
    const now = Math.floor(Date.now() / 1000);
    for (const u of new Set(legs.filter(l => l.style === 'crypto').map(l => l.underlying))) {
      const currency = u.replace(/USDT?$/, '');
      if (currency !== 'BTC' && currency !== 'ETH') continue;
      try {
        const m = await deribitDvolHistory(currency, now - 520 * 86400, now);
        if (m.size) volIndex[u] = m;
        else riskWarnings.push(`${u}: Deribit DVOL returned no daily history. Gap risk uses its labelled IV assumption.`);
      } catch (e) {
        riskWarnings.push(`${u}: Deribit DVOL history unavailable (${(e as Error).message}). Gap risk uses its labelled IV assumption.`);
      }
    }
    const raw = await bookRisk(positions, add, b.summary().equity, (s, tf, r) => hub.getCandles(s, tf, r), 500, legs, volIndex, dukascopyNewYorkCloses);
    raw.warnings.push(...riskWarnings);
    // one VaR: var95 / var99 are the backtest-recommended model's (quoted); plain historical stays as var95Hs / var99Hs
    const out = {
      ...raw,
      varModel: raw.quoted?.model ?? 'HS',
      var95: raw.quoted?.var95 ?? raw.var95,
      var99: raw.quoted?.var99 ?? raw.var99,
      var95Hs: raw.var95,
      var99Hs: raw.var99,
      // ES from the same model as the VaR it sits next to; plain historical ES stays as es975Hs
      es975: raw.quoted?.es975 ?? raw.es975,
      es975Hs: raw.es975,
      es975Model: `${raw.quoted?.model ?? 'HS'} (same model as var95 / var99). ES is the mean loss in that model’s 97.5% tail`,
      validated: raw.quoted?.validated ?? null,
      headline: raw.quoted.headline,
      headlineNote: raw.quoted.headline === null ? 'No validated VaR. The 95% and 99% estimates are diagnostics.'
        : raw.quoted.headline === 'var99' ? 'VaR99 passed validation. VaR95 is diagnostic.' : 'VaR95 passed validation.',
      volatility: {
        usdAnnualized: raw.volUsd,
        fractionOfGrossExposure: raw.grossExposure > 0 ? raw.volUsd / raw.grossExposure : null,
        grossExposureUsd: raw.grossExposure,
        denominator: 'Gross USD exposure (options measured in delta dollars)',
        annualization: 'Daily P&L standard deviation × √252',
      },
    };
    return proposed.unpriced.length || proposed.legs.length ? { ...out, proposedOptions: { priced: proposed.legs.map((l) => l.symbol), unpriced: proposed.unpriced, changes: netted.changes, note: 'options are shown as the book after the proposed legs, netted contract by contract; units are coins or shares (contracts × multiplier)' } } : out;
  });

  // drawings
  app.get('/api/drawings', async (req: any) => (req.query.symbol ? repo.drawingsFor(resolveInstrument(req.query.symbol).symbol) : repo.allDrawings()));
  app.put('/api/drawings/:id', async (req: any) => {
    const d = { ...(req.body as Drawing), id: req.params.id };
    repo.saveDrawing(d);
    bridge.writeStateSoon();
    return d;
  });
  app.delete('/api/drawings/:id', async (req: any) => {
    repo.deleteDrawing(req.params.id);
    bridge.writeStateSoon();
    return { ok: true };
  });

  // learning content
  app.get('/api/lessons', async () => ({ lessons: loadLessons(), missions: bridge.coachSnapshot().missions, progress: repo.allProgress() }));
  app.put('/api/progress/:id', async (req: any) => {
    const prev = repo.allProgress().find((p) => p.lessonId === req.params.id);
    const body = req.body ?? {};
    const p = {
      lessonId: req.params.id,
      status: body.status ?? prev?.status ?? 'started',
      startedAt: prev?.startedAt ?? Math.floor(Date.now() / 1000),
      completedAt: body.status === 'completed' ? Math.floor(Date.now() / 1000) : prev?.completedAt,
      attempts: (prev?.attempts ?? 0) + (body.attempt ? 1 : 0),
      data: body.data ?? prev?.data,
    };
    repo.saveProgress(p);
    bridge.writeStateSoon();
    return p;
  });
  app.get('/api/glossary', async () => loadGlossary());
  app.get('/api/scenarios', async () => loadScenarios());
  app.get('/api/edges', async () => loadEdges());
  // free primary-source datasets the library points at (COT, TFF, Reg SHO threshold list, ETF flows).
  // `?refresh=1` forces a refetch; otherwise served from cache with its original timestamp.
  // `relevantTo` ranks the book first. Omitted, it is the active book's underlyings plus the watchlist.
  app.get('/api/edge-data', async (req: any) => {
    const data = await edgeData.get(req.query?.refresh === '1');
    const raw = req.query?.relevantTo;
    const symbols =
      raw != null && String(raw).trim()
        ? [...new Set(String(raw).split(',').map((s: string) => s.trim()).filter(Boolean))]
        : bookSymbols();
    return presentEdge(data, symbols);
  });
  const bookSymbols = () => {
    const id = acct();
    const held: string[] = [];
    try {
      held.push(...brokers.get(id).positions.keys(), ...derivatives.optionUnderlyings(id));
    } catch {
      /* no such account */
    }
    const watch = repo.kvGet<string[]>('watchlist', DEFAULT_WATCHLIST) ?? [];
    return [...new Set([...held, ...watch])];
  };

  // backtesting (runs in a worker thread; progress is pushed over the websocket as { t: 'backtest_progress' })
  const backtests = new BacktestService(hub, (id, p) => bus.broadcast({ t: 'backtest_progress', id, ...p }));
  app.get('/api/strategies', async () => backtests.strategies());
  const inspectResearchCosts = async (input: { symbol?: unknown; perp?: unknown; venue?: unknown }, refresh: boolean) => {
    if (typeof input.symbol !== 'string' || !/^[A-Z0-9./_-]{1,50}$/i.test(input.symbol.trim())) throw new HttpError(400, 'a valid symbol is required');
    const venue = input.venue;
    if (venue !== undefined && venue !== 'binance' && venue !== 'bybit' && venue !== 'deribit') throw new HttpError(400, 'venue must be binance, bybit or deribit');
    const perp = input.perp;
    if (perp !== undefined && typeof perp !== 'boolean' && perp !== '1' && perp !== '0') throw new HttpError(400, 'perp must be true/false or 1/0');
    return backtests.costs.inspect(input.symbol.trim(), perp === true || perp === '1', venue, refresh);
  };
  app.get('/api/research/costs', async (req: any) => inspectResearchCosts(req.query ?? {}, false));
  app.post('/api/research/costs', async (req: any) => inspectResearchCosts(req.body ?? {}, true));
  app.post('/api/backtest', async (req: any) => {
    try {
      return await backtests.run(req.body ?? {}, req.body?.id);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
  });

  // run manifests: every Lab run is recorded with its data snapshot and code fingerprint, and can be replayed
  app.get('/api/lab-runs', async (req: any) => ({ runs: listRuns(Math.min(Number(req.query?.limit ?? 50), 300)) }));
  app.get('/api/lab-runs/:id', async (req: any) => {
    try {
      return loadRun(req.params.id).manifest;
    } catch (e) {
      throw new HttpError(404, (e as Error).message);
    }
  });
  app.post('/api/lab-runs/:id/replay', async (req: any) => {
    try {
      return await backtests.replay(req.params.id);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
  });

  // replay
  app.get('/api/replay', async () => ({ state: replay.current, history: replay.history(), restore: replay.restore }));
  app.post('/api/replay/start', async (req: any) => {
    const { symbol, tf = '1h', from, speed } = req.body ?? {};
    if (!symbol || !from) throw new HttpError(400, 'symbol and from required');
    tfSeconds(tf);
    return replay.start(symbol, tf, from, speed);
  });
  app.post('/api/replay/control', async (req: any) => {
    const { action, value } = req.body ?? {};
    switch (action) {
      case 'step':
        return replay.step(Number(value ?? 1));
      case 'play':
        return replay.play(value ? Number(value) : undefined);
      case 'pause':
        return replay.pause();
      case 'speed':
        return replay.setSpeed(Number(value));
      case 'jump':
        return replay.jump(value);
      case 'stop':
        replay.stop();
        return null;
      default:
        throw new HttpError(400, `unknown action ${action}`);
    }
  });

  // coach bridge
  app.get('/api/coach', async () => bridge.coachSnapshot());
  app.post('/api/coach/annotations/:id/dismiss', async (req: any) => {
    bridge.dismissAnnotation(req.params.id);
    return { ok: true };
  });
  app.post('/api/coach/messages/:id/read', async (req: any) => {
    bridge.markRead(req.params.id);
    return { ok: true };
  });
  app.get('/api/state', async () => bridge.buildState());
  // the coach's Desk: views + calls scored live against candles (cached 5 min per folder; ?fresh=1 to rescore).
  // No deskDir and no root: this process's own desk. A caller names the folder so a shared server does not score the developer repo.
  const deskCache = new Map<string, { at: number; data: unknown }>();
  const deskBuilding = new Map<string, Promise<unknown>>();
  // Windows paths differ only by case. The response still echoes the caller's own path and source.
  const deskKey = (dir: string) => (process.platform === 'win32' ? dir.toLowerCase() : dir);
  const buildDesk = (dir: string, source: string) => {
    const key = deskKey(dir);
    const pending = deskBuilding.get(key);
    if (pending) return pending;
    const job = (async () => {
      try {
        const data = await deskSnapshot(hub, { dir, source });
        // a call that the candles resolved (hit or miss) is a fact: write it back into the desk that was scored
        try {
          saveResolutions(data.calls, dir);
        } catch {
          /* read-only checkout: keep serving the scored view */
        }
        if (deskCache.size >= 16 && !deskCache.has(key)) deskCache.delete(deskCache.keys().next().value!);
        deskCache.set(key, { at: Date.now(), data });
        return data;
      } finally {
        deskBuilding.delete(key);
      }
    })();
    deskBuilding.set(key, job);
    return job;
  };
  app.get('/api/desk', async (req: any) => {
    const { dir, source } = resolveRequestedDesk(req.query ?? {});
    const key = deskKey(dir);
    const cached = deskCache.get(key);
    if (!cached || req.query?.fresh || Date.now() - cached.at > 300_000) await buildDesk(dir, source);
    const data = deskCache.get(key)!.data;
    // The cache is the scored folder. The label is this request: a hook and the MCP can name the same directory.
    if (!data || typeof data !== 'object') return data;
    return { ...(data as Record<string, unknown>), deskDir: dir, deskSource: source, deskNote: deskSourceNote(source) };
  });
  // warm this process's desk at start and keep it warm, so the session brief (2.5 s budget) never misses its contradictions
  if (!opts.noStreams) {
    setTimeout(() => void buildDesk(DESK_DIR, 'server').catch(() => {}), 3_000).unref?.();
    setInterval(() => void buildDesk(DESK_DIR, 'server').catch(() => {}), 240_000).unref?.();
  }
  app.post('/api/snapshots', async (req: any) => {
    const { reqId, tradeId, kind = 'manual', symbol = '', png, unavailable } = req.body ?? {};
    if (unavailable) {
      bridge.snapshotUnavailable(reqId);
      return { ok: false };
    }
    if (!png) throw new HttpError(400, 'png required');
    const file = bridge.saveSnapshot(reqId, tradeId ?? null, kind, symbol, png);
    return { ok: true, file };
  });
  app.post('/api/snapshot-request', async (req: any) => {
    const { symbol, tradeId = null, kind = 'manual' } = req.body ?? {};
    const file = await bridge.requestSnapshot(symbol ?? '', tradeId, kind);
    if (!file) throw new HttpError(503, 'No open app window could capture that chart (open the app in the browser first).');
    return { file };
  });

  // static: snapshots + built web app
  await app.register(fastifyStatic, { root: SNAPSHOT_DIR, prefix: '/snapshots/', decorateReply: false });
  if (fs.existsSync(path.join(WEB_DIST, 'index.html'))) {
    await app.register(fastifyStatic, { root: WEB_DIST, prefix: '/', wildcard: true, index: ['index.html'] });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api') || /\.[a-z0-9]+(\?.*)?$/i.test(req.url)) return reply.status(404).send({ error: 'not found' });
      return reply.sendFile('index.html');
    });
  }

  // ---------------------------------------------------------------- websocket
  app.get('/ws', { websocket: true }, (socket: any) => {
    const key = {};
    const candleSubs = new Map<string, () => void>();
    let bookUnsub: (() => void) | null = null;
    const send = (msg: any) => {
      if (socket.readyState === 1) socket.send(JSON.stringify(msg));
    };
    const remove = bus.addClient(send);
    send({
      t: 'init',
      quotes: hub.allQuotes(),
      active: acct(),
      accounts: repo.listAccounts().map((a) => brokers.view(a.id)),
      replay: replay.current,
      coach: bridge.coachSnapshot(),
      feeds: hub.status(),
    });
    socket.on('message', (raw: Buffer) => {
      let m: any;
      try {
        m = JSON.parse(raw.toString());
      } catch {
        return;
      }
      try {
        switch (m.t) {
          case 'watch':
            clientWatch.set(key, new Set((m.symbols ?? []).map((s: string) => resolveInstrument(s).symbol)));
            recomputeWanted();
            break;
          case 'sub_candles': {
            candleSubs.get(m.key)?.();
            const sym = resolveInstrument(m.symbol).symbol;
            candleSubs.set(
              m.key,
              hub.subscribeCandles(sym, m.tf, (c) => send({ t: 'candle', key: m.key, symbol: sym, tf: m.tf, c })),
            );
            break;
          }
          case 'unsub_candles':
            candleSubs.get(m.key)?.();
            candleSubs.delete(m.key);
            break;
          case 'sub_book':
            bookUnsub?.();
            bookUnsub = m.symbol ? hub.subscribeBook(m.symbol, (b) => send({ t: 'book', book: b })) : null;
            break;
          case 'client_state':
            bridge.setClientState(m.state);
            break;
        }
      } catch (e) {
        send({ t: 'event', e: { type: 'notice', level: 'error', message: (e as Error).message } });
      }
    });
    socket.on('close', () => {
      remove();
      clientWatch.delete(key);
      for (const u of candleSubs.values()) u();
      bookUnsub?.();
      recomputeWanted();
      bridge.writeStateSoon();
    });
  });

  hub.start();
  bridge.start();
  recomputeWanted();
  bridge.writeStateSoon();
  // periodic account push for open positions (equity moves with price)
  const pushTimer = setInterval(() => {
    for (const b of brokers.brokers.values()) if (b.positions.size) brokers.markDirty(b.account.id);
  }, 1000);

  await app.listen({ port: opts.port ?? Number(process.env.PORT ?? 4317), host: opts.host ?? '127.0.0.1' });
  void BRIDGE_DIR;

  return {
    app,
    hub,
    brokers,
    replay,
    bridge,
    bus,
    async close() {
      clearInterval(pushTimer);
      runner.stopLoop();
      oms.stopStreams();
      replay.pause();
      hub.stop();
      scenarioHub.stop();
      financing.stop();
      bridge.stop();
      await app.close();
    },
  };
}
