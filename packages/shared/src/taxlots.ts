/**
 * Tax-lot accounting: which shares did you sell, what did they cost, how long were they held, and does the
 * US wash-sale rule disallow the loss?
 *
 * - Lot matching: FIFO, LIFO or HIFO (highest cost first — usually the lowest tax), per symbol.
 *   Buy fees go into the lot's basis; sell fees reduce proceeds.
 * - Holding period (US): long-term when sold more than one year after acquisition (IRC §1222).
 * - Wash sale (IRC §1091, IRS Pub. 550): a loss on a sale is disallowed if substantially identical shares are
 *   acquired within 30 days before or after the sale. The disallowed loss is added to the basis of the
 *   replacement shares, and their holding period includes the sold shares'. Each replacement share can absorb
 *   one washed share. "Substantially identical" is approximated as the same symbol. Applied to long positions
 *   in securities only; US crypto is property and is not subject to §1091 (as of 2026).
 * Shorts are matched lot by lot too (short-term by rule, §1233), with no wash-sale adjustment.
 * This is a record-keeping aid, not tax advice.
 */
import type { Fill } from './types.ts';

export type LotMethod = 'fifo' | 'lifo' | 'hifo';

export interface Lot {
  id: string;
  symbol: string;
  /** +1 long lot, -1 short lot */
  dir: 1 | -1;
  qty: number;
  /** total cost (long) or total proceeds (short) for the remaining qty, fees included */
  basis: number;
  acquired: number;
  /** holding-period start (earlier than `acquired` when a wash sale tacked a holding period on) */
  holdingFrom: number;
  /** disallowed loss added to this lot's basis */
  washAdjustment: number;
}

export interface Disposal {
  symbol: string;
  lotId: string;
  dir: 1 | -1;
  qty: number;
  acquired: number;
  holdingFrom: number;
  sold: number;
  proceeds: number;
  basis: number;
  /** proceeds − basis (long) or basis − cost (short) before wash-sale adjustment */
  gain: number;
  term: 'short' | 'long';
  /** loss disallowed under the wash-sale rule (positive number) */
  washDisallowed: number;
  /** gain + washDisallowed: what is reportable this year */
  reportableGain: number;
}

export interface TaxYearSummary {
  year: number;
  shortTerm: number;
  longTerm: number;
  washDisallowed: number;
  disposals: number;
}

export interface TaxLotReport {
  method: LotMethod;
  disposals: Disposal[];
  open: Lot[];
  years: TaxYearSummary[];
  totals: { shortTerm: number; longTerm: number; washDisallowed: number };
  notes: string[];
}

export interface TaxLotOptions {
  method?: LotMethod;
  /** symbols the wash-sale rule applies to (default: everything not ending in USDT/USD crypto-style) */
  washSale?: (symbol: string) => boolean;
  /** USD per unit of the quote currency (default 1) */
  usdPer?: (symbol: string) => number;
}

const DAY = 86400;
const WASH_WINDOW = 30 * DAY;

/** True if `sold` is more than one calendar year after `from` (the day after the anniversary or later). */
export function isLongTerm(from: number, sold: number): boolean {
  const a = new Date(from * 1000);
  const anniv = Date.UTC(a.getUTCFullYear() + 1, a.getUTCMonth(), a.getUTCDate()) / 1000;
  return Math.floor(sold / DAY) > Math.floor(anniv / DAY);
}

const defaultWash = (s: string) => !/(USDT|USDC|BUSD|FDUSD)$/.test(s);

