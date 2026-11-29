/**
 * the-trader CLI — the coach's window into the app.
 *   npm run trader -- help
 */
import { MICRO_LIVE_LIMITS } from '@trader/shared';
import fs from 'node:fs';
import path from 'node:path';
import { MarketHub, type MoverKind, dukascopyNewYorkCloses, macroSnapshot, movers, ratingLabel } from '@trader/data';
import {
  type Candle,
  type IndicatorType,
  INDICATORS,
  atr,
  computeIndicator,
  computeReadiness,
  psxCapitalGainsTax,
  computeStats,
  ema,
  rsi,
  findPivots,
  fmtDuration,
  fmtPct,
  fmtUsd,
  formatTime,
  marketStructure,
  resolveInstrument,
  tfSeconds,
  DEFAULT_WATCHLIST,
} from '@trader/shared';
import { type RenderLevel, renderChart } from './render.ts';
import { liquidityPools, volumeProfile } from './analysis.ts';
import { openDb } from '@trader/server/db';
import * as repo from '@trader/server/repo';
import { queryJournalTrades, type JournalTrade } from '../../apps/server/src/options-journal.ts';
import { loadInfisicalSecrets, tradingViewCredentials } from '../../apps/server/src/secrets.ts';
import { CONTENT_DIR, INBOX_DIR, ROOT, SNAPSHOT_DIR, STATE_FILE } from '../../apps/server/src/paths.ts';
import { loadEdges } from '../../apps/server/src/content.ts';
import { edgeData, presentEdge } from '../../apps/server/src/edgedata.ts';
import { deskSnapshot, saveResolutions } from '../../apps/server/src/desk.ts';
import { BACKTEST_HELP, backtestCommand } from './backtest.ts';
import { PORTFOLIO_HELP, portfolioCommand } from './portfolio.ts';
import { ANALYTICS_HELP, analyticsCommand } from './analytics.ts';
import { RESEARCH_HELP, researchCommand } from './research.ts';
import { DERIV_HELP, derivCommand } from './derivatives.ts';
import { bookRisk, parseAdds, printRisk } from './risk.ts';

const PORT = Number(process.env.PORT ?? 4317);
const API = `http://127.0.0.1:${PORT}/api`;

const argv = process.argv.slice(2);
const cmd = argv[0] ?? 'help';
const pos: string[] = [];
const flags: Record<string, string | boolean> = {};
for (let i = 1; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) {
    const [k, v] = a.slice(2).split('=');
    if (v !== undefined) flags[k] = v;
    else if (argv[i + 1] && !argv[i + 1].startsWith('--')) flags[k] = argv[++i];
    else flags[k] = true;
  } else pos.push(a);
}
const json = !!flags.json;

function out(obj: unknown, human?: () => void) {
  if (json || !human) console.log(JSON.stringify(obj, null, 2));
  else human();
}

function table(rows: Record<string, unknown>[]) {
  if (!rows.length) return console.log('(none)');
  const cols = Object.keys(rows[0]);
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? '').length)));
  console.log(cols.map((c, i) => c.padEnd(w[i])).join('  '));
  console.log(w.map((x) => '-'.repeat(x)).join('  '));
  for (const r of rows) console.log(cols.map((c, i) => String(r[c] ?? '').padEnd(w[i])).join('  '));
}

function parseTime(s: string | boolean | undefined): number | undefined {
  if (!s || s === true) return undefined;
  if (/^\d+$/.test(s)) return Number(s);
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw new Error(`bad date: ${s}`);
  return Math.floor(t / 1000);
}

function resolveAccount(): repo.AccountRow {
  openDb();
  const accounts = repo.listAccounts(true);
  const want = flags.account as string | undefined;
  if (want) {
    const a = accounts.find((x) => x.id === want || x.name.toLowerCase() === want.toLowerCase() || (want === 'replay' && x.mode === 'replay'));
    if (!a) throw new Error(`no account "${want}". Accounts: ${accounts.map((x) => `${x.name} (${x.id})`).join(', ')}`);
    return a;
  }
  const active = repo.kvGet<string>('activeAccount', '');
  const a = accounts.find((x) => x.id === active) ?? accounts.find((x) => x.mode === 'live');
  if (!a) throw new Error('no accounts yet — start the app once (npm run dev)');
  return a;
}

const num = (v: unknown, d: number) => (v === undefined || v === true ? d : Number(v));

async function http<T>(method: string, p: string, body?: unknown, timeoutMs = 15000): Promise<T> {
  const r = await fetch(API + p, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs) });
  const j = (await r.json()) as any;
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  return j as T;
}

let _hub: MarketHub | undefined;
function hub() {
  if (_hub) return _hub;
  openDb();
  // same feeds as the app: .env first, then Infisical (loaded in main(), see apps/server/src/secrets.ts)
  _hub = new MarketHub({
    noStreams: true,
    cache: { get: repo.cacheGet, put: repo.cachePut },
    oandaToken: process.env.OANDA_TOKEN || undefined,
    oandaEnv: process.env.OANDA_ENV || 'practice',
    alpacaKey: process.env.ALPACA_KEY_ID || undefined,
    alpacaSecret: process.env.ALPACA_SECRET || undefined,
    tradingview: tradingViewCredentials(),
    noTradingView: !!process.env.TRADER_NO_TRADINGVIEW,
  });
  return _hub;
}

function tvProvider() {
  const tv = hub().tv;
  if (!tv) throw new Error('TradingView is disabled (TRADER_NO_TRADINGVIEW is set)');
  return tv;
}

async function getCandles(symbol: string, tf: string) {
  const limit = Number(flags.limit ?? 200);
  const from = parseTime(flags.from as string);
  const to = parseTime(flags.to as string);
  const r = await hub().getCandles(symbol, tf, { from, to, limit });
  return r;
}

function round(v: number | null | undefined, d = 6) {
  return v === null || v === undefined ? null : Number(v.toFixed(d));
}

const HELP = `the-trader CLI (coach tools)

  state                         Current app view (bridge/state.json): account, positions, charts, drawings
  accounts                      List accounts (id, mode, balance, run)
  trades [--last N] [--symbol S] [--open] [--mode live|replay] [--all-runs] [--account A]
  trade <id>                    Full trade: fills, flags, notes, coach feedback, snapshot paths
  stats [--days N] [--mode M] [--all-runs] [--account A]
  readiness [--mode M] [--all-runs] [--min-trades 100] [--account A]
                                Live-money readiness: sample size, edge CI > 0, expectancy, drawdown, stops,
                                sizing, tilt, stop-outs, consistency — with the next thing to fix
  risk [--add SYM:usd,SYM:-usd] [--hypothetical] [--equity N] [--days 500] [--stress] [--account A]
                                Book risk from history: 1-day VaR 95/99, expected shortfall, correlations,
                                each position's share of the tail, and the worst real days replayed on the
                                current book. --add tests a trade before you place it (negative = short).
  algo [SYMBOL buy|sell QTY] [--style twap|vwap] [--minutes 30] [--slices N] [--limit P]
                                Work an order over time on the paper account (no args: list algos with fill
                                vs arrival price and implementation shortfall). Needs the server running.
  route status | shadow | positions [alpaca|oanda] | order SYMBOL buy|sell QTY [--limit P] --confirm
                                Broker bridge: Alpaca (US stocks, crypto) and OANDA (FX, metals), paper /
                                practice unless TRADER_ROUTE_LIVE=1. shadow = sim vs real fill audit.
  route limits [--max-order-usd N ...] | kill [reason] | rearm | audit [--last N] | reconcile [--adopt]
                                Order management: pre-route limits, kill switch (cancels every broker order),
                                append-only audit log, position reconciliation against the broker.
  calibrate [--apply]           Fit extra slippage per market from real broker fills (bootstrap CI); --apply
                                sets it on paper accounts and on backtests run with --calibrated.
  run start <strategy> <SYMBOL> <tf> [--set k=v] [--balance N] [--shadow] | list | drift <id> | stop <id>
                                Forward test: a Lab strategy runs unchanged on live data on its own paper
                                account; drift = live result vs the backtest of the same bars.
  alerts [test]                 Alert channels (webhook / ntfy / Telegram) and the recent alert log.
  resets [--account A]          Reset log (blow-ups are never hidden)
  quote <SYMBOL>                Latest bid/ask (needs the app server running)
  events [--from DATE] [--to DATE] [--symbols AAPL,SPY,BTCUSDT] [--account ID]
                                Scheduled event risk (default: active holdings, next 14 days).
  candles <SYMBOL> <tf> [--from DATE] [--to DATE] [--limit N] [--csv]
  indicators <SYMBOL> <tf> <list> [--limit N]   e.g. rsi,ema:50,sma:200,macd,atr,bb
  structure <SYMBOL> <tf> [--limit N]           Swing highs/lows, trend, ATR, key levels
  snapshot [SYMBOL]             Ask the open app to save a chart PNG (prints the path)
  render <SYMBOL> <tf> [--from DATE] [--to DATE] [--limit N] [--overlays bb,ema:50] [--levels auto|none|P1,P2:label]
         [--highlight FROM..TO] [--profile FROM[..TO]] [--zones "LO-HI:label:#hex;..."] [--out file.png]
                                Level syntax P:label or P:label@kind (kind: entry|sl|tp|poc|va|support|resistance).
  profile <SYMBOL> <tf> --from DATE [--to DATE] [--bins 60]
                                Fixed-range volume profile: POC, VAH/VAL (70%), HVN/LVN.
  liquidity <SYMBOL> <tf> [--from DATE] [--swing 5]
                                Liquidity pools (equal highs/lows, swings): side, touches, swept/rejected/accepted, distance in ATR.
                                Headless chart PNG of any range (no app needed). Prints path + levels + overlay values.
  ta <SYMBOL>                   TradingView technical ratings (MA / oscillators / summary) for 1m … 1M
  macro                         Cross-asset board: DXY, US10Y/2Y (+2s10s), VIX, S&P/Nasdaq CFDs, gold, oil, USDJPY, BTC, BTC.D
  movers [stocks|crypto|forex] [--kind gainers|losers|active|volume] [--limit N]
                                Liquid top movers you can open in the app
  tv-indicator <SYMBOL> <tf> <ID> [--inputs '{"Length":21}'] [--limit N]
                                Any TradingView indicator. Built-in studies (e.g. Volume@tv-basicstudies-241) work
                                anonymously; Pine scripts (STD;RSI, PUB;…, USER;…) need TV_SESSION/TV_SIGNATURE.
  search <TEXT>                 Find a symbol (catalog, Binance, TradingView, Yahoo)
  feeds                         Which feed serves each market right now (needs the app server running)
  scan [--symbols A,B,C] [--tf 1d]             Market dashboard: trend, momentum, distance from MAs, ATR%, 1w/1m/3m moves
  calls [--save]                Coach's calls scored against real candles (+ calibration). --save writes results to calls.json
  edge [query] [--category C] [--tier N] [--full]
                                The unfair-advantage library. No query lists everything (id, tier, category,
                                title). A query that matches one entry prints it in full. Categories: data,
                                structure, access, flows, playbooks, china, russia, illegal.
  edge-live [--refresh]         CFTC COT and TFF with freshness (current, delayed-by-holiday, or
                                stale), spot crypto ETF flows, Reg SHO, fails-to-deliver, PSX.
                                Ranked to the watchlist. Cached 6h.
  lessons                       Lesson & mission progress
  inbox                         Validate coach-inbox files and show errors
  paths                         Where everything lives

${BACKTEST_HELP}
${PORTFOLIO_HELP}
${ANALYTICS_HELP}
${RESEARCH_HELP}
${DERIV_HELP}

Add --json to any command for raw JSON. Accounts: --account <id|name|replay>.`;

