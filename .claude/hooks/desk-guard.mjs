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
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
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

/** Real-money routing patterns, checked against shell commands. */
export const ROUTE_PATTERNS = [
  [/TRADER_ROUTE_LIVE\s*=\s*1/, 'turns on live (real-money) routing'],
  [/OANDA_ENV\s*=\s*live/i, 'switches OANDA to the live environment'],
  [/\/api\/route\/(orders|rearm|limits|baseline|calibrate\/apply)\b/, 'calls a broker-bridge endpoint that sends orders or changes the safety state'],
  [/\btrader(\.ts)?\b.*\broute\s+(order|buy|sell|submit|rearm|limits\s+--|baseline|cancel)/, 'runs a `trader route` command that sends orders or changes the safety state'],
  [/\b(npm\s+run\s+-s\s+trader|npm\s+run\s+trader)\b.*\broute\s+(order|buy|sell|submit|rearm|limits\s+--|baseline|cancel)/, 'runs a `trader route` command that sends orders or changes the safety state'],
  [/\bcalibrate\b.*--apply/, 'applies a fitted cost calibration to the paper broker'],
];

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
    for (const [re, why] of ROUTE_PATTERNS)
      if (re.test(cmd))
        decide('deny', `Blocked by the desk guard: this command ${why}. Real-money routing, re-arming the kill switch and loosening limits are for the trader at their own terminal (or start Claude Code with TRADER_ALLOW_ROUTE=1). The kill switch (route_kill) is always available.`);
  }
}

process.exit(0);
