/**
 * The provenance envelope. Every tool result carries where its numbers came from and what is weak about them:
 * the data sources, quotes whose spread is synthetic, delayed or stale prices, and every warning the server
 * attached. The aim is that Claude cannot state a number more confidently than the data behind it allows.
 */
export interface Provenance {
  endpoint: string;
  fetchedAt: string;
  sources: string[];
  /** symbols priced with a simulated spread (no real bid/ask on that feed) */
  syntheticSpread: string[];
  /** symbols on a delayed feed, with the delay */
  delayed: { symbol: string; sec: number }[];
  /** quotes older than the staleness threshold (often just a closed market) */
  stale: { symbol: string; ageSec: number }[];
  /** symbols whose session is outside the regular open (pre, post, or shut). Omitted when none. */
  closedMarket?: string[];
  /** symbols whose bid/ask is too wide to trade (equity/ETF over 100bp, major FX over 30bp). Omitted when none. */
  wideSpread?: string[];
  warnings: string[];
  /** newest observation in the data (ISO): a quote's or bar's time, a run's end. Differs from fetchedAt for cached or closed markets */
  asOf?: string;
  /** the sample behind the numbers: bars / days / trials, and the span they cover */
  sample?: { n?: number; unit?: string; from?: string; to?: string };
  /** model and method labels the server attached (VaR method, horizon, calibration state, pricing model…) */
  assumptions?: string[];
  /** sources that fell back or did not answer, and instruments with no data, so a gap is never silent */
  unavailable?: string[];
  /** false when anything is listed in `unavailable` (a source fell back, an instrument or window had no data) or the scan was truncated */
  complete: boolean;
  /** the provenance scan hit its size limit: what is listed is real, but there may be more */
  scanTruncated?: boolean;
  /** set when large arrays were downsampled to fit the context */
  truncated?: string[];
  notes?: string[];
}

const STALE_SEC = 300;
const MAX_NODES = 20_000;

