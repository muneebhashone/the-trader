import { type Instrument, type Quote, fixedQuoteUsd, isLotBased } from '@trader/shared';

const USD_LIKE = new Set(['USD', 'USDT', 'USDC', 'FDUSD']);
const mid = (q: Quote) => (q.bid + q.ask) / 2;

/** USD value of 1 unit of the instrument's quote currency, from live quotes. */
export function usdPerQuote(inst: Instrument, quotes: Record<string, Quote>): number {
  const c = inst.quote;
  if (USD_LIKE.has(c)) return 1;
  const fixed = fixedQuoteUsd(c);
  if (fixed !== undefined) return fixed;
  const d = quotes[`${c}USD`];
  if (d) return mid(d);
  const i = quotes[`USD${c}`];
  if (i) return 1 / mid(i);
  if (inst.base === 'USD') {
    const s = quotes[inst.symbol];
    if (s) return 1 / mid(s);
  }
  return 1;
}

export function pnlUsd(inst: Instrument, side: 'long' | 'short' | 'buy' | 'sell', qty: number, entry: number, exit: number, quotes: Record<string, Quote>) {
  const sign = side === 'long' || side === 'buy' ? 1 : -1;
  return (exit - entry) * qty * sign * usdPerQuote(inst, quotes);
}

export function qtyLabel(inst: Instrument, units: number): string {
  if (isLotBased(inst)) return `${+(units / inst.lotSize).toFixed(2)} lot${units / inst.lotSize === 1 ? '' : 's'}`;
  if (inst.market === 'stock') return `${+units.toFixed(3)} sh`;
  return `${+units.toFixed(6)} ${inst.base}`;
}

export function distanceLabel(inst: Instrument, a: number, b: number): string {
  const d = Math.abs(a - b);
  const pct = (d / a) * 100;
  if (inst.market === 'commodity' && inst.pipSize) return `${(d / inst.pipSize).toFixed(0)} ticks · ${pct.toFixed(2)}%`;
  if (inst.market === 'forex' && inst.pipSize) return `${(d / inst.pipSize).toFixed(1)} pips · ${pct.toFixed(2)}%`;
  return `${d.toFixed(inst.pricePrecision)} · ${pct.toFixed(2)}%`;
}
