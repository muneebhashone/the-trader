import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = process.env.TRADER_ROOT ?? path.resolve(here, '../../..');
export const DATA_DIR = path.join(ROOT, 'data');
export const DB_PATH = process.env.TRADER_DB ?? path.join(DATA_DIR, 'trader.db');
export const BRIDGE_DIR = path.join(ROOT, 'bridge');
export const SNAPSHOT_DIR = path.join(BRIDGE_DIR, 'snapshots');
export const INBOX_DIR = path.join(BRIDGE_DIR, 'coach-inbox');
export const STATE_FILE = path.join(BRIDGE_DIR, 'state.json');
/**
 * Coach desk under a data root. Same rule as apps/mcp/src/desk-files.ts and .claude/hooks/desk-brief.mjs.
 * This repository already has lessons.md, so the server's own desk stays that folder.
 * A request may name another root: the shared server then scores that desk, not this one.
 */
export function resolveDeskDir(root = ROOT): string {
  const legacy = path.join(root, '.claude', 'skills', 'trading-coach', 'desk');
  try {
    if (fs.existsSync(path.join(legacy, 'lessons.md')) || fs.existsSync(path.join(legacy, 'calls.json'))) return legacy;
  } catch { /* fall through to the bridge desk */ }
  return path.join(root, 'bridge', 'desk');
}

export const DESK_DIR = resolveDeskDir();

function queryOne(value: unknown): string {
  const picked = Array.isArray(value) ? value[0] : value;
  return typeof picked === 'string' ? picked : '';
}

/**
 * Which folder /api/desk scores. A caller deskDir wins. A caller root uses the coach-desk rule.
 * Neither means this process's own desk. deskSource is echoed when the caller named one.
 */
export function resolveRequestedDesk(query: { deskDir?: unknown; root?: unknown; deskSource?: unknown } = {}): { dir: string; source: string } {
  const named = queryOne(query.deskSource);
  const deskDir = queryOne(query.deskDir);
  const root = queryOne(query.root);
  if (deskDir) return { dir: path.resolve(deskDir), source: named || 'deskDir' };
  if (root) return { dir: resolveDeskDir(path.resolve(root)), source: named || 'root' };
  return { dir: DESK_DIR, source: named || 'server' };
}

/** One line on the snapshot so the model can see whose desk was scored. */
export function deskSourceNote(source: string): string {
  switch (source) {
    case 'TRADER_ROOT':
      return "Scored the coach desk under TRADER_ROOT. The plugin sets TRADER_ROOT for its own MCP server to the plugin's data folder (CLAUDE_PLUGIN_DATA), so it is not in your shell; the path is the one shown.";
    case 'CLAUDE_PLUGIN_DATA':
      return 'Scored the coach desk under CLAUDE_PLUGIN_DATA.';
    case 'repo':
      return "Scored this repo's coach desk because the working directory is this repo.";
    case 'home':
      return 'Scored ~/.the-trader. The working directory is not this repo.';
    case 'deskDir':
      return 'Scored the deskDir the caller passed.';
    case 'root':
      return 'Scored the coach desk under the root the caller passed.';
    default:
      return "Scored the server's own coach desk.";
  }
}

const DESK_STARTERS: Record<string, string> = {
  'lessons.md': '# Lessons\n\nOne line per miss: the date, the call, and what the miss taught.\n',
  'macro.md': 'Regime: rates, dollar, risk.\n',
  'README.md': '# Desk\n\nMarket memory for the coach. views.json and calls.json start empty. A missing file is created, not an error.\n',
  'views.json': '[]\n',
  'calls.json': '[]\n',
};

/** Create the coach files when they are missing. Never overwrite, never throw. */
export function ensureCoachDesk(dir = DESK_DIR): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(path.join(dir, 'reports'), { recursive: true });
    for (const [name, body] of Object.entries(DESK_STARTERS)) {
      const file = path.join(dir, name);
      if (!fs.existsSync(file)) fs.writeFileSync(file, body);
    }
  } catch { /* a missing desk is created when it can be; it is never a failure */ }
}
export const CONTENT_DIR = path.join(ROOT, 'content');
export const STRATEGY_DIR = path.join(ROOT, 'strategies');
export const CODE_ROOT = path.resolve(here, '../../..');
export const STRATEGY_DIRS = [...new Set([path.join(CODE_ROOT, 'strategies'), process.env.TRADER_STRATEGIES ?? path.join(process.env.TRADER_ROOT ?? path.join(os.homedir(), '.the-trader'), 'strategies')])];
export const WEB_DIST = path.join(ROOT, 'apps', 'web', 'dist');

export function ensureDirs() {
  for (const d of [DATA_DIR, SNAPSHOT_DIR, ...['annotations', 'missions', 'feedback', 'messages'].map((s) => path.join(INBOX_DIR, s))]) {
    fs.mkdirSync(d, { recursive: true });
  }
  ensureCoachDesk();
}
