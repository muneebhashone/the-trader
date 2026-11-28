import { liquidityModel } from '@trader/backtest';
import { Broker, DEFAULT_SETTINGS, RETAIL_SETTINGS } from '@trader/engine';
import type { MarketHub } from '@trader/data';
import {
  type Account,
  type AccountMode,
  type AccountSettings,
  type BrokerEvent,
  type Quote,
  computeStats,
  isMarketOpen,
  resolveInstrument,
  type Instrument,
  uid,
} from '@trader/shared';
import * as repo from './repo.ts';
import type { Bus } from './bus.ts';

export interface PositionView {
  symbol: string;
  side: 'long' | 'short';
  qty: number;
  avgPrice: number;
  mark: number;
  unrealizedPnl: number;
  margin: number;
  leverage: number;
  openedAt: number;
  tradeId: string;
  fees: number;
  swap: number;
  stopLoss?: number;
  takeProfit?: number;
  slOrderId?: string;
  tpOrderId?: string;
  initialRisk?: number;
  rNow?: number;
}

export class BrokerManager {
  brokers = new Map<string, Broker>();
  private runs = new Map<string, number>();
  private marketOpen = new Map<string, boolean>();
  private dirty = new Set<string>();
  private flushTimer: NodeJS.Timeout | null = null;
  private metaTimers = new Map<string, NodeJS.Timeout>();
  /** current wall clock in seconds (overridable for tests) */
  now = () => Date.now() / 1000;

  constructor(
    private hub: MarketHub,
    private bus: Bus,
    /** instrument resolver with live financing (FinancingService.resolve); falls back to the static catalog */
    private instrument: (symbol: string) => Instrument = resolveInstrument,
  ) {}

  /** keep real depth streaming for crypto symbols that are watched, held or have working orders */
  private bookStops = new Map<string, () => void>();
  syncBooks() {
    const want = new Set<string>();
    const add = (sym: string) => {
      const i = resolveInstrument(sym);
      if (i.market === 'crypto') want.add(i.symbol);
    };
    for (const s of this.hub.wantedSymbols()) add(s);
    for (const b of this.brokers.values()) {
      if (b.account.mode !== 'live') continue;
      for (const s of b.positions.keys()) add(s);
      for (const o of b.orders.values()) add(o.symbol);
    }
    for (const s of want) if (!this.bookStops.has(s)) this.bookStops.set(s, this.hub.subscribeBook(s, () => {}));
    for (const [s, stop] of this.bookStops) if (!want.has(s)) { stop(); this.bookStops.delete(s); }
  }

  /** symbols with open positions on any account (financing must be live for these) */
  positionSymbols(): string[] {
    return [...new Set([...this.brokers.values()].flatMap((b) => [...b.positions.keys()]))];
  }

  init() {
    let accounts = repo.listAccounts();
    if (!accounts.some((a) => a.mode === 'live')) this.create('Main', 'live', 10000, false);
    if (!accounts.some((a) => a.mode === 'replay')) this.create('Replay', 'replay', 10000, false);
    accounts = repo.listAccounts();
    for (const a of accounts) if (!this.brokers.has(a.id)) this.load(a);
    if (!repo.kvGet<string | null>('activeAccount', null)) repo.kvSet('activeAccount', accounts.find((a) => a.mode === 'live')!.id);
    // live brokers get usd conversion from the hub's latest quotes
  }

  /**
   * Average daily volume and daily volatility for market impact, from the last 20 complete daily bars.
   * Synchronous for the broker: a miss starts a background fetch and returns nothing this time (the
   * fill then has no impact, as before). Refreshed every 6 hours.
   */
  private liq = new Map<string, { at: number; v?: { adv: number; dailyVol: number }; loading?: boolean }>();
  private liquidity(symbol: string): { adv: number; dailyVol: number } | undefined {
    const now = Date.now();
    const hit = this.liq.get(symbol);
    if (hit && (hit.loading || now - hit.at < 6 * 3600_000)) return hit.v;
    this.liq.set(symbol, { at: now, v: hit?.v, loading: true });
    this.hub
      .getCandles(symbol, '1d', { limit: 40 })
      .then(({ candles }) => {
        const v = candles.length > 6 ? liquidityModel(candles)(Math.floor(now / 1000)) : undefined;
        this.liq.set(symbol, { at: Date.now(), v });
      })
      .catch(() => this.liq.set(symbol, { at: Date.now(), v: hit?.v }));
    return hit?.v;
  }

