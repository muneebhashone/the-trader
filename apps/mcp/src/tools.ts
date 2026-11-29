/**
 * The Trader's tools for Claude. Grouped by desk function:
 *   market_*   quotes, bars, scan, search, feeds, chart snapshots
 *   deriv_*    option chains, smiles/surface, futures curves, payoffs
 *   research_* backtest / optimise / walk-forward / portfolio runs and the trials ledger
 *   risk_*     book VaR/ES/correlation and crisis stress, with what-if adds
 *   journal_*  trades, stats, readiness, TCA, benchmark, factor attribution, tax lots
 *   exec_*     paper execution: preview → confirm token → place; cancel, close, stops, algos
 *   route_*    the broker bridge's status, limits, reconciliation and kill switch (no order entry)
 *   desk_*     the coach's desk: views, calls and their scored track record
 * Every result is a provenance envelope (see provenance.ts).
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { isMarketOpen, lastSessionClose, resolveInstrument, type ScenarioReport } from '@trader/shared';
import { z } from 'zod';
import { TraderApi, TraderHttpError, TraderOffline } from './api.ts';
import { ConfirmStore } from './confirm.ts';
import { coachDeskDir, resolveDataRoot } from './desk-files.ts';
import { slimEdgePayload } from './edge-slim.ts';
import { envelope } from './provenance.ts';

const FX_MAJORS = new Set(['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF', 'NZDUSD']);

/**
 * What the tools and the brief say. Stored `live` is the paper book on live prices.
 * The database value is left as `live` so the engine and the UI chip keep working.
 */
export function accountModeLabel(mode: unknown): string {
  if (mode === 'live') return 'paper (live market data)';
  if (mode === 'replay') return 'replay';
  return typeof mode === 'string' && mode ? mode : '?';
}

/** Macro `changePct` anchor. Scan uses `quoteChangeBasis` instead. */
export const MACRO_CHANGE_BASIS = 'previous daily close (TradingView session)';

/** Stored change is a fraction. MCP reports percent, rounded so binary noise does not leak. */
export function percentFromFraction(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.round(value * 100 * 1e6) / 1e6;
}

/**
 * What `changePct` is measured against. Crypto venues roll 24h. TradingView macro is the session close.
 * Stocks, ETFs and FX are the previous daily close.
 */
export function quoteChangeBasis(source: unknown, symbol?: string): string {
  const s = String(source ?? '').toLowerCase();
  if (s === 'binance' || s === 'bybit' || s === 'okx' || s === 'okx-tradfi') return '24h rolling';
  if (s === 'tradingview') return MACRO_CHANGE_BASIS;
  if (!s) {
    try {
      const inst = resolveInstrument(String(symbol ?? ''));
      if (inst.market === 'crypto' || inst.session === 'crypto') return '24h rolling';
    } catch { /* an unknown symbol is not crypto */ }
  }
  return 'previous daily close';
}

/** Bid/ask plus session and spread flags. `closedMarket` is true outside the regular open (pre, post, or shut). `wideSpread` is a stock/ETF on any exchange over 100bp, a major FX pair over 30bp (other FX 100bp), crypto or a commodity over 50bp, anything over 500bp. When the session is shut, `closedSince` is the last regular close and `ageSec` is omitted. */
export function annotateQuote<T extends { symbol?: string; bid?: number; ask?: number; time?: number }>(q: T, now: number) {
  const bid = Number(q.bid);
  const ask = Number(q.ask);
  const mid = (bid + ask) / 2;
  const spreadBp = bid > 0 && Number.isFinite(mid) && mid > 0 ? ((ask - bid) / mid) * 1e4 : null;
  let closedMarket = false;
  let wideSpread = false;
  let session: Parameters<typeof lastSessionClose>[0] | null = null;
  try {
    const inst = resolveInstrument(String(q.symbol ?? ''));
    session = inst.session;
    closedMarket = !isMarketOpen(inst.session, now);
    // per market: any stock or ETF (US, PSX, ...) over 100bp, a major FX pair over 30bp, other FX over 100bp,
    // crypto and commodities over 50bp, and anything over 500bp whatever it is
    const major = FX_MAJORS.has(inst.symbol);
    const limit = inst.market === 'stock' ? 100 : inst.market === 'forex' ? (major ? 30 : 100) : inst.market === 'crypto' || inst.market === 'commodity' ? 50 : 500;
    wideSpread = spreadBp != null && spreadBp > Math.min(limit, 500);
  } catch { /* an unreadable symbol is not a flag */ }
  const flags = { mid, spreadBp, closedMarket, wideSpread };
  if (closedMarket) {
    const close = session ? lastSessionClose(session, now) : null;
    if (close != null) return { ...q, ...flags, closedSince: new Date(close * 1000).toISOString() };
  }
  return { ...q, ...flags, ageSec: Math.round(now - (q.time ?? now)) };
}

/** Deribit (BTC-27DEC26-100000-C) or OCC (SPY261218C00600000) option symbols */
const isOptionSymbol = (s: string) => /^[A-Z]+-\d{1,2}[A-Z]{3}\d{2}-[\d.]+-[CP]$/i.test(s) || /^[A-Z.]{1,6}\d{6}[CP]\d{8}$/i.test(s);

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
type Result = { content: Content[]; isError?: boolean };

const text = (obj: unknown): Result => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj) }] });
const fail = (msg: string): Result => ({ content: [{ type: 'text', text: msg }], isError: true });

/** Run a tool body; turn server and validation errors into readable tool errors instead of protocol errors. */
async function run(fn: () => Promise<Result>): Promise<Result> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof TraderOffline) return fail(e.message);
    if (e instanceof TraderHttpError) return fail(`Server refused (${e.status}): ${e.message}`);
    return fail((e as Error).message);
  }
}

const toUnix = (s?: string) => {
  if (!s) return undefined;
  if (/^\d+$/.test(s)) return Number(s) > 1e12 ? Math.floor(Number(s) / 1000) : Number(s);
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw new Error(`Bad date "${s}" (use YYYY-MM-DD or unix seconds)`);
  return Math.floor(t / 1000);
};

const RESEARCH_DETAIL = ['candles', 'equity', 'plots', 'signals', 'weights', 'pathSharpes', 'oosSharpe', 'trainingActivity', 'groupsTried', 'chosen', 'activityTimes', 'trialConfigurations'];

function researchEnvelope(endpoint: string, result: any, full = false, includeTrades = false) {
  const res = result?.result;
  const tradeCount = Array.isArray(res?.trades) ? res.trades.length : undefined;
  return envelope(endpoint, { ...result, tradeCount }, full ? { max: Infinity } : {
    drop: RESEARCH_DETAIL,
    dropArrays: ['trials', ...(includeTrades ? [] : ['trades'])],
    max: 24,
    notes: ['Decision summary. Set full: true for all series, trials and diagnostics returned by the server.'],
  });
}

function scenarioEnvelope(report: ScenarioReport, full: boolean) {
  const endpoint = 'POST /api/risk/scenarios';
  if (full) return envelope(endpoint, report, { max: Infinity });
  const scenarios = report.scenarios.map(({ positions = [], ...scenario }) => {
    const ranked = positions.filter(p => p.pnl !== null).sort((a, b) => Math.abs(b.pnl!) - Math.abs(a.pnl!));
    const brief = ({ symbol, underlying, method, betaQuality, pnl, r2, ivShift, beta, factorMoves, rateSpreadBasis, rateSpreadChanges, alignment, warning }: ScenarioReport['scenarios'][number]['positions'][number]) =>
      ({ symbol, underlying, method, betaQuality, pnl, r2, ivShift, beta, factorMoves, rateSpreadBasis, rateSpreadChanges, alignment, warning });
    return {
      ...scenario,
      positionCount: positions.length,
      largestContributors: ranked.slice(0, 3).map(brief),
      largestWeakContributors: ranked.filter(p => p.betaQuality === 'weak').slice(0, 3).map(brief),
      unmapped: positions.filter(p => p.pnl === null).map(p => p.symbol),
    };
  });
  return envelope(endpoint, { ...report, scenarios }, { notes: ['Shows up to three largest priced and weak-fit contributions per shock. Set full: true for every position and leg.'] });
}

const RO = { readOnlyHint: true, openWorldHint: true } as const;

export interface PendingExec {
  kind: 'order' | 'algo' | 'option' | 'combo';
  body: Record<string, unknown>;
}

/**
 * One VaR level for both sides of a preview, so before and after compare like for like: the level validated on the
 * book as it is now, else the one validated after the trade, else 99%. Each side says whether that level passed.
 */
export function sameLevelHeadline(before: any, after: any) {
  const level: 'var95' | 'var99' = before?.headline ?? after?.headline ?? 'var99';
  const v = (r: any) => r?.quoted?.[level] ?? r?.[level] ?? null;
  const ok = (r: any) => !!r?.validated?.[level];
  return {
    headline: { level, before: v(before), after: v(after), validatedBefore: ok(before), validatedAfter: ok(after) },
    headlineNote: `${level === 'var99' ? 'VaR99' : 'VaR95'} on both sides (the level ${before?.headline ? 'validated on the book now' : after?.headline ? 'validated after the trade' : 'quoted when neither level validates'}); ${ok(before) && ok(after) ? 'it passes its backtest before and after' : `it ${ok(before) ? 'passes' : 'does not pass'} its backtest before and ${ok(after) ? 'passes' : 'does not pass'} after: read the side that fails as a diagnostic`}`,
    validated: { before: before?.validated ?? null, after: after?.validated ?? null },
  };
}

