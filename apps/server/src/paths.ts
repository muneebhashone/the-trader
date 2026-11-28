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
 * Coach desk. Same rule as apps/mcp/src/desk-files.ts and .claude/hooks/desk-brief.mjs.
 * This repository already has lessons.md, so the server keeps reading that folder.
 */
export function resolveDeskDir(root = ROOT): string {
  const legacy = path.join(root, '.claude', 'skills', 'trading-coach', 'desk');
  try {
    if (fs.existsSync(path.join(legacy, 'lessons.md')) || fs.existsSync(path.join(legacy, 'calls.json'))) return legacy;
  } catch { /* fall through to the bridge desk */ }
  return path.join(root, 'bridge', 'desk');
}

export const DESK_DIR = resolveDeskDir();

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
