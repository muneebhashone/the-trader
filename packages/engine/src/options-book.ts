/**
 * Paper options book that shares an account with a Broker.
 *
 * Accounting is futures-style, like the linear book: opening a position moves no cash except the fee; the
 * position's value change is unrealised P&L in equity, and the difference is realised into the balance when it is
 * closed, expires or is exercised. Margin carries the rest:
 *   long option   — fully paid: requirement = its mark value (it ties up buying power exactly like paying cash)
 *   short option  — naked: CBOE/FINRA formula (equity) or Deribit-style (crypto), see nakedMargin()
 *   combinations  — per underlying and expiry, capped at the worst loss to expiry (spreads, condors, covered calls)
 * The broker sees the book through `broker.overlay`, so buying power, new-order margin checks and the margin level
 * all include it; if the margin level falls below the stop-out level, options are closed worst-first.
 *
 * Expiry: crypto (Deribit) is European and cash-settled at the index; US equity is physically settled — an
 * in-the-money option (≥ $0.01) is exercised or assigned into the stock through `broker.deliver`, at the strike.
 * Short equity calls may be assigned before an ex-dividend date when dividend data is available.
 */
import { isMarketOpen, type OptionContract, type OptionRiskLeg, type OptionQuote, type Side, americanPrice, earlyExerciseOptimal, bsm, nakedMargin, parseOption, yearsTo } from '@trader/shared';
import type { Broker } from './broker.ts';
import { OrderError } from './broker.ts';

export interface OptionPosition {
  symbol: string;
  contract: OptionContract;
  /** signed contracts */
  qty: number;
  /** average premium per unit of underlying (USD) */
  avgPrice: number;
  openedAt: number;
  realized: number;
  fees: number;
  /**
   * where P&L attribution starts: the opening fill's spot / IV / price, or, for a leg opened before fills recorded
   * them, the first mark the book saw afterwards (attribution then covers only the time since)
   */
  anchor?: { spot: number; iv: number; premium: number; at: number; source: 'fill' | 'first-mark' };
}

export interface OptionOrder {
  id: string;
  symbol: string;
  side: Side;
  qty: number;
  type: 'market' | 'limit';
  limitPrice?: number;
  status: 'open' | 'filled' | 'cancelled' | 'rejected';
  createdAt: number;
  updatedAt: number;
  fillPrice?: number;
  reason?: string;
}

export interface OptionFill {
  id: string;
  symbol: string;
  side: Side;
  qty: number;
  /** premium per unit of underlying */
  price: number;
  fee: number;
  realized: number;
  time: number;
  kind: 'trade' | 'expiry' | 'exercise' | 'assignment' | 'liquidation';
  note?: string;
  reason?: string;
  settlementMethod?: 'twap' | 'spot-fallback';
  /** at the fill (trades): the option's mid, the underlying's spot and the mark IV, for TCA and P&L attribution */
  mid?: number;
  spot?: number;
  iv?: number;
  /** true when the account's rules were checked before this fill (fills before 2026-11-29 predate rules on options) */
  ruleChecked?: boolean;
  /** Shared by all legs executed on the same package ticket. */
  packageId?: string;
}

export interface OptionsState {
  positions: OptionPosition[];
  orders: OptionOrder[];
  fills: OptionFill[];
}

export type OptionsEvent =
  | { type: 'option_fill'; fill: OptionFill }
  | { type: 'option_order'; order: OptionOrder }
  | { type: 'option_position'; symbol: string; position: OptionPosition | null }
  | { type: 'notice'; level: 'info' | 'warn' | 'error'; message: string };

export interface OptionsMarket {
  /** latest quote for a contract (bid/ask/mark in USD per unit, IVs) */
  quote(symbol: string): OptionQuote | undefined;
  /** spot price of the underlying (for marks without a quote and for settlement) */
  spot(underlying: string): number | undefined;
  /** settlement price at expiry (Deribit: delivery index); defaults to spot */
  settlement?(contract: OptionContract): number | undefined;
  /** Deribit index TWAP over the 30 minutes before expiry. */
  settlementTwap?(contract: OptionContract): number | undefined;
  /** Next ex-dividend timestamp in unix seconds and cash amount per share. */
  nextExDividend?(root: string): { time: number; amount: number; estimated?: boolean } | undefined;
}

export interface OptionsBookOptions {
  /** USD per equity contract (US retail brokers: $0–0.65; default 0.65) */
  equityFeePerContract?: number;
  /** Deribit-style crypto fee: min(rate × underlying, cap × premium) per coin (default 0.0003 / 12.5%) */
  cryptoFeeRate?: number;
  cryptoFeeCap?: number;
  /** vol for model marks when the quote has no IV (default 0.5) */
  fallbackVol?: number;
  /** risk-free rate for equity model marks (default 0.04) */
  rate?: number;
  idGen?: (prefix: string) => string;
}

const EPS = 1e-9;

/**
 * Proposed option legs netted against the held ones, contract by contract, so a fix that buys back a held short
 * shows as that leg gone (not as the short plus a long), and legs that net to zero drop out. Risk is linear in units,
 * so the numbers do not change; only the book a reader sees does.
 */
export function netOptionLegs(held: OptionRiskLeg[], proposed: OptionRiskLeg[]) {
  const base = (s: string) => s.replace(/ \(proposed\)$/, '');
  const by = new Map<string, OptionRiskLeg & { heldUnits: number; proposedUnits: number }>();
  for (const [l, kind] of [...held.map((l) => [l, 'held'] as const), ...proposed.map((l) => [l, 'proposed'] as const)]) {
    const k = base(l.symbol);
    const x = by.get(k) ?? { ...l, symbol: k, units: 0, heldUnits: 0, proposedUnits: 0 };
    x.units += l.units;
    if (kind === 'held') x.heldUnits += l.units;
    else x.proposedUnits += l.units;
    by.set(k, x);
  }
  const legs = [...by.values()].filter((l) => Math.abs(l.units) > 1e-9);
  const changes = [...by.values()].filter((l) => Math.abs(l.proposedUnits) > 1e-9).map((l) => ({ symbol: l.symbol, held: l.heldUnits, proposed: l.proposedUnits, after: l.units, ...(Math.abs(l.units) < 1e-9 ? { closed: true } : {}) }));
  return { legs: legs.map(({ heldUnits, proposedUnits, ...l }) => l as OptionRiskLeg), changes };
}

export interface ComboPreview {
  ok: boolean;
  error?: string;
  legs: { symbol: string; side: Side; qty: number; price: number; mid: number | null; feeUsd: number; premiumUsd: number; quoteTime: number | null }[];
  /** cash now from all legs: negative = paid */
  premiumUsd?: number;
  feesUsd?: number;
  /** half-spread paid vs the mid across legs (what a mid fill would have saved) */
  spreadVsMidUsd?: number;
  /** what the package costs (positive) or brings in (negative), before fees */
  netPerPackageUsd?: number;
  marginNeededUsd?: number;
  marginNote?: string;
  freeMarginUsd?: number;
  structures?: { underlying: string; legs: { symbol: string; qty: number }[]; maxLossUsd: number | null; maxGainUsd: number | null; definedRisk: boolean; note?: string; maxLossFromMarkUsd?: number | null; basis?: string; rule: ReturnType<OptionsBook['ruleStatus']> }[];
  order?: string;
}

export interface OptionPreview {
  ok: boolean;
  error?: string;
  symbol: string;
  side: Side;
  qty: number;
  type: 'market' | 'limit';
  style?: 'crypto' | 'equity';
  underlying?: string;
  marketHours?: string;
  fillPrice?: number;
  fillsNow?: boolean;
  /** cash now: negative = paid */
  premiumUsd?: number;
  feeUsd?: number;
  marginNeededUsd?: number;
  marginNote?: string;
  freeMarginUsd?: number;
  quote?: { bid: number | null; ask: number | null; mark: number | null; markIv: number | null; time: number; source: string } | null;
  /** the position on this underlying after the trade, valued at expiry (premium paid/received included) */
  after?: { legs: { symbol: string; qty: number }[]; maxLossUsd: number | null; maxGainUsd: number | null; definedRisk: boolean; note?: string; maxLossFromMarkUsd?: number | null; basis?: string };
  /** where the account's rules leave this underlying after the trade */
  ruleAfter?: string;
}

/**
 * Max loss / gain at expiry of a set of option positions on one underlying, premium included. Exact when they share
 * one expiry (the payoff is piecewise linear: extremes at 0, the strikes, or a slope to infinity); with several
 * expiries it is not reported (later legs still have time value), and that is said.
 */
export function expiryPayoff(group: OptionPosition[], spot: number): { maxLossUsd: number | null; maxGainUsd: number | null; definedRisk: boolean; multiExpiry?: boolean; note?: string } {
  if (!group.length) return { maxLossUsd: 0, maxGainUsd: 0, definedRisk: true };
  if (new Set(group.map((p) => p.contract.expiry)).size > 1) return { maxLossUsd: null, maxGainUsd: null, definedRisk: false, multiExpiry: true, note: 'legs expire on different dates: max loss at the first expiry depends on the later legs\' time value; see deriv_payoff' };
  const units = (p: OptionPosition) => p.qty * p.contract.multiplier;
  const value = (S: number) => group.reduce((a, p) => a + units(p) * ((p.contract.type === 'call' ? Math.max(0, S - p.contract.strike) : Math.max(0, p.contract.strike - S)) - p.avgPrice), 0);
  const kinks = [0, ...group.map((p) => p.contract.strike), Math.max(spot, ...group.map((p) => p.contract.strike)) * 3];
  const vals = kinks.map(value);
  const slopeUp = group.reduce((a, p) => a + (p.contract.type === 'call' ? units(p) : 0), 0);
  const minV = Math.min(...vals);
  const maxV = Math.max(...vals);
  const unboundedLoss = slopeUp < -EPS;
  return { maxLossUsd: unboundedLoss ? null : Math.min(0, minV), maxGainUsd: slopeUp > EPS ? null : maxV, definedRisk: !unboundedLoss, ...(unboundedLoss ? { note: 'net short calls: the loss is unlimited as the price rises' } : {}) };
}