  private load(a: repo.AccountRow) {
    const meta = repo.kvGet<any>(`broker:${a.id}`, {});
    const settings: AccountSettings = { ...DEFAULT_SETTINGS, ...a.settings, defaultLeverage: { ...DEFAULT_SETTINGS.defaultLeverage, ...a.settings.defaultLeverage }, maxLeverage: { ...DEFAULT_SETTINGS.maxLeverage, ...a.settings.maxLeverage } };
    const account: Account = { id: a.id, name: a.name, mode: a.mode, startingBalance: a.startingBalance, balance: a.balance, createdAt: a.createdAt, settings };
    const b = new Broker(
      {
        account,
        orders: repo.activeOrders(a.id),
        positions: repo.loadPositions(a.id),
        openTrades: repo.openTrades(a.id),
        lastClosed: meta.lastClosed,
        nextRollover: meta.nextRollover ?? {},
        time: meta.time ?? 0,
        discipline: meta.discipline,
        algos: meta.algos,
      },
      {
        instrument: (sym) => this.instrument(sym),
        book: (sym) => this.hub.latestBook(sym),
        liquidity: (sym) => this.liquidity(sym),
        now: a.mode === 'live' ? () => this.now() : undefined,
        usdRate: (ccy) => {
          const d = this.hub.lastQuote(`${ccy}USD`) ?? this.hub.lastQuote(`${ccy}USDT`);
          if (d) return (d.bid + d.ask) / 2;
          const i = this.hub.lastQuote(`USD${ccy}`);
          if (i) return 2 / (i.bid + i.ask);
          return undefined;
        },
      },
    );
    this.runs.set(a.id, a.run);
    b.on((e) => this.handle(a.id, e));
    // seed live brokers with the latest known quotes (no matching on stale data)
    this.brokers.set(a.id, b);
    return b;
  }

  create(name: string, mode: AccountMode, balance: number, load = true, settings?: Partial<AccountSettings>) {
    const acc: repo.AccountRow = {
      id: uid('acc_'),
      name,
      mode,
      startingBalance: balance,
      balance,
      createdAt: Math.floor(Date.now() / 1000),
      settings: { ...RETAIL_SETTINGS, ...(settings ?? {}) },
      run: 0,
      archived: false,
    };
    repo.upsertAccount(acc);
    if (load) this.load(acc);
    return acc;
  }

  get(id: string) {
    const b = this.brokers.get(id);
    if (!b) throw new Error(`Unknown account ${id}`);
    return b;
  }

  run(id: string) {
    return this.runs.get(id) ?? 0;
  }

  replayAccountId() {
    return [...this.brokers.values()].find((b) => b.account.mode === 'replay')!.account.id;
  }

  liveBrokers() {
    return [...this.brokers.values()].filter((b) => b.account.mode === 'live');
  }

  // ------------------------------------------------------------ events

  private handle(accountId: string, e: BrokerEvent) {
    const run = this.run(accountId);
    switch (e.type) {
      case 'order':
        repo.upsertOrder(e.order);
        break;
      case 'fill':
        repo.insertFill(e.fill);
        this.bus.broadcast({ t: 'event', accountId, e });
        this.bus.emit('fill', { accountId, fill: e.fill, mode: this.brokers.get(accountId)?.account.mode, route: this.brokers.get(accountId)?.account.settings.route });
        break;
      case 'position':
        repo.savePosition(accountId, e.symbol, e.position);
        break;
      case 'trade':
        repo.upsertTrade(e.trade, run);
        break;
      case 'trade_opened':
        repo.upsertTrade(e.trade, run);
        this.bus.emit('trade_opened', { accountId, trade: e.trade });
        break;
      case 'trade_closed':
        repo.upsertTrade(e.trade, run);
        this.bus.broadcast({ t: 'event', accountId, e });
        this.bus.emit('trade_closed', { accountId, trade: e.trade });
        break;
      case 'balance':
        repo.setBalance(accountId, e.balance);
        repo.addLedger(accountId, this.brokers.get(accountId)?.now() ?? this.now(), e.reason, e.amount, e.balance, e.symbol);
        break;
      case 'margin_call':
      case 'liquidation':
      case 'notice':
      case 'algo':
        this.bus.broadcast({ t: 'event', accountId, e });
        break;
    }
    this.markDirty(accountId);
    // algo progress and the trading-rule counters change with these events. Write them now, in the same tick as
    // the fill they describe, so a crash can't restart an algo that forgot its fills or reset the daily limits.
    if (e.type === 'algo' || e.type === 'fill' || e.type === 'trade_opened' || e.type === 'trade_closed') this.saveMeta(accountId);
    else this.saveMetaSoon(accountId);
  }

  private saveMeta(accountId: string) {
    const t = this.metaTimers.get(accountId);
    if (t) {
      clearTimeout(t);
      this.metaTimers.delete(accountId);
    }
    const b = this.brokers.get(accountId);
    if (!b) return;
    const s = b.serialize();
    repo.kvSet(`broker:${accountId}`, { lastClosed: s.lastClosed, nextRollover: s.nextRollover, time: s.time, discipline: s.discipline, algos: s.algos });
  }

  private saveMetaSoon(accountId: string) {
    if (this.metaTimers.has(accountId)) return;
    this.metaTimers.set(
      accountId,
      setTimeout(() => {
        this.metaTimers.delete(accountId);
        this.saveMeta(accountId);
      }, 500),
    );
  }

