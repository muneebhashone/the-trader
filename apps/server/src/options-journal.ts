import { expiryPayoff, type OptionFill, type OptionPosition } from '@trader/engine';
import { parseOption, type OptionContract } from '@trader/shared';

/** Mark snapshots are optional: missing marks never become fabricated excursions. */
export interface OptionMarkSnapshot { time: number; marks: Record<string, number> }
type Leg = { symbol: string; contract: OptionContract; qty: number; remaining: number; price: number; openedAt: number };
type Event = { time: number; symbol: string; signed: number; price: number; multiplier: number };
type Package = { id: string; underlying: string; expiry: number; openedAt: number; closedAt: number | null; legs: Leg[]; events: Event[]; realized: number; fees: number; entryFees: number };

/** Reconstruct packages FIFO from retained fills. Fill history is capped by the options book. */
export function optionsJournal(fills: OptionFill[], positions: { symbol: string; qty: number; mark: number | null }[], opts: { since?: number; reset?: number; marks?: OptionMarkSnapshot[]; windowSec?: number } = {}) {
  const packages: Package[] = [];
  const warnings: string[] = [];
  const windowSec = opts.windowSec ?? 300;
  if (fills.length >= 500) warnings.push('Options fill history is capped at 500; older openings and package results may be incomplete.');
  const ordered = [...fills].filter(f => f.time > (opts.reset ?? 0)).sort((a, b) => a.time - b.time);
  for (const f of ordered) {
    const c = parseOption(f.symbol);
    if (!c || !(f.qty > 0)) { warnings.push(`Cannot reconstruct option fill ${f.id}.`); continue; }
    const sign = f.side === 'buy' ? 1 : -1;
    let left = f.qty;
    const candidates = packages.flatMap(p => p.legs.filter(l => l.symbol === f.symbol && l.remaining * sign < 0).map(l => ({ p, l })));
    const closing = Math.min(left, candidates.reduce((n, x) => n + Math.abs(x.l.remaining), 0));
    for (const { p, l } of candidates) {
      const qty = Math.min(left, Math.abs(l.remaining));
      if (!(qty > 0)) continue;
      l.remaining += sign * qty;
      if (Math.abs(l.remaining) < 1e-9) l.remaining = 0;
      p.realized += closing ? f.realized * qty / closing : 0;
      p.fees += f.fee * qty / f.qty;
      p.events.push({ time: f.time, symbol: f.symbol, signed: sign * qty, price: f.price, multiplier: c.multiplier });
      left -= qty;
      if (p.legs.every(x => x.remaining === 0)) p.closedAt = f.time;
    }
    if (left > 1e-9 && f.kind !== 'trade') { warnings.push(`Unmatched ${f.kind} fill ${f.id}; its opening is unavailable.`); continue; }
    if (left > 1e-9) {
      let p = packages.find(x => x.underlying === c.underlying && (x.expiry === c.expiry || x.openedAt === f.time) && x.closedAt === null && f.time - x.openedAt <= windowSec);
      if (!p) { p = { id: f.id, underlying: c.underlying, expiry: c.expiry, openedAt: f.time, closedAt: null, legs: [], events: [], realized: 0, fees: 0, entryFees: 0 }; packages.push(p); }
      const fee = f.fee * left / f.qty;
      p.fees += fee; p.entryFees += fee;
      p.legs.push({ symbol: f.symbol, contract: c, qty: sign * left, remaining: sign * left, price: f.price, openedAt: f.time });
      p.events.push({ time: f.time, symbol: f.symbol, signed: sign * left, price: f.price, multiplier: c.multiplier });
    }
  }
  const live = new Map(positions.map(p => [p.symbol, p]));
  const reconstructed = new Map<string, number>();
  for (const p of packages) for (const l of p.legs) reconstructed.set(l.symbol, (reconstructed.get(l.symbol) ?? 0) + l.remaining);
  const mismatch = new Set([...new Set([...live.keys(), ...reconstructed.keys()])].filter(s => Math.abs((live.get(s)?.qty ?? 0) - (reconstructed.get(s) ?? 0)) > 1e-8));
  if (mismatch.size) warnings.push(`Incomplete fill history or reset boundary for ${[...mismatch].join(', ')}; open package marks are unknown.`);
  const trades = packages.filter(p => (p.closedAt ?? p.openedAt) >= (opts.since ?? 0)).map(p => {
    const atEntry: OptionPosition[] = p.legs.map(l => ({ symbol: l.symbol, contract: l.contract, qty: l.qty, avgPrice: l.price, openedAt: l.openedAt, realized: 0, fees: 0 }));
    const payoff = expiryPayoff(atEntry, Math.max(...p.legs.map(l => l.contract.strike)));
    const risk = payoff.maxLossUsd === null ? null : Math.max(0, -payoff.maxLossUsd) + p.entryFees;
    const riskUsd = risk && risk > 0 ? risk : null;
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
    return { id: p.id, underlying: p.underlying, expiry: p.expiry, openedAt: p.openedAt, closedAt: p.closedAt, status: p.closedAt === null ? 'open' : 'closed', legs: p.legs.map(({ contract, ...l }) => ({ ...l, expiry: contract.expiry })), maxLossAtEntry: riskUsd, riskNote: riskUsd === null ? (payoff.note ?? '1R unknown: unlimited or zero defined loss.') : '1R is entry expiry max loss plus entry fees.', realized: p.realized, unrealized, fees: p.fees, pnl, rMultiple: pnl === null || riskUsd === null ? null : pnl / riskUsd, mae: excursions.length ? Math.min(...excursions) : null, mfe: excursions.length ? Math.max(...excursions) : null, excursionNote: excursions.length ? 'Premium P&L at recorded mark snapshots; excludes fees.' : 'unknown: no complete historical premium marks recorded.' };
  });
  const closed = trades.filter(t => t.status === 'closed' && t.pnl !== null);
  const rValues = closed.map(t => t.rMultiple).filter((r): r is number => r !== null);
  return { trades: trades.length, closedTrades: closed.length, openTrades: trades.length - closed.length, wins: closed.filter(t => t.pnl! > 0).length, netPnl: closed.reduce((n, t) => n + t.pnl!, 0), expectancy: closed.length ? closed.reduce((n, t) => n + t.pnl!, 0) / closed.length : null, expectancyR: rValues.length ? rValues.reduce((a, b) => a + b, 0) / rValues.length : null, tradesWithR: rValues.length, packages: trades, warnings, note: `Packages group simultaneous openings on one underlying or same-expiry openings within ${windowSec} seconds; closes matched FIFO. Expectancy uses closed packages; open P&L includes current marks.` };
}
