/**
 * Coach desk files. Keep the starters and the folder rule in step with
 * apps/server/src/paths.ts and .claude/hooks/desk-brief.mjs.
 * A missing file is created. An existing file is left alone. Nothing here throws.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const STARTERS: Record<string, string> = {
  'lessons.md': '# Lessons\n\nOne line per miss: the date, the call, and what the miss taught.\n',
  'macro.md': 'Regime: rates, dollar, risk.\n',
  'README.md': '# Desk\n\nMarket memory for the coach. views.json and calls.json start empty. A missing file is created, not an error.\n',
  'views.json': '[]\n',
  'calls.json': '[]\n',
};

/** Legacy coach desk when this checkout already has one; otherwise the bridge desk the MCP uses. */
export function coachDeskDir(dataRoot: string): string {
  const legacy = path.join(dataRoot, '.claude', 'skills', 'trading-coach', 'desk');
  try {
    if (fs.existsSync(path.join(legacy, 'lessons.md')) || fs.existsSync(path.join(legacy, 'calls.json'))) return legacy;
  } catch { /* unreadable: use the bridge desk */ }
  return path.join(dataRoot, 'bridge', 'desk');
}

export function ensureCoachDesk(dir: string): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(dir, 'reports'), { recursive: true });
    for (const [name, body] of Object.entries(STARTERS)) {
      const file = path.join(dir, name);
      if (!fs.existsSync(file)) fs.writeFileSync(file, body);
    }
  } catch { /* a missing desk is created when it can be; it is never a failure */ }
}

export type DeskSource = 'TRADER_ROOT' | 'CLAUDE_PLUGIN_DATA' | 'repo' | 'home';

/** Walk parents for this repository. A bundled plugin must not treat its install path as the repo. */
export function findTraderRepo(start: string): string | null {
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

function envRoot(name: 'TRADER_ROOT' | 'CLAUDE_PLUGIN_DATA'): string | null {
  const raw = process.env[name];
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return path.resolve(trimmed);
}

function sameFolder(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Where this process keeps its own desk files.
 * TRADER_ROOT, else CLAUDE_PLUGIN_DATA, else this repo when `cwd` is inside it, else ~/.the-trader.
 * Blank or whitespace is unset. When both env vars name the same folder, the source is TRADER_ROOT.
 * File location is not a signal: a plugin checked out next to this repo must not score the developer desk.
 */
export function resolveDataRoot(cwd = process.cwd()): { root: string; source: DeskSource } {
  const trader = envRoot('TRADER_ROOT');
  const plugin = envRoot('CLAUDE_PLUGIN_DATA');
  if (trader && plugin && sameFolder(trader, plugin)) return { root: trader, source: 'TRADER_ROOT' };
  if (trader) return { root: trader, source: 'TRADER_ROOT' };
  if (plugin) return { root: plugin, source: 'CLAUDE_PLUGIN_DATA' };
  const repo = findTraderRepo(cwd);
  if (repo) return { root: repo, source: 'repo' };
  return { root: path.join(os.homedir(), '.the-trader'), source: 'home' };
}
