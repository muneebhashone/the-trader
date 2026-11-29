/**
 * market_positioning is read by a model. A crypto book must not be handed the full
 * PSX snapshot, the Reg SHO list or the fails-to-deliver file. The book's own markets
 * stay as full rows. Everything else becomes a count and one line under `other`.
 * The HTTP payload (and the web UI and the CLI) stay fat; only this tool slims.
 */

type CountLine = { count: number; line: string };

function names(rows: unknown, pick: (row: any) => string): string[] {
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => pick(row)).filter((name) => typeof name === 'string' && name.length > 0);
}

function counted(rows: unknown, pick: (row: any) => string): CountLine {
  const line = names(rows, pick);
  return { count: line.length, line: line.length ? line.join(', ') : 'none' };
}

function psxCount(psx: any): CountLine {
  if (!psx) return { count: 0, line: 'none' };
  const indices = Array.isArray(psx.indices) ? psx.indices : [];
  if (indices.length) return { count: indices.length, line: names(indices, (row) => row?.name).join(', ') || 'PSX snapshot' };
  if (Array.isArray(psx.stats) && psx.stats.length) return { count: 1, line: 'PSX snapshot' };
  return { count: 0, line: 'none' };
}

function withoutRows<T extends Record<string, unknown>>(block: T, keys: string[]): T {
  const out = { ...block };
  for (const key of keys) delete out[key];
  return out;
}

/** Pass a payload with no `relevant` / `other` through. Slim a partitioned one. */
export function slimEdgePayload(data: any): any {
  if (!data || typeof data !== 'object' || !data.relevant || !data.other) return data;
  const relevant = data.relevant;
  const other = data.other;
  const out: any = { ...data, relevant };

  if (data.cot && Array.isArray(data.cot.rows)) out.cot = { ...data.cot, rows: relevant.cot ?? [] };
  if (data.tff && Array.isArray(data.tff.rows)) out.tff = { ...data.tff, rows: relevant.tff ?? [] };
  if (data.etfFlows && Array.isArray(data.etfFlows.tables)) out.etfFlows = { ...data.etfFlows, tables: relevant.etfFlows ?? [] };

  if (data.threshold && typeof data.threshold === 'object') {
    const rows = Array.isArray(relevant.threshold) ? relevant.threshold : [];
    out.threshold = rows.length
      ? { ...data.threshold, watchlist: rows, sample: rows, count: rows.length }
      : withoutRows(data.threshold, ['watchlist', 'sample']);
  }
  if (data.ftd && typeof data.ftd === 'object') {
    const rows = Array.isArray(relevant.ftd) ? relevant.ftd : [];
    out.ftd = rows.length
      ? { ...data.ftd, watchlist: rows, top: rows }
      : withoutRows(data.ftd, ['watchlist', 'top']);
  }
  if (data.psx && typeof data.psx === 'object') {
    out.psx = relevant.psx
      ? { ...data.psx, indices: relevant.psx.indices ?? [], stats: relevant.psx.stats ?? [] }
      : withoutRows(data.psx, ['indices', 'stats']);
  }

  // the relevant rows now sit in the top-level tables: keep only what `relevant` adds (its symbols), not a second copy
  const copied = ['cot', 'tff', 'etfFlows', 'threshold', 'ftd', 'psx'];
  out.relevant = Object.fromEntries(Object.entries(relevant).filter(([k]) => !copied.includes(k)));
  out.relevant.note = 'the rows for these markets are in the top-level cot / tff / etfFlows / threshold / ftd / psx tables';
  out.other = {
    cot: counted(other.cot, (row) => row.label || row.key),
    tff: counted(other.tff, (row) => row.label || row.key),
    threshold: counted(other.threshold, (row) => row.symbol),
    ftd: counted(other.ftd, (row) => row.symbol),
    psx: psxCount(other.psx),
    etfFlows: counted(other.etfFlows, (row) => row.asset),
    note: 'Full rows for markets outside this book are omitted. Pass those symbols as relevantTo to get them in full. other is a count and one line per feed.',
  };
  return out;
}
