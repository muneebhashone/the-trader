import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const GUARD = path.resolve(__dirname, '../../../.claude/hooks/desk-guard.mjs');

function guard(ev: unknown, env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [GUARD], { input: JSON.stringify(ev), encoding: 'utf8', env: { ...process.env, TRADER_ALLOW_ROUTE: '', TRADER_DESK_AUTOCONFIRM: '', ...env } });
  expect(r.status).toBe(0);
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
}
const bash = (command: string) => ({ tool_name: 'Bash', tool_input: { command } });

describe('desk guard (PreToolUse hook)', () => {
  it('blocks every real-money path from the shell', () => {
    for (const cmd of [
      'TRADER_ROUTE_LIVE=1 npm run dev',
      'OANDA_ENV=live npm start',
      'curl -X POST http://127.0.0.1:4317/api/route/orders -d "{}"',
      'curl -X POST http://127.0.0.1:4317/api/route/rearm',
      'curl -X PUT http://127.0.0.1:4317/api/route/limits -d "{}"',
      'npm run -s trader -- route rearm',
      'npm run -s trader -- route order SPY buy 10',
      'npm run -s trader -- route limits --max-order-usd 1000000',
      'npm run -s trader -- route micro-live --apply',
      'npm run -s trader -- calibrate --apply',
    ])
      expect(guard(bash(cmd))?.permissionDecision, cmd).toBe('deny');
  });

  it('lets read-only desk commands through', () => {
    for (const cmd of ['npm run -s trader -- route status', 'npm run -s trader -- route reconcile', 'npm run -s trader -- calibrate', 'curl http://127.0.0.1:4317/api/route/status', 'npx vitest run'])
      expect(guard(bash(cmd)), cmd).toBeNull();
  });

  it('does not block commands that only mention routing (docs, greps, commits)', () => {
    for (const cmd of [
      "python - <<'EOF'\ns = s.replace('x', 'set TRADER_ROUTE_LIVE=1 to go live')\nEOF",
      'grep -rn "/api/route/orders" apps/server/src',
      'git commit -m "guard blocks TRADER_ROUTE_LIVE=1 and route rearm"',
      'curl -s http://127.0.0.1:4317/api/route/limits',
    ])
      expect(guard(bash(cmd)), cmd).toBeNull();
  });

  it('still catches routing chained after other commands', () => {
    for (const cmd of ['cd repo && TRADER_ROUTE_LIVE=1 npm start', 'export TRADER_ROUTE_LIVE=1', 'echo hi; curl -X POST localhost:4317/api/route/rearm', 'curl -X PUT localhost:4317/api/route/limits -d "{}"'])
      expect(guard(bash(cmd))?.permissionDecision, cmd).toBe('deny');
  });

  it('TRADER_ALLOW_ROUTE=1 hands routing back to the human who started the session', () => {
    expect(guard(bash('npm run -s trader -- route rearm'), { TRADER_ALLOW_ROUTE: '1' })).toBeNull();
  });

  it('asks before a paper order, unless autoconfirm is on', () => {
    expect(guard({ tool_name: 'mcp__trader__exec_place', tool_input: { token: 'abc' } })?.permissionDecision).toBe('ask');
    expect(guard({ tool_name: 'mcp__trader__exec_place', tool_input: { token: 'abc' } }, { TRADER_DESK_AUTOCONFIRM: '1' })).toBeNull();
  });

  it('never stands between Claude and the kill switch', () => {
    expect(guard({ tool_name: 'mcp__trader__route_kill', tool_input: {} })).toBeNull();
  });
});
