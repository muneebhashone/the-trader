import { POLICY_RATE_SERIES, policyRateHistory, type RatePoint } from './history.ts';
import type { FxRateSpread } from '@trader/shared';
import { UA } from './http.ts';

const DAY = 86400;
const FRED = 'https://fred.stlouisfed.org/graph/fredgraph.csv?id=';
const JP = 'https://www.mof.go.jp/english/policy/jgbs/reference/interest_rate/';
const YIELDS: Record<string, { urls: string[]; column: number }> = {
  USD: { urls: [FRED + 'DGS2'], column: 1 },
  EUR: { urls: ['https://api.statistiken.bundesbank.de/rest/download/BBSSY/D.REN.EUR.A610.000000WT0202.A?format=csv&lang=en'], column: 1 },
  JPY: { urls: [JP + 'historical/jgbcme_all.csv', JP + 'jgbcme.csv'], column: 2 },
};
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export function parseDailyYields(csv: string, column: number): RatePoint[] {
  const points: RatePoint[] = [];
  for (const row of csv.split(/\r?\n/)) {
    const cells = row.split(',').map(x => x.trim().replace(/^"|"$/g, ''));
    const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(cells[0]);
    if (!m || !cells[column]) continue;
    const rate = Number(cells[column]);
    if (!Number.isFinite(rate)) continue;
    points.push({ time: Date.UTC(+m[1], +m[2] - 1, +m[3]) / 1000, rate: rate / 100 });
  }
  return points;
}

const cache = new Map<string, { at: number; points: Promise<RatePoint[]> }>();
async function read(url: string, column: number, fetcher: Fetch) {
  const hit = fetcher === fetch ? cache.get(url) : undefined;
  if (hit && Date.now() - hit.at < 6 * 3600_000) return hit.points;
  const points = (async () => {
    const r = await fetcher(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(7000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const values = parseDailyYields(await r.text(), column);
    if (!values.length) throw new Error('no yield observations');
    return values;
  })();
  if (fetcher === fetch) cache.set(url, { at: Date.now(), points });
  try { return await points; }
  catch (e) {
    if (cache.get(url)?.points === points) cache.delete(url);
    throw e;
  }
}

const merged = (series: RatePoint[][]) => [...new Map(series.flat().map(x => [x.time, x])).values()].sort((a, b) => a.time - b.time);

/** Align base minus quote by date. Policy observations can step forward; yields need paired prints. */
function spreadLevels(base: RatePoint[], quote: RatePoint[], dates: number[], policy: boolean) {
  let i = 0, j = 0;
  const levels: FxRateSpread['levels'] = [];
  for (const time of dates) {
    while (i + 1 < base.length && base[i + 1].time <= time) i++;
    while (j + 1 < quote.length && quote[j + 1].time <= time) j++;
    const a = base[i], b = quote[j];
    const maxAge = policy ? 65 * DAY : 0;
    if (a && b && time >= a.time && time >= b.time && time - a.time <= maxAge && time - b.time <= maxAge) {
      levels.push({ time, value: (a.rate - b.rate) * 10000 });
    }
  }
  return levels;
}

function policyLevels(points: RatePoint[], id: string): RatePoint[] {
  if (!/M156N$/.test(id)) return points;
  // Monthly averages are only known after the month ends.
  return points.map(p => {
    const date = new Date(p.time * 1000);
    return { ...p, time: Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1) / 1000 };
  });
}

export async function fxRateSpread(base: string, quote: string, barTimes: number[], fetcher: Fetch = fetch): Promise<FxRateSpread> {
  const dates = [...new Set(barTimes.map(t => Math.floor(t / DAY) * DAY))].sort((a, b) => a - b);
  if (dates.length < 2) throw new Error('Not enough FX bar dates to align a rates differential.');
  const warnings: string[] = [];
  if (YIELDS[base] && YIELDS[quote]) {
    const rows = await Promise.all([base, quote].map(async ccy => {
      const { urls, column } = YIELDS[ccy];
      const results = await Promise.allSettled(urls.map(url => read(url, column, fetcher)));
      return results.flatMap((r, i) => {
        if (r.status === 'fulfilled') return [{ source: urls[i], points: r.value }];
        warnings.push(`${ccy} 2y yield source unavailable (${urls[i]}): ${r.reason instanceof Error ? r.reason.message : String(r.reason)}.`);
        return [];
      });
    }));
    const levels = spreadLevels(merged(rows[0].map(x => x.points)), merged(rows[1].map(x => x.points)), dates, false);
    if (levels.length >= 61 && dates.at(-1)! - levels.at(-1)!.time <= 14 * DAY) {
      return { basis: '2y-yield', levels, sources: rows.flat().map(x => x.source), warnings };
    }
    warnings.push('Two-year spread coverage is too short or stale for the daily fit.');
  } else warnings.push('No configured free two-year yield series for both currencies.');

  const currencies = [base, quote];
  const settled = await Promise.allSettled(currencies.map(ccy => {
    if (fetcher === fetch) return policyRateHistory(ccy);
    return POLICY_RATE_SERIES[ccy] ? read(FRED + POLICY_RATE_SERIES[ccy], 1, fetcher) : Promise.resolve(null);
  }));
  const series = settled.map((row, i) => {
    if (row.status === 'fulfilled' && row.value?.length && POLICY_RATE_SERIES[currencies[i]]) return policyLevels(row.value, POLICY_RATE_SERIES[currencies[i]]);
    warnings.push(`${currencies[i]} policy-rate history unavailable.`);
    return [];
  });
  const levels = spreadLevels(series[0], series[1], dates, true);
  const sources = currencies.flatMap((ccy, i) => series[i].length ? [FRED + POLICY_RATE_SERIES[ccy]] : []);
  if (levels.length < 2 || dates.at(-1)! - levels.at(-1)!.time > 14 * DAY) throw new Error(warnings.join(' ') + ' No usable recent rates differential.');
  warnings.push('Using the policy-rate differential (daily rates or monthly averages carried forward from the next month) as a proxy for the two-year spread.');
  return { basis: 'policy-rate', levels, sources, warnings };
}