async function main() {
  // same feeds as the app: .env first, then Infisical via the SDK (skipped instantly when no machine identity is set)
  try { (process as any).loadEnvFile?.(path.join(ROOT, '.env')); } catch { /* no .env */ }
  if (cmd !== 'help' && cmd !== '--help' && cmd !== 'paths') await loadInfisicalSecrets((m) => process.stderr.write(m + '\n'));
  switch (cmd) {
    case 'events': {
      const query = new URLSearchParams();
      for (const [flag, key] of [['from', 'from'], ['to', 'to'], ['symbols', 'symbols'], ['account', 'accountId']]) if (typeof flags[flag] === 'string') query.set(key, flags[flag] as string);
      const result = await http<any>('GET', `/events?${query}`, undefined, 60000);
      out(result, () => {
        table(result.events.map((e: any) => ({ time: new Date(e.time * 1000).toISOString(), kind: e.kind, symbol: e.symbol ?? '', title: e.title, source: e.source, estimated: e.estimated })));
        for (const warning of result.warnings) console.log(`Warning: ${warning}`);
        console.log(`Coverage: ${result.coverage.map((c: any) => `${c.source}: ${c.status}${c.detail ? ` (${c.detail})` : ''}`).join('; ')}`);
      });
      break;
    }
    case 'help':
    case '--help':
      console.log(HELP);
      return;

    case 'paths':
      return out({ root: ROOT, state: STATE_FILE, inbox: INBOX_DIR, snapshots: path.join(ROOT, 'bridge', 'snapshots'), content: CONTENT_DIR, db: path.join(ROOT, 'data', 'trader.db') });

    case 'state': {
      let state: any = null;
      try {
        state = await http('GET', '/state');
      } catch {
        if (fs.existsSync(STATE_FILE)) state = { ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')), note: 'server not reachable — this is the last written state.json' };
      }
      if (!state) throw new Error('no state yet — start the app (npm run dev) and open it in the browser');
      return out(state);
    }

    case 'accounts': {
      openDb();
      const rows = repo.listAccounts(true);
      return out(rows, () =>
        table(rows.map((a) => ({ id: a.id, name: a.name, mode: a.mode, balance: fmtUsd(a.balance), start: fmtUsd(a.startingBalance), run: a.run, archived: a.archived ? 'yes' : '' }))),
      );
    }

    case 'trades': {
      const a = resolveAccount();
      const symbol = flags.symbol ? String(flags.symbol).trim().toUpperCase() : undefined;
      const query = {
        accountId: a.id,
        symbol,
        linearSymbol: symbol ? resolveInstrument(symbol).symbol : undefined,
        status: flags.open ? 'open' as const : undefined,
        mode: flags.mode as any,
        run: flags['all-runs'] ? undefined : a.run,
        limit: Number(flags.last ?? 20),
      };
      let trades = queryJournalTrades(query);
      if (trades.some(t => 'kind' in t && t.status === 'open')) {
        const params = new URLSearchParams({ accountId: a.id, run: String(query.run ?? 'all'), limit: String(query.limit) });
        for (const [key, value] of Object.entries({ symbol: query.symbol, status: query.status, mode: query.mode })) if (value) params.set(key, value);
        // The offline DB can reconstruct realised P&L. The server owns current option marks.
        const marked = await http<JournalTrade[]>('GET', `/trades?${params}`, undefined, 3000).catch(() => []);
        const byId = new Map(marked.filter(t => 'kind' in t).map(t => [t.id, t]));
        trades = trades.map(t => 'kind' in t ? byId.get(t.id) ?? t : t);
      }
      const notes = repo.allNotes();
      const enriched = trades.map((t) => ({ ...t, note: notes.get(t.id) ?? null, snapshots: repo.snapshotsFor(t.id).map((s) => path.join(ROOT, 'bridge', s.path)) }));
      return out(enriched, () => {
        console.log(`Account: ${a.name} (${a.mode}, run ${a.run})\n`);
        table(
          enriched.map((t) => ({
            id: t.id,
            run: t.run,
            kind: 'kind' in t ? t.kind : 'linear',
            opened: formatTime(t.openedAt),
            symbol: t.symbol,
            side: t.side,
            closed: t.closedAt ? formatTime(t.closedAt) : '',
            qty: 'kind' in t ? '' : t.qty,
            entry: 'kind' in t ? fmtUsd(t.entryNetPremium, true) : round(t.entryPrice, 5),
            exit: 'kind' in t ? '' : round(t.exitPrice, 5) ?? '',
            stop: 'kind' in t ? '-' : t.initialStop ?? '-',
            pnl: t.pnl == null ? 'unknown' : 'kind' in t || t.status !== 'open' ? fmtUsd(t.pnl, true) : 'open',
            realized: 'kind' in t ? fmtUsd(t.realized, true) : '',
            marked: 'kind' in t ? (t.unrealized == null ? 'unknown' : fmtUsd(t.unrealized, true)) : '',
            risk: 'kind' in t ? (t.maxLossAtEntry == null ? 'unknown' : fmtUsd(t.maxLossAtEntry)) : '',
            fees: fmtUsd(t.fees),
            R: t.rMultiple != null ? t.rMultiple.toFixed(2) : '',
            held: t.closedAt ? fmtDuration(t.closedAt - t.openedAt) : '',
            exit_by: t.exitReason ?? '',
            flags: t.flags.join(','),
            setup: t.note?.setup ?? '',
          })),
        );
      });
    }

    case 'trade': {
      openDb();
      const id = pos[0];
      if (!id) throw new Error('usage: trade <id>');
      const t = repo.getTrade(id);
      if (!t) throw new Error(`trade ${id} not found`);
      const inst = resolveInstrument(t.symbol);
      return out({
        ...t,
        instrument: { display: inst.display, market: inst.market, pipSize: inst.pipSize, lotSize: inst.lotSize },
        openedPKT: formatTime(t.openedAt),
        closedPKT: t.closedAt ? formatTime(t.closedAt) : null,
        riskPctOfEquity: t.initialRisk ? t.initialRisk / t.equityAtOpen : null,
        fills: repo.fillsForTrade(id),
        note: repo.getNote(id) ?? null,
        feedback: repo.feedbackFor(id),
        snapshots: repo.snapshotsFor(id).map((s) => ({ ...s, file: path.join(ROOT, 'bridge', s.path) })),
      });
    }

    case 'stats': {
      const a = resolveAccount();
      const since = flags.days ? Date.now() / 1000 - Number(flags.days) * 86400 : undefined;
      const trades = repo.queryTrades({ accountId: a.id, run: flags['all-runs'] ? undefined : a.run, since, mode: flags.mode as any, limit: 100000 });
      const notes = repo.allNotes();
      const s = computeStats(trades, a.startingBalance, (id) => notes.get(id)?.setup);
      const { equityCurve, ...rest } = s;
      const psxTax = psxCapitalGainsTax(trades, (sym) => resolveInstrument(sym).session === 'psx', !flags['non-filer']);
      return out({ account: a.name, run: a.run, balance: a.balance, ...rest, psxTax, equityCurvePoints: equityCurve.length }, () => {
        console.log(`Account ${a.name} (${a.mode}) run ${a.run} — balance ${fmtUsd(a.balance)} (start ${fmtUsd(a.startingBalance)})`);
        console.log(`Trades ${s.trades}  W/L ${s.wins}/${s.losses}  win rate ${fmtPct(s.winRate, 1)}  net ${fmtUsd(s.netPnl, true)}  fees ${fmtUsd(s.fees)}  swap ${fmtUsd(s.swap)}`);
        console.log(`Avg win ${fmtUsd(s.avgWin)}  avg loss ${fmtUsd(s.avgLoss)}  PF ${s.profitFactor?.toFixed(2) ?? '—'}  expectancy ${fmtUsd(s.expectancy, true)}/trade  avg R ${s.avgR?.toFixed(2) ?? '—'} (${s.tradesWithR} with stops)`);
        console.log(`Max drawdown ${fmtUsd(s.maxDrawdown)} (${fmtPct(s.maxDrawdownPct, 1)})  stop usage ${fmtPct(s.stopUsageRate, 0)}  avg hold ${fmtDuration(s.avgHoldSec)}  streaks W${s.longestWinStreak}/L${s.longestLossStreak}`);
        console.log(`Flags: ${Object.entries(s.flagCounts).map(([k, v]) => `${k}×${v}`).join(', ') || 'none'}`);
        console.log('\nBy symbol:');
        table(s.bySymbol.map((g) => ({ symbol: g.key, trades: g.trades, win: fmtPct(g.winRate, 0), net: fmtUsd(g.netPnl, true), avgR: g.avgR?.toFixed(2) ?? '' })));
        console.log('\nBy setup:');
        table(s.bySetup.map((g) => ({ setup: g.key, trades: g.trades, win: fmtPct(g.winRate, 0), net: fmtUsd(g.netPnl, true), avgR: g.avgR?.toFixed(2) ?? '' })));
        if (psxTax) {
          console.log(`
PSX after capital gains tax: P&L ${fmtUsd(psxTax.pnl, true)} − CGT ${fmtUsd(psxTax.tax)} = ${fmtUsd(psxTax.afterTax, true)}`);
          table(psxTax.years.map((y) => ({ 'tax year': y.year, gains: fmtUsd(y.gains), losses: fmtUsd(y.losses), 'b/f loss used': fmtUsd(y.lossUsed), taxable: fmtUsd(y.taxable), tax: fmtUsd(y.tax), 'c/f loss': fmtUsd(y.carryForward) })));
          console.log(psxTax.note);
        }
      });
    }

    case 'readiness': {
      const a = resolveAccount();
      const trades = repo.queryTrades({ accountId: a.id, run: flags['all-runs'] ? undefined : a.run, mode: flags.mode as any, limit: 100000 });
      const r = computeReadiness(trades, a.startingBalance, { minTrades: flags['min-trades'] ? Number(flags['min-trades']) : undefined });
      return out(r, () => {
        console.log(`Live-money readiness — ${a.name} run ${a.run}: ${r.passed}/${r.total} checks pass${r.ready ? ' — every check passed. This is evidence from past trades, not a forecast; start live at a fraction of paper size.' : ''}
`);
        for (const c of r.checks) console.log(`  ${c.pass ? 'PASS' : 'fail'}  ${c.label.padEnd(36)} ${c.value}  (target ${c.target})`);
        console.log(`
${r.next}`);
      });
    }

    case 'algo': {
      // trader algo BTCUSDT buy 0.5 --style twap --minutes 30 [--limit 64000] [--slices 20]
      const [sym, side, q] = pos;
      if (!sym || !side || !q) {
        const a = resolveAccount();
        const r = await http<{ algos: any[] }>('GET', `/algos?accountId=${a.id}`);
        return out(r, () => {
          if (!r.algos.length) return console.log('No execution algos. Start one: trader algo <SYMBOL> <buy|sell> <qty> --style twap|vwap --minutes 30');
          for (const x of r.algos.slice(0, 20))
            console.log(`${x.id}  ${x.style.toUpperCase().padEnd(4)} ${x.status.padEnd(9)} ${x.side.padEnd(4)} ${x.symbol.padEnd(9)} ${x.filledQty}/${x.qty} in ${x.childCount}/${x.slices}  avg ${x.avgPrice ?? '—'}  arrival ${x.arrivalPrice ?? '—'}  shortfall ${x.shortfallBps !== undefined ? x.shortfallBps.toFixed(1) + ' bp' : '—'}${x.note ? '  ' + x.note : ''}`);
        });
      }
      if (side !== 'buy' && side !== 'sell') throw new Error('side must be buy or sell');
      const a = resolveAccount();
      const style = (flags.style as string) ?? 'twap';
      if (style !== 'twap' && style !== 'vwap') throw new Error('--style must be twap or vwap');
      const r = await http<{ algo: any }>('POST', '/algos', {
        accountId: a.id,
        symbol: sym.toUpperCase(),
        side,
        qty: Number(q),
        style,
        durationSec: Math.round(Number(flags.minutes ?? 30) * 60),
        slices: flags.slices ? Number(flags.slices) : undefined,
        limitPrice: flags.limit ? Number(flags.limit) : undefined,
      });
      return out(r, () => console.log(`started ${r.algo.id}: ${style.toUpperCase()} ${side} ${r.algo.qty} ${r.algo.symbol} over ${Math.round((r.algo.end - r.algo.start) / 60)} min in ${r.algo.slices} slices (arrival ${r.algo.arrivalPrice ?? 'at the next open'})`));
    }

    case 'route': {
      // trader route status | shadow | positions [alpaca|oanda] | order SYMBOL buy|sell QTY [--limit P] --confirm
      const sub = pos[0] ?? 'status';
      if (sub === 'micro-live') {
        const limits = MICRO_LIVE_LIMITS;
        const r = flags.apply ? await http<any>('PUT', '/route/limits', limits) : limits;
        return out(r, () => {
          console.log(`${flags.apply ? 'Applied' : 'Proposed'} OMS limits: ${JSON.stringify(r)}`);
          console.log('1. Configure a live broker account and market data. 2. Set TRADER_ROUTE_LIVE=1 and the venue live environment yourself. 3. Apply these limits with trader route micro-live --apply. 4. Route small orders and record live execution measurements. Real money is at risk; fees and spread typically cost a few dollars.');
        });
      }
      if (sub === 'status') {
        const r = await http<any>('GET', '/route/status');
        return out(r, () => {
          for (const v of r.venues)
            console.log(`${v.venue.padEnd(7)} ${v.env.padEnd(6)} ${v.ok ? 'OK' : 'not ready'}${v.account ? `  account ${v.account.id} ${v.account.currency} equity ${v.account.equity.toFixed(2)}` : ''}${v.error ? `  (${v.error})` : ''}`);
          console.log(r.liveAllowed ? '\nLIVE routing is allowed (TRADER_ROUTE_LIVE=1).' : '\nPaper / practice endpoints only (set TRADER_ROUTE_LIVE=1 plus ALPACA_ENV=live / OANDA_ENV=live to route real money).');
        });
      }
      if (sub === 'shadow') {
        const a = resolveAccount();
        const r = await http<any>('GET', `/route/shadow?accountId=${a.id}`);
        return out(r, () => {
          console.log(`${r.fills} mirrored fills, ${r.errors} errors. ${r.verdict}`);
          for (const b of r.bySymbol) console.log(`  ${b.symbol.padEnd(10)} ${String(b.n).padStart(4)} fills  sim vs broker ${b.meanDiffBps >= 0 ? '+' : ''}${b.meanDiffBps.toFixed(1)} bp`);
          for (const x of r.rows.slice(0, num(flags.last, 10)))
            console.log(`  ${new Date(x.time * 1000).toISOString().slice(0, 19)} ${x.side.padEnd(4)} ${x.qty} ${x.symbol}  sim ${x.simPrice}  ${x.venue} ${x.venuePrice ?? '—'}  ${x.diffBps !== undefined ? x.diffBps.toFixed(1) + ' bp' : x.error ?? ''}`);
        });
      }
      if (sub === 'positions') {
        const r = await http<any>('GET', `/route/positions?venue=${pos[1] ?? 'alpaca'}`);
        return out(r, () => {
          console.log(`${r.venue} (${r.env})`);
          for (const p of r.positions) console.log(`  ${p.symbol.padEnd(10)} ${String(p.qty).padStart(12)} @ ${p.avgPrice}  uPnL ${p.unrealized.toFixed(2)}`);
          if (!r.positions.length) console.log('  no open positions');
        });
      }
      if (sub === 'order') {
        const [, sym, side, q] = pos;
        if (!sym || (side !== 'buy' && side !== 'sell') || !q) throw new Error('usage: route order <SYMBOL> <buy|sell> <qty> [--limit P] [--venue alpaca|oanda] --confirm');
        if (!flags.confirm) throw new Error('this sends a real order to the broker (paper/practice unless TRADER_ROUTE_LIVE=1). Re-run with --confirm.');
        const r = await http<any>('POST', '/route/orders', { venue: flags.venue, symbol: sym.toUpperCase(), side, qty: Number(q), type: flags.limit ? 'limit' : 'market', limitPrice: flags.limit ? Number(flags.limit) : undefined });
        return out(r, () => console.log(`${r.fill.venue} (${r.fill.env}) order ${r.fill.id}: ${r.fill.status}, filled ${r.fill.filledQty}/${r.fill.qty}${r.fill.avgPrice ? ` at ${r.fill.avgPrice}` : ''}`));
      }
      if (sub === 'kill') {
        const r = await http<any>('POST', '/route/kill', { reason: pos.slice(1).join(' ') || 'manual (CLI)' });
        return out(r, () => console.log(`KILL SWITCH ENGAGED. Cancelled at the brokers: ${JSON.stringify(r.cancelled)}. Positions were not touched. Re-arm: trader route rearm`));
      }
      if (sub === 'rearm') {
        const r = await http<any>('POST', '/route/rearm', {});
        return out(r, () => console.log('Routing re-armed.'));
      }
      if (sub === 'limits') {
        const patch: Record<string, unknown> = {};
        for (const k of ['maxOrderUsd', 'maxPositionUsd', 'maxDailyUsd', 'collarBps', 'maxQuoteAgeSec']) {
          const flag = k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
          if (flags[flag] !== undefined) patch[k] = Number(flags[flag]);
        }
        if (flags.allow !== undefined) patch.allow = flags.allow === true || flags.allow === '' ? [] : String(flags.allow).split(',');
        const r = Object.keys(patch).length ? await http<any>('PUT', '/route/limits', patch) : await http<any>('GET', '/route/limits');
        return out(r, () => {
          console.log(`max order     $${r.maxOrderUsd}\nmax position  $${r.maxPositionUsd}\nmax per day   $${r.maxDailyUsd}\nprice collar  ${r.collarBps} bp\nquote max age ${r.maxQuoteAgeSec} s\nallow-list    ${r.allow.length ? r.allow.join(', ') : '(every symbol the venue trades)'}`);
          console.log('\nChange with --max-order-usd N --max-position-usd N --max-daily-usd N --collar-bps N --max-quote-age-sec N --allow A,B');
        });
      }
      if (sub === 'audit') {
        const r = await http<{ rows: any[] }>('GET', `/route/audit?limit=${num(flags.last, 30)}${flags.action ? `&action=${flags.action}` : ''}`);
        return out(r, () => {
          for (const x of r.rows)
            console.log(`#${String(x.id).padStart(5)} ${new Date(x.time * 1000).toISOString().slice(0, 19)} ${(x.venue ?? '—').padEnd(7)} ${x.action.padEnd(18)} ${x.ok ? 'ok ' : 'ERR'} ${(x.symbol ?? '').padEnd(9)} ${x.error ?? (x.venue_order_id ? 'order ' + x.venue_order_id : '')}`);
          if (!r.rows.length) console.log('Audit log is empty.');
        });
      }
      if (sub === 'reconcile') {
        if (flags.adopt) {
          const b = await http<any>('POST', '/route/baseline', {});
          if (!flags.json) console.log(`Baseline adopted: ${JSON.stringify(b.baseline)}`);
        }
        const r = await http<any>('GET', '/route/reconcile');
        return out(r, () => {
          for (const v of r.venues) console.log(`${v.venue.padEnd(7)} ${v.env.padEnd(6)} ${v.ok ? `${v.positions} positions, ${v.openOrders} open orders` : 'ERROR ' + v.error}`);
          if (r.breaks.length) {
            console.log('\nBREAKS (broker ≠ baseline + our fills):');
            for (const b of r.breaks) console.log(`  ${b.venue} ${b.symbol}: broker ${b.broker}, expected ${b.expected} (diff ${b.diff})`);
          } else console.log('\nNo breaks: broker positions match the baseline plus our fills.');
          if (r.dust?.length) console.log(`Fee dust (fees taken in the coin, not breaks): ${r.dust.map((b: any) => `${b.venue} ${b.symbol} ${b.diff}`).join(', ')}`);
          if (r.foreignOrders.length) console.log(`${r.foreignOrders.length} open order(s) at the broker were not sent by us: ${r.foreignOrders.map((o: any) => `${o.venue}:${o.symbol}`).join(', ')}`);
        });
      }
      if (sub === 'open-orders') {
        const r = await http<any>('GET', `/route/open-orders?venue=${pos[1] ?? 'alpaca'}`);
        return out(r, () => {
          console.log(`${r.venue} (${r.env})`);
          for (const o of r.orders) console.log(`  ${o.id}  ${o.side.padEnd(4)} ${o.qty} ${o.symbol} ${o.type}${o.price ? ' @ ' + o.price : ''}${o.clientId?.startsWith('trader-') ? '' : '  (not ours)'}`);
          if (!r.orders.length) console.log('  no open orders');
        });
      }
      throw new Error('route status | shadow | positions | open-orders | order | kill | rearm | limits | audit | reconcile [--adopt]');
    }

    case 'calibrate': {
      const r = flags.apply ? await http<any>('POST', '/route/calibrate/apply', {}) : await http<any>('GET', '/route/calibrate');
      const rep = flags.apply ? r.report : r;
      return out(r, () => {
        if (!rep.markets.length) return console.log('No matched real fills yet. Turn on shadow mode (Account → Broker bridge) or run a forward test, then come back.');
        for (const m of rep.markets) console.log(`${m.market.padEnd(10)} ${m.env} ${m.evidence} n=${String(m.n).padStart(4)}  mean ${m.meanBps.toFixed(1).padStart(6)} bp  95% CI ${m.lo95.toFixed(1)}…${m.hi95.toFixed(1)}  → ${m.verdict}`);
        console.log(flags.apply ? `\nApplied to every paper account and to backtests run with --calibrated: ${JSON.stringify(r.applied)}` : `\nCurrently applied: ${JSON.stringify(r.applied)}. Apply the fit with --apply.`);
      });
    }

    case 'run': {
      // trader run start <strategy> <SYMBOL> <tf> [--set k=v,...] [--balance N] [--risk 0.01] [--shadow] | list | drift <id> | stop <id> [--keep]
      const sub = pos[0] ?? 'list';
      if (sub === 'start') {
        const [, strategy, sym, tf] = pos;
        if (!strategy || !sym || !tf) throw new Error('usage: run start <strategy> <SYMBOL> <tf> [--set k=v] [--balance N] [--risk 0.01] [--shadow]');
        const params: Record<string, number> = {};
        if (typeof flags.set === 'string') for (const kv of flags.set.split(',')) params[kv.split('=')[0]] = Number(kv.split('=')[1]);
        const r = await http<any>('POST', '/runs', { strategy, symbol: sym.toUpperCase(), tf, params, balance: flags.balance ? Number(flags.balance) : undefined, risk: flags.risk ? Number(flags.risk) : undefined, shadow: !!flags.shadow });
        return out(r, () => console.log(`started ${r.run.id}: ${r.run.strategy} on ${r.run.symbol} ${r.run.tf}, paper account ${r.run.accountId}; first tradable bar opens ${new Date(r.run.startedAt * 1000).toISOString().slice(0, 16)}Z${r.run.shadow ? ', fills mirrored to the broker paper account' : ''}.`));
      }
      if (sub === 'list') {
        const r = await http<{ runs: any[] }>('GET', '/runs');
        return out(r, () => {
          if (!r.runs.length) return console.log('No forward tests. Start one: trader run start donchian-breakout BTCUSDT 1h');
          for (const x of r.runs) console.log(`${x.id}  ${x.status.padEnd(8)} ${x.strategy.padEnd(20)} ${x.symbol.padEnd(9)} ${x.tf.padEnd(4)} since ${new Date(x.startedAt * 1000).toISOString().slice(0, 16)}${x.lastBar ? '  last bar ' + new Date(x.lastBar * 1000).toISOString().slice(0, 16) : ''}${x.error ? '  ERROR ' + x.error : ''}`);
        });
      }
      if (sub === 'drift') {
        if (!pos[1]) throw new Error('usage: run drift <id>');
        const r = await http<any>('GET', `/runs/${pos[1]}/drift`);
        return out(r, () => {
          console.log(`${r.run.strategy} on ${r.run.symbol} ${r.run.tf}: ${r.bars} bars forward`);
          console.log(`  live ${(r.liveReturn * 100).toFixed(2)}%  vs backtest of the same bars ${(r.btReturn * 100).toFixed(2)}%  gap ${r.gap >= 0 ? '+' : ''}${r.gap.toFixed(2)} pp`);
          console.log(`  trades live ${r.liveTrades} / backtest ${r.btTrades}, matched ${r.matched}${r.entrySlipBps !== null ? `, entries ${r.entrySlipBps.toFixed(1)} bp worse live` : ''}${r.trackingError !== null ? `, tracking error ${(r.trackingError * 100).toFixed(2)}%/yr` : ''}`);
          console.log(`\n${r.verdict}`);
        });
      }
      if (sub === 'stop') {
        if (!pos[1]) throw new Error('usage: run stop <id> [--keep]');
        const r = await http<any>('POST', `/runs/${pos[1]}/stop`, { flatten: !flags.keep });
        return out(r, () => console.log(`stopped ${r.run.id}${flags.keep ? ' (position kept)' : ' and flattened'}`));
      }
      throw new Error('run start | list | drift <id> | stop <id>');
    }

    case 'alerts': {
      if (pos[0] === 'test') {
        const r = await http<any>('POST', '/alerts/test', {});
        return out(r, () => console.log(r.sent ? `sent to ${r.sent.channels.join(', ') || 'no channel'}${r.sent.errors ? ' — errors: ' + r.sent.errors.join('; ') : ''}` : 'suppressed (same alert within 60 s)'));
      }
      const r = await http<any>('GET', '/alerts');
      return out(r, () => {
        console.log(`channels: ${r.channels.length ? r.channels.join(', ') : 'none (set TRADER_ALERT_WEBHOOK, TRADER_NTFY_TOPIC or TRADER_TELEGRAM_TOKEN + TRADER_TELEGRAM_CHAT)'}`);
        for (const a of r.log.slice(0, 20)) console.log(`  ${new Date(a.time * 1000).toISOString().slice(0, 19)} ${a.level.padEnd(8)} ${a.title}: ${a.message.split('\n')[0].slice(0, 120)}`);
      });
    }

    case 'risk': {
      const a = resolveAccount();
      const positions = flags['hypothetical'] ? [] : repo.loadPositions(a.id).map((p) => ({ symbol: p.symbol, qty: p.qty }));
      if (flags.stress) return void (await analyticsCommand('stress', pos, flags, { resolveAccount, fetch: () => (sym, tf, range) => hub().getCandles(sym, tf, { ...range, limit: range.limit ?? 1000 }), out }));
      const equity = flags.equity ? Number(flags.equity) : a.balance;
      const r = await bookRisk(positions, parseAdds(flags.add), equity, (sym, tf, range) => hub().getCandles(sym, tf, range), flags.days ? Number(flags.days) : 500, [], {}, dukascopyNewYorkCloses);
      return out(r, () => printRisk(r));
    }

    case 'resets': {
      const a = flags.account ? resolveAccount() : undefined;
      openDb();
      return out(repo.listResets(a?.id));
    }

    case 'quote': {
      const sym = resolveInstrument(pos[0] ?? '').symbol;
      const qs = await http<any[]>('GET', '/quotes');
      const q = qs.find((x) => x.symbol === sym);
      if (!q) throw new Error(`no live quote for ${sym} (add it to the watchlist or open its chart)`);
      return out(q);
    }

    case 'candles': {
      const [symbol, tf = '1h'] = pos;
      if (!symbol) throw new Error('usage: candles <SYMBOL> <tf>');
      const r = await getCandles(symbol, tf);
      if (flags.csv) {
        console.log('time,iso,open,high,low,close,volume');
        for (const c of r.candles) console.log([c.time, new Date(c.time * 1000).toISOString(), c.open, c.high, c.low, c.close, c.volume].join(','));
        return;
      }
      return out({ symbol, tf, ...r, count: r.candles.length });
    }

    case 'indicators': {
      const [symbol, tf = '1h', list = 'rsi,ema:50'] = pos;
      if (!symbol) throw new Error('usage: indicators <SYMBOL> <tf> <list>');
      const limit = Number(flags.limit ?? 50);
      flags.limit = String(limit + 300);
      const { candles } = await getCandles(symbol, tf);
      const result: Record<string, unknown> = {};
      for (const spec of list.split(',')) {
        const [type, ...ps] = spec.split(':');
        const meta = INDICATORS.find((m) => m.type === type);
        if (!meta) throw new Error(`unknown indicator ${type}. Known: ${INDICATORS.map((m) => m.type).join(', ')}`);
        const keys = Object.keys(meta.defaults);
        const params = { ...meta.defaults };
        ps.forEach((v, i) => keys[i] && (params[keys[i]] = Number(v)));
        const r = computeIndicator(type as IndicatorType, candles, params);
        result[spec] = Object.fromEntries(Object.entries(r).map(([k, s]) => [k, s.slice(-limit).map((v) => round(v as number))]));
      }
      return out({ symbol, tf, times: candles.slice(-limit).map((c) => c.time), close: candles.slice(-limit).map((c) => c.close), indicators: result });
    }

    case 'structure': {
      const [symbol, tf = '4h'] = pos;
      if (!symbol) throw new Error('usage: structure <SYMBOL> <tf>');
      flags.limit = flags.limit ?? '300';
      const { candles } = await getCandles(symbol, tf);
      const inst = resolveInstrument(symbol);
      const piv = findPivots(candles, 3, 3);
      const highs = piv.filter((p) => p.kind === 'high').slice(-6);
      const lows = piv.filter((p) => p.kind === 'low').slice(-6);
      const a = atr(candles, 14);
      const last = candles[candles.length - 1] as Candle;
      const cluster = (xs: number[]) => {
        const tol = (a[a.length - 1] ?? 0) * 0.5;
        const levels: { price: number; touches: number }[] = [];
        for (const x of xs.sort((p, q) => p - q)) {
          const l = levels.find((y) => Math.abs(y.price - x) <= tol);
          if (l) {
            l.price = (l.price * l.touches + x) / (l.touches + 1);
            l.touches++;
          } else levels.push({ price: x, touches: 1 });
        }
        return levels.filter((l) => l.touches >= 2).map((l) => ({ price: round(l.price, inst.pricePrecision), touches: l.touches }));
      };
      return out({
        symbol: inst.symbol,
        tf,
        last: { time: last.time, timePKT: formatTime(last.time), close: last.close },
        trend: marketStructure(candles),
        atr14: round(a[a.length - 1], inst.pricePrecision + 1),
        swingHighs: highs.map((p) => ({ time: p.time, timePKT: formatTime(p.time), price: p.price })),
        swingLows: lows.map((p) => ({ time: p.time, timePKT: formatTime(p.time), price: p.price })),
        levels: cluster(piv.map((p) => p.price)),
        range: { high: Math.max(...candles.map((c) => c.high)), low: Math.min(...candles.map((c) => c.low)), bars: candles.length },
      });
    }

    case 'snapshot': {
      const symbol = pos[0] ? resolveInstrument(pos[0]).symbol : '';
      const r = await http<{ file: string }>('POST', '/snapshot-request', { symbol, kind: 'coach' });
      return out(r, () => console.log(r.file));
    }

    case 'render': {
      const [symbol, tf = '1d'] = pos;
      if (!symbol) throw new Error('usage: render <SYMBOL> <tf> [--from] [--to]');
      const inst = resolveInstrument(symbol);
      const overlays = String(flags.overlays ?? 'bb').split(',').filter((x) => x && x !== 'none');
      const warm = 250;
      const from = parseTime(flags.from as string);
      const to = parseTime(flags.to as string);
      const want = Number(flags.limit ?? (from ? 5000 : 200));
      const h = hub();
      const r = await h.getCandles(inst.symbol, tf, { from: from ? from - warm * tfSeconds(tf) : undefined, to, limit: want + warm });
      const calc = r.candles;
      let candles = from ? calc.filter((c) => c.time >= from) : calc.slice(-want);
      if (from) candles = candles.slice(0, want);
      if (!candles.length) throw new Error(`no ${tf} data for ${inst.symbol} in that range (intraday history is limited; try a higher timeframe)`);
      const levels: RenderLevel[] = [];
      const lv = String(flags.levels ?? 'auto');
      let auto: { price: number; touches: number; kind: string }[] = [];
      if (lv === 'auto' || lv.startsWith('auto,')) {
        // scale pivot strength + merge tolerance with the window, so a 1,500-bar 1h chart gives the same
        // handful of meaningful levels as a 65-bar daily chart instead of a wall of noise
        const a = atr(candles, 14);
        const hiAll = Math.max(...candles.map((c) => c.high));
        const loAll = Math.min(...candles.map((c) => c.low));
        const rng = hiAll - loAll;
        const w = Math.min(24, Math.max(3, Math.round(candles.length / 80)));
        const tol = Math.max((a[a.length - 1] ?? 0) * 0.5, rng * 0.012);
        const piv = findPivots(candles, w, w);
        const cl: { price: number; touches: number }[] = [];
        for (const x of piv.map((p) => p.price).sort((p, q) => p - q)) {
          const l = cl.find((y) => Math.abs(y.price - x) <= tol);
          if (l) { l.price = (l.price * l.touches + x) / (l.touches + 1); l.touches++; } else cl.push({ price: x, touches: 1 });
        }
        const last = candles[candles.length - 1].close;
        const picked: { price: number; touches: number }[] = [];
        for (const l of cl.filter((l) => l.touches >= 2).sort((p, q) => q.touches - p.touches)) {
          if (picked.length >= Number(flags['max-levels'] ?? 6)) break;
          if (picked.every((q) => Math.abs(q.price - l.price) > rng * 0.04)) picked.push(l);
        }
        // the window's extremes are always levels
        for (const ext of [hiAll, loAll]) if (picked.every((q) => Math.abs(q.price - ext) > rng * 0.02)) picked.push({ price: ext, touches: 1 });
        auto = picked.sort((p, q) => q.price - p.price)
          .map((l) => ({ price: round(l.price, inst.pricePrecision) as number, touches: l.touches, kind: l.price <= last ? 'support' : 'resistance' }));
        for (const l of auto) levels.push({ price: l.price, label: l.touches > 1 ? `${l.kind} ×${l.touches}` : l.price === round(Math.max(...candles.map((c) => c.high)), inst.pricePrecision) ? 'window high' : 'window low', kind: l.kind as any });
      }
      for (const part of lv.split(',').filter((x) => x && !['auto', 'none'].includes(x))) {
        const [p, ...lab] = part.split(':');
        const [label, kind] = (lab.join(':') || 'coach').split('@');
        levels.push({ price: Number(p), label, kind: (kind as any) || 'coach' });
      }
      let highlight: { from: number; to: number; label?: string } | undefined;
      if (typeof flags.highlight === 'string') {
        const [a, b] = flags.highlight.split('..');
        highlight = { from: parseTime(a)!, to: parseTime(b)!, label: `${a} → ${b}` };
      }
      let profile: Parameters<typeof renderChart>[0]['profile'];
      if (typeof flags.profile === 'string') {
        const [pa, pb] = flags.profile.split('..');
        const pf = parseTime(pa)!;
        const pt = pb ? parseTime(pb)! : Infinity;
        const vp = volumeProfile(candles.filter((c) => c.time >= pf && c.time <= pt), Number(flags.bins ?? 60));
        profile = { ...vp, from: pf };
        levels.push({ price: round(vp.poc, inst.pricePrecision)!, label: 'POC', kind: 'poc' });
        levels.push({ price: round(vp.vah, inst.pricePrecision)!, label: 'VAH', kind: 'va' });
        levels.push({ price: round(vp.val, inst.pricePrecision)!, label: 'VAL', kind: 'va' });
      }
      const zones = typeof flags.zones === 'string'
        ? flags.zones.split(';').filter(Boolean).map((z) => {
            const [range, label, color] = z.split(':');
            const [a, b] = range.split('-').map(Number);
            return { lo: Math.min(a, b), hi: Math.max(a, b), label, color };
          })
        : undefined;
      const title = (flags.title as string) || `${inst.symbol} · ${tf}${overlays.length ? ' · ' + overlays.join(' ') : ''}`;
      const res = renderChart({ title, candles, calcCandles: calc, overlays, levels, highlight, profile, zones, precision: inst.pricePrecision });
      const file = (flags.out as string) || path.join(SNAPSHOT_DIR, `render-${inst.symbol}-${tf}-${Date.now()}.png`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, res.png);
      const lastC = candles[candles.length - 1];
      return out(
        { file, symbol: inst.symbol, tf, bars: candles.length, from: formatTime(candles[0].time), to: formatTime(lastC.time), last: lastC.close,
          range: { high: Math.max(...candles.map((c) => c.high)), low: Math.min(...candles.map((c) => c.low)) }, overlays: res.legend, levels: auto },
        () => { console.log(file); console.log(JSON.stringify({ bars: candles.length, overlays: res.legend, levels: auto })); },
      );
    }

    case 'profile': {
      const [symbol, tf = '1h'] = pos;
      if (!symbol || !flags.from) throw new Error('usage: profile <SYMBOL> <tf> --from DATE [--to DATE] [--bins 60]');
      const inst = resolveInstrument(symbol);
      flags.limit = flags.limit ?? '5000';
      const { candles } = await getCandles(inst.symbol, tf);
      const from = parseTime(flags.from as string)!;
      const vp = volumeProfile(candles.filter((c) => c.time >= from), Number(flags.bins ?? 60));
      const d = inst.pricePrecision;
      const last = candles[candles.length - 1].close;
      return out({
        symbol: inst.symbol, tf, from: formatTime(vp.from), to: formatTime(vp.to), bars: candles.filter((c) => c.time >= from).length,
        range: { high: round(vp.high, d), low: round(vp.low, d) }, last: round(last, d),
        poc: round(vp.poc, d), vah: round(vp.vah, d), val: round(vp.val, d),
        position: last > vp.vah ? 'above value' : last < vp.val ? 'below value' : 'inside value',
        hvn: vp.hvn.map((x) => round(x, d)), lvn: vp.lvn.map((x) => round(x, d)), binSize: round(vp.binSize, d),
      });
    }

    case 'liquidity': {
      const [symbol, tf = '1h'] = pos;
      if (!symbol) throw new Error('usage: liquidity <SYMBOL> <tf> [--from DATE]');
      const inst = resolveInstrument(symbol);
      flags.limit = flags.limit ?? (flags.from ? '5000' : '500');
      const { candles } = await getCandles(inst.symbol, tf);
      const r = liquidityPools(candles, Number(flags.swing ?? 5));
      const d = inst.pricePrecision;
      const pools = r.pools.slice(0, Number(flags.max ?? 14)).map((p) => ({
        side: p.side, price: round(p.price, d), touches: p.touches, formed: formatTime(p.lastTime), status: p.status,
        sweptAt: p.sweptAt ? formatTime(p.sweptAt) : undefined, sweepExtreme: p.sweepExtreme ? round(p.sweepExtreme, d) : undefined,
        distance: round(p.distance, d), distanceAtr: round(p.distanceAtr, 2),
      }));
      return out({ symbol: inst.symbol, tf, last: round(r.last, d), atr: round(r.atr, d), pools }, () => table(pools as any));
    }

    case 'scan': {
      const DEFAULT = 'BTCUSDT,ETHUSDT,SOLUSDT,XAUUSD,XAGUSD,COPPER,USOIL,NATGAS,EURUSD,GBPUSD,USDJPY,AUDUSD,SPY,QQQ,IWM,NVDA,TLT';
      const symbols = String(flags.symbols ?? DEFAULT).split(',').map((x) => x.trim()).filter(Boolean);
      const tf = String(flags.tf ?? '1d');
      const h = hub();
      const pct = (a: number | null | undefined, b: number | null | undefined) => (a && b ? (a / b - 1) * 100 : null);
      const rows = await Promise.all(
        symbols.map(async (sym) => {
          try {
            const { candles } = await h.getCandles(sym, tf, { limit: 400 });
            if (candles.length < 30) throw new Error('not enough history');
            const closes = candles.map((c) => c.close);
            const n = closes.length - 1;
            const last = closes[n];
            const e50 = ema(closes, 50)[n];
            const e200 = ema(closes, 200)[n];
            const r = rsi(closes, 14)[n];
            const a = atr(candles, 14)[n];
            const yr = candles.slice(-252);
            const hi = Math.max(...yr.map((c) => c.high));
            const lo = Math.min(...yr.map((c) => c.low));
            const back = (k: number) => closes[Math.max(0, n - k)];
            const crypto = resolveInstrument(sym).market === 'crypto';
            const wk = crypto ? 7 : 5;
            // opening gaps > 2 ATR in the last 10 bars: news gap, or a futures contract roll (continuous series jump, not a real move)
            const atrs = atr(candles, 14);
            const gaps = candles
              .slice(-10)
              .map((c, i, xs) => {
                const k = candles.length - xs.length + i;
                const a0 = atrs[k - 1];
                return k > 0 && a0 && Math.abs(c.open - candles[k - 1].close) > 2 * a0 ? `${new Date(c.time * 1000).toISOString().slice(5, 10)} ${round(pct(c.open, candles[k - 1].close), 1)}%` : null;
              })
              .filter(Boolean);
            return {
              symbol: resolveInstrument(sym).symbol,
              last: round(last, 5),
              trend: marketStructure(candles),
              chg1d: round(pct(last, back(1)), 2),
              chg1w: round(pct(last, back(wk)), 2),
              chg1m: round(pct(last, back(wk * 4 + (crypto ? 2 : 1))), 2),
              chg3m: round(pct(last, back(crypto ? 90 : 63)), 2),
              vsEma50: round(pct(last, e50), 2),
              vsEma200: round(pct(last, e200), 2),
              rsi14: round(r, 1),
              atrPct: round(a && (a / last) * 100, 2),
              offHigh: round(pct(last, hi), 2),
              offLow: round(pct(last, lo), 2),
              gaps,
            };
          } catch (e) {
            return { symbol: sym, error: (e as Error).message };
          }
        }),
      );
      return out({ tf, asOf: formatTime(Math.floor(Date.now() / 1000)), rows }, () => {
        console.log(`Market scan (${tf}) as of ${formatTime(Math.floor(Date.now() / 1000))} PKT. % values; offHigh/offLow vs ~1y range. gap = opening gap > 2 ATR (news, or a futures contract roll: check before trusting the move).\n`);
        const f = (v: unknown) => (typeof v === 'number' ? (v > 0 ? `+${v}` : String(v)) : String(v ?? ''));
        table(
          rows.map((r: any) =>
            r.error
              ? { symbol: r.symbol, last: 'ERR', trend: r.error }
              : { symbol: r.symbol, last: r.last, trend: r.trend, '1d': f(r.chg1d), '1w': f(r.chg1w), '1m': f(r.chg1m), '3m': f(r.chg3m), 'vsE50': f(r.vsEma50), 'vsE200': f(r.vsEma200), rsi: r.rsi14, 'atr%': r.atrPct, offHi: f(r.offHigh), offLo: f(r.offLow), gap: r.gaps.join(' ') },
          ),
        );
      });
    }

    case 'calls': {
      openDb();
      const snap = await deskSnapshot(hub());
      const changed = flags.save ? saveResolutions(snap.calls) : [];
      return out({ ...snap, saved: changed }, () => {
        console.log(`Desk folder: ${snap.deskDir}`);
        table(
          snap.calls.map((c) => ({
            '#': c.id,
            made: c.made.slice(0, 10),
            symbol: c.symbol,
            claim: c.claim.length > 46 ? c.claim.slice(0, 45) + '…' : c.claim,
            prob: `${Math.round(c.prob * 100)}%`,
            due: c.deadline,
            last: c.score.last !== undefined ? round(c.score.last, 4) : '',
            progress: c.score.progress !== undefined ? `${Math.round(c.score.progress * 100)}%` : '',
            status: c.score.status,
            note: c.score.status === 'open' ? '' : c.score.resolution,
          })),
        );
        const s = snap.scorecard;
        console.log(`\nMade ${s.made} · open ${s.open} · resolved ${s.resolved} · hits ${s.hits}${s.hitRate !== null ? ` (${fmtPct(s.hitRate, 0)}; expected ${s.expectedHits.toFixed(1)} from stated odds)` : ''}`);
        console.log(`Brier ${s.brier !== null ? s.brier.toFixed(3) : 'n/a'} (coin flip 0.250, lower is better) · ${s.buckets.map((b) => `${b.label}: ${b.hits}/${b.n}`).join(' · ')}`);
        if (changed.length) console.log(`Saved new results for calls ${changed.join(', ')} — write the lessons in desk/lessons.md.`);
        else if (snap.calls.some((c) => c.score.status !== 'open' && (!c.status || c.status === 'open'))) console.log('Some calls resolved. Run with --save to record them.');
        const mismatched = snap.calls.filter((c) => c.feeds?.mismatch);
        if (mismatched.length) console.log(mismatched.map((c) => `${c.symbol}: scored on ${c.feeds.scoring}; board ${c.feeds.board}. Different venues can differ by spread or basis.`).join('\n'));
      });
    }

    case 'edge': {
      const q = pos.join(' ').trim().toLowerCase();
      let rows = loadEdges();
      if (flags.category) rows = rows.filter((e) => e.category === flags.category);
      if (flags.tier) rows = rows.filter((e) => e.tier === Number(flags.tier));
      if (q) {
        const hay = (e: (typeof rows)[number]) => [e.id, e.title, e.subtitle, e.gist, e.who, e.mechanism, e.exploit, ...(e.tags ?? [])].join(' ').toLowerCase();
        rows = rows.filter((e) => hay(e).includes(q));
      }
      if (!rows.length) throw new Error(`no edge matches${q ? ` "${q}"` : ''}${flags.category ? ` in ${flags.category}` : ''} — try: npm run trader -- edge`);

      const full = rows.length === 1 || flags.full;
      if (!full) {
        return out(
          { count: rows.length, edges: rows.map((e) => ({ id: e.id, tier: e.tier, category: e.category, title: e.title, difficulty: e.difficulty, halfLife: e.halfLife })) },
          () => {
            table(rows.map((e) => ({ id: e.id, T: e.tier, category: e.category, title: e.title, difficulty: e.difficulty, halfLife: e.halfLife })));
            console.log(`\n${rows.length} entries. Read one: npm run trader -- edge <id>`);
          },
        );
      }
      if (json) return out(rows.length === 1 ? rows[0] : rows);
      for (const e of rows) {
        console.log(`\n${e.title.toUpperCase()}  [T${e.tier} ${e.category} · ${e.difficulty} · ${e.capital} capital · ${e.halfLife}]`);
        console.log(e.subtitle);
        console.log(`\nGIST      ${e.gist}`);
        console.log(`\nWHO       ${e.who}`);
        console.log(`\nMECHANISM\n${e.mechanism}`);
        console.log(`\nEXPLOIT\n${e.exploit}`);
        console.log(`\nDECAY\n${e.decay}`);
        console.log(`\nRISK\n${e.risk}`);
        if (e.sources?.length) console.log(`\nSOURCES   ${e.sources.map((s) => (s.url ? `${s.label} <${s.url}>` : s.label)).join(' | ')}`);
        console.log('');
      }
      return;
    }

    case 'edge-live': {
      openDb();
      const watch = repo.kvGet<string[]>('watchlist', DEFAULT_WATCHLIST) ?? [];
      const d = presentEdge(await edgeData.get(!!flags.refresh), watch);
      return out(d, () => {
        console.log(`Edge live data — fetched ${formatTime(d.fetchedAt)} (PKT), cached 6h\n`);
        if (d.cot.freshness) console.log(d.cot.freshness.note);
        if (d.cot.error) console.log(`CFTC: ${d.cot.error}`);
        else {
          console.log(`CFTC positioning, report ${d.cot.asOf}. Net = non-commercial long - short.`);
          table(
            d.relevant.cot.map((r) => ({
              contract: r.label,
              net: r.net,
              pctOi: r.netPctOi.toFixed(1),
              change: r.changeNet === null ? '' : r.changeNet,
              percentile: r.percentile === null ? 'n/a' : `${Math.round(r.percentile * 100)}%`,
              crowding: r.crowded ?? '',
            })),
          );
          if (d.other.cot.length) console.log(`Other contracts: ${d.other.cot.map((r) => r.label).join(', ')}.`);
        }
        if (d.tff.error) console.log(`TFF: ${d.tff.error}`);
        else if (d.tff.rows.length) {
          const shown = d.relevant.tff.length ? d.relevant.tff : d.tff.rows;
          console.log(`\nCFTC Traders in Financial Futures, report ${d.tff.asOf}${d.relevant.tff.length ? '' : ' (not in this book)'}. Net = long - short.`);
          table(
            shown.flatMap((r) =>
              (['assetManagers', 'leveragedFunds', 'dealers'] as const).map((side) => ({
                contract: r.label,
                side,
                net: r[side].net,
                pctOi: r[side].netPctOi.toFixed(1),
                percentile: r[side].percentile === null ? 'n/a' : `${Math.round(r[side].percentile * 100)}%`,
                crowding: r[side].crowded ?? '',
              })),
            ),
          );
        }
        const flows = d.etfFlows;
        if (flows?.error) console.log(`ETF flows: ${flows.error}`);
        else if (flows?.tables.length) {
          console.log(`\nSpot crypto ETF net flows (${flows.unit}), source ${flows.source}, as of ${flows.asOf}.`);
          for (const t of flows.tables) {
            if (t.error) console.log(`${t.asset}: ${t.error}`);
            else if (t.latest) console.log(`${t.asset} ${t.latest.date}: total ${t.latest.total ?? 'n/a'} (${t.source})`);
          }
        }
        console.log('');
        if (d.threshold.error) console.log(`Threshold list: ${d.threshold.error}`);
        else {
          console.log(`Reg SHO threshold list ${d.threshold.asOf}: ${d.threshold.count} securities.`);
          if (d.threshold.watchlist.length) console.log(`On your watchlist: ${d.threshold.watchlist.map((r) => r.symbol).join(', ')}`);
          else console.log('Nothing on your watchlist is on the list.');
        }
        console.log('');
        if (d.ftd.error) console.log(`FTD: ${d.ftd.error}`);
        else {
          console.log(`SEC fails-to-deliver — ${d.ftd.file}, cumulative to ${d.ftd.asOf}: ${d.ftd.total} symbols.`);
          if (d.ftd.watchlist.length) console.log(`On your watchlist: ${d.ftd.watchlist.map((r) => `${r.symbol} (${r.quantity})`).join(', ')}`);
          table(d.ftd.top.slice(0, 10).map((r) => ({ symbol: r.symbol, fails: r.quantity, lastSettle: r.settlement, name: r.description.slice(0, 34) })));
        }
        console.log('');
        if (d.psx.error) console.log(`PSX: ${d.psx.error}`);
        else {
          console.log(`PSX (${d.psx.asOf}) — data portal snapshot, not a tick feed:`);
          table(d.psx.indices.slice(0, 9).map((x) => ({ index: x.name, level: x.level, change: x.change, pct: x.changePct })));
          if (d.psx.stats.length) console.log(d.psx.stats.map((s) => `${s.label} ${s.value}`).join(' · '));
        }
        console.log('');
        for (const n of d.notes) console.log(`- ${n}`);
      });
    }

    case 'lessons': {
      openDb();
      const progress = repo.allProgress();
      const dir = path.join(CONTENT_DIR, 'lessons');
      const lessons = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))) : [];
      const rows = lessons
        .sort((x: any, y: any) => x.track.localeCompare(y.track) || x.order - y.order)
        .map((l: any) => {
          const p = progress.find((x) => x.lessonId === l.id);
          return { id: l.id, track: l.track, title: l.title, status: p?.status ?? '', completed: p?.completedAt ? formatTime(p.completedAt) : '' };
        });
      const missions = progress.filter((p) => !lessons.some((l: any) => l.id === p.lessonId));
      return out({ lessons: rows, otherProgress: missions }, () => {
        table(rows);
        console.log(`\n${rows.filter((r) => r.status === 'completed').length}/${rows.length} lessons completed`);
        if (missions.length) console.log(`Missions/other: ${missions.map((m) => `${m.lessonId}=${m.status}`).join(', ')}`);
      });
    }

    case 'ta': {
      const sym = pos[0];
      if (!sym) throw new Error('usage: ta <SYMBOL>');
      const tv = tvProvider();
      const r = await tv.technicals(resolveInstrument(sym));
      return out(r, () => {
        console.log(`${r.symbol} (${r.tv}) TradingView technical ratings, −1 strong sell … +1 strong buy`);
        table(
          ['1', '5', '15', '60', '240', '1D', '1W', '1M']
            .filter((p) => r.periods[p])
            .map((p) => ({ period: ({ '1': '1m', '5': '5m', '15': '15m', '60': '1h', '240': '4h' } as Record<string, string>)[p] ?? p, summary: r.periods[p].summary.toFixed(2), label: r.periods[p].label, MAs: `${r.periods[p].ma.toFixed(2)} ${ratingLabel(r.periods[p].ma)}`, oscillators: `${r.periods[p].oscillators.toFixed(2)} ${ratingLabel(r.periods[p].oscillators)}` })),
        );
      });
    }

    case 'macro': {
      const m = await macroSnapshot(tvProvider());
      return out(m, () => {
        table(
          m.rows.map((r) => ({
            key: r.key,
            name: r.name,
            last: r.last === null ? 'n/a' : `${round(r.last, 4)}${r.unit ?? ''}`,
            change: r.changePct === null ? '' : fmtPct(r.changePct),
            feed: r.delayedSec ? `delayed ${Math.round(r.delayedSec / 60)}m` : 'real-time',
          })),
        );
        if (m.curve2s10s !== null) console.log(`\nUS 2s10s curve: ${m.curve2s10s > 0 ? '+' : ''}${(m.curve2s10s * 100).toFixed(0)} bp${m.curve2s10s < 0 ? ' (inverted)' : ''}`);
      });
    }

    case 'movers': {
      const market = (pos[0] ?? 'stocks') as 'stocks' | 'crypto' | 'forex';
      if (!['stocks', 'crypto', 'forex'].includes(market)) throw new Error('usage: movers [stocks|crypto|forex] [--kind gainers|losers|active|volume]');
      const kind = String(flags.kind ?? 'gainers') as MoverKind;
      if (!['gainers', 'losers', 'active', 'volume'].includes(kind)) throw new Error('--kind must be gainers, losers, active or volume');
      const rows = await movers(tvProvider(), market, kind, Number(flags.limit ?? 15));
      return out(rows, () =>
        table(rows.map((r) => ({ symbol: r.symbol, name: (r.name ?? '').slice(0, 32), last: r.last ?? '', change: r.changePct === null ? '' : fmtPct(r.changePct), relVol: r.relativeVolume ? r.relativeVolume.toFixed(1) + 'x' : '' }))),
      );
    }

    case 'tv-indicator': {
      const [symbol, tf = '1h', id] = pos;
      if (!symbol || !id) throw new Error('usage: tv-indicator <SYMBOL> <tf> <ID> [--inputs JSON] [--limit N]');
      const limit = Number(flags.limit ?? 20);
      const inputs = flags.inputs ? JSON.parse(String(flags.inputs)) : {};
      const r = await tvProvider().indicator(resolveInstrument(symbol), tfSeconds(tf), id, inputs, Math.max(limit + 300, 300));
      const res: any = r.result;
      return out({
        symbol: r.symbol,
        tv: r.tv,
        note: r.priceScale !== 1 ? `price-based values are in TradingView units; multiply by ${r.priceScale} for this app's quote` : undefined,
        indicator: res.indicator?.description ?? id,
        values: (res.values ?? []).slice(-limit).map((v: any) => ({ ...v, iso: new Date(v.$time * 1000).toISOString() })),
        graphics: res.graphics && Object.entries(res.graphics).some(([k, v]) => k !== 'raw' && Array.isArray(v) && v.length) ? Object.fromEntries(Object.entries(res.graphics).filter(([k, v]) => k !== 'raw' && Array.isArray(v) && v.length).map(([k, v]) => [k, (v as unknown[]).slice(-limit)])) : undefined,
        strategy: res.strategyReport?.performance && Object.keys(res.strategyReport.performance).length ? res.strategyReport.performance : undefined,
      });
    }

    case 'search': {
      const q = pos.join(' ');
      if (!q) throw new Error('usage: search <TEXT>');
      const rows = await hub().search(q);
      return out(rows, () => table(rows.map((r) => ({ symbol: r.symbol, market: r.market, name: r.name, exchange: r.exchange ?? '' }))));
    }

    case 'feeds': {
      const s = await http<any>('GET', '/feeds');
      return out(s, () => {
        table(Object.entries(s.providers).map(([id, p]: [string, any]) => ({ provider: id, ok: p.ok ? 'yes' : 'NO', active: p.active ? 'yes' : '', lastError: (p.lastError ?? '').slice(0, 70) })));
        if (s.tradingview) {
          const t = s.tradingview;
          console.log(`\nTradingView: ${t.connected ? 'connected' : 'DISCONNECTED'}${t.authenticated ? ' (account)' : ' (anonymous)'}, ${t.quoteStreams} quote / ${t.barStreams} bar streams, ${t.reconnects} reconnects${t.lastError ? `, last error: ${t.lastError}` : ''}`);
          for (const [sym, tv] of Object.entries(t.symbols)) console.log(`  ${sym.padEnd(9)} ${tv}`);
        }
      });
    }

    case 'inbox': {
      const results: { file: string; ok: boolean; error?: string }[] = [];
      for (const kind of ['annotations', 'missions', 'feedback', 'messages']) {
        const dir = path.join(INBOX_DIR, kind);
        if (!fs.existsSync(dir)) continue;
        for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json') && !x.startsWith('_'))) {
          try {
            const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
            const items = Array.isArray(d) ? d : [d];
            for (const it of items) {
              const need = kind === 'annotations' ? ['symbol', 'type', 'points'] : kind === 'missions' ? ['title', 'card', 'task', 'check'] : kind === 'feedback' ? ['tradeId', 'summary'] : ['body'];
              const miss = need.filter((k) => it[k] === undefined);
              if (miss.length) throw new Error(`missing ${miss.join(', ')}`);
              if (kind === 'feedback') {
                openDb();
                if (!repo.getTrade(it.tradeId)) throw new Error(`unknown tradeId ${it.tradeId}`);
              }
            }
            results.push({ file: `${kind}/${f}`, ok: true });
          } catch (e) {
            results.push({ file: `${kind}/${f}`, ok: false, error: (e as Error).message });
          }
        }
      }
      let serverErrors: unknown = 'server not running';
      try {
        serverErrors = ((await http<any>('GET', '/coach')) as any).errors;
      } catch {
        /* offline */
      }
      return out({ files: results, serverErrors });
    }

    default:
      if (await backtestCommand(cmd, pos, flags, () => (sym, tf, range) => hub().getCandles(sym, tf, range), out)) return;
      if (await portfolioCommand(cmd, pos, flags, () => (sym, tf, range) => hub().getCandles(sym, tf, range), out)) return;
      if (await analyticsCommand(cmd, pos, flags, { resolveAccount, fetch: () => (sym, tf, range) => hub().getCandles(sym, tf, { ...range, limit: range.limit ?? 1000 }), out })) return;
      if (await researchCommand(cmd, pos, flags, () => (sym, tf, range) => hub().getCandles(sym, tf, range), out)) return;
      if (await derivCommand(cmd, pos, flags, out)) return;
      console.error(`unknown command "${cmd}"\n`);
      console.log(HELP);
      process.exitCode = 1;
  }
}

main()
  .catch((e) => {
    console.error(`error: ${(e as Error).message}`);
    process.exitCode = 1;
  })
  .finally(() => setTimeout(() => process.exit(), 50));
