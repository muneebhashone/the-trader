import { expiryPayoff, type OptionFill, type OptionPosition } from '@trader/engine';
import { parseOption, type OptionContract } from '@trader/shared';
import * as repo from './repo.ts';
import { tx } from './db.ts';

/** Mark snapshots are optional: missing marks never become fabricated excursions. */
export interface OptionMarkSnapshot { time: number; marks: Record<string, number> }
type Leg = { symbol: string; contract: OptionContract; qty: number; remaining: number; price: number; openedAt: number; adjustment?: boolean };
type Event = { time: number; symbol: string; signed: number; price: number; multiplier: number };
type Package = { id: string; ticket?: string; underlying: string; expiry: number; openedAt: number; closedAt: number | null; legs: Leg[]; events: Event[]; realized: number; fees: number; entryFees: number; adjustedAt?: number; adjustments?: number };

/** Reconstruct packages FIFO from retained fills. Fill history is capped by the options book. */
export type JournalMark = { symbol: string; qty: number; mark: number | null };

export function optionsJournal(fills: OptionFill[], positions: JournalMark[], opts: { since?: number; reset?: number; marks?: OptionMarkSnapshot[]; windowSec?: number; retainedOnly?: boolean } = {}) {
  const packages: Package[] = [];
  const active = new Set<Package>();
  const warnings: string[] = [];
  const windowSec = opts.windowSec ?? 300;
  if (opts.retainedOnly !== false && fills.length >= 500) warnings.push('Options fill history is capped at 500; older openings and package results may be incomplete.');
  const ordered = [...fills].filter(f => f.time > (opts.reset ?? 0)).sort((a, b) => a.time - b.time);
  // a ticket that closes legs of a held structure adjusts it: legs that ticket opens join that structure
  const adjusting = new Map<string, Package>();
  for (const f of ordered) {
    const c = parseOption(f.symbol);
    if (!c || !(f.qty > 0)) { warnings.push(`Cannot reconstruct option fill ${f.id}.`); continue; }
    const sign = f.side === 'buy' ? 1 : -1;
    let left = f.qty;
    const candidates = [...active].flatMap(p => p.legs.filter(l => l.symbol === f.symbol && l.remaining * sign < 0).map(l => ({ p, l })));
    for (const { p, l } of candidates) {
      const qty = Math.min(left, Math.abs(l.remaining));
      if (!(qty > 0)) continue;
      l.remaining += sign * qty;
      if (Math.abs(l.remaining) < 1e-9) l.remaining = 0;
      p.realized += -sign * qty * c.multiplier * (f.price - l.price);
      p.fees += f.fee * qty / f.qty;
      p.events.push({ time: f.time, symbol: f.symbol, signed: sign * qty, price: f.price, multiplier: c.multiplier });
      if (f.packageId && p.ticket !== f.packageId) adjusting.set(f.packageId, p);
      left -= qty;
      if (p.legs.every(x => x.remaining === 0)) {
        p.closedAt = f.time;
        active.delete(p);
      }
    }
    if (left > 1e-9 && f.kind !== 'trade') { warnings.push(`Unmatched ${f.kind} fill ${f.id}; its opening is unavailable.`); continue; }
    if (left > 1e-9) {
      const adjusted = f.packageId ? adjusting.get(f.packageId) : undefined;
      if (adjusted && adjusted.closedAt === null) { adjusted.adjustedAt = f.time; adjusted.adjustments = (adjusted.adjustments ?? 0) + 1; }
      else if (adjusted) { adjusted.closedAt = null; active.add(adjusted); adjusted.adjustedAt = f.time; adjusted.adjustments = (adjusted.adjustments ?? 0) + 1; }
      let p = adjusted ?? [...active].find(x => x.underlying === c.underlying && x.closedAt === null && (f.packageId ? x.ticket === f.packageId : !x.ticket && (x.expiry === c.expiry || x.openedAt === f.time) && f.time - x.openedAt <= windowSec));
      if (!p) {
        p = { id: f.id, ticket: f.packageId, underlying: c.underlying, expiry: c.expiry, openedAt: f.time, closedAt: null, legs: [], events: [], realized: 0, fees: 0, entryFees: 0 };
        packages.push(p);
        active.add(p);
      }
      const fee = f.fee * left / f.qty;
      p.fees += fee; p.entryFees += fee;
      p.legs.push({ symbol: f.symbol, contract: c, qty: sign * left, remaining: sign * left, price: f.price, openedAt: f.time, ...(adjusted ? { adjustment: true } : {}) });
      p.events.push({ time: f.time, symbol: f.symbol, signed: sign * left, price: f.price, multiplier: c.multiplier });
    }
  }
  const live = new Map(positions.map(p => [p.symbol, p]));
  const reconstructed = new Map<string, number>();
  for (const p of packages) for (const l of p.legs) reconstructed.set(l.symbol, (reconstructed.get(l.symbol) ?? 0) + l.remaining);
  const mismatch = new Set([...new Set([...live.keys(), ...reconstructed.keys()])].filter(s => Math.abs((live.get(s)?.qty ?? 0) - (reconstructed.get(s) ?? 0)) > 1e-8));
  if (mismatch.size) warnings.push(`Incomplete fill history or reset boundary for ${[...mismatch].join(', ')}; open package marks are unknown.`);
  const trades = packages.filter(p => (p.closedAt ?? p.openedAt) >= (opts.since ?? 0)).map(p => {
    // 1R is the structure as first opened: legs added by a later adjustment are not part of it
    const atEntry: OptionPosition[] = p.legs.filter(l => !l.adjustment).map(l => ({ symbol: l.symbol, contract: l.contract, qty: l.qty, avgPrice: l.price, openedAt: l.openedAt, realized: 0, fees: 0 }));
    const payoff = expiryPayoff(atEntry, Math.max(...p.legs.map(l => l.contract.strike)));
    const risk = payoff.maxLossUsd === null ? null : Math.max(0, -payoff.maxLossUsd) + p.entryFees;
    const riskUsd = risk && risk > 0 ? risk : null;
    // after an adjustment, the structure still held has its own max loss: 1R restated on it (at each leg's own price)
    let restatedRiskUsd: number | null = null;
    if (p.adjustments) {
      const held: OptionPosition[] = p.legs.filter(l => Math.abs(l.remaining) > 1e-9).map(l => ({ symbol: l.symbol, contract: l.contract, qty: l.remaining, avgPrice: l.price, openedAt: l.openedAt, realized: 0, fees: 0 }));
      if (held.length) {
        const after = expiryPayoff(held, Math.max(...held.map(l => l.contract.strike)));
        restatedRiskUsd = after.maxLossUsd === null ? null : Math.max(0, -after.maxLossUsd) - Math.min(0, p.realized) + p.fees || null;
      }
    }
    let unrealized: number | null = 0;
    for (const l of p.legs) if (l.remaining) {
      const mark = live.get(l.symbol)?.mark;
      if (mark == null || !Number.isFinite(mark) || mismatch.has(l.symbol)) { unrealized = null; break; }
      unrealized += l.remaining * l.contract.multiplier * (mark - l.price);
    }
    const pnl = unrealized === null ? null : p.realized + unrealized - p.fees;
    const excursions: number[] = [];
    for (const snap of opts.marks ?? []) {
      if (snap.time < p.openedAt || (p.closedAt !== null && snap.time > p.closedAt)) continue;
      const events = p.events.filter(e => e.time <= snap.time);
      const quantities = new Map<string, { qty: number; multiplier: number }>();
      let cash = 0;
      for (const e of events) { cash -= e.signed * e.price * e.multiplier; const q = quantities.get(e.symbol) ?? { qty: 0, multiplier: e.multiplier }; q.qty += e.signed; quantities.set(e.symbol, q); }
      let valid = events.length > 0;
      for (const [symbol, q] of quantities) if (Math.abs(q.qty) > 1e-9) { const mark = snap.marks[symbol]; if (!Number.isFinite(mark)) { valid = false; break; } cash += q.qty * q.multiplier * mark; }
      if (valid) excursions.push(cash);
    }
    const entryNetPremium = p.legs.reduce((sum, l) => sum + l.qty * l.contract.multiplier * l.price, 0);
    const side = entryNetPremium > 1e-9 ? 'debit' : entryNetPremium < -1e-9 ? 'credit' : 'flat';
    const symbol = p.legs.map(l => `${l.qty > 0 ? '+' : ''}${l.qty} ${l.symbol}`).join(' / ');
    return { id: p.id, kind: 'options-package' as const, symbol, side, entryNetPremium, underlying: p.underlying, expiry: p.expiry, openedAt: p.openedAt, closedAt: p.closedAt, status: p.closedAt === null ? 'open' as const : 'closed' as const, legs: p.legs.map(({ contract, ...l }) => ({ ...l, expiry: contract.expiry })), maxLossAtEntry: riskUsd, riskNote: riskUsd === null ? (payoff.note ?? '1R unknown: unlimited or zero defined loss.') : '1R is entry expiry max loss plus entry fees.', realized: p.realized, unrealized, fees: p.fees, pnl, rMultiple: pnl === null || riskUsd === null ? null : pnl / riskUsd, ...(p.adjustments ? { adjustments: p.adjustments, adjustedAt: p.adjustedAt, restatedRiskUsd, rMultipleRestated: pnl === null || !restatedRiskUsd ? null : pnl / restatedRiskUsd, adjustmentNote: '1R (maxLossAtEntry) is the structure as first opened; restatedRiskUsd is the max loss of the structure held now plus the loss already realised and all fees, so R on the adjusted trade reads against what it can still lose' } : {}), mae: excursions.length ? Math.min(...excursions) : null, mfe: excursions.length ? Math.max(...excursions) : null, excursionNote: excursions.length ? 'Premium P&L at recorded mark snapshots; excludes fees.' : 'unknown: no complete historical premium marks recorded.' };
  });
  return summarizePackages(trades, warnings, windowSec);
}

