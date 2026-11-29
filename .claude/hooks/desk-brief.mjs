#!/usr/bin/env node
/**
 * SessionStart: open every Claude Code session with the desk in view: the account, open risk, the kill switch,
 * feed health and the desk calls that are due. Plain text on stdout becomes session context.
 * Fast and fail-soft: 2.5 s budget, and a stopped server is reported, not an error.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
/**
 * Coach desk files. Same rule as apps/mcp/src/desk-files.ts and apps/server/src/paths.ts.
 * TRADER_ROOT, else CLAUDE_PLUGIN_DATA, else this repo when the working directory is this repo, else ~/.the-trader.
 * The hook file's own location is not a signal: a plugin must not score the developer repo from another folder.
 */
function findTraderRepo(start) {
  let dir = path.resolve(start);
  for (let i = 0; i < 8; i++) {
    try {
      if (JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name === 'the-trader') return dir;
    } catch { /* keep walking */ }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}
function envRoot(name) {
  const raw = process.env[name];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return path.resolve(trimmed);
}
function sameFolder(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}
function traderDataRoot(cwd = process.cwd()) {
  // Same rule as apps/mcp/src/desk-files.ts. Blank is unset. The same folder under both names is TRADER_ROOT.
  const trader = envRoot('TRADER_ROOT');
  const plugin = envRoot('CLAUDE_PLUGIN_DATA');
  if (trader && plugin && sameFolder(trader, plugin)) return { root: trader, source: 'TRADER_ROOT' };
  if (trader) return { root: trader, source: 'TRADER_ROOT' };
  if (plugin) return { root: plugin, source: 'CLAUDE_PLUGIN_DATA' };
  const repo = findTraderRepo(cwd);
  if (repo) return { root: repo, source: 'repo' };
  return { root: path.join(os.homedir(), '.the-trader'), source: 'home' };
}
function ensureCoachDesk(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(dir, 'reports'), { recursive: true });
    const starters = {
      'lessons.md': '# Lessons\n\nOne line per miss: the date, the call, and what the miss taught.\n',
      'macro.md': 'Regime: rates, dollar, risk.\n',
      'README.md': '# Desk\n\nMarket memory for the coach. views.json and calls.json start empty. A missing file is created, not an error.\n',
      'views.json': '[]\n',
      'calls.json': '[]\n',
    };
    for (const [name, body] of Object.entries(starters)) {
      const file = path.join(dir, name);
      if (!fs.existsSync(file)) fs.writeFileSync(file, body);
    }
  } catch { /* a missing desk is never a failed brief */ }
}
const { root: dataRoot, source: deskSource } = traderDataRoot();
const legacyDesk = path.join(dataRoot, '.claude', 'skills', 'trading-coach', 'desk');
const coachDesk = (fs.existsSync(path.join(legacyDesk, 'lessons.md')) || fs.existsSync(path.join(legacyDesk, 'calls.json')))
  ? legacyDesk
  : path.join(dataRoot, 'bridge', 'desk');
ensureCoachDesk(coachDesk);

const BASE = process.env.TRADER_URL ?? `http://127.0.0.1:${process.env.PORT ?? 4317}`;
const get = async (p, ms = 2500) => {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(`${BASE}/api/${p}`, { signal: ctl.signal });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
};
const usd = (x) => (x == null ? '?' : `${x < 0 ? '-' : ''}$${Math.abs(x).toLocaleString('en-US', { maximumFractionDigits: 0 })}`);
/** Stored `live` is the paper book on live prices. Replay is the historical book. Do not rename the stored value. */
const modeLabel = (mode) => (mode === 'live' ? 'paper (live market data)' : mode === 'replay' ? 'replay' : mode ?? '?');

