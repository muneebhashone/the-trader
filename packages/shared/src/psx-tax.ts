/**
 * Capital gains tax on PSX trades: what the sim's P&L would be after the tax NCCPL actually deducts.
 *
 *  - Rate: 15% for filers (on the Active Taxpayers List), 30% for non-filers — Income Tax Ordinance
 *    Division VII Part I of the First Schedule, as amended by Finance Act 2024 for securities acquired on
 *    or after 1 July 2024. Older holdings had holding-period slabs; the sim's trades are all recent.
 *  - Netting: gains and losses on listed securities are netted within the tax year (1 July – 30 June).
 *    A net capital loss can be carried forward and set off against gains of the next three tax years
 *    (section 37A(4)); it cannot be set off against salary or business income.
 *  - Brokerage and exchange fees are part of cost / sale price, so net trade P&L (after fees) is the gain.
 * Educational estimate — NCCPL's computation also handles dividends, bonus shares and other events.
 */
import type { Trade } from './types.ts';
import { PSX_FEES } from './instruments.ts';

export interface PsxTaxYear {
  /** e.g. "2026-27" (1 Jul 2026 – 30 Jun 2027) */
  year: string;
  gains: number;
  losses: number;
  net: number;
  /** losses brought forward and used this year */
  lossUsed: number;
  taxable: number;
  tax: number;
  /** loss carried into later years at year end */
  carryForward: number;
}

export interface PsxTaxReport {
  filer: boolean;
  rate: number;
  years: PsxTaxYear[];
  pnl: number;
  tax: number;
  afterTax: number;
  note: string;
}

function taxYearOf(t: number): { key: number; label: string } {
  const d = new Date(t * 1000 + 5 * 3600 * 1000); // Asia/Karachi (UTC+5, no DST)
  const y = d.getUTCMonth() >= 6 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
  return { key: y, label: `${y}-${String((y + 1) % 100).padStart(2, '0')}` };
}

/** `isPsx(symbol)` picks the PSX trades (P&L in account currency; the tax is a fraction of it). */
export function psxCapitalGainsTax(trades: Trade[], isPsx: (symbol: string) => boolean, filer = true): PsxTaxReport | null {
  const ts = trades.filter((t) => t.status === 'closed' && t.exitReason !== 'reset' && t.closedAt && isPsx(t.symbol));
  if (!ts.length) return null;
  const rate = filer ? PSX_FEES.cgtFiler : PSX_FEES.cgtNonFiler;
  const byYear = new Map<number, { label: string; gains: number; losses: number }>();
  for (const t of ts) {
    const y = taxYearOf(t.closedAt!);
    const e = byYear.get(y.key) ?? { label: y.label, gains: 0, losses: 0 };
    if (t.pnl >= 0) e.gains += t.pnl;
    else e.losses += -t.pnl;
    byYear.set(y.key, e);
  }
  const keys = [...byYear.keys()].sort((a, b) => a - b);
  // loss pool: [year, amount], each usable for three following years
  const pool: { year: number; amount: number }[] = [];
  const years: PsxTaxYear[] = [];
  for (let y = keys[0]; y <= keys[keys.length - 1]; y++) {
    const e = byYear.get(y);
    if (!e) continue;
    for (let k = pool.length - 1; k >= 0; k--) if (y - pool[k].year > 3) pool.splice(k, 1);
    const net = e.gains - e.losses;
    let lossUsed = 0;
    let taxable = 0;
    if (net > 0) {
      let left = net;
      for (const p of pool) {
        const use = Math.min(p.amount, left);
        p.amount -= use;
        left -= use;
        lossUsed += use;
      }
      taxable = left;
    } else if (net < 0) pool.push({ year: y, amount: -net });
    const carryForward = pool.reduce((a, p) => a + p.amount, 0);
    years.push({ year: e.label, gains: e.gains, losses: e.losses, net, lossUsed, taxable, tax: taxable * rate, carryForward });
  }
  const pnl = ts.reduce((a, t) => a + t.pnl, 0);
  const tax = years.reduce((a, y) => a + y.tax, 0);
  return {
    filer,
    rate,
    years,
    pnl,
    tax,
    afterTax: pnl - tax,
    note: `CGT ${(rate * 100).toFixed(0)}% (${filer ? 'filer' : 'non-filer'}), netted per Jul–Jun tax year, losses carried forward 3 years. NCCPL deducts it; the sim's balance does not.`,
  };
}