function summarizePackages<T extends { status: string; pnl: number | null; rMultiple: number | null }>(trades: T[], warnings: string[], windowSec = 300) {
  const closed = trades.filter(t => t.status === 'closed' && t.pnl !== null);
  const rValues = closed.map(t => t.rMultiple).filter((r): r is number => r !== null);
  return { trades: trades.length, closedTrades: closed.length, openTrades: trades.filter(t => t.status === 'open').length, wins: closed.filter(t => t.pnl! > 0).length, netPnl: closed.reduce((n, t) => n + t.pnl!, 0), expectancy: closed.length ? closed.reduce((n, t) => n + t.pnl!, 0) / closed.length : null, expectancyR: rValues.length ? rValues.reduce((a, b) => a + b, 0) / rValues.length : null, tradesWithR: rValues.length, packages: trades, warnings, note: `Packages follow ticket IDs or group nearby same-expiry openings within ${windowSec} seconds. P&L uses FIFO fill costs. Positive entry premium is a debit. Expectancy uses closed packages; open P&L includes current marks.` };
}

function resetTimesByRun(accountId: string) {
  const resets = repo.listResets(accountId).sort((a, b) => a.id - b.id);
  const ledgerTimes = repo.resetLedgerTimes(accountId);
  return new Map(resets.map((r, i) => [Number((r.stats as { run?: number } | null)?.run ?? i), ledgerTimes.length === resets.length ? ledgerTimes[i] : r.time]));
}

