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
  warnings: string[];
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
  const warnings = new Set<string>();
  let nodes = 0;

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
      if (sym && typeof o.bid === 'number' && typeof o.time === 'number' && o.time > 1e9) {
        const t = o.time > 1e12 ? o.time / 1000 : o.time;
        const age = nowSec - t;
        if (age > STALE_SEC) stale.set(sym, Math.round(age));
      }
      for (const [k, x] of Object.entries(o)) {
        if ((k === 'source' || k === 'quoteSource' || k === 'provider') && typeof x === 'string' && x) sources.add(x);
        else if (k === 'sources' && Array.isArray(x)) for (const s of x) typeof s === 'string' ? sources.add(s) : typeof (s as any)?.source === 'string' && sources.add((s as any).source);
        else if (k === 'sources' && x && typeof x === 'object') for (const s of Object.values(x)) typeof s === 'string' && sources.add(s);
        else if ((k === 'warning' || k === 'note' && key === 'warnings') && typeof x === 'string' && x) warnings.add(x);
        else if (k === 'warnings' && Array.isArray(x)) for (const w of x) typeof w === 'string' ? warnings.add(w) : typeof (w as any)?.message === 'string' && warnings.add((w as any).message);
        else visit(x, k, o, depth + 1);
      }
    }
  };
  visit(data, '', null, 0);

  return {
    endpoint,
    fetchedAt: new Date(nowSec * 1000).toISOString(),
    sources: [...sources].slice(0, 30),
    syntheticSpread: [...synth],
    delayed: [...delayed].map(([symbol, sec]) => ({ symbol, sec })),
    stale: [...stale].map(([symbol, ageSec]) => ({ symbol, ageSec })),
    warnings: [...warnings].slice(0, 50),
  };
}

/**
 * Shrink a response to fit a model's context without hiding anything that matters: arrays longer than `max`
 * are downsampled evenly (first and last kept), keys in `drop` are removed, and every cut is listed.
 */
export function compact(data: unknown, opts: { max?: number; drop?: string[] } = {}): { data: unknown; truncated: string[] } {
  const max = opts.max ?? 120;
  const drop = new Set(opts.drop ?? []);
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
        if (drop.has(k) && x !== null && typeof x === 'object') {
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
export function envelope(endpoint: string, data: unknown, opts: { max?: number; drop?: string[]; notes?: string[]; nowSec?: number } = {}) {
  const prov = provenance(endpoint, data, opts.nowSec);
  const c = compact(data, opts);
  if (c.truncated.length) prov.truncated = c.truncated;
  if (opts.notes?.length) prov.notes = opts.notes;
  return { provenance: prov, data: c.data };
}