export class OptionsBook {
  positions = new Map<string, OptionPosition>();
  orders = new Map<string, OptionOrder>();
  fills: OptionFill[] = [];
  private listeners: ((e: OptionsEvent) => void)[] = [];
  private o: Required<Omit<OptionsBookOptions, 'idGen'>> & { idGen: (p: string) => string };
  private seq = 0;

  constructor(
    private broker: Broker,
    private market: OptionsMarket,
    state: Partial<OptionsState> = {},
    opts: OptionsBookOptions = {},
  ) {
    this.o = {
      equityFeePerContract: opts.equityFeePerContract ?? 0.65,
      cryptoFeeRate: opts.cryptoFeeRate ?? 0.0003,
      cryptoFeeCap: opts.cryptoFeeCap ?? 0.125,
      fallbackVol: opts.fallbackVol ?? 0.5,
      rate: opts.rate ?? 0.04,
      idGen: opts.idGen ?? ((p) => `${p}${Date.now().toString(36)}${(this.seq++).toString(36)}`),
    };
    for (const p of state.positions ?? []) this.positions.set(p.symbol, p);
    for (const x of state.orders ?? []) if (x.status === 'open') this.orders.set(x.id, x);
    this.fills = state.fills ?? [];
    broker.overlay = () => ({ unrealized: this.unrealized(), margin: this.margin() });
    broker.onReset = () => this.clear();
  }

  /** Drop every position and order without booking P&L (the account is being reset). */
  clear() {
    for (const o of this.orders.values()) {
      o.status = 'cancelled';
      o.reason = 'account reset';
      this.emit({ type: 'option_order', order: o });
    }
    this.orders.clear();
    for (const sym of [...this.positions.keys()]) {
      this.positions.delete(sym);
      this.emit({ type: 'option_position', symbol: sym, position: null });
    }
  }

  on(fn: (e: OptionsEvent) => void) {
    this.listeners.push(fn);
    return () => (this.listeners = this.listeners.filter((x) => x !== fn));
  }
  private emit(e: OptionsEvent) {
    for (const l of this.listeners) l(e);
  }
  private notice(level: 'info' | 'warn' | 'error', message: string) {
    this.emit({ type: 'notice', level, message });
  }

  /** Detach from the broker (account deleted / tests). */
  detach() {
    this.broker.overlay = undefined;
    this.broker.onReset = undefined;
  }

  // ---------------------------------------------------------------- valuation

  private spotOf(c: OptionContract): number | undefined {
    return this.market.spot(c.underlying) ?? this.market.quote(c.symbol)?.indexPrice;
  }

  /**
   * The price the model starts from. Deribit quotes carry the forward and crypto legs are priced on it (b = 0);
   * an equity quote's underlyingPrice is the forward too, but the American model wants spot and subtracts the
   * dividends itself, so equity uses the index (spot) price.
   */
  private spotFor(c: OptionContract, q: ReturnType<OptionsMarket['quote']>): number | undefined {
    return (c.style === 'crypto' ? q?.underlyingPrice : q?.indexPrice) ?? this.spotOf(c);
  }

  /** Cash dividends before expiry: the full schedule the chain solved this quote's IV with, else the next ex-date. */
  private dividends(c: OptionContract, now: number) {
    const sched = this.market.quote(c.symbol)?.dividends;
    if (sched?.length) {
      const ds = sched.filter((d) => d.time > now && d.time <= c.expiry).map((d) => ({ t: yearsTo(d.time, now), amount: d.amount }));
      return ds.length ? ds : undefined;
    }
    const d = this.market.nextExDividend?.(c.root);
    return d && d.time > now && d.time <= c.expiry ? [{ t: yearsTo(d.time, now), amount: d.amount }] : undefined;
  }

  /** Mark per unit: the venue mark, else mid, else the model at the quote's IV (or the fallback vol). */
  mark(c: OptionContract): number {
    const q = this.market.quote(c.symbol);
    if (q?.mark != null && q.mark >= 0) return q.mark;
    if (q?.bid != null && q?.ask != null) return (q.bid + q.ask) / 2;
    const S = this.spotFor(c, q);
    if (!S) return this.positions.get(c.symbol)?.avgPrice ?? 0;
    const T = yearsTo(c.expiry, this.broker.now());
    const crypto = c.style === 'crypto';
    const inputs = { S, T, r: crypto ? 0 : this.o.rate, b: crypto ? 0 : this.o.rate - (q?.dividends?.length ? 0 : q?.dividendYield ?? 0), sigma: q?.markIv ?? this.o.fallbackVol };
    return crypto ? bsm({ ...inputs, K: c.strike, b: 0, type: c.type }).price : americanPrice(c, { ...inputs, dividends: this.dividends(c, this.broker.now()) }).price;
  }

  unrealized(): number {
    let u = 0;
    for (const p of this.positions.values()) u += p.qty * p.contract.multiplier * (this.mark(p.contract) - p.avgPrice);
    return u;
  }

  /** Margin for the whole book (see the file header). */
  margin(positions: OptionPosition[] = [...this.positions.values()]): number {
    const groups = new Map<string, OptionPosition[]>();
    for (const p of positions) {
      if (Math.abs(p.qty) < EPS) continue;
      const k = p.contract.underlying;
      groups.set(k, [...(groups.get(k) ?? []), p]);
    }
    let total = 0;
    for (const [underlying, ps] of groups) total += this.groupMargin(underlying, ps);
    return total;
  }

  private groupMargin(underlying: string, ps: OptionPosition[]): number {
    const S = this.spotOf(ps[0].contract) ?? 0;
    // covered calls: long underlying in the linear book covers short calls unit for unit
    let cover = Math.max(0, this.broker.positions.get(underlying)?.qty ?? 0);
    const covered = new Map<string, number>();
    for (const p of [...ps].filter((x) => x.qty < 0 && x.contract.type === 'call').sort((a, b) => a.contract.strike - b.contract.strike)) {
      const units = Math.min(cover, -p.qty * p.contract.multiplier);
      if (units > 0) covered.set(p.symbol, units);
      cover -= units;
    }
    let naive = 0;
    for (const p of ps) {
      const m = this.mark(p.contract);
      const units = Math.abs(p.qty) * p.contract.multiplier;
      if (p.qty > 0) naive += m * units;
      else {
        const naked = units - (covered.get(p.symbol) ?? 0);
        naive += naked * nakedMargin(p.contract, S || p.contract.strike, m);
      }
    }
    // a defined-risk combination (one expiry, net calls not short) never needs more than its worst loss to expiry
    const expiries = new Set(ps.map((p) => p.contract.expiry));
    if (expiries.size !== 1 || covered.size) return naive;
    const units = (p: OptionPosition) => p.qty * p.contract.multiplier;
    const callUnits = ps.reduce((a, p) => a + (p.contract.type === 'call' ? units(p) : 0), 0);
    if (callUnits < -EPS) return naive;
    const value = (x: number) => ps.reduce((a, p) => a + units(p) * Math.max(0, p.contract.type === 'call' ? x - p.contract.strike : p.contract.strike - x), 0);
    const minAtExpiry = Math.min(...[0, ...ps.map((p) => p.contract.strike)].map(value));
    const markValue = ps.reduce((a, p) => a + units(p) * this.mark(p.contract), 0);
    return Math.max(0, Math.min(naive, markValue - minAtExpiry));
  }

  /** The legs for the book's VaR (full revaluation in packages/shared/src/option-risk.ts): today's spot, IV and time. */
  riskLegs(requireObservedIv = false): OptionRiskLeg[] {
    const out: OptionRiskLeg[] = [];
    for (const p of this.positions.values()) {
      const leg = this.legFor(p.contract, p.qty, requireObservedIv);
      if (leg) out.push(leg);
    }
    return out;
  }

  /**
   * Risk legs for proposed trades that are not on the book, built exactly as an open position's (same quote, IV,
   * spot, dividends), so a what-if is fully revalued in VaR, stress and scenarios instead of a delta-dollar add.
   * Returns the legs and the symbols that could not be priced (bad symbol, expired, no quote).
   */
  proposedLegs(extra: { symbol: string; qty: number }[], requireObservedIv = false): { legs: OptionRiskLeg[]; unpriced: string[] } {
    const legs: OptionRiskLeg[] = [];
    const unpriced: string[] = [];
    for (const e of extra) {
      const c = parseOption(e.symbol);
      const leg = c && c.expiry > this.broker.now() && Number.isFinite(e.qty) && Math.abs(e.qty) > EPS ? this.legFor(c, e.qty, requireObservedIv) : null;
      if (leg) legs.push({ ...leg, symbol: `${leg.symbol} (proposed)` });
      else unpriced.push(e.symbol);
    }
    return { legs, unpriced };
  }

