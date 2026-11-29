import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const GUARD = path.resolve(__dirname, '../../../.claude/hooks/desk-guard.mjs');
const BRIEF = path.resolve(__dirname, '../../../.claude/hooks/desk-brief.mjs');

function guard(ev: unknown, env: Record<string, string> = {}, cwd?: string) {
  const r = spawnSync(process.execPath, [GUARD], { input: JSON.stringify(ev), encoding: 'utf8', cwd, env: { ...process.env, TRADER_ALLOW_ROUTE: '', TRADER_DESK_AUTOCONFIRM: '', ...env } });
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

  it('reads the pending order from the caller root, and from ~/.the-trader when that root is not this repo', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-hook-home-'));
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-hook-repo-'));
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-hook-else-'));
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'the-trader' }));
    const repoPending = path.join(repo, 'bridge', 'desk');
    fs.mkdirSync(repoPending, { recursive: true });
    fs.writeFileSync(path.join(repoPending, 'pending.json'), JSON.stringify([{ token: 'tok-repo', summary: 'REPO-DESK-ORDER', expiresAt: Math.floor(Date.now() / 1000) + 120 }]));
    const homePending = path.join(home, '.the-trader', 'bridge', 'desk');
    fs.mkdirSync(homePending, { recursive: true });
    fs.writeFileSync(path.join(homePending, 'pending.json'), JSON.stringify([{ token: 'tok-home', summary: 'HOME-DESK-ORDER', expiresAt: Math.floor(Date.now() / 1000) + 120 }]));
    const env = { TRADER_ROOT: '', CLAUDE_PLUGIN_DATA: '', USERPROFILE: home, HOME: home };
    const fromRepo = guard({ tool_name: 'mcp__trader__exec_place', tool_input: { token: 'tok-repo' } }, env, repo);
    expect(fromRepo?.permissionDecisionReason).toContain('REPO-DESK-ORDER');
    const fromHome = guard({ tool_name: 'mcp__trader__exec_place', tool_input: { token: 'tok-home' } }, env, elsewhere);
    expect(fromHome?.permissionDecisionReason).toContain('HOME-DESK-ORDER');
  });

  it('finds a preview the plugin MCP wrote under its own data folder, which the hook env does not name', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-hook-plug-'));
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-hook-else-'));
    const dir = path.join(home, '.claude', 'plugins', 'data', 'the-trader-inline', 'bridge', 'desk');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'pending.json'), JSON.stringify([{ token: 'tok-plug', summary: 'PLUGIN-DESK-ORDER', expiresAt: Math.floor(Date.now() / 1000) + 120 }]));
    const r = guard({ tool_name: 'mcp__plugin_the-trader_trader__exec_place', tool_input: { token: 'tok-plug' } }, { TRADER_ROOT: '', CLAUDE_PLUGIN_DATA: '', USERPROFILE: home, HOME: home }, elsewhere);
    expect(r?.permissionDecision).toBe('ask');
    expect(r?.permissionDecisionReason).toContain('PLUGIN-DESK-ORDER');
    expect(r?.permissionDecisionReason).toMatch(/AWAITING HUMAN CONFIRMATION/);
    expect(r?.permissionDecisionReason).not.toMatch(/expired or already used/);
  });
});

function brief(env: Record<string, string>) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, [BRIEF], { env: { ...process.env, ...env } });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(err || `desk-brief exited ${code}`))));
  });
}

function serve(desk: unknown, opts: { mode?: string; health?: unknown } = {}) {
  const mode = opts.mode ?? 'paper';
  const health = opts.health ?? { feeds: {} };
  return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    const server = http.createServer((req, res) => {
      const p = req.url?.split('?')[0];
      const body = p === '/api/desk' ? desk
        : p === '/api/accounts' ? { active: 'paper', accounts: [{ accountId: 'paper', account: { name: 'Paper', mode, settings: { rules: { enabled: false } } }, summary: { equity: 10000, unrealizedPnl: 0, freeMargin: 10000 }, positions: [], orders: [] }] }
        : p === '/api/health' ? health
        : p === '/api/route/status' ? { killed: false, venues: [] }
        : null;
      if (!body) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ url: `http://127.0.0.1:${port}`, close: () => new Promise((done) => server.close(() => done())) });
    });
  });
}

describe('desk brief (SessionStart hook)', () => {
  it('prints Desk contradictions when the snapshot has any, and stays quiet when it does not', async () => {
    const hit = await serve({
      calls: [],
      contradictions: [{ claim: 'US 10y above 5%', file: 'views.json', view: 'TLT', board: 'US10Y 4.94%', asOf: '2026-11-29T00:00:00.000Z' }],
    });
    const quiet = await serve({ calls: [], contradictions: [] });
    try {
      const out = await brief({ TRADER_URL: hit.url });
      expect(out).toContain('Desk contradictions: US 10y above 5% (views.json TLT) vs US10Y 4.94% as of 2026-11-29T00:00:00.000Z.');
      expect(await brief({ TRADER_URL: quiet.url })).not.toContain('Desk contradictions:');
    } finally {
      await hit.close();
      await quiet.close();
    }
  });

  it('does not print a contradictions line when the server is down', async () => {
    const out = await brief({ TRADER_URL: 'http://127.0.0.1:9' });
    expect(out).not.toContain('Desk contradictions:');
    expect(out).toMatch(/not running/);
  });

  it('calls a stored live account paper on live prices, and a replay account replay', async () => {
    const live = await serve({ calls: [] }, { mode: 'live' });
    const replay = await serve({ calls: [] }, { mode: 'replay' });
    try {
      const liveOut = await brief({ TRADER_URL: live.url });
      expect(liveOut).toContain('paper (live market data)');
      expect(liveOut).not.toContain('(live, paper)');
      const replayOut = await brief({ TRADER_URL: replay.url });
      expect(replayOut).toContain('(replay)');
      expect(replayOut).not.toContain('paper (live market data)');
    } finally {
      await live.close();
      await replay.close();
    }
  });

  it('prints an instrument the venue does not offer once, and does not call that a feed outage', async () => {
    const srv = await serve(
      { calls: [] },
      { health: { feeds: { providers: { oanda: { ok: true, active: true } }, unavailable: [{ source: 'oanda', status: 'unavailable', detail: 'USDPKR (USD_PKR is not offered)' }] } } },
    );
    try {
      const out = await brief({ TRADER_URL: srv.url });
      expect(out.match(/Not listed on OANDA/g)).toEqual(['Not listed on OANDA']);
      expect(out).toContain('(other feeds still quote them; each result names the venue it used): USDPKR (USD_PKR is not offered).');
      expect(out).not.toMatch(/Unavailable:/);
      expect(out).not.toMatch(/DOWN: oanda/);
    } finally {
      await srv.close();
    }
  });
});
