import type { OptionFill } from '@trader/engine';
import type { Account, Candle, Drawing, Fill, Order, Position, Trade, CoachFeedback } from '@trader/shared';
import { openDb, tx } from './db.ts';

const db = () => openDb();
const j = <T>(s: unknown): T => JSON.parse(String(s)) as T;

// ---------------------------------------------------------------- kv
export function kvGet<T>(key: string, fallback: T): T {
  const r = db().prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
  return r ? j<T>(r.value) : fallback;
}
export function kvSet(key: string, value: unknown) {
  db().prepare('INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
}

// ---------------------------------------------------------------- accounts
export interface AccountRow extends Account {
  run: number;
  archived: boolean;
}
function rowToAccount(r: any): AccountRow {
  return {
    id: r.id,
    name: r.name,
    mode: r.mode,
    startingBalance: r.starting_balance,
    balance: r.balance,
    createdAt: r.created_at,
    settings: j(r.settings),
    run: r.run,
    archived: !!r.archived,
  };
}
export function listAccounts(includeArchived = false): AccountRow[] {
  return (db().prepare(`SELECT * FROM accounts ${includeArchived ? '' : 'WHERE archived = 0'} ORDER BY created_at`).all() as any[]).map(rowToAccount);
}
export function getAccount(id: string): AccountRow | undefined {
  const r = db().prepare('SELECT * FROM accounts WHERE id = ?').get(id);
  return r ? rowToAccount(r) : undefined;
}
export function upsertAccount(a: Account & { run?: number; archived?: boolean }) {
  db()
    .prepare(
      `INSERT INTO accounts(id, name, mode, starting_balance, balance, created_at, settings, archived, run) VALUES(?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name, mode=excluded.mode, starting_balance=excluded.starting_balance, balance=excluded.balance,
       settings=excluded.settings, archived=excluded.archived, run=excluded.run`,
    )
    .run(a.id, a.name, a.mode, a.startingBalance, a.balance, a.createdAt, JSON.stringify(a.settings), a.archived ? 1 : 0, a.run ?? 0);
}
export function setBalance(id: string, balance: number) {
  db().prepare('UPDATE accounts SET balance = ? WHERE id = ?').run(balance, id);
}

export function addReset(accountId: string, time: number, reason: string, finalBalance: number, finalEquity: number, stats: unknown) {
  db().prepare('INSERT INTO resets(account_id, time, reason, final_balance, final_equity, stats) VALUES(?,?,?,?,?,?)').run(accountId, time, reason, finalBalance, finalEquity, JSON.stringify(stats));
}
export function listResets(accountId?: string) {
  const rows = (accountId ? db().prepare('SELECT * FROM resets WHERE account_id = ? ORDER BY time DESC').all(accountId) : db().prepare('SELECT * FROM resets ORDER BY time DESC').all()) as any[];
  return rows.map((r) => ({ id: r.id, accountId: r.account_id, time: r.time, reason: r.reason, finalBalance: r.final_balance, finalEquity: r.final_equity, stats: r.stats ? j(r.stats) : null }));
}

// ---------------------------------------------------------------- orders / fills / positions
export function upsertOrder(o: Order) {
  db()
    .prepare(
      `INSERT INTO orders(id, account_id, symbol, status, created_at, updated_at, json) VALUES(?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET status=excluded.status, updated_at=excluded.updated_at, json=excluded.json`,
    )
    .run(o.id, o.accountId, o.symbol, o.status, o.createdAt, o.updatedAt, JSON.stringify(o));
}
export function activeOrders(accountId: string): Order[] {
  return (db().prepare("SELECT json FROM orders WHERE account_id = ? AND status IN ('open','pending')").all(accountId) as any[]).map((r) => j<Order>(r.json));
}
export function orderHistory(accountId: string, limit = 200): Order[] {
  return (db().prepare('SELECT json FROM orders WHERE account_id = ? ORDER BY updated_at DESC LIMIT ?').all(accountId, limit) as any[]).map((r) => j<Order>(r.json));
}
export function insertFill(f: Fill) {
  db().prepare('INSERT OR REPLACE INTO fills(id, account_id, order_id, trade_id, symbol, time, json) VALUES(?,?,?,?,?,?,?)').run(f.id, f.accountId, f.orderId, f.tradeId, f.symbol, f.time, JSON.stringify(f));
}
export function fillsForTrade(tradeId: string): Fill[] {
  return (db().prepare('SELECT json FROM fills WHERE trade_id = ? ORDER BY time').all(tradeId) as any[]).map((r) => j<Fill>(r.json));
}
export function recentFills(accountId: string, limit = 200): Fill[] {
  return (db().prepare('SELECT json FROM fills WHERE account_id = ? ORDER BY time DESC LIMIT ?').all(accountId, limit) as any[]).map((r) => j<Fill>(r.json));
}
export function savePosition(accountId: string, symbol: string, p: Position | null) {
  if (p) db().prepare('INSERT INTO positions(account_id, symbol, json) VALUES(?,?,?) ON CONFLICT(account_id, symbol) DO UPDATE SET json = excluded.json').run(accountId, symbol, JSON.stringify(p));
  else db().prepare('DELETE FROM positions WHERE account_id = ? AND symbol = ?').run(accountId, symbol);
}
export function loadPositions(accountId: string): Position[] {
  return (db().prepare('SELECT json FROM positions WHERE account_id = ?').all(accountId) as any[]).map((r) => j<Position>(r.json));
}
export function clearPositions(accountId: string) {
  db().prepare('DELETE FROM positions WHERE account_id = ?').run(accountId);
}

// ---------------------------------------------------------------- trades
export function upsertTrade(t: Trade, run: number) {
  db()
    .prepare(
      `INSERT INTO trades(id, account_id, symbol, status, mode, opened_at, closed_at, json, run) VALUES(?,?,?,?,?,?,?,?,?)
       ON CONFLICT(id) DO UPDATE SET status=excluded.status, closed_at=excluded.closed_at, json=excluded.json`,
    )
    .run(t.id, t.accountId, t.symbol, t.status, t.mode, t.openedAt, t.closedAt ?? null, JSON.stringify(t), run);
}
export function getTrade(id: string): (Trade & { run: number }) | undefined {
  const r = db().prepare('SELECT json, run FROM trades WHERE id = ?').get(id) as any;
  return r ? { ...j<Trade>(r.json), run: r.run } : undefined;
}
export interface TradeQuery {
  accountId?: string;
  symbol?: string;
  status?: 'open' | 'closed';
  mode?: 'live' | 'replay';
  since?: number;
  run?: number;
  limit?: number;
}
export function queryTrades(q: TradeQuery = {}): (Trade & { run: number })[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (q.accountId) (where.push('account_id = ?'), args.push(q.accountId));
  if (q.symbol) (where.push('symbol = ?'), args.push(q.symbol));
  if (q.status) (where.push('status = ?'), args.push(q.status));
  if (q.mode) (where.push('mode = ?'), args.push(q.mode));
  if (q.since !== undefined) (where.push('opened_at >= ?'), args.push(q.since));
  if (q.run !== undefined) (where.push('run = ?'), args.push(q.run));
  const sql = `SELECT json, run FROM trades ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY COALESCE(closed_at, opened_at) DESC LIMIT ?`;
  args.push(q.limit ?? 1000);
  return (db().prepare(sql).all(...args) as any[]).map((r) => ({ ...j<Trade>(r.json), run: r.run }));
}
export function openTrades(accountId: string): Trade[] {
  return queryTrades({ accountId, status: 'open' });
}

// ---------------------------------------------------------------- journal
export interface JournalNote {
  tradeId: string;
  setup?: string;
  reason?: string;
  emotion?: number;
  lesson?: string;
  notes?: string;
  updatedAt?: number;
}
export function getNote(tradeId: string): JournalNote | undefined {
  const r = db().prepare('SELECT * FROM journal_notes WHERE trade_id = ?').get(tradeId) as any;
  return r ? { tradeId: r.trade_id, setup: r.setup ?? undefined, reason: r.reason ?? undefined, emotion: r.emotion ?? undefined, lesson: r.lesson ?? undefined, notes: r.notes ?? undefined, updatedAt: r.updated_at } : undefined;
}
export function allNotes(): Map<string, JournalNote> {
  const m = new Map<string, JournalNote>();
  for (const r of db().prepare('SELECT * FROM journal_notes').all() as any[]) m.set(r.trade_id, { tradeId: r.trade_id, setup: r.setup ?? undefined, reason: r.reason ?? undefined, emotion: r.emotion ?? undefined, lesson: r.lesson ?? undefined, notes: r.notes ?? undefined });
  return m;
}
export function saveNote(n: JournalNote) {
  db()
    .prepare(
      `INSERT INTO journal_notes(trade_id, setup, reason, emotion, lesson, notes, updated_at) VALUES(?,?,?,?,?,?,?)
       ON CONFLICT(trade_id) DO UPDATE SET setup=excluded.setup, reason=excluded.reason, emotion=excluded.emotion, lesson=excluded.lesson, notes=excluded.notes, updated_at=excluded.updated_at`,
    )
    .run(n.tradeId, n.setup ?? null, n.reason ?? null, n.emotion ?? null, n.lesson ?? null, n.notes ?? null, Math.floor(Date.now() / 1000));
}

// ---------------------------------------------------------------- snapshots
export function addSnapshot(tradeId: string | null, kind: string, file: string) {
  db().prepare('INSERT INTO snapshots(trade_id, kind, path, time) VALUES(?,?,?,?)').run(tradeId, kind, file, Math.floor(Date.now() / 1000));
}
export function snapshotsFor(tradeId: string): { kind: string; path: string; time: number }[] {
  return db().prepare('SELECT kind, path, time FROM snapshots WHERE trade_id = ? ORDER BY time').all(tradeId) as any[];
}

// ---------------------------------------------------------------- drawings
export function drawingsFor(symbol: string): Drawing[] {
  return (db().prepare('SELECT json FROM drawings WHERE symbol = ?').all(symbol) as any[]).map((r) => j<Drawing>(r.json));
}
export function allDrawings(): Drawing[] {
  return (db().prepare('SELECT json FROM drawings').all() as any[]).map((r) => j<Drawing>(r.json));
}
export function saveDrawing(d: Drawing) {
  db().prepare('INSERT INTO drawings(id, symbol, json, updated_at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET json=excluded.json, symbol=excluded.symbol, updated_at=excluded.updated_at').run(d.id, d.symbol, JSON.stringify(d), Date.now());
}
export function deleteDrawing(id: string) {
  db().prepare('DELETE FROM drawings WHERE id = ?').run(id);
}

// ---------------------------------------------------------------- candle cache
export function cachePut(symbol: string, tf: string, source: string, candles: Candle[]) {
  const d = db();
  const st = d.prepare('INSERT OR REPLACE INTO candles(symbol, tf, time, o, h, l, c, v, source) VALUES(?,?,?,?,?,?,?,?,?)');
  d.exec('BEGIN');
  try {
    for (const c of candles) st.run(symbol, tf, c.time, c.open, c.high, c.low, c.close, c.volume, source);
    d.exec('COMMIT');
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
}
export function cacheGet(symbol: string, tf: string, range: { from?: number; to?: number; limit: number }): Candle[] {
  const map = (r: any): Candle => ({ time: r.time, open: r.o, high: r.h, low: r.l, close: r.c, volume: r.v });
  if (range.from !== undefined) {
    return (db().prepare('SELECT * FROM candles WHERE symbol = ? AND tf = ? AND time >= ? AND time <= ? ORDER BY time ASC LIMIT ?').all(symbol, tf, range.from, range.to ?? 1e12, range.limit) as any[]).map(map);
  }
  const rows = db().prepare('SELECT * FROM candles WHERE symbol = ? AND tf = ? AND time <= ? ORDER BY time DESC LIMIT ?').all(symbol, tf, range.to ?? 1e12, range.limit) as any[];
  return rows.map(map).reverse();
}

// ---------------------------------------------------------------- lessons
export interface LessonProgress {
  lessonId: string;
  status: 'started' | 'completed';
  startedAt?: number;
  completedAt?: number;
  attempts: number;
  data?: unknown;
}
export function allProgress(): LessonProgress[] {
  return (db().prepare('SELECT * FROM lesson_progress').all() as any[]).map((r) => ({
    lessonId: r.lesson_id,
    status: r.status,
    startedAt: r.started_at ?? undefined,
    completedAt: r.completed_at ?? undefined,
    attempts: r.attempts,
    data: r.data ? j(r.data) : undefined,
  }));
}
export function saveProgress(p: LessonProgress) {
  db()
    .prepare(
      `INSERT INTO lesson_progress(lesson_id, status, started_at, completed_at, attempts, data) VALUES(?,?,?,?,?,?)
       ON CONFLICT(lesson_id) DO UPDATE SET status=excluded.status, started_at=COALESCE(lesson_progress.started_at, excluded.started_at), completed_at=excluded.completed_at, attempts=excluded.attempts, data=excluded.data`,
    )
    .run(p.lessonId, p.status, p.startedAt ?? null, p.completedAt ?? null, p.attempts, p.data === undefined ? null : JSON.stringify(p.data));
}

// ---------------------------------------------------------------- coach feedback
export function saveFeedback(f: CoachFeedback) {
  db().prepare('INSERT OR REPLACE INTO coach_feedback(id, trade_id, json, time) VALUES(?,?,?,?)').run(f.id, f.tradeId, JSON.stringify(f), Date.now());
}
export function feedbackFor(tradeId: string): CoachFeedback[] {
  return (db().prepare('SELECT json FROM coach_feedback WHERE trade_id = ? ORDER BY time').all(tradeId) as any[]).map((r) => j<CoachFeedback>(r.json));
}
export function allFeedback(): CoachFeedback[] {
  return (db().prepare('SELECT json FROM coach_feedback ORDER BY time DESC').all() as any[]).map((r) => j<CoachFeedback>(r.json));
}

// ---------------------------------------------------------------- ledger
export function addLedger(accountId: string, time: number, reason: string, amount: number, balance: number, symbol?: string) {
  db().prepare('INSERT INTO ledger(account_id, time, reason, amount, balance, symbol) VALUES(?,?,?,?,?,?)').run(accountId, time, reason, amount, balance, symbol ?? null);
}
export function ledger(accountId: string, limit = 300) {
  return db().prepare('SELECT time, reason, amount, balance, symbol FROM ledger WHERE account_id = ? ORDER BY id DESC LIMIT ?').all(accountId, limit) as any[];
}

// ---------------------------------------------------------------- multiple-testing ledger
/** Every optimisation / walk-forward ever run, so later runs on the same data deflate against all of them. */
export interface TrialsRow {
  key: string;
  strategy: string;
  kind: string;
  from: number;
  to: number;
  n: number;
  sum: number;
  sumSq: number;
  time: number;
}
type TrialConfigurations = import('@trader/backtest').Params[];

function insertTrials(r: TrialsRow, configurations?: TrialConfigurations) {
  const result = db()
    .prepare('INSERT INTO trials_ledger(key, strategy, kind, range_from, range_to, n, sum, sum_sq, time) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(r.key, r.strategy, r.kind, r.from, r.to, r.n, r.sum, r.sumSq, r.time);
  if (configurations?.length === r.n) db().prepare('INSERT INTO trials_ledger_configurations VALUES(?,?)').run(result.lastInsertRowid, JSON.stringify(configurations));
  return result.lastInsertRowid;
}
export function addTrials(r: TrialsRow, configurations?: TrialConfigurations) {
  if (r.n > 0) tx(() => insertTrials(r, configurations));
}

export type TrialContributor = TrialsRow & { id: number; runId: string | null; configurations?: string | null };
export function trialsFor(key?: string, explain = false): TrialContributor[] {
  const columns = 'l.id, i.run_id AS runId, l.key, l.strategy, l.kind, l.range_from AS "from", l.range_to AS "to", l.n, l.sum, l.sum_sq AS sumSq, l.time';
  const sql = `SELECT ${columns}${explain ? ', c.configurations' : ''} FROM trials_ledger l
    LEFT JOIN trials_run_identity i ON l.id = i.ledger_id ${explain ? 'LEFT JOIN trials_ledger_configurations c ON l.id = c.ledger_id' : ''}
    ${key ? 'WHERE l.key = ?' : ''} ORDER BY l.id`;
  return (key ? db().prepare(sql).all(key) : db().prepare(sql).all()) as unknown as TrialContributor[];
}

/** Identity and its ledger row are committed atomically, including across server processes. */
export function trialIdentity(fingerprint: string): (TrialsRow & { id: number; runId: string }) | undefined {
  return db().prepare('SELECT l.id, i.run_id AS runId, l.key, l.strategy, l.kind, l.range_from AS "from", l.range_to AS "to", l.n, l.sum, l.sum_sq AS sumSq, l.time FROM trials_run_identity i JOIN trials_ledger l ON l.id = i.ledger_id WHERE i.fingerprint = ?').get(fingerprint) as unknown as (TrialsRow & { id: number; runId: string }) | undefined;
}
export function addUniqueTrials(r: TrialsRow, fingerprint: string, runId: string, configurations?: TrialConfigurations): string | undefined {
  return tx(() => {
    const existing = trialIdentity(fingerprint);
    if (existing) return existing.runId;
    const ledgerId = insertTrials(r, configurations);
    db().prepare('INSERT INTO trials_run_identity(fingerprint, run_id, ledger_id) VALUES(?,?,?)').run(fingerprint, runId, ledgerId);
    return undefined;
  });
}


export function insertOptionJournalFill(accountId: string, run: number, fill: OptionFill) {
  db().prepare('INSERT OR IGNORE INTO option_journal_fills(account_id, fill_id, run, json) VALUES(?,?,?,?)').run(accountId, fill.id, run, JSON.stringify(fill));
}

export function optionJournalFills(accountId: string) {
  const rows = db().prepare('SELECT run, json FROM option_journal_fills WHERE account_id = ? ORDER BY rowid').all(accountId);
  return rows.map(r => ({ run: Number(r.run), fill: j<OptionFill>(r.json) }));
}

export function resetLedgerTimes(accountId: string) {
  return db().prepare("SELECT time FROM ledger WHERE account_id = ? AND reason = 'reset' ORDER BY id").all(accountId).map(r => Number(r.time));
}