export function taxLots(fillsIn: Fill[], opts: TaxLotOptions = {}): TaxLotReport {
  const method = opts.method ?? 'fifo';
  const washes = opts.washSale ?? defaultWash;
  const usd = opts.usdPer ?? (() => 1);
  const fills = [...fillsIn].filter((f) => f.qty > 0 && f.price > 0).sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
  const lots = new Map<string, Lot[]>();
  const disposals: Disposal[] = [];
  // every purchase, past AND future, is a potential replacement within ±30 days of a loss sale;
  // each share of it can absorb one washed share. Lot ids are the opening fill's id.
  const acquisitions = fills.filter((f) => f.side === 'buy').map((f) => ({ lotId: f.id, symbol: f.symbol, time: f.time, capacity: f.qty }));
  const pending = new Map<string, { amount: number; tack: number }[]>();
  const byId = new Map<string, Lot>();

  const pick = (open: Lot[]) => {
    if (method === 'fifo') return open[0];
    if (method === 'lifo') return open[open.length - 1];
    return open.reduce((best, l) => (l.basis / l.qty > best.basis / best.qty ? l : best));
  };

  for (const f of fills) {
    const u = usd(f.symbol);
    const dir: 1 | -1 = f.side === 'buy' ? 1 : -1;
    const open = lots.get(f.symbol) ?? [];
    let qty = f.qty;
    const unitFee = (f.fee * u) / f.qty;
    const thisSale: Disposal[] = [];
    // 1) close opposite-direction lots
    while (qty > 1e-12 && open.length && open[0].dir === -dir) {
      const lot = pick(open);
      const q = Math.min(qty, lot.qty);
      const share = q / lot.qty;
      const lotBasis = lot.basis * share;
      const value = q * f.price * u;
      // long lot sold: proceeds = value − fee; short lot covered: cost = value + fee
      const proceeds = lot.dir === 1 ? value - unitFee * q : lotBasis;
      const basis = lot.dir === 1 ? lotBasis : value + unitFee * q;
      const gain = proceeds - basis;
      const d: Disposal = {
        symbol: f.symbol,
        lotId: lot.id,
        dir: lot.dir,
        qty: q,
        acquired: lot.acquired,
        holdingFrom: lot.holdingFrom,
        sold: f.time,
        proceeds,
        basis,
        gain,
        term: lot.dir === 1 && isLongTerm(lot.holdingFrom, f.time) ? 'long' : 'short',
        washDisallowed: 0,
        reportableGain: gain,
      };
      disposals.push(d);
      thisSale.push(d);
      lot.qty -= q;
      lot.basis -= lotBasis;
      qty -= q;
      if (lot.qty <= 1e-12) open.splice(open.indexOf(lot), 1);
    }
    // 2) wash sale on losing long disposals — after the whole sale is matched, so shares sold in this same
    //    sale never count as each other's replacement
    if (washes(f.symbol)) {
      const soldNow = new Set(thisSale.map((d) => d.lotId));
      for (const d of thisSale) {
        if (d.dir !== 1 || d.gain >= 0) continue;
        let need = d.qty;
        for (const a of acquisitions) {
          if (need <= 1e-12) break;
          if (a.symbol !== f.symbol || soldNow.has(a.lotId) || a.capacity <= 1e-12) continue;
          if (Math.abs(a.time - f.time) > WASH_WINDOW || a.lotId === f.id) continue;
          // a replacement bought earlier must still be held; one bought later has no lot yet
          const held = byId.get(a.lotId);
          const cap = a.time <= f.time ? Math.min(a.capacity, held?.qty ?? 0) : a.capacity;
          if (cap <= 1e-12) continue;
          const take = Math.min(need, cap);
          a.capacity -= take;
          need -= take;
          const amount = (-d.gain * take) / d.qty;
          d.washDisallowed += amount;
          const tack = f.time - d.holdingFrom;
          if (held && held.qty > 1e-12) {
            held.basis += amount;
            held.washAdjustment += amount;
            held.holdingFrom = Math.min(held.holdingFrom, held.acquired - tack);
          } else pending.set(a.lotId, [...(pending.get(a.lotId) ?? []), { amount, tack }]);
        }
        d.reportableGain = d.gain + d.washDisallowed;
      }
    }
    // 3) whatever is left opens a new lot
    if (qty > 1e-12) {
      const id = `${f.id}`;
      const value = qty * f.price * u;
      const lot: Lot = { id, symbol: f.symbol, dir, qty, basis: dir === 1 ? value + unitFee * qty : value - unitFee * qty, acquired: f.time, holdingFrom: f.time, washAdjustment: 0 };
      for (const p of pending.get(id) ?? []) {
        lot.basis += p.amount;
        lot.washAdjustment += p.amount;
        lot.holdingFrom = Math.min(lot.holdingFrom, lot.acquired - p.tack);
      }
      pending.delete(id);
      open.push(lot);
      byId.set(id, lot);
    }
    lots.set(f.symbol, open);
  }

  // replacements bought after a loss sale received their adjustment when their lot opened (above), so their
  // own later disposals already use the adjusted basis.
  const years = new Map<number, TaxYearSummary>();
  for (const d of disposals) {
    const y = new Date(d.sold * 1000).getUTCFullYear();
    const s = years.get(y) ?? { year: y, shortTerm: 0, longTerm: 0, washDisallowed: 0, disposals: 0 };
    if (d.term === 'long') s.longTerm += d.reportableGain;
    else s.shortTerm += d.reportableGain;
    s.washDisallowed += d.washDisallowed;
    s.disposals++;
    years.set(y, s);
  }
  const ys = [...years.values()].sort((a, b) => a.year - b.year);
  const notes: string[] = [];
  const leftover = [...pending.values()].flat().reduce((a, p) => a + p.amount, 0);
  if (leftover > 0) notes.push(`$${leftover.toFixed(2)} of disallowed loss belongs to replacement shares that were already sold; it is shown as disallowed but not carried into a lot.`);
  notes.push('Record-keeping aid, not tax advice. "Substantially identical" is approximated as the same symbol; options and related ETFs are not linked.');
  return {
    method,
    disposals,
    open: [...lots.values()].flat(),
    years: ys,
    totals: { shortTerm: ys.reduce((a, y) => a + y.shortTerm, 0), longTerm: ys.reduce((a, y) => a + y.longTerm, 0), washDisallowed: ys.reduce((a, y) => a + y.washDisallowed, 0) },
    notes,
  };
}