  private legFor(c: OptionContract, qty: number, requireObservedIv: boolean): OptionRiskLeg | null {
    const now = this.broker.now();
    const q = this.market.quote(c.symbol);
    const S = this.spotFor(c, q);
    if (!S || Math.abs(qty) < EPS || (requireObservedIv && (q?.markIv == null || !Number.isFinite(q.markIv) || q.markIv <= 0))) return null;
    const crypto = c.style === 'crypto';
    return { symbol: c.symbol, underlying: c.underlying, type: c.type, strike: c.strike, T: yearsTo(c.expiry, now), units: qty * c.multiplier, S, sigma: q?.markIv ?? this.o.fallbackVol, r: crypto ? 0 : this.o.rate, style: crypto ? 'crypto' : 'equity', dividends: crypto ? undefined : this.dividends(c, now), q: crypto || q?.dividends?.length ? undefined : q?.dividendYield, source: q?.source, quoteTime: q?.time };
  }

  /**
   * Transaction costs of option trades: spread paid vs the mid at the fill (premium × contracts × multiplier) and
   * fees, in USD and as a share of premium. Fills recorded before mids were kept are counted in fees only.
   */
  tca(since = 0) {
    const fills = this.fills.filter((f) => f.kind === 'trade' && f.time > since);
    const rows = fills.map((f) => {
      const c = parseOption(f.symbol)!;
      const units = f.qty * (c?.multiplier ?? 1);
      const spreadUsd = f.mid != null ? (f.side === 'buy' ? 1 : -1) * (f.price - f.mid) * units : null;
      return { symbol: f.symbol, side: f.side, qty: f.qty, price: f.price, mid: f.mid ?? null, premiumUsd: f.price * units, spreadUsd, feeUsd: f.fee, time: f.time };
    });
    const priced = rows.filter((r) => r.spreadUsd != null);
    const premium = rows.reduce((a, r) => a + r.premiumUsd, 0);
    const spread = priced.reduce((a, r) => a + r.spreadUsd!, 0);
    const fees = rows.reduce((a, r) => a + r.feeUsd, 0);
    return {
      fills: rows.length,
      premiumUsd: premium,
      // null, not 0, when no fill had a recorded mid: unknown is not free
      spreadPaidUsd: priced.length ? spread : null,
      feesUsd: fees,
      totalCostUsd: priced.length ? spread + fees : null,
      feesOnlyUsd: fees,
      costPctOfPremium: premium > 0 && priced.length ? (spread + fees) / premium : null,
      withoutMid: rows.length - priced.length,
      ...(rows.length - priced.length ? { withoutMidNote: `${rows.length - priced.length} fill(s) were recorded before mids were kept (every fill since 2026-11-29 records its mid, spot and IV); Deribit has no public tape of the mid at those times, so their spread cost is unknown, not zero` } : {}),
      ...(rows.length > priced.length ? { note: `${rows.length - priced.length} fill(s) predate recorded mids: their spread cost is unknown (counted in fees only)` } : {}),
      rows: rows.slice(-50),
    };
  }

  /**
   * Greeks attribution of each open leg's P&L since it was opened (Taylor expansion at the opening fill's spot and
   * IV): delta·ΔS + ½·gamma·ΔS² + vega·Δσ + theta·Δt, and the residual (higher-order terms, the spread at entry,
   * greeks changing along the way). Legs whose opening fill has no recorded spot/IV are listed without it.
   */
  attribution() {
    const now = this.broker.now();
    const out: { symbol: string; since: string; anchor: 'fill' | 'first-mark'; unattributedBeforeAnchor: number; pnl: number; delta: number; gamma: number; vega: number; theta: number; residual: number; from: { spot: number; iv: number; at: number }; to: { spot: number; iv: number } }[] = [];
    const missing: string[] = [];
    for (const p of this.positions.values()) {
      const c = p.contract;
      const q = this.market.quote(c.symbol);
      const S1 = this.spotFor(c, q);
      const iv1 = q?.markIv;
      const mark = this.mark(c);
      if (!S1 || iv1 == null || mark == null) {
        missing.push(p.symbol);
        continue;
      }
      if (!p.anchor) {
        const open = [...this.fills].reverse().find((f) => f.symbol === p.symbol && f.kind === 'trade' && f.time >= p.openedAt - 1e-6 && f.spot != null && f.iv != null);
        // first mark: the leg predates recorded fill greeks, so attribution starts now and says so
        p.anchor = open ? { spot: open.spot!, iv: open.iv!, premium: p.avgPrice, at: open.time, source: 'fill' } : { spot: S1, iv: iv1, premium: mark, at: now, source: 'first-mark' };
      }
      // anchors saved before the field rename ({price, time})
      const old = p.anchor as any;
      if (old.premium === undefined && old.price !== undefined) p.anchor = { spot: old.spot, iv: old.iv, premium: old.price, at: old.time, source: old.source };
      const a = p.anchor!;
      const crypto = c.style === 'crypto';
      const r = crypto ? 0 : this.o.rate;
      const g = bsm({ S: a.spot, K: c.strike, T: yearsTo(c.expiry, a.at), r, b: crypto ? 0 : r, sigma: a.iv, type: c.type });
      const u = p.qty * c.multiplier;
      const dS = S1 - a.spot;
      const dVolPts = (iv1 - a.iv) * 100;
      const dDays = (now - a.at) / 86400;
      const pnl = u * (mark - a.premium);
      // P&L between entry and a first-mark anchor that no greeks can explain (no spot/IV recorded at the fill)
      const unattributed = a.source === 'first-mark' ? u * (a.premium - p.avgPrice) : 0;
      const delta = u * g.delta * dS;
      const gamma = 0.5 * u * g.gamma * dS * dS;
      const vega = (u * g.vega * dVolPts) / 100;
      const theta = (u * g.theta * dDays) / 365;
      out.push({ symbol: p.symbol, since: new Date(a.at * 1000).toISOString(), anchor: a.source, unattributedBeforeAnchor: unattributed, pnl, delta, gamma, vega, theta, residual: pnl - delta - gamma - vega - theta, from: { spot: a.spot, iv: a.iv, at: a.at }, to: { spot: S1, iv: iv1 } });
    }
    return { legs: out, missing, method: 'Taylor expansion at the anchor (the opening fill, or the first mark for legs opened before fills recorded spot/IV: those cover only the time since `since`; BSM greeks at its spot and IV); residual = higher-order terms + spread paid at entry + greeks drifting along the path' };
  }

  /** Book greeks per underlying (delta/gamma in units of underlying, vega per vol point, theta per day, USD). */
  greeks() {
    const now = this.broker.now();
    const out = new Map<string, { underlying: string; delta: number; gamma: number; vega: number; theta: number; value: number }>();
    for (const p of this.positions.values()) {
      const c = p.contract;
      const q = this.market.quote(c.symbol);
      const S = this.spotFor(c, q);
      if (!S) continue;
      const crypto = c.style === 'crypto';
      const r = crypto ? 0 : this.o.rate;
      const inputs = { S, T: yearsTo(c.expiry, now), r, b: crypto ? 0 : r - (q?.dividends?.length ? 0 : q?.dividendYield ?? 0), sigma: q?.markIv ?? this.o.fallbackVol };
      const g = crypto ? bsm({ ...inputs, K: c.strike, b: 0, type: c.type }) : americanPrice(c, { ...inputs, dividends: this.dividends(c, now) });
      const u = p.qty * c.multiplier;
      const row = out.get(c.underlying) ?? { underlying: c.underlying, delta: 0, gamma: 0, vega: 0, theta: 0, value: 0 };
      row.delta += u * g.delta;
      row.gamma += u * g.gamma;
      row.vega += (u * g.vega) / 100;
      row.theta += (u * g.theta) / 365;
      row.value += u * this.mark(c);
      out.set(c.underlying, row);
    }
    return [...out.values()];
  }

  // ---------------------------------------------------------------- trading

  fee(c: OptionContract, qty: number, price: number): number {
    if (c.style === 'equity') return this.o.equityFeePerContract * qty;
    const S = this.spotOf(c) ?? c.strike;
    return Math.min(this.o.cryptoFeeRate * S, this.o.cryptoFeeCap * price) * qty * c.multiplier;
  }

  placeOrder(req: { symbol: string; side: Side; qty: number; type?: 'market' | 'limit'; limitPrice?: number }): OptionOrder {
    const c = parseOption(req.symbol);
    if (!c) throw new OrderError(`${req.symbol} is not an option symbol (Deribit BTC-27DEC26-100000-C or OCC SPY261218C00600000)`);
    const now = this.broker.now();
    if (c.expiry <= now) throw new OrderError(`${c.symbol} has expired`);
    if (!(req.qty > 0) || !Number.isFinite(req.qty)) throw new OrderError('Quantity must be greater than 0');
    const step = c.style === 'equity' ? 1 : 0.1; // equity whole contracts; Deribit 0.1 coin minimum
    const qty = Math.round(req.qty / step) * step;
    if (qty < step - EPS) throw new OrderError(`Minimum is ${step} contract${step === 1 ? '' : 's'}`);
    const type = req.type ?? 'market';
    if (type === 'limit' && !(req.limitPrice! > 0)) throw new OrderError('Limit price required');
    const o: OptionOrder = { id: this.o.idGen('oo_'), symbol: c.symbol, side: req.side, qty: Number(qty.toFixed(8)), type, limitPrice: req.limitPrice, status: 'open', createdAt: now, updatedAt: now };
    {
      const q0 = this.market.quote(c.symbol);
      const px = (req.side === 'buy' ? q0?.ask : q0?.bid) ?? req.limitPrice ?? q0?.mark ?? 0;
      const ruleErr = this.ruleError(c, req.side, o.qty, px);
      if (ruleErr) throw new OrderError(ruleErr);
    }
    const q = this.market.quote(c.symbol);
    const touch = req.side === 'buy' ? q?.ask : q?.bid;
    if (type === 'market') {
      if (touch == null || !(touch > 0)) throw new OrderError(`${c.symbol}: no ${req.side === 'buy' ? 'offer' : 'bid'} to trade against right now`);
      this.execute(o, c, touch, 'trade', true);
      return o;
    }
    // a marketable limit fills now at the touch; otherwise it rests
    if (touch != null && touch > 0 && (req.side === 'buy' ? touch <= o.limitPrice! : touch >= o.limitPrice!)) {
      this.execute(o, c, touch, 'trade', true);
      return o;
    }
    this.checkMargin(c, o.side, o.qty, o.limitPrice!); // refuse now rather than at fill
    this.orders.set(o.id, o);
    this.emit({ type: 'option_order', order: o });
    return o;
  }

