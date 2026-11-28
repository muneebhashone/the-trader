/**
 * Trade-print tapes: parse, merge, slice, aggregate, and infer resting depth — all pure, no I/O.
 *
 * The archive loader (download, checksum, cache) lives in @trader/data; the backtester walks a bar with the
 * prints that happened inside it, so the order in which a stop and a target were reached is data, not an
 * assumption about the bar's shape.
 */
import type { Candle, TickTape } from './types.ts';

/** Grow-on-demand columnar builder. */
export class TapeBuilder {
  private time = new Float64Array(1 << 16);
  private price = new Float64Array(1 << 16);
  private qty = new Float64Array(1 << 16);
  private buy = new Uint8Array(1 << 16);
  length = 0;
  constructor(
    private symbol: string,
    private source: string,
    /** merge consecutive prints at the same price with the same aggressor */
    private merge = true,
  ) {}
  push(time: number, price: number, qty: number, buy: boolean) {
    const n = this.length;
    // never merge across a minute boundary: every timeframe is whole minutes, so a merged step can't carry a
    // print (and its volume) from the end of one bar into the start of the next
    if (this.merge && n > 0 && this.price[n - 1] === price && this.buy[n - 1] === (buy ? 1 : 0) && Math.floor(this.time[n - 1] / 60) === Math.floor(time / 60)) {
      this.qty[n - 1] += qty;
      return;
    }
    if (n === this.time.length) this.grow();
    this.time[n] = time;
    this.price[n] = price;
    this.qty[n] = qty;
    this.buy[n] = buy ? 1 : 0;
    this.length = n + 1;
  }
  private grow() {
    const cap = this.time.length * 2;
    const t = new Float64Array(cap);
    t.set(this.time);
    this.time = t;
    const p = new Float64Array(cap);
    p.set(this.price);
    this.price = p;
    const q = new Float64Array(cap);
    q.set(this.qty);
    this.qty = q;
    const b = new Uint8Array(cap);
    b.set(this.buy);
    this.buy = b;
  }
  build(): TickTape {
    const n = this.length;
    return { symbol: this.symbol, source: this.source, length: n, time: this.time.slice(0, n), price: this.price.slice(0, n), qty: this.qty.slice(0, n), buy: this.buy.slice(0, n) };
  }
}

/** Seconds from an archive timestamp: Binance spot switched from milliseconds to microseconds on 2025-01-01. */
export function archiveSeconds(ts: number): number {
  if (ts > 1e17) return ts / 1e9; // nanoseconds
  if (ts > 1e14) return ts / 1e6; // microseconds
  if (ts > 1e11) return ts / 1e3; // milliseconds
  return ts;
}

/**
 * Parse a Binance aggTrades CSV:
 *   agg_id, price, qty, first_trade_id, last_trade_id, timestamp, is_buyer_maker, is_best_match
 * A header row (newer archives) is skipped. `is_buyer_maker = true` means the *seller* was the aggressor.
 */
export function parseAggTradesCsv(csv: string, into: TapeBuilder): number {
  let rows = 0;
  let i = 0;
  const n = csv.length;
  while (i < n) {
    let e = csv.indexOf('\n', i);
    if (e < 0) e = n;
    // fields 1, 2, 5, 6 — walk commas without allocating an array per row
    const c0 = csv.indexOf(',', i);
    if (c0 > 0 && c0 < e) {
      const c1 = csv.indexOf(',', c0 + 1);
      const c2 = csv.indexOf(',', c1 + 1);
      const c3 = csv.indexOf(',', c2 + 1);
      const c4 = csv.indexOf(',', c3 + 1);
      const c5 = csv.indexOf(',', c4 + 1);
      const price = Number(csv.slice(c0 + 1, c1));
      if (Number.isFinite(price)) {
        const qty = Number(csv.slice(c1 + 1, c2));
        const ts = Number(csv.slice(c4 + 1, c5));
        const ch = csv.charCodeAt(c5 + 1); // 'T'/'t' rue or 'F'/'f' alse
        const buyerMaker = ch === 84 || ch === 116;
        into.push(archiveSeconds(ts), price, qty, !buyerMaker);
        rows++;
      }
    }
    i = e + 1;
  }
  return rows;
}

/** First index with time >= t (binary search). */
export function tapeIndex(tape: TickTape, t: number): number {
  let lo = 0;
  let hi = tape.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if (tape.time[m] < t) lo = m + 1;
    else hi = m;
  }
  return lo;
}

/** Concatenate tapes that are already in time order (e.g. consecutive days). */
export function concatTapes(tapes: TickTape[]): TickTape {
  const n = tapes.reduce((a, t) => a + t.length, 0);
  const out: TickTape = {
    symbol: tapes[0]?.symbol ?? '',
    source: tapes[0]?.source ?? '',
    length: n,
    time: new Float64Array(n),
    price: new Float64Array(n),
    qty: new Float64Array(n),
    buy: new Uint8Array(n),
  };
  let k = 0;
  for (const t of tapes) {
    out.time.set(t.time.subarray(0, t.length), k);
    out.price.set(t.price.subarray(0, t.length), k);
    out.qty.set(t.qty.subarray(0, t.length), k);
    out.buy.set(t.buy.subarray(0, t.length), k);
    k += t.length;
  }
  return out;
}

/** Candles built from prints: open = first print, close = last, high/low = extremes, volume = summed qty. */
export function aggregateTape(tape: TickTape, tfSec: number): Candle[] {
  const out: Candle[] = [];
  let cur: Candle | null = null;
  for (let i = 0; i < tape.length; i++) {
    const p = tape.price[i];
    const bt = Math.floor(tape.time[i] / tfSec) * tfSec;
    if (!cur || bt !== cur.time) {
      cur = { time: bt, open: p, high: p, low: p, close: p, volume: 0 };
      out.push(cur);
    }
    if (p > cur.high) cur.high = p;
    if (p < cur.low) cur.low = p;
    cur.close = p;
    cur.volume = (cur.volume ?? 0) + tape.qty[i];
  }
  return out;
}

/**
 * Resting depth at one price level, inferred from prints over [from, to): when price trades *through* a level,
 * the opposite-side volume that printed there during that visit is (about) what was resting at it — it had to
 * be consumed for the price to move on. Returns the median of those exhausted-level volumes (robust to one
 * block trade), or undefined when no level was traded through.
 *
 * It is a proxy: hidden and iceberg orders, cancellations and refills are invisible in prints. It tends to
 * underestimate real displayed depth (cancels pull liquidity before it trades), which makes the queue model
 * *optimistic* — the factor can be raised (e.g. 2–3) to be conservative.
 */
export function levelDepthFromTape(tape: TickTape, from: number, to: number): number | undefined {
  const vols: number[] = [];
  let p = NaN;
  let v = 0;
  let side = -1;
  for (let i = from; i < to; i++) {
    const px = tape.price[i];
    if (px !== p) {
      // moved down after sellers at p → the bid at p was exhausted; up after buyers → the ask at p was
      if (v > 0 && ((px < p && side === 0) || (px > p && side === 1))) vols.push(v);
      p = px;
      v = 0;
      side = tape.buy[i];
    }
    if (tape.buy[i] === side) v += tape.qty[i];
    else {
      // the other side traded at the same price (the spread moved): restart the visit with the new side
      side = tape.buy[i];
      v = tape.qty[i];
    }
  }
  if (!vols.length) return undefined;
  vols.sort((a, b) => a - b);
  const m = vols.length >> 1;
  return vols.length % 2 ? vols[m] : (vols[m - 1] + vols[m]) / 2;
}
