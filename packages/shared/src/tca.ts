/**
 * Transaction-cost analysis: what each fill actually cost, decomposed the way an execution desk does it.
 *
 * Per fill, with s = +1 for a buy and -1 for a sell, and every cost positive when it hurt you:
 *  - delay     = s · (mid_at_fill − arrival_mid) / arrival_mid   the market moved while the order waited
 *  - spread    = half the quoted spread, for a taker fill          the price of immediacy
 *  - impact    = s · (price − mid_at_fill) / mid − spread           slippage and market impact beyond the spread
 *  - fees      = fee / notional
 *  - shortfall = delay + spread + impact + fees = s · (price − arrival) / arrival + fees   (Perold 1988)
 *
 * The broker records the arrival mid and the fill's mid and spread. Older fills don't have them; a reference
 * price (e.g. the 1-minute bar's open) can be passed in instead, and those fills are counted as `estimated`.
 */
import type { AlgoOrder, Fill } from './types.ts';

export interface TcaBucket {
  key: string;
  fills: number;
  notionalUsd: number;
  feesUsd: number;
  /** notional-weighted, basis points */
  feesBps: number;
  spreadBps: number;
  impactBps: number;
  delayBps: number;
  shortfallBps: number;
  shortfallUsd: number;
}

export interface TcaReport {
  fills: number;
  /** fills with a recorded mid (exact), and with only a reference price (estimated) */
  exact: number;
  estimated: number;
  total: TcaBucket;
  bySymbol: TcaBucket[];
  bySize: TcaBucket[];
  byHour: TcaBucket[];
  byType: TcaBucket[];
  byLiquidity: TcaBucket[];
  algos: { id: string; symbol: string; style: string; side: string; qty: number; filledQty: number; arrivalPrice?: number; avgPrice?: number; shortfallBps?: number }[];
  shadow: { fills: number; meanDiffBps: number | null; bySymbol: { symbol: string; n: number; meanDiffBps: number }[] } | null;
  notes: string[];
}

export interface TcaOptions {
  /** USD value of one unit of the instrument's quote currency (default 1) */
  usdPer?: (symbol: string) => number;
  /** average daily volume in units, for size buckets */
  adv?: Record<string, number>;
  /** a reference price for fills with no recorded mid */
  ref?: (f: Fill) => number | undefined;
  algos?: AlgoOrder[];
  shadow?: { symbol: string; diffBps?: number }[];
  /** ignore liquidation / funding pseudo-fills (default true) */
  skipLiquidations?: boolean;
}

interface Cost {
  key: Record<string, string>;
  notional: number;
  fee: number;
  spread: number;
  impact: number;
  delay: number;
}

export const SIZE_BUCKETS: { label: string; max: number }[] = [
  { label: '< 0.1% ADV', max: 0.001 },
  { label: '0.1–1% ADV', max: 0.01 },
  { label: '1–5% ADV', max: 0.05 },
  { label: '≥ 5% ADV', max: Infinity },
];

export function sizeBucket(qty: number, adv: number | undefined): string {
  if (!adv || adv <= 0) return 'ADV unknown';
  const x = qty / adv;
  return SIZE_BUCKETS.find((b) => x < b.max)!.label;
}

/** Cost decomposition of one fill (fractions, not bp). Returns null when no reference price exists. */
export function fillCost(f: Fill, ref?: number): { spread: number; impact: number; delay: number; fees: number; exact: boolean } | null {
  const s = f.side === 'buy' ? 1 : -1;
  const mid = f.mid ?? ref;
  if (!mid || mid <= 0 || !(f.price > 0) || !(f.qty > 0)) return null;
  const arrival = f.arrivalMid && f.arrivalMid > 0 ? f.arrivalMid : mid;
  const exec = (s * (f.price - mid)) / mid;
  const half = f.mid !== undefined && f.spread !== undefined && f.liquidity === 'taker' ? f.spread / 2 / mid : 0;
  // a taker can't pay less than zero spread; anything beyond the half-spread is slippage / impact
  const spread = Math.max(0, Math.min(half, exec));
  return {
    spread,
    impact: exec - spread,
    delay: (s * (mid - arrival)) / arrival,
    fees: f.fee / (f.qty * f.price),
    exact: f.mid !== undefined,
  };
}

