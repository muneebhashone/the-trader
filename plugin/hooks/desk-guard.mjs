#!/usr/bin/env node
/**
 * PreToolUse guard for the trading desk. Claude Code enforces this whatever the model decides.
 *
 *  1. exec_place (a new paper order): ask the human, showing the exact order the preview checked.
 *     Set TRADER_DESK_AUTOCONFIRM=1 to let confirmed previews through without the extra prompt.
 *  2. Real money: deny any shell command that would route to a broker, re-arm the kill switch, loosen
 *     the pre-route limits or switch live routing on. Those are for a human at a terminal. Set
 *     TRADER_ALLOW_ROUTE=1 when starting Claude Code to allow them in that session.
 *  3. route_kill is always allowed. A kill switch that asks first is not a kill switch.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Pending confirmations live in <data root>/bridge/desk, the same folder the MCP writes.
// TRADER_ROOT, else CLAUDE_PLUGIN_DATA, else this repo when the working directory is this repo, else ~/.the-trader.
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
  if (trader && plugin && sameFolder(trader, plugin)) return trader;
  if (trader) return trader;
  if (plugin) return plugin;
  return findTraderRepo(cwd) ?? path.join(os.homedir(), '.the-trader');
}
const ROOT = traderDataRoot();
const decide = (permissionDecision, permissionDecisionReason) => {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason } }));
  process.exit(0);
};

let input = '';
for await (const chunk of process.stdin) input += chunk;
let ev;
try {
  ev = JSON.parse(input);
} catch {
  process.exit(0);
}
const name = ev.tool_name ?? '';
const args = ev.tool_input ?? {};

/**
 * Real-money routing, judged per shell segment (split on newlines, `;`, `&&`, `||`, `|`), so text that only
 * mentions these things (a doc being written, a grep, a commit message) is not blocked; running them is.
 */
const ENV_LIVE = /^(?:export\s+|set\s+|env\s+|\$env:)?(?:\w+=\S*\s+)*?(TRADER_ROUTE_LIVE\s*=\s*['"]?1|OANDA_ENV\s*=\s*['"]?live)/i;
const HTTP = /^(?:\w+=\S*\s+)*(curl|wget|http|https|irm|iwr|Invoke-RestMethod|Invoke-WebRequest)\b/i;
const ROUTE_WRITE = /\/api\/route\/(orders|rearm|baseline|calibrate\/apply)\b/;
const ROUTE_LIMITS_PUT = /\/api\/route\/limits\b/;
const PUT = /(-X\s*PUT|--request\s+PUT|-Method\s+Put)\b/i;
const CLI = /^(?:\w+=\S*\s+)*(npm\s+run\s+(?:-s\s+)?trader\b|npx\s+tsx\s+\S*cli\/src\/index\.ts|node\s+.*cli\/src\/index\.ts)/;
const CLI_ROUTE_WRITE = /\broute\s+(order|buy|sell|submit|rearm|baseline|cancel)\b|\broute\s+limits\s+--|\broute\s+micro-live\b.*--apply|\bcalibrate\b.*--apply/;

export function routeViolation(cmd) {
  for (const raw of String(cmd).split(/\r?\n|;|&&|\|\||\|/)) {
    const seg = raw.trim();
    if (!seg) continue;
    if (ENV_LIVE.test(seg)) return 'turns on live (real-money) routing';
    if (HTTP.test(seg) && (ROUTE_WRITE.test(seg) || (ROUTE_LIMITS_PUT.test(seg) && PUT.test(seg)))) return 'calls a broker-bridge endpoint that sends orders or changes the safety state';
    if (CLI.test(seg) && CLI_ROUTE_WRITE.test(seg)) return 'runs a `trader` command that sends orders, changes the safety state or applies a cost calibration';
  }
  return null;
}

if (/^mcp__.*trader.*__exec_place$/.test(name)) {
  if (process.env.TRADER_DESK_AUTOCONFIRM === '1') process.exit(0);
  let summary = `token ${args.token}`;
  try {
    const pending = JSON.parse(fs.readFileSync(path.join(ROOT, 'bridge', 'desk', 'pending.json'), 'utf8'));
    const p = pending.find((x) => x.token === args.token);
    if (p) summary = `${p.summary} (paper account; preview expires in ${Math.max(0, Math.round(p.expiresAt - Date.now() / 1000))}s)`;
    else summary = `token ${args.token}: no matching preview (expired or already used; the tool will refuse it)`;
  } catch {
    /* no pending file yet */
  }
  decide('ask', `Place paper order: ${summary}`);
}

if (name === 'Bash' || name === 'PowerShell') {
  const cmd = String(args.command ?? '');
  if (process.env.TRADER_ALLOW_ROUTE !== '1') {
    const why = routeViolation(cmd);
    if (why)
        decide('deny', `Blocked by the desk guard: this command ${why}. Real-money routing, re-arming the kill switch and loosening limits are for the trader at their own terminal (or start Claude Code with TRADER_ALLOW_ROUTE=1). The kill switch (route_kill) is always available.`);
  }
}

process.exit(0);