/** Walk a response and collect its provenance markers. Pure; `nowSec` is injectable for tests. */
export function provenance(endpoint: string, data: unknown, nowSec = Date.now() / 1000): Provenance {
  const sources = new Set<string>();
  const synth = new Set<string>();
  const delayed = new Map<string, number>();
  const stale = new Map<string, number>();
  const closed = new Set<string>();
  const wide = new Set<string>();
  const warnings = new Set<string>();
  const assumptions = new Set<string>();
  const unavailable = new Set<string>();
  let newest = 0;
  let nodes = 0;
  const unix = (x: unknown) => (typeof x === 'number' && x > 1e9 && x < 1e13 ? (x > 1e11 ? x / 1000 : x) : typeof x === 'string' && /^\d{4}-\d\d-\d\d/.test(x) ? Date.parse(x) / 1000 : NaN);
  const ASSUME = new Set(['method', 'horizon', 'model', 'pricing', 'assumption', 'assumptions', 'calibrated', 'evidence', 'verdict', 'label']);

  const visit = (v: unknown, key: string, parent: Record<string, unknown> | null, depth: number) => {
    if (++nodes > MAX_NODES || depth > 8 || v === null || v === undefined) return;
    if (Array.isArray(v)) {
      // long numeric series carry no provenance; skip them cheaply
      if (v.length > 50 && typeof v[0] !== 'object') return;
      for (const x of v.length > 400 ? [...v.slice(0, 200), ...v.slice(-200)] : v) visit(x, key, parent, depth + 1);
      return;
    }
    if (typeof v === 'object') {
      const o = v as Record<string, unknown>;
      const sym = typeof o.symbol === 'string' ? o.symbol : typeof parent?.symbol === 'string' ? (parent.symbol as string) : undefined;
      if (sym && (o.synthSpread === true || o.syntheticSpread === true || o.synthetic === true)) synth.add(sym);
      if (sym && typeof o.delayedSec === 'number' && o.delayedSec > 0) delayed.set(sym, o.delayedSec);
      const own = typeof o.symbol === 'string' ? o.symbol : undefined;
      if (own && (o.closedMarket === true || o.wideSpread === true)) {
        const why: string[] = [];
        if (o.closedMarket === true) { closed.add(own); why.push('session closed'); }
        if (o.wideSpread === true) {
          wide.add(own);
          const bp = typeof o.spreadBp === 'number' && Number.isFinite(o.spreadBp) ? ` ${Math.round(o.spreadBp)}bp` : '';
          why.push(`wide spread${bp}`);
        }
        warnings.add(`${own}: not a tradable price (${why.join(', ')})`);
      }
      // a priced row (quote, macro board, FX) older than the threshold, by its time or a server-given age
      // a quote, not a fill or an order (those have a side; their time is when they happened, not a price's age)
      const priced = ['bid', 'last', 'price', 'mid', 'value'].some((k) => typeof o[k] === 'number') && !('side' in o) && !('fee' in o);
      const qsym = sym ?? (typeof o.key === 'string' ? o.key : undefined);
      if (qsym && priced && typeof o.ageSec === 'number' && o.ageSec > STALE_SEC) stale.set(qsym, Math.round(o.ageSec));
      else if (sym && priced && typeof o.time === 'number' && o.time > 1e9) {
        const t = o.time > 1e12 ? o.time / 1000 : o.time;
        const age = nowSec - t;
        if (age > STALE_SEC && age < 400 * 86400) stale.set(sym, Math.round(age));
      }
      // observation time: bars, quotes, events and run ends; not the response's own timestamps of the future
      for (const k of ['time', 'asOf', 'to', 'updatedAt', 'lastTradeTime']) {
        const t = unix(o[k]);
        if (Number.isFinite(t) && t <= nowSec + 3600 && t > newest) newest = t;
      }
      // coverage rows (status: fallback / unavailable / error), missing lists
      if (typeof o.status === 'string' && /^(fallback|unavailable|error|down|failed)$/i.test(o.status) && typeof o.source === 'string') unavailable.add(`${o.source}: ${o.status}${typeof o.detail === 'string' ? ` (${o.detail})` : ''}`);
      for (const [k, x] of Object.entries(o)) {
        if (ASSUME.has(k) && (typeof x === 'string' || typeof x === 'boolean') && String(x).length < 400 && depth <= 3) assumptions.add(`${key && key !== k ? `${key}.` : ''}${k}: ${x}`);
        if ((k === 'missing' || k === 'unavailable') && Array.isArray(x)) for (const m of x) if (typeof m === 'string') unavailable.add(`${m}: no data${typeof (o.crisis as any)?.name === 'string' ? ` in ${(o.crisis as any).name}` : ''}`);
      }
      for (const [k, x] of Object.entries(o)) {
        if ((k === 'source' || k === 'quoteSource' || k === 'provider' || k === 'venue') && typeof x === 'string' && x) sources.add(x);
        else if (k === 'failover' && typeof x === 'string' && x) warnings.add(x);
        else if (k === 'sources' && Array.isArray(x)) {
          for (const s of x) if (typeof s === 'string') sources.add(s);
          visit(x, k, o, depth + 1);
        }
        else if (k === 'sources' && x && typeof x === 'object') for (const s of Object.values(x)) typeof s === 'string' && sources.add(s);
        else if ((k === 'warning' || k === 'note' && key === 'warnings') && typeof x === 'string' && x) warnings.add(x);
        else if (k === 'warnings' && Array.isArray(x)) for (const w of x) typeof w === 'string' ? warnings.add(w) : typeof (w as any)?.message === 'string' && warnings.add((w as any).message);
        else visit(x, k, o, depth + 1);
      }
    }
  };
  visit(data, '', null, 0);

  // the sample: top-level counts and span (risk: days/from/to; backtests: bars; trials; candles: length)
  let sample: Provenance['sample'];
  const top = data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, any>) : null;
  const inner = top?.result && typeof top.result === 'object' ? top.result : top;
  if (inner) {
    const n = [['days', 'days'], ['bars', 'bars'], ['samples', 'samples'], ['n', 'observations'], ['trials', 'trials']].find(([k]) => typeof inner[k] === 'number');
    const span = (x: unknown) => (Number.isFinite(unix(x)) ? new Date(unix(x) * 1000).toISOString().slice(0, 10) : undefined);
    if (n || inner.from !== undefined) sample = { n: n ? inner[n[0]] : undefined, unit: n?.[1], from: span(inner.from), to: span(inner.to) };
    if (Array.isArray(inner.candles)) sample = { n: inner.candles.length, unit: 'bars', from: span(inner.candles[0]?.time), to: span(inner.candles.at(-1)?.time) };
  }

  return {
    endpoint,
    fetchedAt: new Date(nowSec * 1000).toISOString(),
    // a response that states its own as-of (a run's time) is believed over the newest timestamp found inside it
    ...(Number.isFinite(unix(top?.asOf)) && unix(top?.asOf) <= nowSec + 3600 ? { asOf: new Date(unix(top!.asOf) * 1000).toISOString() } : newest ? { asOf: new Date(newest * 1000).toISOString() } : {}),
    ...(sample ? { sample } : {}),
    sources: [...sources].slice(0, 30),
    syntheticSpread: [...synth],
    delayed: [...delayed].map(([symbol, sec]) => ({ symbol, sec })),
    stale: [...stale].map(([symbol, ageSec]) => ({ symbol, ageSec })),
    ...(closed.size ? { closedMarket: [...closed] } : {}),
    ...(wide.size ? { wideSpread: [...wide] } : {}),
    warnings: [...warnings].slice(0, 50),
    ...(assumptions.size ? { assumptions: [...assumptions].slice(0, 20) } : {}),
    ...(unavailable.size ? { unavailable: [...unavailable].slice(0, 30) } : {}),
    complete: nodes <= MAX_NODES && unavailable.size === 0,
    ...(nodes > MAX_NODES ? { scanTruncated: true } : {}),
  };
}