const deskQuery = new URLSearchParams({ deskDir: coachDesk, deskSource });
const [accounts, health, route, desk] = await Promise.all([get('accounts'), get('health'), get('route/status'), get(`desk?${deskQuery}`, 2500)]);
const lines = ['# Trading desk (The Trader)'];
if (!accounts) {
  lines.push(`The Trader server is not running at ${BASE}. Start it with \`npm run dev\`; the trader MCP tools need it.`);
} else {
  const a = accounts.accounts.find((x) => x.accountId === accounts.active);
  const s = a?.summary;
  lines.push(`Account ${a?.account.name} (${modeLabel(a?.account.mode)}): equity ${usd(s?.equity)}, unrealised ${usd(s?.unrealizedPnl)}, free margin ${usd(s?.freeMargin)}. Rules ${a?.account.settings.rules?.enabled ? 'ON' : 'off'}.`);
  const pos = a?.positions ?? [];
  if (pos.length) lines.push(`Open: ${pos.map((p) => `${p.symbol} ${p.qty > 0 ? 'long' : 'short'} ${Math.abs(p.qty)} (P&L ${usd(p.unrealizedPnl)}${p.sl ? `, SL ${p.sl}` : ', NO STOP'})`).join('; ')}.`);
  const opt = a?.options;
  if (opt?.positions?.length) {
    const g = (opt.greeks ?? []).map((x) => `${x.underlying} Δ ${x.delta.toFixed(2)}, vega ${usd(x.vega)}/pt, theta ${usd(x.theta)}/day`).join('; ');
    lines.push(`Options: ${opt.positions.map((p) => `${p.qty > 0 ? '+' : ''}${p.qty} ${p.symbol}`).join(', ')} (P&L ${usd(opt.unrealized)}, margin ${usd(opt.margin)}${g ? `; ${g}` : ''}).`);
  }
  for (const b of opt?.ruleBreaches ?? []) lines.push(`RULE BREACH (held): ${b.underlying} options: ${b.rule}${b.maxLossUsd != null ? ` (max loss ${usd(-b.maxLossUsd)}, ${(b.pctEquity * 100).toFixed(1)}% of equity)` : ''}. Rules block new risk only: risk_hedge gives the cheapest fix.`);
  if (!pos.length && !opt?.positions?.length) lines.push('No open positions.');
  else if (!pos.length) lines.push('No linear positions.');
  if (opt && (opt.realizedSinceReset || opt.feesSinceReset)) lines.push(`Options since the last reset: realised ${usd(opt.realizedSinceReset)}, fees ${usd(opt.feesSinceReset)}.`);
  if (a?.acrossResets && a.acrossResets.resets > 0) lines.push(`Across all ${a.acrossResets.resets + 1} runs on this account: ${usd(a.acrossResets.total)} (${usd(a.acrossResets.pnlBeforeResets)} before resets, ${usd(a.acrossResets.pnlThisRun)} this run).`);
  if (a?.lastReset) lines.push(`Last reset ${a.lastReset.time.slice(0, 16).replace('T', ' ')} UTC (the run before it made ${usd(a.lastReset.runPnl)}, balance ${usd(a.lastReset.finalBalance)}): that P&L is not in today's equity or journal.`);
  if (a?.orders?.length) lines.push(`${a.orders.length} working order(s).`);
}
if (health?.feeds?.providers || health?.feeds?.unavailable) {
  const down = Object.entries(health.feeds.providers ?? {}).filter(([, v]) => v.active && !v.ok).map(([k]) => k);
  const binance = health.feeds.providers?.binance;
  if (binance?.detail) lines.push(`Binance: ${binance.detail}.`);
  const tv = health.feeds.tradingview;
  const unavailable = (Array.isArray(health.feeds.unavailable) ? health.feeds.unavailable : [])
    .map((u) => (typeof u === 'string' ? u : u?.detail || (u?.source ? `${u.source}: ${u.status ?? 'unavailable'}` : '')))
    .filter(Boolean);
  const feeds = health.feeds.providers
    ? `Feeds: crypto via ${health.feeds.cryptoStream ?? '?'}${tv ? `, TradingView ${tv.connected ? 'connected' : 'DOWN'}${tv.lastDataAgoSec != null ? ` (last data ${tv.lastDataAgoSec}s ago)` : ''}` : ''}${down.length ? `; DOWN: ${down.join(', ')}` : ''}`
    : 'Feeds';
  // these are instruments one keyed venue does not list (OANDA), not dead feeds: the board and quotes still get them
  // from the next provider, so say that instead of "unavailable", which contradicted the macro board
  const venues = [...new Set((Array.isArray(health.feeds.unavailable) ? health.feeds.unavailable : []).map((u) => (typeof u === 'object' && u?.source ? String(u.source).toUpperCase() : 'one venue')))];
  lines.push(`${feeds}${unavailable.length ? `. Not listed on ${venues.join('/')} (other feeds still quote them; each result names the venue it used): ${unavailable.join('; ')}` : ''}.`);
}
if (route) lines.push(`Broker bridge: kill switch ${route.killed ? 'ENGAGED' : 'armed'}; ${(route.venues ?? []).map((v) => `${v.venue} ${v.env} ${v.ok ? 'ok' : 'not connected'}`).join(', ') || 'no venues configured'}. Real-money routing is blocked from this session by the desk guard.`);
if (desk?.calls) {
  const open = desk.calls.filter((c) => c.status === 'open');
  const due = open.filter((c) => c.deadline && Date.parse(c.deadline) - Date.now() < 2 * 86400_000);
  if (open.length) lines.push(`Desk: ${open.length} open call(s)${due.length ? `, ${due.length} due within 48h: ${due.map((c) => c.symbol ?? c.id).join(', ')}` : ''}.${desk.scorecard?.brier != null ? ` Track record: ${desk.scorecard.hits}/${desk.scorecard.resolved} hits, Brier ${desk.scorecard.brier.toFixed(3)}${desk.scorecard.resolved < 30 ? ` (only ${desk.scorecard.resolved} resolved: too few to call it skill or its absence)` : ''}.` : ''}`);
}
lines.push(`Desk folder the server scores calls from: ${desk?.deskDir ?? coachDesk}${desk?.deskSource ? ` (${desk.deskSource})` : ''}.`);
if (Array.isArray(desk?.calls)) {
  const mismatched = desk.calls.filter((c) => c.feeds?.mismatch);
  if (mismatched.length) lines.push(`Feed mismatch: ${mismatched.map((c) => `${c.symbol} scored on ${c.feeds.scoring} vs board ${c.feeds.board}`).join('; ')}. Different venues can differ by spread or basis.`);
}
if (Array.isArray(desk?.contradictions) && desk.contradictions.length) {
  const bits = desk.contradictions.map((c) => {
    const where = [c.file, c.view].filter(Boolean).join(' ');
    const asOf = c.asOf ? ` as of ${c.asOf}` : '';
    return `${c.claim}${where ? ` (${where})` : ''} vs ${c.board ?? '?'}${asOf}`;
  });
  lines.push(`Desk contradictions: ${bits.join('; ')}.`);
}
lines.push('Desk skills: /premarket, /research-desk, /risk-officer, /execution, /options-desk, /post-mortem. Every MCP result carries provenance; cite it.');
process.stdout.write(lines.join('\n') + '\n');