  /**
   * Everything placeOrder would check, with nothing placed: the fill price at the touch (or the limit), the fee
   * the book will charge, margin needed vs free, and the position on that underlying after the trade with its max
   * loss and max gain at expiry. A position whose max loss is finite is defined-risk and needs no stop.
   */
  previewOrder(req: { symbol: string; side: Side; qty: number; type?: 'market' | 'limit'; limitPrice?: number }): OptionPreview {
    const c = parseOption(req.symbol);
    const base = { symbol: req.symbol, side: req.side, qty: req.qty, type: req.type ?? 'market' } as OptionPreview;
    const fail = (error: string): OptionPreview => ({ ...base, ok: false, error });
    if (!c) return fail(`${req.symbol} is not an option symbol (Deribit BTC-27DEC26-100000-C or OCC SPY261218C00600000)`);
    const now = this.broker.now();
    if (c.expiry <= now) return fail(`${c.symbol} has expired`);
    const step = c.style === 'equity' ? 1 : 0.1;
    const qty = Number((Math.round(req.qty / step) * step).toFixed(8));
    if (!(qty >= step - EPS)) return fail(`Minimum is ${step} contract${step === 1 ? '' : 's'}`);
    const type = req.type ?? 'market';
    const q = this.market.quote(c.symbol);
    const touch = req.side === 'buy' ? q?.ask : q?.bid;
    if (type === 'limit' && !(req.limitPrice! > 0)) return fail('Limit price required');
    const marketable = touch != null && touch > 0 && (type === 'market' || (req.side === 'buy' ? touch <= req.limitPrice! : touch >= req.limitPrice!));
    if (type === 'market' && !marketable) return fail(`${c.symbol}: no ${req.side === 'buy' ? 'offer' : 'bid'} to trade against right now`);
    const price = marketable ? touch! : req.limitPrice!;
    const fee = this.fee(c, qty, price);
    const after = this.simulate(c, req.side, qty, price);
    const marginBefore = this.margin();
    const marginAfter = this.margin(after);
    const free = this.broker.summary().freeMargin;
    const need = marginAfter - marginBefore + fee;
    const group = after.filter((p) => p.contract.underlying === c.underlying && Math.abs(p.qty) > EPS);
    const pay = expiryPayoff(group, this.spotOf(c) ?? c.strike);
    const out: OptionPreview = {
      ...base,
      symbol: c.symbol,
      qty,
      type,
      ok: true,
      style: c.style,
      underlying: c.underlying,
      // crypto options trade around the clock on Deribit; US equity options follow the exchange session
      marketHours: c.style === 'crypto' ? '24/7 (Deribit)' : 'US options session',
      fillPrice: price,
      fillsNow: marketable,
      premiumUsd: (req.side === 'buy' ? -1 : 1) * qty * c.multiplier * price,
      feeUsd: fee,
      marginNeededUsd: need,
      ...(need < -EPS ? { marginNote: `negative: this trade releases ${(-need).toFixed(2)} USD of margin` } : {}),
      freeMarginUsd: free,
      quote: q ? { bid: q.bid, ask: q.ask, mark: q.mark, markIv: q.markIv, time: q.time, source: q.source } : null,
      after: { legs: group.map((p) => ({ symbol: p.symbol, qty: p.qty })), ...pay, maxLossFromMarkUsd: this.maxLossFromMark(group), basis: 'maxLossUsd from entry (fills; this leg at the touch), maxLossFromMarkUsd from today’s marks' },
    };
    if (need > EPS && need > free + 1e-6) return { ...out, ok: false, error: `Insufficient margin: need ${need.toFixed(2)} USD, free ${free.toFixed(2)} USD` };
    const ruleErr = this.ruleError(c, req.side, qty, price);
    if (ruleErr) return { ...out, ok: false, error: ruleErr };
    const rs = this.ruleStatus(c.underlying, after);
    if (rs) out.ruleAfter = rs.within ? `within the rules after this trade (max loss ${rs.maxLossUsd == null ? 'n/a' : (-rs.maxLossUsd).toFixed(0)} USD${rs.pctEquity != null ? `, ${(rs.pctEquity * 100).toFixed(2)}% of equity` : ''})` : `STILL IN BREACH after this trade: ${rs.reason ?? `max loss ${(-(rs.maxLossUsd ?? 0)).toFixed(0)} USD = ${((rs.pctEquity ?? 0) * 100).toFixed(2)}% of equity vs ${(rs.limitPct * 100).toFixed(2)}% limit`}; see risk_hedge for the cheapest fix`;
    return out;
  }

  cancelOrder(id: string): OptionOrder {
    const o = this.orders.get(id);
    if (!o) throw new OrderError('No such open option order');
    o.status = 'cancelled';
    o.updatedAt = this.broker.now();
    this.orders.delete(id);
    this.emit({ type: 'option_order', order: o });
    return o;
  }

  closePosition(symbol: string): OptionOrder {
    const p = this.positions.get(symbol);
    if (!p) throw new OrderError(`No ${symbol} position`);
    return this.placeOrder({ symbol, side: p.qty > 0 ? 'sell' : 'buy', qty: Math.abs(p.qty) });
  }

  /**
   * The account's own rules applied to options. For an option the stop is the structure's max loss at expiry, so a
   * trade that adds risk on an underlying is refused when (rules on): the structure after it has unbounded loss
   * (net short calls) and stops are required, or its max loss exceeds the per-trade risk limit. A trade that leaves
   * the max loss no worse (a hedge, a close) is always allowed. Multi-expiry structures are not judged here (their
   * max loss depends on the later legs' time value); the preview says so.
   */
  ruleError(c: OptionContract, side: Side, qty: number, price: number): string | null {
    const r = this.broker.account.settings.rules;
    if (!r?.enabled) return null;
    // rules block new exposure only: reducing a leg you hold is always allowed (even if it was a hedge)
    const held = this.positions.get(c.symbol);
    if (held && Math.sign(held.qty) !== (side === 'buy' ? 1 : -1) && qty <= Math.abs(held.qty) + EPS) return null;
    const spot = this.spotOf(c) ?? c.strike;
    const groupOf = (ps: OptionPosition[]) => ps.filter((p) => p.contract.underlying === c.underlying && Math.abs(p.qty) > EPS);
    const before = expiryPayoff(groupOf([...this.positions.values()]), spot);
    const after = expiryPayoff(groupOf(this.simulate(c, side, qty, price)), spot);
    if (after.multiExpiry) return null;
    const worse = (!after.definedRisk && before.definedRisk) || (after.definedRisk && before.definedRisk && (after.maxLossUsd ?? 0) < (before.maxLossUsd ?? 0) - 1e-6);
    if (!worse) return null;
    if (!after.definedRisk && r.requireStop) return `Rule: this leaves ${c.underlying} options with unlimited loss (net short calls), and your rules require a stop: buy the wing or reduce the short calls.`;
    const eq = this.broker.summary().equity;
    if (r.maxRiskPct > 0 && after.definedRisk && eq > 0 && -(after.maxLossUsd ?? 0) / eq > r.maxRiskPct + 1e-9)
      return `Rule: max loss at expiry of the ${c.underlying} options after this trade is ${(-(after.maxLossUsd ?? 0)).toFixed(0)} USD (${((-(after.maxLossUsd ?? 0) / eq) * 100).toFixed(1)}% of equity); your per-trade limit is ${(r.maxRiskPct * 100).toFixed(2)}%. Add a protective leg or size down.`;
    return null;
  }

