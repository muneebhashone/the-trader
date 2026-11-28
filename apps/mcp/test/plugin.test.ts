/** The Claude Code plugin in plugin/ is generated from the repo; it must be current and its MCP bundle must run alone. */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');

describe('Claude Code plugin', () => {
  it('plugin/ is up to date with the skills, hooks and MCP sources', () => {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build-plugin.mjs'), '--check'], { encoding: 'utf8' });
    expect(r.stderr + r.stdout).toMatch(/up to date/);
    expect(r.status).toBe(0);
  });

  it('carries no personal desk memory', () => {
    const files = fs.readdirSync(path.join(ROOT, 'plugin', 'skills'), { recursive: true }).map(String);
    expect(files.some((f) => f.split(/[\/]/).includes('desk'))).toBe(false);
  });

  it('the bundled MCP server starts with no node_modules around it and lists the desk tools', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-plugin-'));
    fs.copyFileSync(path.join(ROOT, 'plugin', 'mcp', 'trader-mcp.mjs'), path.join(dir, 'trader-mcp.mjs'));
    const child = spawn(process.execPath, ['trader-mcp.mjs'], { cwd: dir, env: { ...process.env, TRADER_ROOT: dir, TRADER_URL: 'http://127.0.0.1:9' } });
    const send = (m: unknown) => child.stdin.write(`${JSON.stringify(m)}\n`);
    let buf = '';
    const tools = await new Promise<string[]>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('no tools/list reply')), 20_000);
      child.stdout.on('data', (d) => {
        buf += d;
        for (const line of buf.split('\n')) {
          try {
            const m = JSON.parse(line);
            if (m.id === 2) {
              clearTimeout(t);
              resolve(m.result.tools.map((x: { name: string }) => x.name));
            }
          } catch { /* partial line */ }
        }
      });
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    });
    child.kill();
    expect(tools.length).toBeGreaterThan(40);
    for (const name of ['risk_book', 'risk_stress', 'research_run', 'exec_preview', 'exec_place', 'route_kill']) expect(tools).toContain(name);
  }, 30_000);
});