function bucket(key: string, xs: Cost[]): TcaBucket {
  const n = xs.reduce((a, c) => a + c.notional, 0);
  const w = (k: 'spread' | 'impact' | 'delay') => (n > 0 ? (xs.reduce((a, c) => a + c[k] * c.notional, 0) / n) * 1e4 : 0);
  const feesUsd = xs.reduce((a, c) => a + c.fee, 0);
  const feesBps = n > 0 ? (feesUsd / n) * 1e4 : 0;
  const spreadBps = w('spread');
  const impactBps = w('impact');
  const delayBps = w('delay');
  const shortfallBps = spreadBps + impactBps + delayBps + feesBps;
  return { key, fills: xs.length, notionalUsd: n, feesUsd, feesBps, spreadBps, impactBps, delayBps, shortfallBps, shortfallUsd: (shortfallBps / 1e4) * n };
}

function group(costs: Cost[], dim: string, order?: string[]): TcaBucket[] {
  const m = new Map<string, Cost[]>();
  for (const c of costs) m.set(c.key[dim], [...(m.get(c.key[dim]) ?? []), c]);
  const out = [...m].map(([k, xs]) => bucket(k, xs));
  if (order) return out.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
  return out.sort((a, b) => b.shortfallUsd - a.shortfallUsd);
}

export function transactionCosts(fills: Fill[], opts: TcaOptions = {}): TcaReport {
  const usd = opts.usdPer ?? (() => 1);
  const costs: Cost[] = [];
  let exact = 0;
  let estimated = 0;
  let skipped = 0;
  for (const f of fills) {
    if ((opts.skipLiquidations ?? true) && f.kind === 'liquidation') continue;
    const c = fillCost(f, f.mid === undefined ? opts.ref?.(f) : undefined);
    if (!c) {
      skipped++;
      continue;
    }
    if (c.exact) exact++;
    else estimated++;
    const u = usd(f.symbol);
    const notional = f.qty * f.price * u;
    costs.push({
      key: {
        all: 'all',
        symbol: f.symbol,
        size: sizeBucket(f.qty, opts.adv?.[f.symbol]),
        hour: `${String(new Date(f.time * 1000).getUTCHours()).padStart(2, '0')}:00 UTC`,
        type: f.orderType ?? f.kind,
        liquidity: f.liquidity,
      },
      notional,
      fee: f.fee * u,
      spread: c.spread,
      impact: c.impact,
      delay: c.delay,
    });
  }
  const notes: string[] = [];
  if (estimated) notes.push(`${estimated} fill(s) predate quote capture: their mid is the reference price you supplied (an estimate), and their spread can't be separated from impact.`);
  if (skipped) notes.push(`${skipped} fill(s) had no reference price and are left out.`);
  const sh = opts.shadow?.filter((r) => r.diffBps !== undefined) ?? [];
  const bySym = new Map<string, number[]>();
  for (const r of sh) bySym.set(r.symbol, [...(bySym.get(r.symbol) ?? []), r.diffBps!]);
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  return {
    fills: costs.length,
    exact,
    estimated,
    total: bucket('all', costs),
    bySymbol: group(costs, 'symbol'),
    bySize: group(costs, 'size', [...SIZE_BUCKETS.map((b) => b.label), 'ADV unknown']),
    byHour: group(costs, 'hour').sort((a, b) => a.key.localeCompare(b.key)),
    byType: group(costs, 'type'),
    byLiquidity: group(costs, 'liquidity'),
    algos: (opts.algos ?? []).map((a) => ({ id: a.id, symbol: a.symbol, style: a.style, side: a.side, qty: a.qty, filledQty: a.filledQty, arrivalPrice: a.arrivalPrice, avgPrice: a.avgPrice, shortfallBps: a.shortfallBps })),
    shadow: opts.shadow ? { fills: sh.length, meanDiffBps: sh.length ? mean(sh.map((r) => r.diffBps!)) : null, bySymbol: [...bySym].map(([symbol, xs]) => ({ symbol, n: xs.length, meanDiffBps: mean(xs) })) } : null,
    notes,
  };
}
