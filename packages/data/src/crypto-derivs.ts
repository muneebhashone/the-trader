/**
 * One compact crypto-derivatives line for the brief, from free public APIs: perp funding (Bybit, OKX), Deribit DVOL
 * level and its 1-year percentile, and perp open interest (Bybit) with its 7-day change. Each piece names its venue,
 * units and time, and a piece that fails says so instead of sinking the rest.
 */
import { deribitDvolHistory } from './derivatives.ts';
import { UA } from './http.ts';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

async function get<T>(f: Fetch, url: string): Promise<T> {
  const r = await f(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(12000) });
  const text = await r.text();
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url.split('?')[0]}`);
  return JSON.parse(text) as T;
}

/** share of values at or below x (0..1) */
export const percentileOf = (values: number[], x: number) => (values.length ? values.filter((v) => v <= x).length / values.length : null);

export interface FundingPrint {
  venue: string;
  instrument: string;
  /** per funding interval, fraction (+ = longs pay shorts) */
  rate: number;
  /** the same rate in basis points per interval (0.0001 = 1bp): small rates stay readable instead of printing 0.0000 */
  rateBp: number;
  intervalHours: number;
  /** annualised simple: rate × (24 / intervalHours) × 365 */
  annualized: number;
  nextFundingTime: number | null;
  time: number;
}

export interface CryptoDerivsSnapshot {
  root: string;
  asOf: number;
  funding: FundingPrint[];
  funding30d?: { venue: string; meanAnnualized: number; percentileOfLatest: number | null; prints: number; lookbackDays: 30 };
  dvol?: { venue: 'deribit'; level: number; percentile1y: number | null; change7d: number | null; days: number; units: 'vol points (30-day implied, like VIX)'; time: number };
  perpOpenInterest?: { venue: 'bybit'; instrument: string; coins: number; usd: number | null; change7dPct: number | null; time: number };
  unavailable: { piece: string; error: string }[];
}

export async function cryptoDerivsSnapshot(root: string, f: Fetch = fetch, nowSec = Math.floor(Date.now() / 1000)): Promise<CryptoDerivsSnapshot> {
  const r = root.toUpperCase().replace(/USDT?$/, '');
  const sym = `${r}USDT`;
  const out: CryptoDerivsSnapshot = { root: r, asOf: nowSec, funding: [], unavailable: [] };
  const fail = (piece: string) => (e: unknown) => void out.unavailable.push({ piece, error: (e as Error).message });

  await Promise.all([
    // Bybit: current funding, next funding time, interval, OI value
    get<{ retCode: number; result: { list: { fundingRate: string; nextFundingTime: string; fundingIntervalHour?: string; openInterest: string; openInterestValue: string }[] } }>(f, `https://api.bybit.com/v5/market/tickers?category=linear&symbol=${sym}`)
      .then((j) => {
        const t = j.result?.list?.[0];
        if (j.retCode !== 0 || !t) throw new Error('no ticker');
        const h = Number(t.fundingIntervalHour) || 8;
        const rate = Number(t.fundingRate);
        out.funding.push({ venue: 'bybit', instrument: `${sym} perp`, rate, rateBp: rate * 1e4, intervalHours: h, annualized: rate * (24 / h) * 365, nextFundingTime: Number(t.nextFundingTime) / 1000 || null, time: nowSec });
      })
      .catch(fail('funding bybit')),
    // OKX: current funding on the USDT swap
    get<{ code: string; data: { fundingRate: string; nextFundingTime: string; fundingTime: string }[] }>(f, `https://www.okx.com/api/v5/public/funding-rate?instId=${r}-USDT-SWAP`)
      .then((j) => {
        const d = j.data?.[0];
        if (j.code !== '0' || !d) throw new Error('no funding');
        const rate = Number(d.fundingRate);
        const h = (Number(d.nextFundingTime) - Number(d.fundingTime)) / 3600_000 || 8;
        out.funding.push({ venue: 'okx', instrument: `${r}-USDT-SWAP`, rate, rateBp: rate * 1e4, intervalHours: h, annualized: rate * (24 / h) * 365, nextFundingTime: Number(d.fundingTime) / 1000 || null, time: nowSec });
      })
      .catch(fail('funding okx')),
    // Bybit funding history: 30-day mean and where the latest print sits
    get<{ retCode: number; result: { list: { fundingRate: string; fundingRateTimestamp: string }[] } }>(f, `https://api.bybit.com/v5/market/funding/history?category=linear&symbol=${sym}&limit=200`)
      .then((j) => {
        const rows = (j.result?.list ?? []).map((x) => ({ t: Number(x.fundingRateTimestamp) / 1000, rate: Number(x.fundingRate) })).filter((x) => x.t >= nowSec - 30 * 86400);
        if (!rows.length) throw new Error('no history');
        rows.sort((a, b) => a.t - b.t);
        const gaps = rows.slice(1).map((x, i) => x.t - rows[i].t).sort((a, b) => a - b);
        const h = gaps.length ? gaps[Math.floor(gaps.length / 2)] / 3600 : 8;
        const k = (24 / h) * 365;
        const rates = rows.map((x) => x.rate);
        out.funding30d = { venue: 'bybit', meanAnnualized: (rates.reduce((a, b) => a + b, 0) / rates.length) * k, percentileOfLatest: percentileOf(rates, rates[rates.length - 1]), prints: rates.length, lookbackDays: 30 };
      })
      .catch(fail('funding history bybit')),
    // Deribit DVOL: level, 1-year percentile, 7-day change
    deribitDvolHistory(r, nowSec - 366 * 86400, nowSec, f)
      .then((m) => {
        const days = [...m.entries()].sort((a, b) => a[0] - b[0]);
        if (!days.length) throw new Error(r === 'BTC' || r === 'ETH' ? 'no DVOL data' : `Deribit publishes DVOL for BTC and ETH only, not ${r}`);
        const vals = days.map((d) => d[1]);
        const level = vals[vals.length - 1];
        const lastDay = days[days.length - 1][0];
        const wk = days.find((d) => d[0] >= lastDay - 7);
        out.dvol = { venue: 'deribit', level, percentile1y: percentileOf(vals, level), change7d: wk ? level - wk[1] : null, days: vals.length, units: 'vol points (30-day implied, like VIX)', time: lastDay * 86400 };
      })
      .catch(fail('dvol deribit')),
    // Bybit perp open interest, daily, with the 7-day change
    get<{ retCode: number; result: { list: { openInterest: string; timestamp: string }[] } }>(f, `https://api.bybit.com/v5/market/open-interest?category=linear&symbol=${sym}&intervalTime=1d&limit=8`)
      .then((j) => {
        const rows = (j.result?.list ?? []).map((x) => ({ t: Number(x.timestamp) / 1000, oi: Number(x.openInterest) })).sort((a, b) => a.t - b.t);
        if (!rows.length) throw new Error('no open interest');
        const last = rows[rows.length - 1];
        const first = rows[0];
        out.perpOpenInterest = { venue: 'bybit', instrument: `${sym} perp`, coins: last.oi, usd: null, change7dPct: rows.length >= 7 && first.oi > 0 ? last.oi / first.oi - 1 : null, time: last.t };
      })
      .catch(fail('open interest bybit')),
  ]);
  out.funding.sort((a, b) => a.venue.localeCompare(b.venue));
  return out;
}
