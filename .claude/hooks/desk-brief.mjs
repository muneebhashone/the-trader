#!/usr/bin/env node
/**
 * SessionStart: open every Claude Code session with the desk in view: the account, open risk, the kill switch,
 * feed health and the desk calls that are due. Plain text on stdout becomes session context.
 * Fast and fail-soft: 2.5 s budget, and a stopped server is reported, not an error.
 */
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

const [accounts, health, route, desk] = await Promise.all([get('accounts'), get('health'), get('route/status'), get('desk', 2500)]);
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
  if (!pos.length && !opt?.positions?.length) lines.push('No open positions.');
  else if (!pos.length) lines.push('No linear positions.');
  if (opt && (opt.realizedSinceReset || opt.feesSinceReset)) lines.push(`Options since the last reset: realised ${usd(opt.realizedSinceReset)}, fees ${usd(opt.feesSinceReset)}.`);
  if (a?.lastReset) lines.push(`Last reset ${a.lastReset.time.slice(0, 16).replace('T', ' ')} UTC (the run before it made ${usd(a.lastReset.runPnl)}, balance ${usd(a.lastReset.finalBalance)}): that P&L is not in today's equity or journal.`);
  if (a?.orders?.length) lines.push(`${a.orders.length} working order(s).`);
}
if (health?.feeds?.providers || health?.feeds?.unavailable) {
  const down = Object.entries(health.feeds.providers ?? {}).filter(([, v]) => v.active && !v.ok).map(([k]) => k);
  const tv = health.feeds.tradingview;
  const unavailable = (Array.isArray(health.feeds.unavailable) ? health.feeds.unavailable : [])
    .map((u) => (typeof u === 'string' ? u : u?.detail || (u?.source ? `${u.source}: ${u.status ?? 'unavailable'}` : '')))
    .filter(Boolean);
  const feeds = health.feeds.providers
    ? `Feeds: crypto via ${health.feeds.cryptoStream ?? '?'}${tv ? `, TradingView ${tv.connected ? 'connected' : 'DOWN'}${tv.lastDataAgoSec != null ? ` (last data ${tv.lastDataAgoSec}s ago)` : ''}` : ''}${down.length ? `; DOWN: ${down.join(', ')}` : ''}`
    : 'Feeds';
  lines.push(`${feeds}${unavailable.length ? `. Unavailable: ${unavailable.join('; ')}` : ''}.`);
}
if (route) lines.push(`Broker bridge: kill switch ${route.killed ? 'ENGAGED' : 'armed'}; ${(route.venues ?? []).map((v) => `${v.venue} ${v.env} ${v.ok ? 'ok' : 'not connected'}`).join(', ') || 'no venues configured'}. Real-money routing is blocked from this session by the desk guard.`);
if (desk?.calls) {
  const open = desk.calls.filter((c) => c.status === 'open');
  const due = open.filter((c) => c.deadline && Date.parse(c.deadline) - Date.now() < 2 * 86400_000);
  if (open.length) lines.push(`Desk: ${open.length} open call(s)${due.length ? `, ${due.length} due within 48h: ${due.map((c) => c.symbol ?? c.id).join(', ')}` : ''}.${desk.scorecard?.brier != null ? ` Track record: ${desk.scorecard.hits}/${desk.scorecard.resolved} hits, Brier ${desk.scorecard.brier.toFixed(3)}${desk.scorecard.resolved < 30 ? ` (only ${desk.scorecard.resolved} resolved: too few to call it skill or its absence)` : ''}.` : ''}`);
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