  markDirty(accountId: string) {
    this.dirty.add(accountId);
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      for (const id of this.dirty) {
        this.bus.broadcast({ t: 'account', ...this.view(id) });
      }
      this.bus.emit('accounts_changed', [...this.dirty]);
      this.dirty.clear();
    }, 250);
  }

  // ------------------------------------------------------------ market data

  onLiveQuote(q: Quote) {
    const inst = resolveInstrument(q.symbol);
    const open = isMarketOpen(inst.session, this.now());
    const was = this.marketOpen.get(q.symbol);
    this.marketOpen.set(q.symbol, open);
    for (const b of this.liveBrokers()) {
      if (!open) {
        // keep the price for valuation/conversion, but don't match orders on closed-market quotes
        b.quotes.set(q.symbol, q);
        continue;
      }
      b.onQuote(was === false ? { ...q, kind: 'open' } : q);
      if (b.positions.has(q.symbol) || [...b.positions.values()].some((p) => resolveInstrument(p.symbol).quote !== 'USD')) this.markDirty(b.account.id);
    }
  }

  /** Symbols the live accounts need prices for (positions, orders, currency conversion). */
  symbolsInUse(): string[] {
    const s = new Set<string>();
    for (const b of this.liveBrokers()) {
      for (const p of b.positions.values()) s.add(p.symbol);
      for (const o of b.orders.values()) s.add(o.symbol);
    }
    for (const sym of [...s]) {
      const inst = resolveInstrument(sym);
      if (!['USD', 'USDT', 'USDC', 'USX'].includes(inst.quote)) {
        if (['EUR', 'GBP', 'AUD', 'NZD'].includes(inst.quote)) s.add(`${inst.quote}USD`);
        else s.add(`USD${inst.quote}`);
      }
    }
    return [...s];
  }

  // ------------------------------------------------------------ views

  view(id: string) {
    const b = this.get(id);
    const positions: PositionView[] = [...b.positions.values()].map((p) => {
      const sl = [...b.orders.values()].find((o) => o.symbol === p.symbol && o.kind === 'sl');
      const tp = [...b.orders.values()].find((o) => o.symbol === p.symbol && o.kind === 'tp');
      const tr = b.trades.get(p.tradeId);
      const u = b.unrealized(p);
      return {
        symbol: p.symbol,
        side: p.qty > 0 ? 'long' : 'short',
        qty: Math.abs(p.qty),
        avgPrice: p.avgPrice,
        mark: b.markPrice(p),
        unrealizedPnl: u,
        margin: b.positionMargin(p),
        leverage: p.leverage,
        openedAt: p.openedAt,
        tradeId: p.tradeId,
        fees: p.fees,
        swap: p.swap,
        stopLoss: sl?.stopPrice,
        takeProfit: tp?.price,
        slOrderId: sl?.id,
        tpOrderId: tp?.id,
        initialRisk: tr?.initialRisk,
        rNow: tr?.initialRisk ? (u + (tr?.pnl ?? 0)) / tr.initialRisk : undefined,
      };
    });
    return {
      accountId: id,
      account: { ...b.account, run: this.run(id) },
      summary: b.summary(),
      positions,
      orders: [...b.orders.values()],
      time: b.now(),
    };
  }

  // ------------------------------------------------------------ lifecycle

  reset(id: string, reason: string, balance?: number) {
    const b = this.get(id);
    const before = b.summary();
    const run = this.run(id);
    const trades = repo.queryTrades({ accountId: id, run });
    const stats = computeStats(trades, b.account.startingBalance);
    repo.addReset(id, Math.floor(Date.now() / 1000), reason || 'no reason given', before.balance, before.equity, {
      trades: stats.trades,
      winRate: stats.winRate,
      netPnl: stats.netPnl,
      maxDrawdown: stats.maxDrawdown,
      avgR: stats.avgR,
      flags: stats.flagCounts,
      run,
    });
    b.reset(balance);
    this.runs.set(id, run + 1);
    const row = repo.getAccount(id)!;
    repo.upsertAccount({ ...row, balance: b.account.balance, startingBalance: b.account.startingBalance, run: run + 1 });
    repo.clearPositions(id);
    repo.kvSet(`broker:${id}`, {});
    this.markDirty(id);
    return this.view(id);
  }

  updateSettings(id: string, patch: { name?: string; settings?: Partial<AccountSettings> }) {
    const b = this.get(id);
    if (patch.name) b.account.name = patch.name;
    if (patch.settings) {
      const s = patch.settings;
      b.account.settings = {
        ...b.account.settings,
        ...s,
        defaultLeverage: { ...b.account.settings.defaultLeverage, ...(s.defaultLeverage ?? {}) },
        maxLeverage: { ...b.account.settings.maxLeverage, ...(s.maxLeverage ?? {}) },
      };
    }
    const row = repo.getAccount(id)!;
    repo.upsertAccount({ ...row, name: b.account.name, settings: b.account.settings, balance: b.account.balance });
    this.markDirty(id);
    return this.view(id);
  }
}