  /**
   * Held option structures that breach today's rules (rules block new risk only, so these stay on until the
   * trader acts): per underlying, unlimited loss when stops are required, or max loss above the per-trade limit.
   */
  ruleBreaches(): { underlying: string; maxLossUsd: number | null; maxLossFromMarkUsd?: number | null; pctEquity: number | null; rule: string }[] {
    const r = this.broker.account.settings.rules;
    if (!r?.enabled) return [];
    const eq = this.broker.summary().equity;
    const out: { underlying: string; maxLossUsd: number | null; maxLossFromMarkUsd?: number | null; pctEquity: number | null; rule: string }[] = [];
    for (const u of new Set([...this.positions.values()].map((p) => p.contract.underlying))) {
      const group = [...this.positions.values()].filter((p) => p.contract.underlying === u);
      const c = group[0].contract;
      const pay = expiryPayoff(group, this.spotOf(c) ?? c.strike);
      if (pay.multiExpiry) continue;
      const opening = this.fills.filter((f) => f.kind === 'trade' && group.some((g) => g.symbol === f.symbol));
      const how = opening.length && opening.every((f) => !f.ruleChecked) ? `; opened ${new Date(Math.min(...opening.map((f) => f.time)) * 1000).toISOString().slice(0, 10)} before the rules were checked on options, so it was never refused; the same structure is refused at entry today, as one package or leg by leg` : opening.some((f) => !f.ruleChecked) ? '; some legs were opened before the rules were checked on options' : '; the rules (or equity) changed after it was opened';
      if (!pay.definedRisk && r.requireStop) out.push({ underlying: u, maxLossUsd: null, pctEquity: null, rule: 'unlimited loss (net short calls) while stops are required' + how });
      else if (pay.definedRisk && r.maxRiskPct > 0 && eq > 0 && -(pay.maxLossUsd ?? 0) / eq > r.maxRiskPct + 1e-9)
        out.push({ underlying: u, maxLossUsd: pay.maxLossUsd, maxLossFromMarkUsd: this.maxLossFromMark(group), pctEquity: -(pay.maxLossUsd ?? 0) / eq, rule: `max loss at expiry above the ${(r.maxRiskPct * 100).toFixed(2)}% per-trade limit${how}` });
    }
    return out;
  }

  /** Max loss at expiry valued from today's marks instead of entry prices: what the structure can still lose from here. */
  maxLossFromMark(group: OptionPosition[]): number | null {
    if (!group.length) return 0;
    const c = group[0].contract;
    return expiryPayoff(group.map((p) => ({ ...p, avgPrice: this.mark(p.contract) ?? p.avgPrice })), this.spotOf(c) ?? c.strike).maxLossUsd;
  }

  /** Where the account's rules leave this underlying after a set of trades (null when rules are off). */
  ruleStatus(underlying: string, positions: OptionPosition[] = [...this.positions.values()]): { within: boolean; maxLossUsd: number | null; maxLossFromMarkUsd?: number | null; basis?: string; pctEquity: number | null; limitPct: number; reason?: string } | null {
    const r = this.broker.account.settings.rules;
    if (!r?.enabled) return null;
    const group = positions.filter((p) => p.contract.underlying === underlying && Math.abs(p.qty) > EPS);
    if (!group.length) return { within: true, maxLossUsd: 0, pctEquity: 0, limitPct: r.maxRiskPct };
    const c = group[0].contract;
    const pay = expiryPayoff(group, this.spotOf(c) ?? c.strike);
    const eq = this.broker.summary().equity;
    if (pay.multiExpiry) return { within: true, maxLossUsd: null, pctEquity: null, limitPct: r.maxRiskPct, reason: 'multi-expiry: not judged' };
    if (!pay.definedRisk) return { within: !r.requireStop, maxLossUsd: null, pctEquity: null, limitPct: r.maxRiskPct, reason: 'unlimited loss (net short calls)' };
    const pct = eq > 0 ? -(pay.maxLossUsd ?? 0) / eq : null;
    return { within: !(r.maxRiskPct > 0) || (pct ?? 0) <= r.maxRiskPct + 1e-9, maxLossUsd: pay.maxLossUsd, maxLossFromMarkUsd: this.maxLossFromMark(group), basis: 'entry (fill prices; the touch for new legs)', pctEquity: pct, limitPct: r.maxRiskPct };
  }

