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
export const DESK_DIR = path.join(ROOT, '.claude', 'skills', 'trading-coach', 'desk');
export const CONTENT_DIR = path.join(ROOT, 'content');
export const STRATEGY_DIR = path.join(ROOT, 'strategies');
export const CODE_ROOT = path.resolve(here, '../../..');
export const STRATEGY_DIRS = [...new Set([path.join(CODE_ROOT, 'strategies'), process.env.TRADER_STRATEGIES ?? path.join(process.env.TRADER_ROOT ?? path.join(os.homedir(), '.the-trader'), 'strategies')])];
export const WEB_DIST = path.join(ROOT, 'apps', 'web', 'dist');

export function ensureDirs() {
  for (const d of [DATA_DIR, SNAPSHOT_DIR, ...['annotations', 'missions', 'feedback', 'messages'].map((s) => path.join(INBOX_DIR, s))]) {
    fs.mkdirSync(d, { recursive: true });
  }
}
