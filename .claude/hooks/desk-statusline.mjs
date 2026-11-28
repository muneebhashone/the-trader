#!/usr/bin/env node
/**
 * Status line: equity · open P&L · positions · 1-day VaR95 · kill switch · feeds.
 * VaR is slow to compute (500 days of history), so it's cached in bridge/desk/status.json for 5 minutes
 * and refreshed in the background; everything else is a quick call with a short timeout.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// the desk folder: TRADER_ROOT, else the plugin's data dir when installed as a plugin, else this repo
const ROOT = process.env.TRADER_ROOT ?? process.env.CLAUDE_PLUGIN_DATA ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CACHE = path.join(ROOT, 'bridge', 'desk', 'status.json');
const BASE = process.env.TRADER_URL ?? `http://127.0.0.1:${process.env.PORT ?? 4317}`;
const get = async (p, ms = 800) => {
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

if (process.argv[2] === '--refresh-var') {
  const r = await get('risk', 60_000);
  if (r) {
    fs.mkdirSync(path.dirname(CACHE), { recursive: true });
    fs.writeFileSync(CACHE, JSON.stringify({ at: Date.now(), var95: r.var95, equity: r.equity }));
  }
  process.exit(0);
}

const k = (x) => (x == null ? '?' : Math.abs(x) >= 1e5 ? `${(x / 1e3).toFixed(0)}k` : x.toLocaleString('en-US', { maximumFractionDigits: 0 }));
const [accounts, route] = await Promise.all([get('accounts'), get('route/status')]);
if (!accounts) {
  process.stdout.write('desk: server offline (npm run dev)');
  process.exit(0);
}
const a = accounts.accounts.find((x) => x.accountId === accounts.active);
const s = a?.summary ?? {};
let cache = null;
try {
  cache = JSON.parse(fs.readFileSync(CACHE, 'utf8'));
} catch {
  /* none yet */
}
if (!cache || Date.now() - cache.at > 300_000) spawn(process.execPath, [fileURLToPath(import.meta.url), '--refresh-var'], { detached: true, stdio: 'ignore' }).unref();
const pnl = s.unrealizedPnl ?? 0;
const parts = [
  `${a?.account.name ?? '?'} $${k(s.equity)}`,
  `open ${pnl >= 0 ? '+' : '-'}$${k(Math.abs(pnl))}`,
  `${a?.positions?.length ?? 0} pos`,
  `VaR95 ${cache?.var95 != null ? `$${k(cache.var95)}` : '…'}`,
  route ? (route.killed ? 'KILLED' : 'armed') : 'route ?',
];
process.stdout.write(parts.join(' · '));
