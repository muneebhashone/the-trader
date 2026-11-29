import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { DB_PATH } from './paths.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, mode TEXT NOT NULL, starting_balance REAL NOT NULL, balance REAL NOT NULL,
  created_at INTEGER NOT NULL, settings TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0, run INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS resets (
  id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL, time INTEGER NOT NULL, reason TEXT, final_balance REAL, final_equity REAL, stats TEXT
);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL, symbol TEXT NOT NULL, status TEXT NOT NULL, created_at REAL NOT NULL, updated_at REAL NOT NULL, json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS orders_acc ON orders(account_id, status);
CREATE TABLE IF NOT EXISTS fills (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL, order_id TEXT, trade_id TEXT, symbol TEXT NOT NULL, time REAL NOT NULL, json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS fills_trade ON fills(trade_id);
CREATE TABLE IF NOT EXISTS option_journal_fills (
  account_id TEXT NOT NULL, fill_id TEXT NOT NULL, run INTEGER NOT NULL, json TEXT NOT NULL,
  PRIMARY KEY(account_id, fill_id)
);
CREATE TABLE IF NOT EXISTS positions (
  account_id TEXT NOT NULL, symbol TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY(account_id, symbol)
);
CREATE TABLE IF NOT EXISTS trades (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL, symbol TEXT NOT NULL, status TEXT NOT NULL, mode TEXT NOT NULL,
  opened_at REAL NOT NULL, closed_at REAL, json TEXT NOT NULL, run INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS trades_acc ON trades(account_id, status, closed_at);
CREATE TABLE IF NOT EXISTS journal_notes (
  trade_id TEXT PRIMARY KEY, setup TEXT, reason TEXT, emotion INTEGER, lesson TEXT, notes TEXT, updated_at INTEGER
);
CREATE TABLE IF NOT EXISTS snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT, trade_id TEXT, kind TEXT, path TEXT NOT NULL, time INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS snapshots_trade ON snapshots(trade_id);
CREATE TABLE IF NOT EXISTS drawings (
  id TEXT PRIMARY KEY, symbol TEXT NOT NULL, json TEXT NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS drawings_sym ON drawings(symbol);
CREATE TABLE IF NOT EXISTS candles (
  symbol TEXT NOT NULL, tf TEXT NOT NULL, time INTEGER NOT NULL, o REAL, h REAL, l REAL, c REAL, v REAL, source TEXT,
  PRIMARY KEY(symbol, tf, time)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS lesson_progress (
  lesson_id TEXT PRIMARY KEY, status TEXT NOT NULL, started_at INTEGER, completed_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, data TEXT
);
CREATE TABLE IF NOT EXISTS coach_feedback (
  id TEXT PRIMARY KEY, trade_id TEXT, json TEXT NOT NULL, time INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY, value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL, time REAL NOT NULL, reason TEXT NOT NULL, amount REAL NOT NULL, balance REAL NOT NULL, symbol TEXT
);
CREATE TABLE IF NOT EXISTS route_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT, time REAL NOT NULL, venue TEXT, env TEXT, action TEXT NOT NULL, symbol TEXT,
  client_id TEXT, venue_order_id TEXT, ok INTEGER NOT NULL, request TEXT, response TEXT, error TEXT
);
CREATE INDEX IF NOT EXISTS route_audit_time ON route_audit(time);
CREATE TRIGGER IF NOT EXISTS route_audit_no_update BEFORE UPDATE ON route_audit BEGIN SELECT RAISE(ABORT, 'route_audit is append-only'); END;
CREATE TRIGGER IF NOT EXISTS route_audit_no_delete BEFORE DELETE ON route_audit BEGIN SELECT RAISE(ABORT, 'route_audit is append-only'); END;
CREATE TABLE IF NOT EXISTS trials_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT NOT NULL, strategy TEXT NOT NULL, kind TEXT NOT NULL,
  range_from REAL NOT NULL, range_to REAL NOT NULL, n INTEGER NOT NULL, sum REAL NOT NULL, sum_sq REAL NOT NULL, time REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS trials_ledger_key ON trials_ledger(key);
CREATE TABLE IF NOT EXISTS trials_ledger_configurations (ledger_id INTEGER PRIMARY KEY, configurations TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS trials_run_identity (fingerprint TEXT PRIMARY KEY, run_id TEXT NOT NULL, ledger_id INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS trials_run_identity_ledger_id ON trials_run_identity(ledger_id);
`;

let db: DatabaseSync | null = null;

export function openDb(file = DB_PATH): DatabaseSync {
  if (db) return db;
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = OFF;');
  db.exec(SCHEMA);
  return db;
}

export function closeDb() {
  db?.close();
  db = null;
}

export function tx<T>(fn: () => T): T {
  const d = openDb();
  d.exec('BEGIN');
  try {
    const r = fn();
    d.exec('COMMIT');
    return r;
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
}
