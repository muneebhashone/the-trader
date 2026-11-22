import fs from 'node:fs';
import path from 'node:path';
import chokidar, { type FSWatcher } from 'chokidar';
import { type CoachAnnotation, type CoachFeedback, type CoachMessage, type Mission, formatTime, uid } from '@trader/shared';
import type { MarketHub } from '@trader/data';
import { INBOX_DIR, SNAPSHOT_DIR, STATE_FILE } from './paths.ts';
import * as repo from './repo.ts';
import type { Bus } from './bus.ts';
import type { BrokerManager } from './brokers.ts';
import type { ReplayManager } from './replay.ts';

export interface InboxError {
  file: string;
  error: string;
  time: number;
}

/** Shared folder between the app and the coach (Claude Code). */
export class Bridge {
  annotations = new Map<string, CoachAnnotation & { file: string }>();
  missions = new Map<string, Mission & { file: string }>();
  messages = new Map<string, CoachMessage & { file: string }>();
  errors: InboxError[] = [];
  clientState: any = {};
  private pending = new Map<string, { resolve: (file: string | null) => void; timer: NodeJS.Timeout }>();
  private watcher: FSWatcher | null = null;
  private stateTimer: NodeJS.Timeout | null = null;

  constructor(
    private bus: Bus,
    private brokers: BrokerManager,
    private replay: ReplayManager,
    private hub: MarketHub,
  ) {}

  start() {
    this.watcher = chokidar.watch(INBOX_DIR, {
      depth: 2,
      ignoreInitial: false,
      awaitWriteFinish: { stabilityThreshold: 250, pollInterval: 50 },
      ignored: (p: string) => path.basename(p).startsWith('_') || path.basename(p).startsWith('.'),
    });
    this.watcher.on('add', (f: string) => this.load(f));
    this.watcher.on('change', (f: string) => this.load(f));
    this.watcher.on('unlink', (f: string) => this.unload(f));
    this.bus.on('accounts_changed', () => this.writeStateSoon());
    this.bus.on('trade_opened', ({ trade }) => setTimeout(() => this.requestSnapshot(trade.symbol, trade.id, 'entry').catch(() => {}), 400));
    this.bus.on('trade_closed', ({ trade }) => setTimeout(() => this.requestSnapshot(trade.symbol, trade.id, 'exit').catch(() => {}), 400));
  }

  stop() {
    this.watcher?.close();
  }

  // ------------------------------------------------------------ inbox

  private kind(file: string): 'annotations' | 'missions' | 'feedback' | 'messages' | null {
    const rel = path.relative(INBOX_DIR, file).split(path.sep)[0];
    return ['annotations', 'missions', 'feedback', 'messages'].includes(rel) ? (rel as any) : null;
  }

  private fail(file: string, error: string) {
    this.errors = [{ file: path.relative(INBOX_DIR, file), error, time: Date.now() }, ...this.errors.filter((e) => e.file !== path.relative(INBOX_DIR, file))].slice(0, 50);
    this.bus.broadcast({ t: 'event', e: { type: 'notice', level: 'warn', message: `Coach file ${path.basename(file)}: ${error}` } });
  }