export function registerTools(server: McpServer, api = new TraderApi(), store = new ConfirmStore<PendingExec>(), logOrder: (e: Record<string, unknown>) => void = () => {}) {
  const tool = (name: string, description: string, inputSchema: Record<string, any>, annotations: Record<string, unknown>, handler: (args: any) => Promise<Result>) =>
    // strict: an argument the tool does not take (say interval instead of tf) is an error naming it, never a silent default
    server.registerTool(name, { description, inputSchema: z.object(inputSchema).strict() as any, annotations }, (args: any) => run(() => handler(args)) as any);

  const acctId = z.string().optional().describe('Account id (default: the active account)');

  tool('alerts_list', 'List persistent price alerts and their status.', {}, RO, async () => text(envelope('GET /api/price-alerts', await api.get('price-alerts'))));
  tool('alerts_set', 'Set a one-shot price crossing alert.', { symbol: z.string(), price: z.number().positive(), direction: z.enum(['up', 'down']) }, { readOnlyHint: false }, async (a) => text(envelope('POST /api/price-alerts', await api.post('price-alerts', a))));
  tool('alerts_delete', 'Delete a price alert.', { id: z.string() }, { readOnlyHint: false }, async ({ id }) => text(envelope('DELETE /api/price-alerts', await api.del(`price-alerts/${encodeURIComponent(id)}`))));

  // ------------------------------------------------------------------ account / market
  tool('market_events', 'Scheduled macro events (FOMC, BoJ, ECB, BoE, OPEC ministerial, CPI, jobs, JOLTS, GDP/PCE, ISM PMI and announced Treasury auctions), earnings, projected dividends, Deribit crypto expiries, Deribit public announcements (listing, delisting, maintenance, settlement), NinjaTools token unlocks (a DefiLlama subset; no key) and dated index rebalances (MSCI, FTSE Russell GEIS 2026, and the one verified S&P date). Defaults to the active book and next 14 days. Each event has iso (UTC), local (wall clock in its own timezone, e.g. 2026-12-09 14:00 America/New_York) and inDays. FOMC statement is 14:00 America/New_York and the press conference 14:30 on the second day. BoJ is an estimated midday Tokyo window. Index rebalances are stamped 16:00 America/New_York as a cash-close convention. FOMC, ECB, BoJ and BoE come from the live official page when coverage is answered and from the dated constants when it is fallback. A FRED last-good release is answered and carries its age. A Deribit announcement is timed at the effective date in the title or body when one is given (publishedAt stays the publication); otherwise time is the publication. Check coverage, asOf, estimated and warnings.', { from: z.string().optional().describe('YYYY-MM-DD or unix seconds'), to: z.string().optional(), symbols: z.array(z.string()).optional(), accountId: acctId }, RO, async ({ from, to, symbols, accountId }) => {
    const result = await api.get('events', { from, to, symbols: symbols ? symbols.join(',') || ',' : undefined, accountId });
    return text(envelope('GET /api/events', result));
  });
  tool(
    'market_positioning',
    'Positioning and plumbing from public sources, no API key and no credentials: CFTC COT (gold, silver, WTI, BTC, ES) and Traders in Financial Futures (CME bitcoin and ether: asset managers, leveraged funds, dealers) with crowding percentiles, CFTC freshness (current, delayed-by-holiday, or stale), spot crypto ETF daily net flows in US$ millions, the Reg SHO threshold list, SEC fails-to-deliver, and the PSX snapshot. relevant is the book and stays as full rows. other is a count and one line per unrelated feed, not the full PSX snapshot, Reg SHO list or fails-to-deliver file. Pass relevantTo to pull another market in full. Cite cot.freshness (Tuesday data, normally released Friday 15:30 America/New_York; a federal holiday delays it). Legacy non-commercial is not managed money.',
    {
      refresh: z.boolean().optional().describe('Bypass the 6h cache'),
      relevantTo: z.array(z.string()).optional().describe('Symbols to rank first. Omit for the active book plus the watchlist'),
    },
    RO,
    async ({ refresh, relevantTo }) => {
      const query: Record<string, string | number> = {};
      if (refresh) query.refresh = 1;
      if (relevantTo?.length) query.relevantTo = relevantTo.join(',');
      const data = slimEdgePayload(await api.get('edge-data', Object.keys(query).length ? query : undefined, 120_000));
      return text(envelope('GET /api/edge-data', data));
    },
  );
  tool('account_state', 'The active paper account: balance, equity, margin, open positions with P&L and stops, working orders, the options book (legs, marks, greeks, realised P&L and fees since the last reset), the last reset, and the trading rules in force. mode is the label: paper (live market data) or replay. storedMode is the database value and is never real money. Start here.', { accountId: acctId }, RO, async ({ accountId }) => {
    const all = await api.get('accounts');
    const id = accountId ?? all.active;
    const a = all.accounts.find((x: any) => x.accountId === id);
    if (!a) throw new Error(`No account ${id}`);
    const storedMode = a.account?.mode;
    const modeLabel = accountModeLabel(storedMode);
    const others = all.accounts.filter((x: any) => x.accountId !== id).map((x: any) => ({ id: x.accountId, name: x.account.name, mode: accountModeLabel(x.account.mode), storedMode: x.account.mode, equity: x.summary.equity }));
    const notes = storedMode === 'live' ? ["storedMode 'live' is paper on live prices, not real money."] : undefined;
    return text(envelope('GET /api/accounts', { active: id, ...a, account: { ...a.account, mode: modeLabel, storedMode }, modeLabel, otherAccounts: others }, { notes }));
  });

  tool(
    'market_quotes',
    'Live bid/ask quotes with source, spread in bp, changePct in percent (changeUnit, changeBasis) and age in seconds. closedMarket is set when that instrument\'s session is not in its regular open (pre-market, after-hours, or shut). When it is set, closedSince is the last regular-session close and ageSec is omitted. wideSpread is set when an equity or ETF spread is over 100bp, or a major FX pair (EURUSD, GBPUSD, USDJPY, AUDUSD, USDCAD, USDCHF, NZDUSD) is over 30bp. Either flag means the quote is not a tradable price. Omit symbols for every streamed symbol.',
    { symbols: z.array(z.string()).optional().describe('e.g. ["BTCUSDT","EURUSD","SPY","XAUUSD"]') },
    RO,
    async ({ symbols }) => {
      const all: any[] = await api.get('quotes');
      const want = symbols?.map((s: string) => s.toUpperCase().replace(/[/\s]/g, ''));
      const now = Date.now() / 1000;
      const rows = all
        .filter((q) => !want || want.includes(q.symbol))
        // changePct in percent, as market_scan and market_macro give it (the server's quote carries a fraction)
        .map((q) => ({ ...annotateQuote(q, now), ...(q.changePct != null ? { changePct: percentFromFraction(q.changePct), changeUnit: 'percent', changeBasis: quoteChangeBasis(q.source, q.symbol) } : {}) }));
      const missing = want?.filter((s: string) => !rows.some((r) => r.symbol === s)) ?? [];
      return text(envelope('GET /api/quotes', rows, { notes: missing.length ? [`Not streaming yet: ${missing.join(', ')}. Use market_bars or add them to the watchlist.`] : undefined }));
    },
  );

  tool(
    'market_bars',
    'OHLCV candles for any symbol and timeframe (1m…1M, or custom like 2h/3d), with the reference venue, transport, any venue failover, and a summary (change, range, ATR14). Bars are [time, open, high, low, close, volume].',
    {
      symbol: z.string(),
      tf: z.string().default('1h'),
      limit: z.number().int().min(10).max(1500).default(200),
      from: z.string().optional().describe('YYYY-MM-DD or unix seconds'),
      to: z.string().optional(),
      prefer: z.string().optional().describe('Preferred reference venue, e.g. binance or bybit'),
    },
    RO,
    async ({ symbol, tf, limit, from, to, prefer }) => {
      const r = await api.get('candles', { symbol, tf, limit, from: toUnix(from), to: toUnix(to), prefer });
      const c: any[] = r.candles ?? [];
      const last = c.at(-1);
      let atr = 0;
      for (let i = Math.max(1, c.length - 14); i < c.length; i++) atr += Math.max(c[i].high - c[i].low, Math.abs(c[i].high - c[i - 1].close), Math.abs(c[i].low - c[i - 1].close));
      const n = Math.min(14, c.length - 1);
      const summary = c.length
        ? {
            bars: c.length,
            first: new Date(c[0].time * 1000).toISOString(),
            last: new Date(last.time * 1000).toISOString(),
            close: last.close,
            changePct: (last.close / c[0].open - 1) * 100,
            high: Math.max(...c.map((x) => x.high)),
            low: Math.min(...c.map((x) => x.low)),
            atr14: n > 0 ? atr / n : null,
          }
        : null;
      return text(envelope('GET /api/candles', { symbol: r.symbol, tf, source: r.source, venue: r.venue, transport: r.transport, failover: r.failover, summary, bars: c.map((x) => [x.time, x.open, x.high, x.low, x.close, x.volume]) }, { max: 1500 }));
    },
  );

  tool('market_scan', 'The watchlist as one board: price, changePct in percent (changeUnit) with changeBasis (24h rolling on crypto venues, previous daily close otherwise), spread, source, sorted by absolute move. closedMarket is set outside the regular session; closedSince is then the last session close and ageSec is omitted. wideSpread matches market_quotes (equity or ETF over 100bp, major FX over 30bp). Either flag means the price is not tradable.', {}, RO, async () => {
    const [wl, quotes] = await Promise.all([api.get<string[]>('watchlist'), api.get<any[]>('quotes')]);
    const now = Date.now() / 1000;
    const rows = wl
      .map((s) => quotes.find((q) => q.symbol === s) ?? { symbol: s })
      .map((q: any) => {
        const ann = annotateQuote({ symbol: q.symbol, bid: q.bid, ask: q.ask, time: q.time }, now);
        const row: Record<string, unknown> = {
          symbol: q.symbol,
          last: q.last ?? null,
          changePct: percentFromFraction(q.changePct),
          changeUnit: 'percent',
          changeBasis: quoteChangeBasis(q.source, q.symbol),
          spreadBp: ann.spreadBp,
          source: q.source ?? null,
          venue: q.venue ?? null,
          transport: q.transport ?? null,
          failover: q.failover,
          synthSpread: q.synthSpread ?? null,
          delayedSec: q.delayedSec ?? null,
          time: q.time ?? null,
          closedMarket: ann.closedMarket,
          wideSpread: ann.wideSpread,
        };
        if ('closedSince' in ann) row.closedSince = ann.closedSince;
        else row.ageSec = ann.ageSec;
        return row;
      })
      .sort((a, b) => Math.abs(Number(b.changePct) || 0) - Math.abs(Number(a.changePct) || 0));
    return text(envelope('GET /api/watchlist + /api/quotes', rows));
  });

  tool('market_search', 'Find instruments by name or ticker across every market (crypto, FX, metals, commodities, US stocks/ETFs, PSX).', { q: z.string() }, RO, async ({ q }) => text(envelope('GET /api/search', await api.get('search', { q }))));

  tool('market_instrument', 'Contract spec for a symbol: market, session, tick/qty step, lot size, fees, financing (swap/funding/margin rates in force) and max leverage.', { symbol: z.string() }, RO, async ({ symbol }) =>
    text(envelope('GET /api/instrument', await api.get(`instrument/${encodeURIComponent(symbol)}`))),
  );

  tool('market_feeds', 'Feed health: REST availability and stream state are separate. Binance REST can still serve bars while its stream is silent. Quotes on a fallback venue carry that venue and transport. Check this before trusting a quiet market.', {}, RO, async () => text(envelope('GET /api/health', await api.get('health'))));

  tool('market_technicals', "TradingView's technical rating summary for a symbol (oscillators, moving averages). A crowd signal, not an edge.", { symbol: z.string() }, RO, async ({ symbol }) =>
    text(envelope('GET /api/tv/technicals', await api.get(`tv/technicals/${encodeURIComponent(symbol)}`))),
  );

  tool('market_macro', 'The macro board: indices, yields, dollar, volatility, commodities, from TradingView. Yield changes are changeBps in basis points. Price changes are changePct in percent. Both compare to the previous daily close (TradingView session). The row unit is the level, not the change. Rows older than 15 minutes carry closedSince (their market is shut or the feed is behind): never quote those as live.', {}, RO, async () => {
    const m = await api.get('tv/macro');
    const now = Date.now() / 1000;
    const rows = (m.rows ?? []).map((r: any) => {
      const row = r.key === 'US10Y' || r.key === 'US02Y'
        ? { ...r, changePct: undefined, changeBps: r.changeBps ?? (Number.isFinite(r.last) && Number.isFinite(r.prevClose) ? Number(((r.last - r.prevClose) * 100).toFixed(8)) : null), changeUnit: 'basis points', changeBasis: MACRO_CHANGE_BASIS }
        : { ...r, changePct: percentFromFraction(r.changePct), changeUnit: 'percent', changeBasis: MACRO_CHANGE_BASIS };
      return typeof r.ageSec === 'number' && r.ageSec > 900 ? { ...row, closedSince: new Date((now - r.ageSec) * 1000).toISOString(), live: false } : { ...row, live: typeof r.ageSec === 'number' };
    });
    const old = rows.filter((r: any) => r.live === false).map((r: any) => r.key);
    return text(envelope('GET /api/tv/macro', { ...m, rows }, { notes: old.length ? [`Not live (last print over 15 min ago, usually a closed market): ${old.join(', ')}. Say "closed since <closedSince>" next to these.`] : undefined }));
  });

  tool(
    'market_movers',
    'Top movers by market.',
    { market: z.enum(['stocks', 'crypto', 'forex']).default('stocks'), kind: z.enum(['gainers', 'losers', 'active', 'volume']).default('gainers'), limit: z.number().int().max(50).default(15) },
    RO,
    async (a) => text(envelope('GET /api/tv/movers', await api.get('tv/movers', a))),
  );

  tool(
    'market_chart',
    'A PNG snapshot of the chart for a symbol exactly as the app shows it (drawings, indicators, positions). Needs the app open in a browser tab.',
    { symbol: z.string() },
    RO,
    async ({ symbol }) => {
      const { file } = await api.post('snapshot-request', { symbol, kind: 'manual' }, 30_000);
      const name = String(file).split(/[\\/]/).pop()!;
      const res = await api.raw('GET', `/snapshots/${encodeURIComponent(name)}`);
      const data = Buffer.from(await res.arrayBuffer()).toString('base64');
      return { content: [{ type: 'image', data, mimeType: 'image/png' }, { type: 'text', text: JSON.stringify({ symbol, file, capturedAt: new Date().toISOString() }) }] };
    },
  );

  // ------------------------------------------------------------------ derivatives
  tool(
    'deriv_chain',
    'Option chain for one expiry. Defaults to strikes within ±25% of spot, compact fields (strike, type, bid, ask, mark, markIv, delta, oi), and one page with total. Set fields to "full" for every quote field, pct to 0 for every strike. Deribit for BTC/ETH/SOL/XRP; Yahoo (delayed) for US stocks/ETFs. Smile points with suspect: true (and a reason) are left out of ATM, 25Δ RR/BF and the expected move; smile.excluded counts them. realized carries RV10/RV20/RV60, Parkinson RV20, ATM 30d IV and IV−RV, with the daily bars venue, source, transport, as-of and annualization (365 crypto, 252 equity).',
    {
      root: z.string().describe('BTC, ETH, SPY, AAPL…'),
      expiry: z.string().optional().describe('YYYY-MM-DD; default the first expiry > 7 days'),
      pct: z.number().min(0).max(1000).default(25).describe('Keep strikes within ± this percent of spot. 0 keeps every strike.'),
      page: z.number().int().min(1).default(1),
      limit: z.number().int().min(1).max(500).default(40),
      fields: z.enum(['compact', 'full']).default('compact').describe('compact: strike, type, bid, ask, mark, markIv, delta, oi. full: the whole quote.'),
    },
    RO,
    async ({ root, expiry, pct = 25, page = 1, limit = 40, fields = 'compact' }) =>
      text(envelope('GET /api/options/chain', await api.get('options/chain', { root, expiry, pct, page, limit, fields }), { max: 200 })),
  );
  tool(
    'market_crypto_derivs',
    'Crypto derivatives in one line for the brief: perp funding now (Bybit, OKX; per interval and annualised, + = longs pay) and its 30-day mean and percentile, Deribit DVOL level with its 1-year percentile and 7-day change, Bybit perp open interest (coins, USD, 7-day change), and Deribit option open interest (put/call ratio, top strikes). Each piece names its venue and time; a piece that failed is listed in unavailable.',
    { root: z.string().optional().describe('BTC (default) or ETH; SOL/XRP have funding and OI but no DVOL') },
    RO,
    async ({ root }) => text(envelope('GET /api/crypto/derivs', await api.get('crypto/derivs', { root }, 60_000))),
  );
  tool('deriv_surface', 'Smile per expiry (ATM IV, 25Δ risk reversal and butterfly, expected move), term structure and the vol surface. Each expiry has excluded for suspect strikes and qualityWarnings for negative butterflies or total-variance drops. Calendar-flagged ATM rows and affected surface cells are suppressed. realized is RV10/RV20/RV60 (close-to-close), Parkinson RV20, ATM 30-day IV and IV−RV (atm30 minus rv20), with the daily bars venue, source, transport, as-of and annualization.', { root: z.string() }, RO, async ({ root }) =>
    text(envelope('GET /api/options/surface', await api.get('options/surface', { root }), { max: 80 })),
  );
  tool('deriv_curve', 'Futures term structure with basis and annualised carry (Deribit futures/perp; CME-style contract months for CL, NG, GC, ES, ZN, 6E…).', { root: z.string() }, RO, async ({ root }) =>
    text(envelope('GET /api/futures/curve', await api.get('futures/curve', { root }))),
  );
  tool(
    'deriv_payoff',
    'Payoff and greeks of a multi-leg structure at expiry and on a chosen date (`greeks` are as of now; with `days`, the curve and `greeksAtHorizon` are at that date). greeks.value is the structure\'s current mark in USD. greeks.pnl is that mark minus the entry premium, in USD. greeks.valuePerUnit is each leg\'s model price per share or coin, before the contract multiplier. Legs like "long 1 BTC-25DEC26-60000-C, short 1 BTC-25DEC26-70000-C, long 0.5 BTCUSDT".',
    { legs: z.string(), iv: z.number().optional().describe('override IV (fraction)'), days: z.number().optional().describe('evaluate N days from now'), range: z.number().optional().describe('price range ± fraction'), spot: z.number().optional(), full: z.boolean().optional().describe('return all 160 curve points instead of ~25') },
    RO,
    async ({ full, ...a }) => {
      const r = await api.post('options/payoff', a);
      // ~25 curve points by default, always keeping the ends, the strikes and the breakevens (the kinks a reader needs)
      if (!full && Array.isArray(r.points) && r.points.length > 30) {
        const keep = new Set<number>([0, r.points.length - 1]);
        const step = Math.ceil(r.points.length / 24);
        for (let i = 0; i < r.points.length; i += step) keep.add(i);
        const marks = [...(r.breakevens ?? []), ...(r.legs ?? []).map((l: any) => l.contract?.strike).filter((x: any) => Number.isFinite(x))];
        for (const m of marks) {
          let best = 0;
          for (let i = 1; i < r.points.length; i++) if (Math.abs(r.points[i].price - m) < Math.abs(r.points[best].price - m)) best = i;
          keep.add(best);
        }
        const n = r.points.length;
        r.points = [...keep].sort((x, y) => x - y).map((i) => r.points[i]);
        r.pointsNote = `${r.points.length} of ${n} curve points (ends, strikes, breakevens and an even grid); pass full: true for all`;
      }
      return text(envelope('POST /api/options/payoff', r, { max: 150 }));
    },
  );
  tool(
    'risk_hedge',
    'When the options book breaches the account rules (max loss at expiry above the per-trade limit, or unlimited loss with stops required): the cheapest trades on the same expiry that bring it inside (single legs, pairs, three-leg combinations and rolls of a short leg: buy it back and sell another strike), each with delta before/after and viewChange when it flips the book’s direction or keeps under a quarter of it (those rank last); minDelta / maxDelta keep only fixes inside the trader’s view, from the live chain at the touch with fees, ranked by cash out, with max loss and % of equity after; closeAll (cost of closing it), closest (partial fixes ranked by the loss they remove at expiry with the underlying 30% lower, per dollar) and wings (protective strikes on each short leg, same ranking), each with its worst crisis replay before and after. Preview the chosen fix as one package with exec_combo_preview.',
    { accountId: acctId, top: z.number().int().min(1).max(10).optional(), minDelta: z.number().optional().describe('keep the view: leave out fixes whose delta after (in coins/shares) is below this, e.g. 0.3'), maxDelta: z.number().optional() },
    RO,
    async ({ accountId, top, minDelta, maxDelta }) => {
      const h = await api.get('options/hedge', { accountId, top, minDelta, maxDelta }, 120_000);
      // the tail each suggestion leaves: worst complete crisis replay with its legs added (same engine as risk_stress)
      const worst = (s: any) => (s?.results ?? []).filter((r: any) => r.complete !== false && r.pnl != null).reduce((w: any, r: any) => (!w || r.pnl < w.pnl ? r : w), null);
      try {
        // one replay setting for before and after (held to expiry, the same windows), compared crisis by crisis
        const sBefore = await api.get('stress', { accountId, roll: 'false' }, 180_000);
        const before = worst(sBefore);
        const byId = (s: any, id: string) => (s?.results ?? []).find((r: any) => r.crisis?.id === id && r.pnl != null);
        for (const r of h.results ?? []) {
          r.worstCrisisBefore = before && { id: before.crisis?.id, pnl: before.pnl };
          const lists = [r.fixes, r.closest, r.wings].filter(Array.isArray);
          const all = lists.flat().slice(0, 9);
          await Promise.all(
            all.map(async (f: any) => {
              const addOptions = f.legs.map((l: any) => `${l.symbol}:${(l.side === 'buy' ? 1 : -1) * l.qty}`).join(',');
              const sAfter = await api.get('stress', { accountId, addOptions, roll: 'false' }, 180_000);
              const w = worst(sAfter);
              f.worstCrisisAfter = w && { id: w.crisis?.id, pnl: w.pnl };
              const same = before && byId(sAfter, before.crisis?.id);
              // the same crisis before and after (not two different worst windows), then net of what the fix costs now
              if (same && before) {
                f.tailCutUsd = same.pnl - before.pnl;
                f.tailCutNetUsd = f.tailCutUsd - (f.cashOutUsd ?? 0);
                f.tailCutBasis = `${before.crisis?.id}: same window before and after, held to expiry; net subtracts the cash the fix costs today`;
              }
            }),
          );
        }
      } catch (e) {
        h.tailNote = `crisis replay unavailable: ${(e as Error).message}`;
      }
      return text(envelope('GET /api/options/hedge', { ...h, next: 'Preview the chosen fix as one package with exec_combo_preview.' }));
    },
  );
  tool('deriv_book', 'The paper options book: positions, marks, greeks by underlying, margin and working option orders.', { accountId: acctId }, RO, async ({ accountId }) => text(envelope('GET /api/options/book', await api.get('options/book', { accountId }))));

  // ------------------------------------------------------------------ research
  tool('research_strategies', 'Strategies and portfolio strategies available to the Lab (built-in and strategies/*.ts), their parameters, objectives and built-in universes.', {}, RO, async () =>
    text(envelope('GET /api/strategies', await api.get('strategies'))),
  );

  tool(
    'research_run',
    [
      'Run the Strategy Lab. Every fill goes through the same broker as the paper account (spread, fees, slippage, impact, financing at the historical rate), orders fill at the next bar open, and optimise/walk-forward deflate the winner against every trial ever run on that data.',
      'mode: backtest | optimize | walkforward | cpcv | portfolio | portfolio-optimize | portfolio-walkforward. `cpcv` accepts `symbol` or a portfolio `universe`; other single-symbol modes need `symbol` and portfolio modes need `universe` ("@crypto", "@sp500-pit:60", or "BTCUSDT,ETHUSDT").',
      '`cpcv` is the headline edge test: combinatorial purged CV paths (labelled OOS path Sharpe and walk-forward; fewer than six paths remain inconclusive and thin 5–95% bands in details only), PBO, Deflated Sharpe against the trials ledger, MinBTL and Hansen SPA, with result.headline.verdict likely-real | inconclusive | likely-overfit | no-edge (single config). Lead with requested versus evaluated dates and coverage; under 90% is inconclusive. A costMultiplier run holds the default fills, quantities and configuration selection fixed; changing only it adds no trials. Treat full-sample results as in-sample. For plain backtests cite alpha versus buy-and-hold and its t-stat for the verdict. Lead with `headline.deflation` for desk-ledger and run-only DSR, and label PBO using `headline.pboAssessment`. Report fallbackAlpha when present (beta-matched hold, raw and effective-N adjusted p-values), fallbackAlphaFamily for Holm across reported tests, walkForwardBootstrap for thin CPCV, preRegistered.declaredOnly alongside the desk-ledger DSR for declared configs, and loadedStrategiesOnly DSR when requested. Report `positionSizing`, warmup bars, fundingCoverage and perpExposure when present, and my N vs desk N (`trials`, distinct configurations rather than folds), `fullHistoryComparison` when present, and the verdict, walkForward.setup and comparisonToDefault, requestedConfig, groupsTried, fallbackBootstrap and purgeSensitivity when present, and reasons.',
      'Quote the per-symbol execution cost source in costs. Applied route calibration takes priority, then public depth, then the static model. Defaults to a decision summary. Set full: true for all server detail including equity curves.',
    ].join(' '),
    {
      mode: z.enum(['backtest', 'optimize', 'walkforward', 'cpcv', 'portfolio', 'portfolio-optimize', 'portfolio-walkforward']).default('backtest'),
      strategy: z.string(),
      symbol: z.string().optional(),
      universe: z.string().optional(),
      tf: z.string().default('1d'),
      from: z.string().optional().describe('YYYY-MM-DD'),
      to: z.string().optional(),
      params: z.record(z.string(), z.number()).optional(),
      optimize: z.array(z.string()).optional().describe('parameter names to search'),
      objective: z.enum(['sharpe', 'sortino', 'return', 'calmar', 'expectancy', 'profit_factor']).optional(),
      folds: z.number().int().optional(),
      groups: z.number().int().min(3).max(12).optional().describe('cpcv: N groups (default 6)'),
      testGroups: z.number().int().min(1).optional().describe('cpcv: k test groups per split (default 2)'),
      audit: z.boolean().optional().describe('lookahead audit: re-run on truncated history'),
      force: z.boolean().optional().describe('allow a verdict despite the low-turnover pre-check'),
      calibrated: z.boolean().optional().describe('use applied route calibration when available (default true)'),
      costMultiplier: z.number().min(0).optional().describe('reprice fees and adverse fills on the same default path, for example 1.5'),
      perp: z.boolean().optional().describe('crypto as the perpetual swap with real funding history'),
      rebalance: z.enum(['none', 'daily', 'weekly']).optional().describe('Single-symbol perps: reset exposure to its entry ratio on UTC day or week boundaries. Default none.'),
      preRegistered: z.object({
        hypothesis: z.string().min(1),
        config: z.record(z.string(), z.union([z.number(), z.string(), z.boolean()])),
        declaredAt: z.string().describe('User-supplied ISO date or timestamp; server clock skew allowed up to 10 minutes.'),
      }).optional().describe('Evaluate one fixed strategy configuration with backtest, portfolio or cpcv. Incompatible with optimize and params.'),
      magnify: z.string().optional().describe('lower timeframe for the bar magnifier, e.g. 5m'),
      maxTrials: z.number().int().optional(),
      minTrades: z.number().int().min(0).optional(),
      maxDrawdown: z.number().min(0).optional().describe('Maximum drawdown fraction, e.g. 0.2 = 20%.'),
      oosFraction: z.number().min(0).max(1).optional(),
      anchored: z.boolean().optional(),
      purge: z.number().int().min(0).optional(),
      embargo: z.number().min(0).max(1).optional(),
      excludeNotLoadedTrials: z.boolean().optional().describe('Add a CPCV/optimise DSR sensitivity excluding inherited trials from strategies no longer loaded.'),
      includeTrades: z.boolean().default(false),
      full: z.boolean().default(false).describe('Include curves, trials and all other details returned by the server.'),
    },
    { readOnlyHint: false, openWorldHint: true, idempotentHint: true },
    async ({ from, to, includeTrades, full, ...a }) =>
      text(researchEnvelope(`POST /api/backtest (${a.mode})`, await api.post('backtest', { ...a, from: toUnix(from), to: toUnix(to) }, 600_000), full, includeTrades)),
  );

  tool('research_costs', 'Show cached public order-book spread and impact by USD notional for a symbol. Use refresh: true to sample free public depth. Supports crypto spot, USDT perps, and Deribit option symbols. Applied route calibration is shown separately when available.', {
    symbol: z.string(),
    perp: z.boolean().optional().describe('Use the USDT perpetual book for a linear symbol.'),
    venue: z.enum(['binance', 'bybit', 'deribit']).optional().describe('Preferred public venue.'),
    refresh: z.boolean().default(false),
  }, { readOnlyHint: false, openWorldHint: true }, async ({ symbol, perp, venue, refresh }) =>
    text(envelope(`${refresh ? 'POST' : 'GET'} /api/research/costs`, refresh
      ? await api.post('research/costs', { symbol, perp, venue })
      : await api.get('research/costs', { symbol, perp: perp === undefined ? undefined : perp ? '1' : '0', venue }))),
  );

  tool('research_runs', 'Recorded Lab runs (newest first): id, mode, strategy, symbols, range, code commit and hash, data and result hashes, headline numbers. Cite the run id in any research memo.', { limit: z.number().int().max(300).default(20) }, RO, async ({ limit }) =>
    text(envelope('GET /api/lab-runs', await api.get('lab-runs', { limit }))),
  );
  tool('research_walkforward', 'Walk-forward optimisation with optional trade-count and drawdown filters.', {
    full: z.boolean().default(false),
    strategy: z.string(), symbol: z.string().optional(), universe: z.string().optional(), tf: z.string().default('1d'), from: z.string().optional(), to: z.string().optional(), params: z.record(z.string(), z.number()).optional(), optimize: z.array(z.string()).optional(), objective: z.enum(['sharpe', 'sortino', 'return', 'calmar', 'expectancy', 'profit_factor']).optional(), folds: z.number().int().optional(), oosFraction: z.number().min(0).max(1).optional(), anchored: z.boolean().optional(), minTrades: z.number().int().min(0).optional(), maxDrawdown: z.number().min(0).optional(), maxTrials: z.number().int().optional(), perp: z.boolean().optional(), rebalance: z.enum(['none', 'daily', 'weekly']).optional(), calibrated: z.boolean().optional(), costMultiplier: z.number().min(0).optional(),
  }, { readOnlyHint: false, openWorldHint: true, idempotentHint: true }, async ({ from, to, full, ...args }) => text(researchEnvelope('POST /api/backtest (walkforward)', await api.post('backtest', { ...args, mode: args.universe ? 'portfolio-walkforward' : 'walkforward', from: toUnix(from), to: toUnix(to) }, 600_000), full)));
  tool(
    'research_replay',
    'Re-run a recorded Lab run from its stored data snapshot and check the result matches bit for bit; if not, says whether the code changed since. Use it to prove a result before relying on it.',
    { id: z.string() },
    { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    async ({ id }) => text(envelope('POST /api/lab-runs/:id/replay', await api.post(`lab-runs/${encodeURIComponent(id)}/replay`, {}, 600_000))),
  );

  tool('research_trials', 'Audit the multiple-testing ledger across strategies. Set explain: true for contributor runs, configurations and current strategy load status. Supply a research runId for the exact inherited rows used in its DSR.', {
    explain: z.boolean().default(false),
    runId: z.string().optional().describe('Audit the ledger snapshot for this recorded research run.'),
  }, RO, async ({ explain, runId }) => {
    const audit = explain || !!runId;
    return text(envelope('GET /api/research/trials', await api.get('research/trials', { explain: audit ? '1' : undefined, runId }), audit ? { max: Infinity } : {}));
  });

  // ------------------------------------------------------------------ risk
  const adds = z
    .array(z.object({ symbol: z.string(), usd: z.number().describe('exposure in USD, negative for short') }))
    .optional()
    .describe('what-if: hypothetical positions added to the book');
  const addQ = (a?: { symbol: string; usd: number }[]) => a?.map((x) => `${x.symbol}:${x.usd}`).join(',');
  const optAdds = z
    .array(z.object({ symbol: z.string().describe('Deribit BTC-25DEC26-50000-P or OCC SPY261218C00600000'), qty: z.number().describe('contracts, negative to sell') }))
    .optional()
    .describe('what-if: proposed option trades, fully revalued with the book (same pricing, calendar gap and DVOL rule as held options)');
  const optQ = (a?: { symbol: string; qty: number }[]) => a?.map((x) => `${x.symbol}:${x.qty}`).join(',');

  tool('risk_book', "The book's 1-day historical VaR (95/99), expected shortfall (97.5), volatility, correlations (synchronized New York closes for FX pairs, otherwise unavailable), each position's share of tail loss, and the worst real days replayed on today's positions. Option gap risk fully reprices each underlying at ±1/2/3 daily ATR, with a directional DVOL-based or labelled assumed IV shift. Use headline only when a VaR level passed validation. A null headline means no validated VaR. Volatility specifies USD and its gross-exposure denominator. var95 / var99 are from the selected model (varModel: FHS or HS; plain historical as var95Hs / var99Hs): previews quote the same number. `add` tests a linear trade first, `addOptions` a proposed option structure (fully revalued).", { accountId: acctId, add: adds, addOptions: optAdds }, RO, async ({ accountId, add, addOptions }) =>
    text(envelope('GET /api/risk', await api.get('risk', { accountId, add: addQ(add), addOptions: optQ(addOptions) }, 120_000))),
  );
  tool('risk_stress', "Today's book (plus any `add`) replayed through 2008, the 2015 CNY devaluation, Covid, the 2022 rate shock, LUNA, FTX and SVB, from real daily closes, with labelled proxies. `addOptions` replays a proposed option structure with the book. `roll: true` keeps option hedges on at constant tenor (expiring legs are re-opened at the same moneyness) instead of holding them to expiry; when options expire inside a window and roll is not set, `rolled` carries that replay too, next to the held one.", { accountId: acctId, add: adds, addOptions: optAdds, roll: z.boolean().optional() }, RO, async ({ accountId, add, addOptions, roll }) =>
    text(envelope('GET /api/stress', await api.get('stress', { accountId, add: addQ(add), addOptions: optQ(addOptions), roll: roll === undefined ? undefined : roll ? '1' : '0' }, 180_000))),
  );
  tool('risk_scenarios', 'Model hypothetical factor moves on the book; joint betas use up to 500 daily returns and options are fully revalued. BTC/ETH use QQQ for generic equity shocks and the requested USD factor for dollar shocks. FX price-factor fits use synchronized New York closes where available and flag weak dollar fits. The FX 2y spread -50bp scenario uses the base-minus-quote yield spread or a labelled policy-rate proxy. The total excluding weak beta fits is a sensitivity. Incomplete results exclude unknown positions. Set full: true for every position and leg. Returns are decimal fractions; IV shifts are volatility points (20 = +0.20 IV).', {
    accountId: acctId,
    full: z.boolean().default(false),
    add: adds,
    addOptions: optAdds,
    includeBuiltins: z.boolean().optional().describe('Defaults to true; set false to run only custom shocks.'),
    shocks: z.array(z.object({ name: z.string(), moves: z.record(z.string(), z.number().min(-1)), ivShift: z.number().optional(), ivShifts: z.record(z.string(), z.number()).optional(), rateSpreadBp: z.number().optional().describe('FX base-minus-quote rate shock in basis points') })).optional().describe('Custom scenarios, e.g. {name:"SPY -10%",moves:{SPY:-0.1},ivShift:20}; ivShifts overrides ivShift by underlying.'),
  }, RO, async ({ full, ...args }) => text(scenarioEnvelope(await api.post<ScenarioReport>('risk/scenarios', args, 120_000), full)));

  // ------------------------------------------------------------------ journal / analytics
  tool(
    'journal_trades',
    'Closed and open linear trades and options-package rows with entry premium, entry max-loss R, realised and marked P&L, and fees. Use allRuns for earlier reset runs. Linear rows also include mistake flags, notes, coach feedback and snapshots.',
    { accountId: acctId, limit: z.number().int().max(500).default(30), symbol: z.string().optional(), status: z.enum(['open', 'closed']).optional(), allRuns: z.boolean().default(false) },
    RO,
    async ({ allRuns, ...q }) => text(envelope('GET /api/trades', await api.get('trades', { ...q, run: allRuns ? 'all' : undefined }), { max: 500 })),
  );
  tool('journal_trade', 'One trade in full: fills, note, feedback and entry/exit snapshots.', { id: z.string() }, RO, async ({ id }) => text(envelope('GET /api/trades/:id', await api.get(`trades/${encodeURIComponent(id)}`))));
  tool('journal_stats', 'Performance and the live-money readiness checks: win rate, expectancy (R and $), profit factor, drawdown, breakdowns by setup/symbol/hour, and PSX after-tax P&L. Options are grouped into packages in `options`, with entry max-loss R, realised and marked P&L, expectancy and premium excursions when recorded. Check ruleBreaches before trading; missing marks and incomplete fill history are disclosed.', { accountId: acctId, days: z.number().optional() }, RO, async (q) =>
    text(envelope('GET /api/stats', await api.get('stats', q))),
  );
  tool('journal_tca', 'Transaction-cost analysis: implementation shortfall vs arrival split into delay, half-spread, impact and fees, by symbol, size vs ADV, order type and hour; algo shortfalls; shadow gaps. Options in their own block: spread paid vs the mid at each fill, plus fees, as a share of premium.', { accountId: acctId, days: z.number().optional() }, RO, async (q) =>
    text(envelope('GET /api/tca', await api.get('tca', q, 120_000))),
  );
  tool('journal_benchmark', 'Alpha (with t-stat), beta, tracking error, information ratio and up/down capture of the account against SPY, BTC or any symbol.', { accountId: acctId, benchmark: z.string().optional() }, RO, async (q) =>
    text(envelope('GET /api/benchmark', await api.get('benchmark', q, 120_000))),
  );
  tool('journal_attribution', 'Fama–French 5-factor + momentum attribution of the account (Newey–West t-stats): how much of the return was cheap beta and whether any alpha is left.', { accountId: acctId }, RO, async (q) =>
    text(envelope('GET /api/attribution', await api.get('attribution', q, 120_000))),
  );
  tool(
    'journal_tax',
    'Tax lots: FIFO/LIFO/HIFO matching, short- vs long-term, US wash sales with the disallowed loss carried into the replacement, or PSX CGT by tax year.',
    { accountId: acctId, method: z.enum(['fifo', 'lifo', 'hifo']).default('fifo'), jurisdiction: z.enum(['us', 'psx']).default('us'), filer: z.boolean().default(true) },
    RO,
    async (q) => text(envelope('GET /api/tax', await api.get('tax', q))),
  );

  // ------------------------------------------------------------------ execution (paper)
  const orderShape = {
    accountId: acctId,
    symbol: z.string(),
    side: z.enum(['buy', 'sell']),
    type: z.enum(['market', 'limit', 'stop', 'stop_limit', 'trailing_stop']).default('market'),
    qty: z.number().positive().optional().describe('units (shares, coins, FX units, contracts); or give riskPct + stopLoss'),
    riskPct: z.number().positive().max(0.05).optional().describe('size so the stop loses this FRACTION of equity: 0.005 = 0.5% (not 0.5)'),
    price: z.number().optional().describe('limit price'),
    stopPrice: z.number().optional().describe('trigger price'),
    trailPercent: z.number().optional(),
    stopLoss: z.number().optional(),
    takeProfit: z.number().optional(),
    tif: z.enum(['GTC', 'DAY', 'IOC', 'FOK']).optional(),
    leverage: z.number().optional(),
    reduceOnly: z.boolean().optional(),
    note: z.string().optional().describe('setup / thesis, saved on the order'),
    algo: z.object({ style: z.enum(['twap', 'vwap']), minutes: z.number().min(1), limit: z.number().optional(), slices: z.number().int().optional() }).optional().describe('work the order over time instead'),
  };

  tool(
    'exec_combo_preview',
    'Step 1 of 2 for a multi-leg option structure (spread, collar, seagull, condor: up to 6 legs) as ONE package: every leg priced at the touch, net premium, fees and spread vs mid, margin after the whole package, max loss/gain at expiry of the final structure, and the account rules judged on the final structure, not leg by leg. The book is re-risked with all legs added (VaR, ES, worst crisis before/after). netLimit is the worst net USD you accept (positive = pay, negative = receive); packages fill now or not at all. Protective (buy) legs fill first. Returns a token for exec_place.',
    {
      accountId: acctId,
      legs: z.array(z.object({ symbol: z.string(), side: z.enum(['buy', 'sell']), qty: z.number().positive().describe('contracts') })).min(1).max(6),
      netLimit: z.number().optional(),
    },
    { readOnlyHint: true, openWorldHint: false },
    async ({ accountId, legs, netLimit }) => {
      const body = { accountId, legs, netLimit };
      const p = await api.post('options/combo/preview', body);
      const flags: string[] = [];
      const route = await api.get('route/status').catch(() => null);
      if (route?.killed) flags.push('Kill switch ENGAGED: it blocks routing to real brokers. This is a paper package on the simulator and is not affected.');
      if (!p.ok) flags.push(`REFUSED: ${p.error}`);
      for (const st of p.structures ?? []) {
        if (!st.definedRisk) flags.push(`UNDEFINED RISK on ${st.underlying}: ${st.note ?? 'max loss not bounded'}.`);
        else if (st.maxLossUsd != null) flags.push(`${st.underlying} after the package: max loss at expiry ${(-st.maxLossUsd).toFixed(0)} USD${st.rule?.pctEquity != null ? ` (${(st.rule.pctEquity * 100).toFixed(2)}% of equity)` : ''}, max gain ${st.maxGainUsd == null ? 'unlimited' : st.maxGainUsd.toFixed(0) + ' USD'}.`);
        if (st.rule && !st.rule.within) flags.push(`STILL IN BREACH after the package (${st.underlying}); risk_hedge gives the cheapest fix.`);
      }
      const old = (p.legs ?? []).filter((l: any) => l.quoteTime && Date.now() / 1000 - l.quoteTime > 120).map((l: any) => l.symbol);
      if (old.length) flags.push(`Quotes over 120 s old: ${old.join(', ')}.`);
      let risk: any;
      if (p.ok) {
        const addOptions = p.legs.map((l: any) => `${l.symbol}:${(l.side === 'buy' ? 1 : -1) * l.qty}`).join(',');
        try {
          const [before, after, sBefore, sAfter] = await Promise.all([
            api.get('risk', { accountId }, 120_000),
            api.get('risk', { accountId, addOptions }, 120_000),
            api.get('stress', { accountId }, 180_000),
            api.get('stress', { accountId, addOptions }, 180_000),
          ]);
          const worst = (s: any) => (s?.results ?? []).filter((r: any) => r.complete !== false && r.pnl != null).reduce((w: any, r: any) => (!w || r.pnl < w.pnl ? r : w), null);
          const wb = worst(sBefore);
          const wa = worst(sAfter);
          risk = {
            model: `${after.quoted?.model ?? 'HS'} (the backtest-recommended model, same as risk_book)`,
            var95: { before: before.quoted?.var95 ?? before.var95, after: after.quoted?.var95 ?? after.var95 },
            var99: { before: before.quoted?.var99 ?? before.var99, after: after.quoted?.var99 ?? after.var99 },
            es975: { before: before.es975, after: after.es975, model: after.es975Model },
            ...sameLevelHeadline(before, after),
            worstCrisis: { before: wb && { id: wb.crisis?.id, pnl: wb.pnl }, after: wa && { id: wa.crisis?.id, pnl: wa.pnl } },
          };
        } catch (e) {
          risk = { error: `risk check unavailable: ${(e as Error).message}` };
        }
      }
      const result: Record<string, unknown> = { preview: p, risk, flags };
      if (p.ok) {
        const summary = `package: ${p.legs.map((l: any) => `${l.side} ${l.qty} ${l.symbol}`).join(', ')} (net ${p.netPerPackageUsd >= 0 ? 'pay' : 'receive'} ${Math.abs(p.netPerPackageUsd).toFixed(2)} USD, fees ${p.feesUsd.toFixed(2)} USD)`;
        // price protection: without a net limit the token carries the previewed net plus 2% (min 5 USD), so a package
        // confirmed after the market moved does not fill at a much worse price
        const protectedBody = netLimit === undefined ? { ...body, netLimit: p.netPerPackageUsd + Math.max(5, Math.abs(p.netPerPackageUsd) * 0.02) } : body;
        const pending = store.issue({ kind: 'combo', body: protectedBody }, summary);
        result.priceProtection = `fills only if the net is no worse than ${protectedBody.netLimit.toFixed(2)} USD`;
        result.confirm = { token: pending.token, expiresInSec: 120, summary, next: 'Ask the trader to confirm, then call exec_place with this token.' };
      }
      return text(envelope('POST /api/options/combo/preview', result));
    },
  );
  tool(
    'exec_preview',
    [
      'Step 1 of 2 for any new paper order. The broker runs every check it would run on the real order (size, margin, brackets, trading rules, PSX rules, the volume cap) without placing it, and the book is re-risked with the trade added.',
      'Returns the size, risk at the stop, R:R, estimated cost, VaR before/after, flags, and a confirmation token valid for 120 s.',
      'Show the trader the preview and get their go-ahead, then call exec_place with the token.',
    ].join(' '),
    orderShape,
    { readOnlyHint: true, openWorldHint: false },
    async ({ accountId, riskPct, algo, ...o }) => {
      // the kill switch governs routing to real brokers, not these paper fills: say which, every time it is engaged
      const route = await api.get('route/status').catch(() => null);
      const killNote = route?.killed ? 'Kill switch ENGAGED: it blocks routing to real brokers (Alpaca/OANDA). This is a paper order on the simulator and is not affected; nothing here can reach a venue.' : null;
      // options go to the options book: its own fees, margin, 24/7 crypto hours, and max loss instead of a stop
      if (isOptionSymbol(o.symbol)) {
        if (o.type !== 'market' && o.type !== 'limit') throw new Error('Options take market or limit orders.');
        if (o.qty === undefined) throw new Error('Give qty in contracts for an option order.');
        const body = { accountId, symbol: o.symbol, side: o.side, qty: o.qty, type: o.type, limitPrice: o.price };
        const p = await api.post('options/orders/preview', body);
        const flags: string[] = [];
        if (killNote) flags.push(killNote);
        if (!p.ok) flags.push(`REFUSED: ${p.error}`);
        if (p.after && !p.after.definedRisk) flags.push(`UNDEFINED RISK: ${p.after.note ?? 'max loss not bounded'}. Size it from the stress and scenario numbers, not a stop.`);
        if (p.after?.definedRisk && p.after.maxLossUsd !== null) flags.push(`Defined risk: max loss at expiry ${p.after.maxLossUsd.toFixed(0)} USD for the ${p.underlying} options after this trade (premium included); no stop needed.`);
        if (p.quote?.time && Date.now() / 1000 - p.quote.time > 120) flags.push(`Quote is ${Math.round(Date.now() / 1000 - p.quote.time)}s old.`);
        if (p.quote && p.quote.bid && p.quote.ask && (p.quote.ask - p.quote.bid) / ((p.quote.ask + p.quote.bid) / 2) > 0.1) flags.push(`Wide market: ${(((p.quote.ask - p.quote.bid) / ((p.quote.ask + p.quote.bid) / 2)) * 100).toFixed(0)}% bid/ask.`);
        if (p.fillsNow === false) flags.push('Limit is not marketable: it will rest.');
        if (p.ruleAfter) flags.push(p.ruleAfter);
        // the book before and after this leg, fully revalued (same engine as risk_book / risk_stress / risk_scenarios)
        let risk: any;
        if (p.ok) {
          const signedQty = (o.side === 'buy' ? 1 : -1) * p.qty;
          const addOptions = `${p.symbol}:${signedQty}`;
          try {
            const [before, after, sBefore, sAfter, scen] = await Promise.all([
              api.get('risk', { accountId }, 120_000),
              api.get('risk', { accountId, addOptions }, 120_000),
              api.get('stress', { accountId }, 180_000),
              api.get('stress', { accountId, addOptions }, 180_000),
              api.post('risk/scenarios', { accountId, addOptions: [{ symbol: p.symbol, qty: signedQty }] }, 120_000).catch(() => null),
            ]);
            const worst = (s: any) => (s?.results ?? []).filter((r: any) => r.complete !== false).reduce((w: any, r: any) => (!w || r.pnl < w.pnl ? r : w), null);
            const wb = worst(sBefore);
            const wa = worst(sAfter);
            const scenRows = (scen?.results ?? scen?.scenarios ?? []).filter((r: any) => r.complete !== false);
            const worstScen = scenRows.reduce((w: any, r: any) => (!w || (r.pnlUsd ?? r.pnl) < (w.pnlUsd ?? w.pnl) ? r : w), null);
            risk = {
              model: `${after.quoted?.model ?? 'HS'} (the backtest-recommended model, same as risk_book)`,
              var95: { before: before.quoted?.var95 ?? before.var95, after: after.quoted?.var95 ?? after.var95 },
              var99: { before: before.quoted?.var99 ?? before.var99, after: after.quoted?.var99 ?? after.var99 },
              var99Hs: { before: before.var99Hs ?? before.var99, after: after.var99Hs ?? after.var99 },
              es975: { before: before.es975, after: after.es975, model: after.es975Model },
              ...sameLevelHeadline(before, after),
              worstCrisis: { before: wb && { id: wb.crisis?.id, pnl: wb.pnl }, after: wa && { id: wa.crisis?.id, pnl: wa.pnl } },
              worstScenarioAfter: worstScen && { name: worstScen.name, pnl: worstScen.pnlUsd ?? worstScen.pnl },
              method: after.options?.method,
            };
          } catch (e) {
            risk = { error: `risk check unavailable: ${(e as Error).message}` };
          }
        }
        if (p.after?.maxLossUsd != null) flags.push('Max loss is at expiry on cost basis (your fill prices); deriv_payoff values legs at the current marks, so the two differ by the unrealised P&L.');
        const result: Record<string, unknown> = { preview: p, risk, flags };
        if (p.ok) {
          const summary = `${o.side} ${p.qty} ${p.symbol} ${p.type}${o.price ? ` @ ${o.price}` : ''} (fee ${p.feeUsd.toFixed(2)} USD)`;
          const pending = store.issue({ kind: 'option', body }, summary);
          result.confirm = { token: pending.token, expiresInSec: 120, summary, next: 'Ask the trader to confirm, then call exec_place with this token.' };
        }
        return text(envelope('POST /api/options/orders/preview', result));
      }
      const body: Record<string, unknown> = { ...o };
      if (body.qty === undefined) {
        if (!riskPct || o.stopLoss === undefined) throw new Error('Give qty, or riskPct together with stopLoss.');
        const inst = await api.get(`instrument/${encodeURIComponent(o.symbol)}`);
        const probeQty = Math.max(inst.minQty ?? inst.qtyStep ?? 1, inst.qtyStep ?? 1);
        const probe = await api.post('orders/preview', { accountId, ...o, qty: probeQty });
        if (probe.riskUsd === undefined && probe.error) throw new Error(`Cannot size: ${probe.error}`);
        const perUnit = (probe.riskUsd ?? 0) / probeQty;
        if (!(perUnit > 0)) {
          // say which of the three it is, not all three at once
          if (probe.marketOpen === false && (o.type ?? 'market') === 'market') throw new Error(`Cannot size: ${o.symbol} market is closed, so a market order has no live price to measure the stop against. Use a limit order (it rests until the open) or wait for the open.`);
          if (probe.refPrice == null) throw new Error(`Cannot size: no quote for ${o.symbol} right now.`);
          throw new Error(`Cannot size: the stop ${o.stopLoss} is at the entry price ${probe.refPrice}, so the risk per unit is zero.`);
        }
        const step = inst.qtyStep ?? 1;
        body.qty = Number((Math.floor((riskPct * probe.equity) / perUnit / step + 1e-9) * step).toFixed(Math.max(0, Math.ceil(-Math.log10(step) - 1e-9))));
        if (!((body.qty as number) > 0)) throw new Error(`At ${(riskPct * 100).toFixed(2)}% risk the size rounds to 0 (minimum ${probeQty}). Widen risk or tighten the stop.`);
      }
      const p = await api.post('orders/preview', { accountId, ...body });
      const flags: string[] = [];
      if (killNote) flags.push(killNote);
      if (!p.ok) flags.push(`REFUSED: ${p.error}`);
      if (!p.marketOpen) flags.push(`${p.symbol} market is closed: a market order waits for the open and may gap.`);
      if (p.syntheticSpread) flags.push('Spread is simulated (no real bid/ask on this feed).');
      if (p.quoteTime && Date.now() / 1000 - p.quoteTime > 120) flags.push(`Quote is ${Math.round(Date.now() / 1000 - p.quoteTime)}s old.`);
      if (o.stopLoss === undefined && !o.reduceOnly) flags.push('No stop loss: the risk is open-ended.');
      if (p.riskPct !== undefined && p.riskPct > 0.02) flags.push(`Risks ${(p.riskPct * 100).toFixed(2)}% of equity at the stop (above 2%).`);
      if (p.rr !== undefined && p.rr < 1) flags.push(`Reward:risk ${p.rr.toFixed(2)} is below 1.`);
      // the trade's own exposure, not the account's margin setting (30x on FX is the margin allowed, not what this order uses)
      const exposure = p.notionalUsd && p.equity > 0 ? p.notionalUsd / p.equity : null;
      if (exposure !== null && exposure > 2) flags.push(`This order alone is ${exposure.toFixed(2)}x equity in notional (margin at the account's ${p.leverage}x setting).`);
      let risk: any;
      if (p.ok && p.notionalUsd) {
        const signed = (o.side === 'buy' ? 1 : -1) * p.notionalUsd;
        try {
          const [before, after] = await Promise.all([api.get('risk', { accountId }, 120_000), api.get('risk', { accountId, add: `${p.symbol}:${signed}` }, 120_000)]);
          risk = {
            model: `${after.quoted?.model ?? 'HS'} (the backtest-recommended model, same as risk_book)`,
            ...sameLevelHeadline(before, after),
            var95Before: before.quoted?.var95 ?? before.var95,
            var95After: after.quoted?.var95 ?? after.var95,
            var99Before: before.quoted?.var99 ?? before.var99,
            var99After: after.quoted?.var99 ?? after.var99,
            es975After: after.es975,
            var95AfterPctEquity: after.equity > 0 ? (after.quoted?.var95 ?? after.var95) / after.equity : null,
            diversification: after.diversification,
            warnings: after.warnings,
          };
        } catch (e) {
          risk = { error: `risk check unavailable: ${(e as Error).message}` };
        }
      }
      const result: Record<string, unknown> = { preview: p, risk, flags, algo };
      if (p.ok) {
        const summary = `${o.side} ${body.qty} ${p.symbol} ${o.type}${o.price ? ` @ ${o.price}` : ''}${o.stopLoss ? ` SL ${o.stopLoss}` : ''}${o.takeProfit ? ` TP ${o.takeProfit}` : ''}${algo ? ` via ${algo.style.toUpperCase()} over ${algo.minutes}m` : ''}`;
        const pending = algo
          ? store.issue({ kind: 'algo', body: { accountId, symbol: o.symbol, side: o.side, qty: body.qty, style: algo.style, durationSec: Math.round(algo.minutes * 60), limitPrice: algo.limit, slices: algo.slices, reduceOnly: o.reduceOnly } }, summary)
          : store.issue({ kind: 'order', body: { accountId, ...body } }, summary);
        result.confirm = { token: pending.token, expiresInSec: 120, summary, next: 'Ask the trader to confirm, then call exec_place with this token.' };
      }
      return text(envelope('POST /api/orders/preview', result));
    },
  );

  tool(
    'exec_place',
    'Step 2 of 2: place the exact paper order a previous exec_preview checked, by its confirmation token. Single use, expires after 120 s.',
    { token: z.string() },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async ({ token }) => {
      const p = store.take(token);
      const path = p.payload.kind === 'algo' ? 'algos' : p.payload.kind === 'option' ? 'options/orders' : p.payload.kind === 'combo' ? 'options/combo' : 'orders';
      const r = await api.post(path, p.payload.body);
      const placed = r?.order ?? r?.algo;
      logOrder({ via: 'claude', kind: p.payload.kind, summary: p.summary, id: placed?.id, status: placed?.status, warning: r?.warning, request: p.payload.body });
      return text(envelope(`POST /api/${path}`, { placed: p.summary, ...r }));
    },
  );

  tool('exec_cancel', 'Cancel a working paper order (or a TWAP/VWAP algo with kind="algo").', { accountId: acctId, id: z.string(), kind: z.enum(['order', 'algo']).default('order') }, { readOnlyHint: false, openWorldHint: false }, async ({ accountId, id, kind }) =>
    text(envelope(`DELETE /api/${kind}s/:id`, await api.del(`${kind === 'algo' ? 'algos' : 'orders'}/${encodeURIComponent(id)}`, { accountId }))),
  );

  tool(
    'exec_modify',
    'Change a working paper order: price, trigger, quantity, or its attached stop/target.',
    { accountId: acctId, id: z.string(), price: z.number().optional(), stopPrice: z.number().optional(), qty: z.number().optional(), stopLoss: z.number().optional(), takeProfit: z.number().optional() },
    { readOnlyHint: false, openWorldHint: false },
    async ({ id, ...patch }) => text(envelope('PATCH /api/orders/:id', await api.patch(`orders/${encodeURIComponent(id)}`, patch))),
  );

  tool(
    'exec_close',
    'Close a paper position at market (all of it, or `qty`). symbol="*" flattens the whole account. Risk-reducing, so no token is needed, but say what you are closing first.',
    { accountId: acctId, symbol: z.string(), qty: z.number().optional() },
    { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async (b) => text(envelope('POST /api/positions/close', await api.post('positions/close', b))),
  );

  tool(
    'exec_set_stops',
    'Move, set or remove (null) the stop loss and take profit of an open paper position.',
    { accountId: acctId, symbol: z.string(), sl: z.number().nullable().optional(), tp: z.number().nullable().optional() },
    { readOnlyHint: false, openWorldHint: false },
    async (b) => {
      const v = await api.post('positions/stops', b);
      const pos = v?.positions?.find((p: any) => p.symbol?.toUpperCase() === b.symbol.toUpperCase());
      return text(envelope('POST /api/positions/stops', { position: pos ?? null }));
    },
  );

  tool('exec_algos', 'TWAP/VWAP algos on the account: progress, average price vs arrival (implementation shortfall), skipped slices.', { accountId: acctId }, RO, async (q) => text(envelope('GET /api/algos', await api.get('algos', q))));

  // ------------------------------------------------------------------ broker bridge (no order entry)
  tool('route_status', 'Broker bridge (Alpaca/OANDA): connections and env (paper/practice/live), kill-switch state, pre-route limits, order streams and alert channels.', {}, RO, async () =>
    text(envelope('GET /api/route/status', await api.get('route/status'))),
  );
  tool('route_reconcile', "Reconcile broker positions with our baseline plus streamed fills: breaks, fee dust, and orders we didn't send.", {}, RO, async () =>
    text(envelope('GET /api/route/reconcile', await api.get('route/reconcile', undefined, 60_000))),
  );
  tool('route_shadow', 'Shadow log: paper fills mirrored to the broker paper account, with the gap against each venue\'s own mid. A consistency check of the simulator, not proof of live execution quality.', { accountId: acctId }, RO, async (q) =>
    text(envelope('GET /api/route/shadow', await api.get('route/shadow', q), { notes: ['Paper venues do not model live queue position, latency or impact; treat gaps as a consistency check.'] })),
  );
  tool('route_calibrate', 'Slippage fitted per market from the shadow log, with a bootstrap 95% CI; only applied when n ≥ 20 and the CI excludes zero.', {}, RO, async () =>
    text(envelope('GET /api/route/calibrate', await api.get('route/calibrate'))),
  );
  tool('route_audit', 'The append-only audit log of every routed request and response.', { limit: z.number().int().max(500).default(50), action: z.string().optional() }, RO, async (q) =>
    text(envelope('GET /api/route/audit', await api.get('route/audit', q), { max: 500 })),
  );
  tool(
    'route_kill',
    'KILL SWITCH: cancel every routed open order at every broker and block new ones until a human re-arms. Always allowed; use it the moment something looks wrong.',
    { reason: z.string().default('kill from Claude') },
    { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async ({ reason }) => text(envelope('POST /api/route/kill', await api.post('route/kill', { reason }))),
  );

  // ------------------------------------------------------------------ desk
  tool('desk_snapshot', "The desk: the coach's market views and probabilistic calls (probability, target, invalidation, deadline), each scored against real candles, with the Brier calibration of the track record. This process resolves the desk as TRADER_ROOT, else CLAUDE_PLUGIN_DATA, else this repo's coach desk only when the working directory is this repo, else ~/.the-trader, and asks the shared server to score that folder. deskDir is the folder those calls were read from and deskSource is the env var that selected it (TRADER_ROOT when that and CLAUDE_PLUGIN_DATA are the same folder). Write calls and views there. Do not use this repo's coach desk from any other folder. Each call has a scoringVenue locked on the first score unless already set by the author. scoringFeed identifies the actual venue and any failover. boardVenue is the board reference, and feeds.mismatch flags a venue difference. contradictions lists simple level claims and event dates in the open views and calls that disagree with each other or with the live macro board (claim, file, view, board value, as-of).", { fresh: z.boolean().default(false) }, RO, async ({ fresh }) => {
    const { root, source } = resolveDataRoot();
    const deskDir = coachDeskDir(root);
    return text(envelope('GET /api/desk', await api.get('desk', { fresh: fresh ? 1 : undefined, deskDir, deskSource: source }, 120_000)));
  });
  tool('desk_app_state', 'What the trader is looking at in the app right now (symbol, timeframe, drawings, indicators, open panels), as the bridge state.', {}, RO, async () => text(envelope('GET /api/state', await api.get('state'))));

  return { api, store };
}