function legacyFillRun(fill: OptionFill, resetByRun: Map<number, number>, currentRun: number) {
  for (const [run, time] of resetByRun) if (fill.time <= time) return run;
  return currentRun;
}

/** Save retained legacy fills before subsequent fills can evict them from the book. */
export function archiveLegacyOptionFills(accountId: string, currentRun: number, fills: OptionFill[]) {
  if (!fills.length) return;
  const resetByRun = resetTimesByRun(accountId);
  const known = new Set(repo.optionJournalFills(accountId).map(x => x.fill.id));
  const legacy = fills.filter(f => !known.has(f.id));
  if (!legacy.length) return;
  tx(() => {
    if (fills.length >= 500) repo.kvSet(`options:legacy-truncated:${accountId}`, true);
    for (const fill of legacy) repo.insertOptionJournalFill(accountId, legacyFillRun(fill, resetByRun, currentRun), fill);
  });
}

/** Isolate fill matching to each account run, including older fills without a recorded run ID. */
export function optionPackagesByRun(accountId: string, run?: number, marks?: JournalMark[], since?: number) {
  const account = repo.getAccount(accountId);
  const state = repo.kvGet<{ fills?: OptionFill[]; positions?: { symbol: string; qty: number }[] } | null>(`options:${accountId}`, null);
  type Row = ReturnType<typeof optionsJournal>['packages'][number] & { accountId: string; mode: 'live'; run: number; exitReason?: 'reset'; flags: [] };
  const rows: Row[] = [];
  if (account?.mode !== 'live') return summarizePackages(rows, []);
  const archived = repo.optionJournalFills(accountId);
  const known = new Set(archived.map(x => x.fill.id));
  const resetByRun = resetTimesByRun(accountId);
  const fillsByRun = new Map<number, OptionFill[]>();
  const append = (runId: number, fill: OptionFill) => {
    if (run !== undefined && run !== runId) return;
    const fills = fillsByRun.get(runId) ?? [];
    fills.push(fill);
    fillsByRun.set(runId, fills);
  };
  for (const { run: runId, fill } of archived) append(runId, fill);
  for (const fill of state?.fills ?? []) {
    if (known.has(fill.id)) continue;
    const runId = legacyFillRun(fill, resetByRun, account.run);
    append(runId, fill);
  }
  const warnings = new Set<string>();
  if (repo.kvGet(`options:legacy-truncated:${accountId}`, false) || ((state?.fills?.length ?? 0) >= 500 && (state?.fills ?? []).some(f => !known.has(f.id)))) {
    warnings.add('Legacy options fill history was capped at 500; older packages may be incomplete.');
  }
  const currentMarks = marks ?? (state?.positions ?? []).map(p => ({ symbol: p.symbol, qty: p.qty, mark: null }));
  for (const [runId, fills] of fillsByRun) {
    const current = runId === account.run;
    const journal = optionsJournal(fills, current ? currentMarks : [], { retainedOnly: false });
    for (const warning of journal.warnings) warnings.add(warning);
    for (const pkg of journal.packages) {
      const reset = !current && pkg.status === 'open' ? resetByRun.get(runId) : undefined;
      const row: Row = { ...pkg, accountId, mode: 'live', run: runId, flags: [] };
      if (reset !== undefined) {
        row.closedAt = reset;
        row.status = 'closed';
        row.exitReason = 'reset';
      }
      if ((row.closedAt ?? row.openedAt) >= (since ?? 0)) rows.push(row);
    }
  }
  rows.sort((a, b) => (b.closedAt ?? b.openedAt) - (a.closedAt ?? a.openedAt));
  return summarizePackages(rows, [...warnings]);
}

export function queryJournalTrades(query: repo.TradeQuery & { linearOnly?: boolean; linearSymbol?: string }, marks?: (accountId: string) => JournalMark[] | undefined) {
  const linear = repo.queryTrades({ ...query, symbol: query.linearSymbol ?? query.symbol });
  if (query.linearOnly || query.mode === 'replay') return linear;
  const accounts = query.accountId ? [query.accountId] : repo.listAccounts(true).map(a => a.id);
  const symbol = query.symbol?.toUpperCase();
  const options = accounts.flatMap(id => optionPackagesByRun(id, query.run, marks?.(id), query.since).packages)
    .filter(p => (!query.status || p.status === query.status) && (!symbol || p.symbol.toUpperCase() === symbol || p.underlying.toUpperCase() === symbol || p.legs.some(l => l.symbol.toUpperCase() === symbol)));
  return [...linear, ...options].sort((a, b) => (b.closedAt ?? b.openedAt) - (a.closedAt ?? a.openedAt)).slice(0, query.limit ?? 1000);
}

export type JournalTrade = ReturnType<typeof queryJournalTrades>[number];