  private load(file: string) {
    if (!file.endsWith('.json')) return;
    const kind = this.kind(file);
    if (!kind) return;
    let data: any;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      return this.fail(file, `invalid JSON: ${(e as Error).message}`);
    }
    const items: any[] = Array.isArray(data) ? data : [data];
    const base = path.basename(file, '.json');
    this.errors = this.errors.filter((e) => e.file !== path.relative(INBOX_DIR, file));
    // drop previous items from this file
    for (const m of [this.annotations, this.missions, this.messages] as Map<string, any>[]) for (const [k, v] of m) if (v.file === file) m.delete(k);
    items.forEach((it, i) => {
      const id = String(it.id ?? (items.length > 1 ? `${base}-${i}` : base));
      try {
        if (kind === 'annotations') {
          if (!it.symbol || !it.type || !Array.isArray(it.points)) throw new Error('annotation needs symbol, type, points[]');
          this.annotations.set(id, { ...it, id, symbol: String(it.symbol).toUpperCase(), file });
        } else if (kind === 'missions') {
          for (const k of ['title', 'card', 'task', 'check']) if (!it[k]) throw new Error(`mission needs "${k}"`);
          this.missions.set(id, { track: 'Coach', order: 0, ...it, id, source: 'coach', file });
        } else if (kind === 'messages') {
          if (!it.body) throw new Error('message needs "body"');
          this.messages.set(id, { ...it, id, createdAt: it.createdAt ?? new Date(fs.statSync(file).mtimeMs).toISOString(), file });
        } else if (kind === 'feedback') {
          if (!it.tradeId || !it.summary) throw new Error('feedback needs tradeId and summary');
          if (!repo.getTrade(it.tradeId)) throw new Error(`unknown tradeId ${it.tradeId}`);
          repo.saveFeedback({ ...it, id } as CoachFeedback);
          this.bus.broadcast({ t: 'coach_feedback', feedback: { ...it, id } });
        }
      } catch (e) {
        this.fail(file, (e as Error).message);
      }
    });
    this.broadcastCoach();
  }

  private unload(file: string) {
    for (const m of [this.annotations, this.missions, this.messages] as Map<string, any>[]) for (const [k, v] of m) if (v.file === file) m.delete(k);
    this.broadcastCoach();
  }

  coachSnapshot() {
    const dismissed = new Set(repo.kvGet<string[]>('coach:dismissed', []));
    const read = new Set(repo.kvGet<string[]>('coach:read', []));
    const strip = <T extends { file: string }>(x: T) => {
      const { file, ...rest } = x;
      void file;
      return rest;
    };
    return {
      annotations: [...this.annotations.values()].filter((a) => !dismissed.has(a.id)).map(strip),
      missions: [...this.missions.values()].map(strip),
      messages: [...this.messages.values()].map((m) => ({ ...strip(m), read: read.has(m.id) })).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))),
      errors: this.errors,
    };
  }

  broadcastCoach() {
    this.bus.broadcast({ t: 'coach', ...this.coachSnapshot() });
    this.writeStateSoon();
  }

  dismissAnnotation(id: string) {
    const d = new Set(repo.kvGet<string[]>('coach:dismissed', []));
    d.add(id);
    repo.kvSet('coach:dismissed', [...d]);
    this.broadcastCoach();
  }

  markRead(id: string) {
    const r = new Set(repo.kvGet<string[]>('coach:read', []));
    r.add(id);
    repo.kvSet('coach:read', [...r]);
    this.broadcastCoach();
  }

  // ------------------------------------------------------------ snapshots

  requestSnapshot(symbol: string, tradeId: string | null, kind: string, timeoutMs = 8000): Promise<string | null> {
    if (!this.bus.clientCount) return Promise.resolve(null);
    const reqId = uid('snap_');
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        resolve(null);
      }, timeoutMs);
      this.pending.set(reqId, { resolve, timer });
      this.bus.broadcast({ t: 'snapshot_req', reqId, symbol, tradeId, kind });
    });
  }

  saveSnapshot(reqId: string | undefined, tradeId: string | null, kind: string, symbol: string, pngBase64: string): string {
    const name = `${tradeId ?? symbol}-${kind}-${Date.now()}.png`.replace(/[^A-Za-z0-9._-]/g, '_');
    const file = path.join(SNAPSHOT_DIR, name);
    fs.writeFileSync(file, Buffer.from(pngBase64.replace(/^data:image\/png;base64,/, ''), 'base64'));
    repo.addSnapshot(tradeId, kind, path.relative(path.dirname(SNAPSHOT_DIR), file).replace(/\\/g, '/'));
    if (reqId) {
      const p = this.pending.get(reqId);
      if (p) {
        clearTimeout(p.timer);
        this.pending.delete(reqId);
        p.resolve(file);
      }
    }
    return file;
  }

  /** no chart showed this symbol */
  snapshotUnavailable(reqId: string) {
    const p = this.pending.get(reqId);
    if (!p) return;
    // another client may still answer; only resolve if this was the only one
    if (this.bus.clientCount <= 1) {
      clearTimeout(p.timer);
      this.pending.delete(reqId);
      p.resolve(null);
    }
  }

  // ------------------------------------------------------------ state.json

  setClientState(s: any) {
    this.clientState = s ?? {};
    this.writeStateSoon();
  }

  writeStateSoon() {
    if (this.stateTimer) return;
    this.stateTimer = setTimeout(() => {
      this.stateTimer = null;
      try {
        this.writeState();
      } catch (e) {
        console.error('state.json write failed', e);
      }
    }, 1000);
  }

  buildState() {
    const activeId = this.clientState.activeAccountId ?? repo.kvGet<string>('activeAccount', '');
    let active: any = null;
    try {
      active = this.brokers.view(activeId);
    } catch {
      /* none */
    }
    const charts = (this.clientState.charts ?? []).map((c: any) => {
      const q = this.hub.lastQuote(c.symbol);
      return {
        ...c,
        bid: q?.bid,
        ask: q?.ask,
        last: q?.last,
        drawings: repo.drawingsFor(c.symbol).filter((d) => d.author !== 'coach'),
        coachAnnotations: [...this.annotations.values()].filter((a) => a.symbol === c.symbol).map((a) => a.id),
      };
    });
    const now = Math.floor(Date.now() / 1000);
    return {
      updatedAt: new Date().toISOString(),
      updatedAtPKT: formatTime(now),
      app: 'the-trader',
      hint: 'Query more with: npm run trader -- help',
      activeAccount: active && {
        id: active.accountId,
        name: active.account.name,
        mode: active.account.mode,
        run: active.account.run,
        summary: active.summary,
        positions: active.positions,
        orders: active.orders,
      },
      charts,
      activeChart: this.clientState.activeChart ?? 0,
      replay: this.replay.current,
      lesson: this.clientState.lesson ?? null,
      watchlist: repo.kvGet<string[]>('watchlist', []),
      feeds: this.hub.status(),
      coach: { annotations: this.annotations.size, missions: this.missions.size, messages: this.messages.size, inboxErrors: this.errors },
      clientConnected: this.bus.clientCount > 0,
    };
  }

  writeState() {
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.buildState(), null, 2));
    fs.renameSync(tmp, STATE_FILE);
  }
}
