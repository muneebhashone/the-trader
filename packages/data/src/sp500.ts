/**
 * S&P 500 membership history, free: github.com/fja05680/sp500 (MIT licence), `sp500_ticker_start_end.csv`.
 * Cached under `cacheDir` with the date of the dataset's last commit (its as-of) and the fetch date; refreshed
 * when the cached copy is older than `maxAgeDays`. The pure parsing and membership logic is in @trader/backtest.
 */
import fs from 'node:fs';
import path from 'node:path';

const REPO = 'fja05680/sp500';
const FILE = 'sp500_ticker_start_end.csv';
const RAW = `https://raw.githubusercontent.com/${REPO}/master/${FILE}`;

export interface MembershipFile {
  csv: string;
  /** date of the last commit that touched the file (the dataset's own as-of), when known */
  asOf?: string;
  fetchedAt: string;
  source: string;
  cached: boolean;
}

export async function sp500MembershipCsv(cacheDir: string, opts: { maxAgeDays?: number; fetchImpl?: typeof fetch } = {}): Promise<MembershipFile> {
  const file = path.join(cacheDir, 'sp500_ticker_start_end.csv');
  const meta = file + '.json';
  const maxAge = (opts.maxAgeDays ?? 30) * 86400 * 1000;
  const f = opts.fetchImpl ?? fetch;
  let m: { asOf?: string; fetchedAt: string } | undefined;
  try {
    m = JSON.parse(fs.readFileSync(meta, 'utf8'));
  } catch {
    /* no cache */
  }
  const fresh = m && fs.existsSync(file) && Date.now() - Date.parse(m.fetchedAt) < maxAge;
  const describe = (x: { asOf?: string; fetchedAt: string }) => `${REPO} ${FILE} (MIT; data as of ${x.asOf ?? 'unknown'}, fetched ${x.fetchedAt.slice(0, 10)})`;
  if (fresh) return { csv: fs.readFileSync(file, 'utf8'), ...m!, source: describe(m!), cached: true };
  try {
    const r = await f(RAW, { signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const csv = await r.text();
    if (!/^ticker,start_date,end_date/m.test(csv)) throw new Error('unexpected file format');
    let asOf: string | undefined;
    try {
      const c = await f(`https://api.github.com/repos/${REPO}/commits?path=${encodeURIComponent(FILE)}&per_page=1`, { signal: AbortSignal.timeout(15000), headers: { Accept: 'application/vnd.github+json' } });
      if (c.ok) asOf = ((await c.json()) as any[])[0]?.commit?.committer?.date?.slice(0, 10);
    } catch {
      /* as-of is nice to have */
    }
    const nm = { asOf, fetchedAt: new Date().toISOString() };
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(file, csv);
    fs.writeFileSync(meta, JSON.stringify(nm));
    return { csv, ...nm, source: describe(nm), cached: false };
  } catch (e) {
    // offline: an old cache is better than nothing, and says how old it is
    if (m && fs.existsSync(file)) return { csv: fs.readFileSync(file, 'utf8'), ...m, source: describe(m) + ' — stale, refresh failed', cached: true };
    throw new Error(`could not fetch S&P 500 membership history: ${(e as Error).message}`);
  }
}