/**
 * Shrink a response to fit a model's context without hiding anything that matters: arrays longer than `max`
 * are downsampled evenly (first and last kept), keys in `drop` are removed, and every cut is listed.
 */
export function compact(data: unknown, opts: { max?: number; drop?: string[]; dropArrays?: string[] } = {}): { data: unknown; truncated: string[] } {
  const max = opts.max ?? 120;
  const drop = new Set(opts.drop ?? []);
  const dropArrays = new Set(opts.dropArrays ?? []);
  const truncated: string[] = [];
  const walk = (v: unknown, path: string): unknown => {
    if (Array.isArray(v)) {
      let arr = v;
      if (v.length > max) {
        const step = (v.length - 1) / (max - 1);
        arr = Array.from({ length: max }, (_, i) => v[Math.round(i * step)]);
        truncated.push(`${path || 'root'}: ${v.length} items downsampled to ${max}`);
      }
      return arr.map((x, i) => walk(x, `${path}[${i}]`));
    }
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) {
        if ((drop.has(k) && x !== null && typeof x === 'object') || (dropArrays.has(k) && Array.isArray(x))) {
          truncated.push(`${path ? `${path}.` : ''}${k}: omitted`);
          continue;
        }
        out[k] = walk(x, path ? `${path}.${k}` : k);
      }
      return out;
    }
    // 8 significant digits keeps prices and ratios exact enough and the response small; timestamp-sized values
    // (unix seconds, with milliseconds) keep full precision so events can still be ordered
    if (typeof v === 'number' && Number.isFinite(v) && !Number.isInteger(v) && Math.abs(v) < 1e8) return Number(v.toPrecision(8));
    return v;
  };
  const out = walk(data, '');
  // collapse per-index notes ("trades[3].x") into one line per field
  const uniq = [...new Set(truncated.map((t) => t.replace(/\[\d+\]/g, '[]')))];
  return { data: out, truncated: uniq.slice(0, 30) };
}

/** The standard tool result: provenance first, then the (compacted) data. */
export function envelope(endpoint: string, data: unknown, opts: { max?: number; drop?: string[]; dropArrays?: string[]; notes?: string[]; nowSec?: number } = {}) {
  const prov = provenance(endpoint, data, opts.nowSec);
  const c = compact(data, opts);
  if (c.truncated.length) prov.truncated = c.truncated;
  if (opts.notes?.length) prov.notes = opts.notes;
  return { provenance: prov, data: c.data };
}