  /**
   * The cheapest trades that bring an underlying's options inside the rules: every single leg (buy or sell, 1..2x the
   * largest held size, on the given contracts, which should share the book's expiry) plus closing each held leg, then
   * every pair of the 20 most improving single moves. Priced at the touch with the book's fees; ranked by cash out
   * (premium paid + fees, net of any credit). Returns up to `top` fixes with the max loss, % of equity and greeks
   * change after each, or why none was found.
   */
  hedgeToRule(underlying: string, contracts: OptionContract[], top = 3, opts: { minDelta?: number; maxDelta?: number } = {}) {
    const status = this.ruleStatus(underlying);
    if (!status) return { status: null, fixes: [], note: 'rules are off: nothing to fix against' };
    if (status.within) return { status, fixes: [], note: 'already within the rules' };
    const held = [...this.positions.values()].filter((p) => p.contract.underlying === underlying);
    const maxQty = Math.max(...held.map((p) => Math.abs(p.qty)), 1);
    const step = held[0]?.contract.style === 'equity' ? 1 : 0.1;
    const sizes = [...new Set([step, maxQty / 2, maxQty, maxQty * 2].map((q) => Math.max(step, Math.round(q / step) * step)))];
    type Move = { symbol: string; contract: OptionContract; side: Side; qty: number; price: number; fee: number };
    const moves: Move[] = [];
    const add = (c: OptionContract, side: Side, qty: number) => {
      const q = this.market.quote(c.symbol);
      const price = side === 'buy' ? q?.ask : q?.bid;
      if (price == null || !(price > 0)) return;
      moves.push({ symbol: c.symbol, contract: c, side, qty: Number(qty.toFixed(8)), price, fee: this.fee(c, qty, price) });
    };
    for (const p of held) add(p.contract, p.qty > 0 ? 'sell' : 'buy', Math.abs(p.qty)); // close each leg
    for (const c of contracts) {
      if (c.underlying !== underlying || c.expiry <= this.broker.now()) continue;
      for (const n of sizes) {
        add(c, 'buy', n);
        add(c, 'sell', n);
      }
    }
    const apply = (ms: Move[]) => {
      let ps = [...this.positions.values()].map((p) => ({ ...p }));
      for (const m of ms) {
        const signed = m.side === 'buy' ? m.qty : -m.qty;
        const x = ps.find((p) => p.symbol === m.symbol);
        if (x) {
          // closing at the touch realises the difference: carry it as a change in avgPrice so the payoff stays in cash terms
          const nq = x.qty + signed;
          if (Math.abs(nq) < EPS) {
            ps = ps.filter((p) => p !== x);
            continue;
          }
          x.avgPrice = Math.sign(x.qty) === Math.sign(nq) && Math.abs(nq) > Math.abs(x.qty) ? (x.avgPrice * x.qty + m.price * signed) / nq : x.avgPrice;
          x.qty = nq;
        } else ps.push({ symbol: m.symbol, contract: m.contract, qty: signed, avgPrice: m.price, openedAt: 0, realized: 0, fees: 0 });
      }
      return ps;
    };
    // cash out of the moves (premium paid − received + fees); realised P&L of closes is already money spent or got
    const cash = (ms: Move[]) => ms.reduce((a, m) => a + (m.side === 'buy' ? 1 : -1) * m.qty * m.contract.multiplier * m.price + m.fee, 0);
    // a close realises vs entry: judge the remaining structure's max loss from today's marks for closed legs, i.e.
    // what the book can still lose from here plus what the fix costs
    const lossFromHere = (ms: Move[]) => {
      // the same basis as the package preview and the rules: held legs at their fills, new legs at the touch
      const ps = apply(ms);
      const st = this.ruleStatus(underlying, ps);
      const added = ms.filter((m) => !held.some((h) => h.symbol === m.symbol));
      return { st, ps, added };
    };
    const score = (ms: Move[]) => {
      const { st } = lossFromHere(ms);
      return st;
    };
    const singles = moves.map((m) => ({ ms: [m], st: score([m]) })).filter((x) => x.st);
    const best = [...singles].sort((a, b) => (b.st!.maxLossUsd ?? -Infinity) - (a.st!.maxLossUsd ?? -Infinity)).slice(0, 20);
    const pairs: { ms: Move[]; st: ReturnType<OptionsBook['ruleStatus']> }[] = [];
    for (let i = 0; i < best.length; i++)
      for (let j = i + 1; j < best.length; j++) {
        if (best[i].ms[0].symbol === best[j].ms[0].symbol) continue;
        const ms = [best[i].ms[0], best[j].ms[0]];
        pairs.push({ ms, st: score(ms) });
      }
    // three legs from the 12 most improving single moves (a wing plus a roll of a short leg is three trades), each
    // symbol once; with the pairs and singles this covers the restructures a PM reaches for on one expiry
    const triples: typeof pairs = [];
    const top12 = best.slice(0, 12);
    for (let i = 0; i < top12.length; i++)
      for (let j = i + 1; j < top12.length; j++)
        for (let k = j + 1; k < top12.length; k++) {
          const ms = [top12[i].ms[0], top12[j].ms[0], top12[k].ms[0]];
          if (new Set(ms.map((m) => m.symbol)).size < 3) continue;
          triples.push({ ms, st: score(ms) });
        }
    // rolls: buy back a short leg and sell another strike of the same type and size (alone the new short can look
    // unbounded, so it never ranks as a single); each roll on its own and with each of the 8 best protective buys
    const closeOf = (p: OptionPosition) => moves.find((m) => m.symbol === p.symbol && m.side === 'buy' && Math.abs(m.qty - Math.abs(p.qty)) < EPS);
    const wingsPool = singles.filter((x) => x.ms[0].side === 'buy' && x.st?.maxLossUsd != null).sort((a, b) => (b.st!.maxLossUsd ?? -Infinity) - (a.st!.maxLossUsd ?? -Infinity)).slice(0, 8);
    for (const h of held.filter((p) => p.qty < 0)) {
      const back = closeOf(h);
      if (!back) continue;
      for (const m of moves) {
        if (m.side !== 'sell' || m.symbol === h.symbol || m.contract.type !== h.contract.type || Math.abs(m.qty - Math.abs(h.qty)) > EPS) continue;
        const roll = [back, m];
        triples.push({ ms: roll, st: score(roll) });
        for (const w of wingsPool) {
          if (w.ms[0].symbol === back.symbol || w.ms[0].symbol === m.symbol) continue;
          const ms = [...roll, w.ms[0]];
          triples.push({ ms, st: score(ms) });
        }
      }
    }
    // one entry per distinct set of legs (closing a leg and buying the same size on it are the same trade)
    const keyOf = (ms: Move[]) => ms.map((m) => `${m.side}:${m.qty}:${m.symbol}`).sort().join('|');
    const uniq = <T extends { ms: Move[] }>(xs: T[]) => {
      const seen = new Set<string>();
      return xs.filter((x) => (seen.has(keyOf(x.ms)) ? false : (seen.add(keyOf(x.ms)), true)));
    };
    const ok = [...singles, ...pairs, ...triples].filter((x) => x.st?.within);
    // delta in units of the underlying (BSM at each leg's mark IV): a fix that flips its sign is a change of view
    const nowT = this.broker.now();
    const deltaOf = (ps: OptionPosition[]) =>
      ps
        .filter((p) => p.contract.underlying === underlying)
        .reduce((a, p) => {
          const q = this.market.quote(p.contract.symbol);
          const S = this.spotFor(p.contract, q);
          if (!S) return a;
          const crypto = p.contract.style === 'crypto';
          const r = crypto ? 0 : this.o.rate;
          return a + p.qty * p.contract.multiplier * bsm({ S, K: p.contract.strike, T: yearsTo(p.contract.expiry, nowT), r, b: crypto ? 0 : r, sigma: q?.markIv ?? this.o.fallbackVol, type: p.contract.type }).delta;
        }, 0);
    const deltaBefore = deltaOf([...this.positions.values()]);
    const withDelta = <T extends { legs: unknown[] }>(v: T, ms: Move[]) => {
      const after = deltaOf(apply(ms));
      const flips = Math.abs(deltaBefore) > 0.05 && Math.sign(after) !== Math.sign(deltaBefore) && Math.abs(after) > 0.05;
      // keeping less than a quarter of the directional exposure is giving up the view, even without a sign flip
      const removes = !flips && Math.abs(deltaBefore) > 0.05 && Math.abs(after) < 0.25 * Math.abs(deltaBefore);
      const viewChange = flips ? `flips the book's delta from ${deltaBefore.toFixed(2)} to ${after.toFixed(2)}: a change of view, not a hedge` : removes ? `takes the book's delta from ${deltaBefore.toFixed(2)} to ${after.toFixed(2)}: it gives up the view (keeps under a quarter of it), not just the tail` : undefined;
      const outside = (opts.minDelta !== undefined && after < opts.minDelta - 1e-9) || (opts.maxDelta !== undefined && after > opts.maxDelta + 1e-9);
      return { ...v, deltaBefore, deltaAfter: after, ...(viewChange ? { viewChange } : {}), ...(outside ? { outsideDeltaBounds: true } : {}) };
    };
    // all in: the structure's max loss plus what closing held legs realises at the touch and every fee of the fix,
    // so a fix that looks inside the limit on the structure alone is not generous by the cost of getting there
    const eqNow = this.broker.summary().equity;
    const allIn = (x: { ms: Move[]; st: ReturnType<OptionsBook['ruleStatus']> }) => {
      let realised = 0;
      for (const m of x.ms) {
        const h = held.find((p) => p.symbol === m.symbol);
        if (!h || (m.side === 'buy') === h.qty > 0) continue;
        const closed = Math.min(m.qty, Math.abs(h.qty));
        realised += Math.sign(h.qty) * closed * h.contract.multiplier * (m.price - h.avgPrice);
      }
      const fees = x.ms.reduce((a, m) => a + m.fee, 0);
      const total = x.st!.maxLossUsd == null ? null : x.st!.maxLossUsd + realised - fees;
      const pct = total == null || !(eqNow > 0) ? null : -total / eqNow;
      return { allInMaxLossUsd: total, allInPctEquity: pct, realisedOnClosesUsd: realised, feesUsd: fees, ...(pct != null && pct > status.limitPct + 1e-9 ? { allInOverLimit: `all in (structure max loss ${(-(x.st!.maxLossUsd ?? 0)).toFixed(0)} + ${(-realised).toFixed(0)} realised on the legs closed + ${fees.toFixed(0)} fees) it is ${(pct * 100).toFixed(2)}% of equity, above the ${(status.limitPct * 100).toFixed(2)}% limit the rule checks on the structure` } : {}) };
    };
    const view = (x: { ms: Move[]; st: ReturnType<OptionsBook['ruleStatus']> }) => withDelta({ legs: x.ms.map((m) => ({ symbol: m.symbol, side: m.side, qty: m.qty, price: m.price, feeUsd: m.fee })), cashOutUsd: cash(x.ms), maxLossAfterUsd: x.st!.maxLossUsd, maxLossFromMarkAfterUsd: x.st!.maxLossFromMarkUsd ?? null, pctEquityAfter: x.st!.pctEquity, ...allIn(x) }, x.ms);
    const fixes = uniq(ok)
      .map(view)
      .filter((f: any) => !f.outsideDeltaBounds)
      // fixes that keep the book's view first (a hedge), then the ones that flip its delta; each group by cash out
      .sort((a, b) => Number(!!(a as any).viewChange) - Number(!!(b as any).viewChange) || Number(!!(a as any).allInOverLimit) - Number(!!(b as any).allInOverLimit) || a.cashOutUsd - b.cashOutUsd || (b.maxLossAfterUsd ?? 0) - (a.maxLossAfterUsd ?? 0))
      .slice(0, top);
    // closing every leg at the touch: always a fix, and the yardstick for the others
    const closeMoves = held.map((p) => moves.find((m) => m.symbol === p.symbol && m.qty === Number(Math.abs(p.qty).toFixed(8)) && m.side === (p.qty > 0 ? 'sell' : 'buy'))).filter((m): m is Move => !!m);
    const closeAll = closeMoves.length === held.length ? { legs: closeMoves.map((m) => ({ symbol: m.symbol, side: m.side, qty: m.qty, price: m.price, feeUsd: m.fee })), cashOutUsd: cash(closeMoves) } : null;
    // partial fixes when nothing fits: defined-risk moves ranked by max loss removed per dollar spent (a deep ITM
    // option that just buys the loss back scores ~1; a wing that caps the tail cheaply scores far higher)
    const base = status.maxLossUsd ?? -Infinity;
    const cut = (x: { st: ReturnType<OptionsBook['ruleStatus']> }) => (x.st!.maxLossUsd! - (Number.isFinite(base) ? base : x.st!.maxLossUsd!));
    // ranked on a plausible shock, not the zero-price max loss (a far wing 'cuts' max loss for a few dollars and
    // does nothing until BTC is near zero): P&L at expiry with the underlying 30% lower, from today's marks
    const S0 = held[0] ? this.spotOf(held[0].contract) ?? held[0].contract.strike : 0;
    const shockS = S0 * 0.7;
    const atShock = (ps: OptionPosition[]) => ps.filter((p) => p.contract.underlying === underlying).reduce((a, p) => a + p.qty * p.contract.multiplier * ((p.contract.type === 'call' ? Math.max(0, shockS - p.contract.strike) : Math.max(0, p.contract.strike - shockS)) - (this.mark(p.contract) ?? p.avgPrice)), 0);
    const shockBefore = atShock([...this.positions.values()]);
    const shockCut = (x: { ms: Move[] }) => atShock(apply(x.ms)) - shockBefore;
    const efficiency = (x: { ms: Move[]; st: ReturnType<OptionsBook['ruleStatus']> }) => shockCut(x) / Math.max(1, cash(x.ms));
    const partial = uniq([...singles, ...pairs, ...triples].filter((x) => x.st?.maxLossUsd != null && cut(x) > 0 && shockCut(x) > 0));
    const tag = (x: { ms: Move[]; st: ReturnType<OptionsBook['ruleStatus']> }) => ({ ...view(x), lossCutUsd: cut(x), shockCutUsd: shockCut(x), shockCutPerUsd: efficiency(x) });
    const inBounds = (f: { outsideDeltaBounds?: boolean }) => !f.outsideDeltaBounds;
    const closest = fixes.length ? [] : [...partial].sort((a, b) => efficiency(b) - efficiency(a)).map(tag).filter(inBounds).slice(0, top);
    // the wings a PM reaches for first: buy a put below each short put (or a call above each short call), same size
    const shortLegs = held.filter((p) => p.qty < 0);
    const wings = uniq(
      singles.filter((x) => {
        const m = x.ms[0];
        return m.side === 'buy' && x.st?.maxLossUsd != null && cut(x) > 0 && shortLegs.some((sh) => sh.contract.type === m.contract.type && Math.abs(m.qty - Math.abs(sh.qty)) < EPS && (m.contract.type === 'put' ? m.contract.strike < sh.contract.strike : m.contract.strike > sh.contract.strike));
      }),
    )
      .sort((a, b) => efficiency(b) - efficiency(a))
      .map(tag)
      .filter(inBounds)
      .slice(0, top);
    return {
      status,
      fixes,
      closeAll,
      ...(closest.length ? { closest } : {}),
      ...(wings.length ? { wings } : {}),
      method: 'single legs, pairs, three-leg combinations of the 12 most improving moves, and rolls of each short leg (alone and with a protective buy) on the given expiry at the touch, with fees; maxLossAfterUsd is on the same basis as the rules and exec_combo_preview (held legs at their fills, new legs at the touch), maxLossFromMarkAfterUsd from today’s marks; fixes ranked by cash out, partial fixes and wings by loss removed at −30% per dollar',
      ...(opts.minDelta !== undefined || opts.maxDelta !== undefined ? { deltaBounds: { min: opts.minDelta ?? null, max: opts.maxDelta ?? null, note: 'fixes, closest and wings whose delta after falls outside these bounds are left out' } } : {}),
      ...(fixes.length ? {} : opts.minDelta !== undefined || opts.maxDelta !== undefined ? { note: `no trade on this expiry both brings max loss under ${(status.limitPct * 100).toFixed(2)}% of equity and keeps delta inside your bounds: relax the bounds, add size on another expiry, or close (closeAll, which goes flat)` } : { note: `no one-, two- or three-leg trade on this expiry brings max loss under ${(status.limitPct * 100).toFixed(2)}% of equity: closeAll is the fix that fits${closest.length ? '; closest and wings are ranked by the loss they remove with the underlying 30% lower at expiry, per dollar spent (shockCutPerUsd), with max loss after shown too' : ''}` }),
    };
  }

  /**
   * A multi-leg structure checked and priced as one package: every leg at the touch, net premium and fees, margin
   * after the whole package vs free, max loss/gain at expiry of the final structure, and the rules judged on the
   * final structure (not leg by leg, so a seagull or condor is not refused for the order its legs are typed in).
   * `netLimit` is the worst net price per package unit the trader accepts (USD; positive = pay, negative = receive).
   */
  previewCombo(legs: { symbol: string; side: Side; qty: number }[], netLimit?: number): ComboPreview {
    const fail = (error: string, extra: Partial<ComboPreview> = {}): ComboPreview => ({ ok: false, error, legs: [], ...extra });
    if (!legs.length || legs.length > 6) return fail('A package takes 1 to 6 legs');
    const now = this.broker.now();
    const priced: ComboPreview['legs'] = [];
    let ps = [...this.positions.values()].map((p) => ({ ...p }));
    const unds = new Set<string>();
    for (const l of legs) {
      const c = parseOption(l.symbol);
      if (!c) return fail(`${l.symbol} is not an option symbol`);
      if (c.expiry <= now) return fail(`${c.symbol} has expired`);
      const step = c.style === 'equity' ? 1 : 0.1;
      const qty = Number((Math.round(l.qty / step) * step).toFixed(8));
      if (!(qty >= step - EPS)) return fail(`${c.symbol}: minimum is ${step} contract${step === 1 ? '' : 's'}`);
      const q = this.market.quote(c.symbol);
      const price = l.side === 'buy' ? q?.ask : q?.bid;
      if (price == null || !(price > 0)) return fail(`${c.symbol}: no ${l.side === 'buy' ? 'offer' : 'bid'} to trade against right now`);
      const mid = q?.bid != null && q?.ask != null && q.bid > 0 && q.ask > 0 ? (q.bid + q.ask) / 2 : null;
      const fee = this.fee(c, qty, price);
      priced.push({ symbol: c.symbol, side: l.side, qty, price, mid, feeUsd: fee, premiumUsd: (l.side === 'buy' ? -1 : 1) * qty * c.multiplier * price, quoteTime: q?.time ?? null });
      unds.add(c.underlying);
      const signed = l.side === 'buy' ? qty : -qty;
      const x = ps.find((p) => p.symbol === c.symbol);
      if (x) x.qty += signed;
      else ps.push({ symbol: c.symbol, contract: c, qty: signed, avgPrice: price, openedAt: 0, realized: 0, fees: 0 });
    }
    ps = ps.filter((p) => Math.abs(p.qty) > EPS);
    const premiumUsd = priced.reduce((a, l) => a + l.premiumUsd, 0);
    const feesUsd = priced.reduce((a, l) => a + l.feeUsd, 0);
    const spreadUsd = priced.reduce((a, l) => a + (l.mid == null ? 0 : Math.abs(l.price - l.mid) * l.qty * (parseOption(l.symbol)!.multiplier)), 0);
    const marginBefore = this.margin();
    const marginAfter = this.margin(ps);
    const free = this.broker.summary().freeMargin;
    const need = marginAfter - marginBefore + feesUsd - Math.max(0, premiumUsd);
    const structures = [...unds].map((u) => {
      const group = ps.filter((p) => p.contract.underlying === u);
      const c = group[0]?.contract;
      return { underlying: u, legs: group.map((p) => ({ symbol: p.symbol, qty: p.qty })), ...(group.length ? expiryPayoff(group, this.spotOf(c!) ?? c!.strike) : { maxLossUsd: 0, maxGainUsd: 0, definedRisk: true }), maxLossFromMarkUsd: this.maxLossFromMark(group), basis: 'maxLossUsd from entry (held fills, new legs at the touch), maxLossFromMarkUsd from today’s marks', rule: this.ruleStatus(u, ps) };
    });
    const out: ComboPreview = { ok: true, legs: priced, premiumUsd, feesUsd, spreadVsMidUsd: spreadUsd, netPerPackageUsd: -premiumUsd, marginNeededUsd: need, ...(need < -EPS ? { marginNote: `negative: the package releases ${(-need).toFixed(2)} USD of margin` } : {}), freeMarginUsd: free, structures, order: 'protective (buy) legs fill first, then the sells, all at the touch in one step' };
    if (netLimit !== undefined && Number.isFinite(netLimit) && -premiumUsd > netLimit + 1e-6)
      return { ...out, ok: false, error: `Net ${(-premiumUsd).toFixed(2)} USD is worse than your limit ${netLimit.toFixed(2)} USD at the touch; packages do not rest here, so nothing is placed` };
    // rules on the final structure, compared with the book before (a package that reduces risk always passes)
    const r = this.broker.account.settings.rules;
    if (r?.enabled) {
      for (const s of structures) {
        const before = this.ruleStatus(s.underlying);
        const worse = !s.rule!.within && (before?.within || (s.rule!.maxLossUsd ?? -Infinity) < (before?.maxLossUsd ?? -Infinity) - 1e-6 || (!s.definedRisk && before?.maxLossUsd != null));
        if (worse) return { ...out, ok: false, error: `Rule: the ${s.underlying} options after this package ${s.rule!.reason ? `have ${s.rule!.reason}` : `lose up to ${(-(s.rule!.maxLossUsd ?? 0)).toFixed(0)} USD at expiry (${((s.rule!.pctEquity ?? 0) * 100).toFixed(2)}% of equity) vs your ${(r.maxRiskPct * 100).toFixed(2)}% per-trade limit`}. Add a wing or size down.` };
      }
    }
    if (need > EPS && need > free + 1e-6) return { ...out, ok: false, error: `Insufficient margin for the package: need ${need.toFixed(2)} USD, free ${free.toFixed(2)} USD` };
    return out;
  }

  /** Places a package checked by previewCombo: all legs fill now, protective legs first; nothing fills if the check fails. */
  placeCombo(legs: { symbol: string; side: Side; qty: number }[], netLimit?: number): { preview: ComboPreview; orders: OptionOrder[] } {
    const p = this.previewCombo(legs, netLimit);
    if (!p.ok) throw new OrderError(p.error ?? 'package refused');
    const ordered = [...p.legs].sort((a, b) => (a.side === b.side ? 0 : a.side === 'buy' ? -1 : 1));
    const orders: OptionOrder[] = [];
    const now = this.broker.now();
    const packageId = this.o.idGen('op_');
    this.packageChecked = true;
    try {
      for (const l of ordered) {
        const c = parseOption(l.symbol)!;
        const o: OptionOrder = { id: this.o.idGen('oo_'), symbol: c.symbol, side: l.side, qty: l.qty, type: 'market', status: 'open', createdAt: now, updatedAt: now };
        this.execute(o, c, l.price, 'trade', true, packageId);
        orders.push(o);
      }
    } finally {
      this.packageChecked = false;
    }
    return { preview: p, orders };
  }

  /** Throws when the trade would take free margin below zero. */
  private checkMargin(c: OptionContract, side: Side, qty: number, price: number) {
    const before = this.margin();
    const after = this.margin(this.simulate(c, side, qty, price));
    const fee = this.fee(c, qty, price);
    const need = after - before + fee;
    const free = this.broker.summary().freeMargin;
    if (need > EPS && need > free + 1e-6) throw new OrderError(`Insufficient margin: need ${need.toFixed(2)} USD, free ${free.toFixed(2)} USD`);
  }

  private simulate(c: OptionContract, side: Side, qty: number, price: number): OptionPosition[] {
    const all = [...this.positions.values()].map((p) => ({ ...p }));
    const signed = side === 'buy' ? qty : -qty;
    const p = all.find((x) => x.symbol === c.symbol);
    if (p) p.qty += signed;
    else all.push({ symbol: c.symbol, contract: c, qty: signed, avgPrice: price, openedAt: 0, realized: 0, fees: 0 });
    return all;
  }

  /** set while a package already checked as a whole is filling: its legs skip the per-leg margin check */
  private packageChecked = false;

  private execute(o: OptionOrder, c: OptionContract, price: number, kind: OptionFill['kind'], sync = false, packageId?: string) {
    const now = this.broker.now();
    try {
      if (kind === 'trade' && !this.packageChecked) this.checkMargin(c, o.side, o.qty, price);
    } catch (e) {
      o.status = 'rejected';
      o.reason = (e as Error).message;
      o.updatedAt = now;
      this.orders.delete(o.id);
      this.emit({ type: 'option_order', order: o });
      if (sync) throw e;
      this.notice('error', `${c.symbol}: option order rejected — ${o.reason}`);
      return;
    }
    const fee = kind === 'trade' || kind === 'liquidation' ? this.fee(c, o.qty, price) : 0;
    const realized = this.apply(c, o.side === 'buy' ? o.qty : -o.qty, price, fee);
    o.status = 'filled';
    o.fillPrice = price;
    o.updatedAt = now;
    this.orders.delete(o.id);
    const q = this.market.quote(c.symbol);
    const mid = q?.bid != null && q?.ask != null && q.bid > 0 && q.ask > 0 ? (q.bid + q.ask) / 2 : q?.mark ?? undefined;
    const spot = this.spotFor(c, q) ?? undefined;
    this.record({ id: this.o.idGen('of_'), symbol: c.symbol, side: o.side, qty: o.qty, price, fee, realized, time: now, kind, packageId, ...(kind === 'trade' ? { mid: mid ?? undefined, spot, iv: q?.markIv ?? undefined, ruleChecked: true } : {}) });
    this.emit({ type: 'option_order', order: o });
  }

  /** Move a position by `signed` contracts at `price`; returns realised P&L (already booked to the broker). */
  private apply(c: OptionContract, signed: number, price: number, fee: number): number {
    const now = this.broker.now();
    let p = this.positions.get(c.symbol);
    let realized = 0;
    if (!p) {
      const q0 = this.market.quote(c.symbol);
      const s0 = this.spotFor(c, q0);
      p = { symbol: c.symbol, contract: c, qty: signed, avgPrice: price, openedAt: now, realized: 0, fees: 0, ...(s0 && q0?.markIv != null ? { anchor: { spot: s0, iv: q0.markIv, premium: price, at: now, source: 'fill' as const } } : {}) };
      this.positions.set(c.symbol, p);
    } else if (Math.sign(p.qty) === Math.sign(signed)) {
      p.avgPrice = (Math.abs(p.qty) * p.avgPrice + Math.abs(signed) * price) / (Math.abs(p.qty) + Math.abs(signed));
      p.qty += signed;
    } else {
      const closing = Math.min(Math.abs(p.qty), Math.abs(signed));
      realized = Math.sign(p.qty) * closing * c.multiplier * (price - p.avgPrice);
      const rest = Math.abs(signed) - closing;
      p.qty += Math.sign(signed) * closing;
      if (rest > EPS) {
        p.qty = Math.sign(signed) * rest;
        p.avgPrice = price;
        p.openedAt = now;
        p.anchor = undefined; // a flipped position starts its attribution again
      }
    }
    p.qty = Number(p.qty.toFixed(8));
    p.realized += realized;
    p.fees += fee;
    if (realized) this.broker.adjustBalance(realized, 'option_pnl', c.symbol);
    if (fee) this.broker.adjustBalance(-fee, 'option_fee', c.symbol);
    if (Math.abs(p.qty) < EPS) {
      this.positions.delete(c.symbol);
      this.emit({ type: 'option_position', symbol: c.symbol, position: null });
    } else this.emit({ type: 'option_position', symbol: c.symbol, position: p });
    return realized;
  }

  private record(f: OptionFill) {
    this.fills.push(f);
    if (this.fills.length > 500) this.fills.splice(0, this.fills.length - 500);
    this.emit({ type: 'option_fill', fill: f });
  }

  // ---------------------------------------------------------------- the clock

  /** Call on every quote refresh: fills resting limits, settles expiries, enforces the stop-out. */
  update() {
    const now = this.broker.now();
    for (const o of [...this.orders.values()]) {
      const c = parseOption(o.symbol)!;
      if (c.expiry <= now) {
        o.status = 'cancelled';
        o.reason = 'expired';
        o.updatedAt = now;
        this.orders.delete(o.id);
        this.emit({ type: 'option_order', order: o });
        continue;
      }
      const q = this.market.quote(o.symbol);
      const touch = o.side === 'buy' ? q?.ask : q?.bid;
      // a resting limit fills at its own price once the other side trades through it
      if (touch != null && touch > 0 && (o.side === 'buy' ? touch < o.limitPrice! : touch > o.limitPrice!)) this.execute(o, c, o.limitPrice!, 'trade');
    }
    for (const p of [...this.positions.values()]) {
      const c = p.contract;
      if (c.expiry <= now) { this.settle(p); continue; }
      if (c.style !== 'equity' || c.type !== 'call' || p.qty >= 0) continue;
      const div = this.market.nextExDividend?.(c.root);
      const S = this.spotOf(c);
      if (!div || !S || div.time <= now || div.time > c.expiry) continue;
      // Find the preceding NYSE session close, including weekends and exchange holidays.
      let minute = Math.floor(div.time / 86400) * 86400 - 60;
      while (!isMarketOpen('us_equity', minute) && minute > div.time - 10 * 86400) minute -= 60;
      if (now < minute + 60) continue;
      const T = yearsTo(c.expiry, now);
      const signal = earlyExerciseOptimal(c, S, T, this.o.rate, 0, this.market.quote(c.symbol)?.markIv ?? this.o.fallbackVol, { t: yearsTo(div.time, now), amount: div.amount });
      if (signal.optimal) this.settle(p, S, div.estimated ? `${signal.reason} (estimated dividend)` : signal.reason);
    }
    this.enforceStopOut();
  }

  private settle(p: OptionPosition, earlySpot?: number, reason?: string) {
    const c = p.contract;
    const twap = c.style === 'crypto' ? this.market.settlementTwap?.(c) : undefined;
    const S = earlySpot ?? twap ?? this.market.settlement?.(c) ?? this.spotOf(c);
    const settlementMethod = c.style === 'crypto' ? (twap !== undefined ? 'twap' : 'spot-fallback') : undefined;
    if (S === undefined) return; // wait for a price
    const now = this.broker.now();
    const intrinsic = Math.max(0, c.type === 'call' ? S - c.strike : c.strike - S);
    const long = p.qty > 0; // read before apply() moves the position to zero
    const signedQty = p.qty;
    const side: Side = long ? 'sell' : 'buy';
    const qty = Math.abs(p.qty);
    if (c.settlement === 'physical' && intrinsic >= 0.01) {
      // exercise (long) or assignment (short): the premium is spent/kept, the stock moves at the strike
      const units = qty * c.multiplier;
      const stockSide: Side = (c.type === 'call') === long ? 'buy' : 'sell';
      const realized = this.apply(c, -signedQty, 0, 0);
      const ok = this.broker.deliver(c.underlying, stockSide, units, c.strike);
      if (ok) {
        this.record({ id: this.o.idGen('of_'), symbol: c.symbol, side, qty, price: 0, fee: 0, realized, time: now, kind: long ? 'exercise' : 'assignment', reason, note: `${stockSide} ${units} ${c.underlying} at ${c.strike} (settlement ${S.toFixed(2)})` });
        this.notice('info', `${c.symbol} ${long ? 'exercised' : 'assigned'}: ${stockSide} ${units} ${c.underlying} at ${c.strike}.`);
      } else {
        // not enough margin to take delivery: the broker would close it out; settle the intrinsic in cash
        const cash = Math.sign(signedQty) * units * intrinsic;
        this.broker.adjustBalance(cash, 'option_pnl', c.symbol);
        this.record({ id: this.o.idGen('of_'), symbol: c.symbol, side, qty, price: intrinsic, fee: 0, realized: realized + cash, time: now, kind: 'expiry', note: 'delivery refused for margin — settled in cash' });
        this.notice('warn', `${c.symbol}: not enough margin to take delivery of ${units} ${c.underlying}; settled in cash.`);
      }
      return;
    }
    const realized = this.apply(c, -signedQty, intrinsic, 0);
    this.record({ id: this.o.idGen('of_'), symbol: c.symbol, side, qty, price: intrinsic, fee: 0, realized, time: now, kind: 'expiry', settlementMethod, note: `settled at ${S.toFixed(2)}` });
  }

  private enforceStopOut() {
    const stopOut = this.broker.account.settings.stopOutLevel;
    for (let guard = 0; guard < 50; guard++) {
      const s = this.broker.summary();
      if (s.marginLevel === null || s.marginLevel >= stopOut || !this.positions.size) return;
      const worst = [...this.positions.values()].sort((a, b) => a.qty * a.contract.multiplier * (this.mark(a.contract) - a.avgPrice) - b.qty * b.contract.multiplier * (this.mark(b.contract) - b.avgPrice))[0];
      const q = this.market.quote(worst.symbol);
      const price = worst.qty > 0 ? q?.bid : q?.ask;
      if (price == null || !(price > 0)) return; // no market to close into
      const o: OptionOrder = { id: this.o.idGen('oo_'), symbol: worst.symbol, side: worst.qty > 0 ? 'sell' : 'buy', qty: Math.abs(worst.qty), type: 'market', status: 'open', createdAt: this.broker.now(), updatedAt: this.broker.now() };
      this.execute(o, worst.contract, price, 'liquidation');
      this.notice('error', `Stop-out: ${worst.symbol} option position closed at margin level ${(s.marginLevel * 100).toFixed(0)}%.`);
    }
  }

  serialize(): OptionsState {
    return { positions: [...this.positions.values()], orders: [...this.orders.values()], fills: this.fills.slice(-500) };
  }
}
