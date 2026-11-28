/**
 * Free derivatives data: Deribit (BTC/ETH/SOL… options and futures, public API, no key) and Yahoo Finance
 * (US equity option chains, cookie + crumb, no key).
 *
 * Deribit conventions, verified against its own marks: an option premium is quoted in coin and its USD value is
 * premium × the matching future's price (Black-76, r = 0). Expiry 08:00 UTC, European, cash-settled.
 * Yahoo quotes in USD per share; its own impliedVolatility field is unreliable (deep in-the-money it shows 200%+),
 * so IVs are re-solved here from the bid/ask/mid with Black–Scholes at the given risk-free rate.
 */
import { DIVIDEND_TREE_STEPS, type FuturesQuote, type OptionQuote, futuresCarry, impliedVol, impliedVolAmerican, parseDeribit, parseOcc, yearsTo } from '@trader/shared';

import { yahooDividends } from './yahoo.ts';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const DERIBIT = 'https://www.deribit.com/api/v2/public';

async function json<T>(f: Fetch, url: string, headers: Record<string, string> = {}): Promise<T> {
  const r = await f(url, { headers: { 'User-Agent': UA, Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(15000) });
  const text = await r.text();
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url.split('?')[0]}: ${text.slice(0, 160)}`);
  return JSON.parse(text) as T;
}

const n = (v: unknown) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const pos = (v: unknown) => {
  const x = n(v);
  return x !== null && x > 0 ? x : null;
};

export const DERIBIT_CURRENCIES = ['BTC', 'ETH', 'SOL', 'XRP'] as const;


const deliveryCache = new Map<string, { at: number; value?: number }>();
const dividendCache = new Map<string, { at: number; value?: { time: number; amount: number; gapDays: number; estimated: true } }>();

const dvolCache = new Map<string, { at: number; value: Map<number, number> }>();

/**
 * Deribit's DVOL implied-volatility index (30-day, like VIX) by UTC day: day → close, in vol points (e.g. 52.6).
 * Free and public. Used to move option IVs with history in the book's VaR instead of freezing them.
 */
export async function deribitDvolHistory(currency: string, fromSec: number, toSec: number, f: Fetch = fetch): Promise<Map<number, number>> {
  const cur = currency.toUpperCase();
  if (cur !== 'BTC' && cur !== 'ETH') return new Map();
  const key = `${cur}:${Math.floor(fromSec / 86400)}:${Math.floor(toSec / 86400)}`;
  const hit = dvolCache.get(key);
  if (hit && Date.now() - hit.at < 6 * 3600_000) return hit.value;
  const out = new Map<number, number>();
  let end = toSec * 1000;
  for (let page = 0; page < 10 && end > fromSec * 1000; page++) {
    const r = await json<{ result: { data: [number, number, number, number, number][]; continuation: number | null } }>(f, `${DERIBIT}/get_volatility_index_data?currency=${cur}&start_timestamp=${fromSec * 1000}&end_timestamp=${end}&resolution=1D`);
    const rows = r.result?.data ?? [];
    for (const [t, , , , close] of rows) if (close > 0) out.set(Math.floor(t / 86400_000), close);
    if (!r.result?.continuation || !rows.length) break;
    end = r.result.continuation;
  }
  dvolCache.set(key, { at: Date.now(), value: out });
  return out;
}

/** Published Deribit delivery price for this expiry. Missing prices are retried on refresh. */
export async function deribitSettlement(root: string, expiry: number, f: Fetch = fetch): Promise<number | undefined> {
  const index = ({ BTC: 'btc_usd', ETH: 'eth_usd', SOL: 'sol_usdc', XRP: 'xrp_usdc' } as Record<string, string>)[root.toUpperCase()];
  if (!index || Date.now() / 1000 < expiry) return undefined;
  const key = `${index}:${expiry}`;
  const hit = deliveryCache.get(key);
  if (hit && Date.now() - hit.at < (hit.value === undefined ? 15_000 : 12 * 3600_000)) return hit.value;
  let value: number | undefined;
  try {
    const r = await json<{ result: { data: { date: string; delivery_price: number }[] } }>(f, `${DERIBIT}/get_delivery_prices?index_name=${index}&count=100&start_timestamp=${expiry * 1000}&end_timestamp=${expiry * 1000}`);
    value = r.result?.data?.find((x) => x.date === new Date(expiry * 1000).toISOString().slice(0, 10))?.delivery_price;
    if (!(value && Number.isFinite(value) && value > 0)) value = undefined;
  } catch { /* retain labelled spot fallback */ }
  if (value === undefined) {
    try {
      const start = (expiry - 1800) * 1000;
      const end = expiry * 1000;
      const chart = await json<{ result: [number, number][] }>(f, `${DERIBIT}/get_index_chart_data?index_name=${index}&range=1d`);
      // Require all 30 one-minute observations; partial history is not a 30-minute TWAP.
      const prices = (chart.result ?? []).map(([t, p]) => ({ t, p })).filter((x) => x.t >= start && x.t < end && Number.isFinite(x.p) && x.p > 0);
      if (prices.length === 30 && new Set(prices.map((x) => x.t)).size === 30 && prices.every((x) => (x.t - start) % 60000 === 0)) value = prices.reduce((sum, x) => sum + x.p, 0) / 30;
    } catch { /* index history unavailable */ }
  }
  deliveryCache.set(key, { at: Date.now(), value });
  return value;
}

/** Project a regular monthly or quarterly dividend from recent Yahoo ex-dates. */
export async function estimatedNextDividend(root: string, f: Fetch = fetch, now = Date.now() / 1000): Promise<{ time: number; amount: number; gapDays: number; estimated: true } | undefined> {
  const key = root.toUpperCase();
  const hit = dividendCache.get(key);
  if (hit && Date.now() - hit.at < 12 * 3600_000) return hit.value;
  let value: { time: number; amount: number; gapDays: number; estimated: true } | undefined;
  try {
    const rows = await yahooDividends(key, now - 3 * 365 * 86400, now, f);
    const recent = rows.slice(-5);
    const gaps = recent.slice(1).map((d, i) => Math.round((d.exTime - recent[i].exTime) / 86400)).sort((a, b) => a - b);
    if (gaps.length >= 2) {
      const gap = gaps[Math.floor(gaps.length / 2)];
      if ((gap >= 25 && gap <= 35) || (gap >= 75 && gap <= 105)) {
        let time = recent.at(-1)!.exTime + gap * 86400;
        while (time <= now) time += gap * 86400;
        value = { time, amount: recent.at(-1)!.amount, gapDays: gap, estimated: true };
      }
    }
  } catch { /* no estimate */ }
  dividendCache.set(key, { at: Date.now(), value });
  return value;
}

interface DeribitSummary {
  instrument_name: string;
  bid_price: number | null;
  ask_price: number | null;
  mark_price: number;
  mark_iv?: number;
  underlying_price?: number;
  estimated_delivery_price: number;
  open_interest: number;
  volume: number;
  volume_usd?: number;
  creation_timestamp: number;
  quote_currency?: string;
}

/**
 * Every listed option for a coin in one call (get_book_summary_by_currency), prices in USD per coin.
 * Bid/ask IVs are re-solved from the bid/ask with Black-76 (the summary carries only the mark IV).
 */
export async function deribitOptions(currency: string, f: Fetch = fetch): Promise<OptionQuote[]> {
  const cur = currency.toUpperCase();
  const r = await json<{ result: DeribitSummary[] }>(f, `${DERIBIT}/get_book_summary_by_currency?currency=${cur}&kind=option`);
  const out: OptionQuote[] = [];
  for (const x of r.result ?? []) {
    const c = parseDeribit(x.instrument_name);
    if (!c) continue;
    const F = n(x.underlying_price) ?? x.estimated_delivery_price;
    // coin-margined options are quoted in coin; USDC-margined (SOL_USDC…) are already in USD
    const toUsd = x.quote_currency && x.quote_currency !== cur ? 1 : F;
    const time = Math.floor((x.creation_timestamp ?? Date.now()) / 1000);
    const bid = pos(x.bid_price);
    const ask = pos(x.ask_price);
    const T = yearsTo(c.expiry, time);
    const iv = (p: number | null) => (p === null || T <= 0 ? null : impliedVol(p * toUsd, { S: F, K: c.strike, T, r: 0, b: 0, type: c.type }));
    out.push({
      contract: c,
      bid: bid === null ? null : bid * toUsd,
      ask: ask === null ? null : ask * toUsd,
      mark: pos(x.mark_price) === null ? null : x.mark_price * toUsd,
      markIv: pos(x.mark_iv) === null ? null : x.mark_iv! / 100,
      bidIv: iv(bid),
      askIv: iv(ask),
      underlyingPrice: F,
      indexPrice: x.estimated_delivery_price,
      openInterest: x.open_interest ?? 0,
      volume: x.volume ?? 0,
      source: 'deribit',
      time,
    });
  }
  return out.sort((a, b) => a.contract.expiry - b.contract.expiry || a.contract.strike - b.contract.strike || (a.contract.type === 'call' ? -1 : 1));
}

/** BTC-29JAN27 → 2027-01-29 08:00 UTC; BTC-PERPETUAL → null */
export function deribitFutureExpiry(name: string): number | null | undefined {
  if (/-PERPETUAL$/.test(name)) return null;
  const c = parseDeribit(`${name}-1-C`);
  return c ? c.expiry : undefined;
}

/** The futures curve: perpetual plus every dated future, with basis and annualised carry against the index. */
export async function deribitFutures(currency: string, f: Fetch = fetch, now = Date.now() / 1000): Promise<FuturesQuote[]> {
  const cur = currency.toUpperCase();
  const r = await json<{ result: DeribitSummary[] }>(f, `${DERIBIT}/get_book_summary_by_currency?currency=${cur}&kind=future`);
  const out: FuturesQuote[] = [];
  for (const x of r.result ?? []) {
    if (!x.instrument_name.startsWith(`${cur}-`)) continue; // skip USDC-margined and combo names
    const expiry = deribitFutureExpiry(x.instrument_name);
    if (expiry === undefined) continue;
    const carry = futuresCarry(x.mark_price, x.estimated_delivery_price, expiry, now);
    out.push({
      symbol: x.instrument_name,
      root: cur,
      expiry,
      mark: x.mark_price,
      index: x.estimated_delivery_price,
      bid: pos(x.bid_price),
      ask: pos(x.ask_price),
      openInterest: x.open_interest ?? 0,
      volume: x.volume_usd ?? x.volume ?? 0,
      ...carry,
      source: 'deribit',
    });
  }
  return out.sort((a, b) => (a.expiry ?? 0) - (b.expiry ?? 0));
}

// ---------------------------------------------------------------- Yahoo (US equity options)

let yahooSession: { cookie: string; crumb: string; at: number } | null = null;

/** Yahoo's option endpoint needs a session cookie and a matching crumb (both free, no login). */
async function yahooAuth(f: Fetch, force = false): Promise<{ cookie: string; crumb: string }> {
  if (yahooSession && !force && Date.now() - yahooSession.at < 3600_000) return yahooSession;
  const r = await f('https://fc.yahoo.com', { headers: { 'User-Agent': UA }, redirect: 'manual', signal: AbortSignal.timeout(15000) }).catch(() => null);
  const cookie = (r?.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  const cr = await f('https://query2.finance.yahoo.com/v1/test/getcrumb', { headers: { 'User-Agent': UA, Cookie: cookie }, signal: AbortSignal.timeout(15000) });
  const crumb = (await cr.text()).trim();
  if (!cr.ok || !crumb || crumb.length > 40 || /</.test(crumb)) throw new Error('Yahoo options: could not get a session crumb');
  yahooSession = { cookie, crumb, at: Date.now() };
  return yahooSession;
}

interface YahooContract {
  contractSymbol: string;
  strike: number;
  lastPrice?: number;
  bid?: number;
  ask?: number;
  volume?: number;
  openInterest?: number;
  expiration: number;
  lastTradeDate?: number;
}
interface YahooChain {
  optionChain: { result: { expirationDates: number[]; quote: { regularMarketPrice: number; regularMarketTime?: number; trailingAnnualDividendRate?: number; trailingAnnualDividendYield?: number }; options: { expirationDate: number; calls: YahooContract[]; puts: YahooContract[] }[] }[] | null; error: unknown };
}

export interface EquityChain {
  symbol: string;
  spot: number;
  /** risk-free rate used to solve the IVs */
  rate: number;
  /** continuous dividend yield used (trailing 12-month dividends ÷ price) */
  dividendYield: number;
  /** projected cash dividends (unix s, $ per share) when the IVs were solved with them; empty = continuous yield */
  dividends: { time: number; amount: number }[];
  expirations: number[];
  quotes: OptionQuote[];
}

/**
 * A US equity / ETF option chain from Yahoo. `expiries` = how many expiration dates to load (each is one call),
 * or `expiry` = one specific date (unix s or YYYY-MM-DD). IVs are solved from the mid (bid/ask when both exist)
 * with the American model. Dividends: when Yahoo's history shows a regular monthly/quarterly schedule, the projected
 * cash dividends are used (escrowed in a Leisen–Reimer tree), because a continuous yield misprices an option whose
 * life does or doesn't straddle an ex-date by about 2 vols for SPY. Otherwise the trailing yield, continuously.
 */
export async function yahooOptionChain(symbol: string, o: { expiries?: number; expiry?: number | string; rate?: number; fetch?: Fetch; now?: number } = {}): Promise<EquityChain> {
  const f = o.fetch ?? fetch;
  const rate = o.rate ?? 0.04;
  const sym = symbol.toUpperCase();
  const get = async (date?: number): Promise<YahooChain> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const { cookie, crumb } = await yahooAuth(f, attempt > 0);
      const url = `https://query2.finance.yahoo.com/v7/finance/options/${encodeURIComponent(sym)}?crumb=${encodeURIComponent(crumb)}${date ? `&date=${date}` : ''}`;
      const r = await f(url, { headers: { 'User-Agent': UA, Cookie: cookie }, signal: AbortSignal.timeout(15000) });
      if (r.status === 401 && attempt === 0) continue; // crumb expired
      const text = await r.text();
      if (!r.ok) throw new Error(`Yahoo options HTTP ${r.status}: ${text.slice(0, 120)}`);
      return JSON.parse(text) as YahooChain;
    }
    throw new Error('Yahoo options: unauthorised');
  };
  const first = await get(typeof o.expiry === 'number' ? o.expiry : typeof o.expiry === 'string' ? Math.floor(Date.parse(`${o.expiry}T00:00:00Z`) / 1000) : undefined);
  const res = first.optionChain.result?.[0];
  if (!res) throw new Error(`Yahoo has no option chain for ${sym}`);
  const spot = res.quote.regularMarketPrice;
  const div = res.quote.trailingAnnualDividendRate && spot > 0 ? res.quote.trailingAnnualDividendRate / spot : res.quote.trailingAnnualDividendYield ?? 0;
  const q = Number.isFinite(div) && div > 0 && div < 0.2 ? Math.log(1 + div) : 0;
  const now = o.now ?? Date.now() / 1000;
  // projected discrete dividends: the next estimated ex-date, then the same amount every gap, out to 2 years
  const nextDiv = q > 0 ? await estimatedNextDividend(sym, f, now).catch(() => undefined) : undefined;
  const schedule: { time: number; amount: number }[] = [];
  if (nextDiv) {
    // step by the median gap measured from the ex-date history (monthly or quarterly)
    for (let t = nextDiv.time; t < now + 2 * 365 * 86400; t += nextDiv.gapDays * 86400) schedule.push({ time: t, amount: nextDiv.amount });
  }
  const discrete = schedule.length > 0;
  const b = discrete ? rate : rate - q;
  const divsFor = (T: number) => schedule.map((d) => ({ t: yearsTo(d.time, now), amount: d.amount })).filter((d) => d.t > 0 && d.t <= T);
  const pages = [res];
  if (o.expiry === undefined) {
    // US names list a daily or weekly expiry every few days; spread the loaded ones across the curve instead
    // (nearest, ~1w, 2w, 1m, 2m, 3m, 6m, 9m, 1y, 18m, 2y) so the term structure means something
    const want = Math.max(1, o.expiries ?? 6);
    const picked: number[] = [res.expirationDates[0]];
    for (const days of [7, 14, 30, 60, 90, 180, 270, 365, 540, 730]) {
      if (picked.length >= want) break;
      const target = now + days * 86400;
      const best = res.expirationDates.reduce((a, d) => (Math.abs(d - target) < Math.abs(a - target) ? d : a), res.expirationDates[0]);
      if (!picked.includes(best)) picked.push(best);
    }
    for (const d of picked.slice(1)) {
      const p = (await get(d)).optionChain.result?.[0];
      if (p) pages.push(p);
    }
  }
  const quotes: OptionQuote[] = [];
  for (const p of pages)
    for (const page of p.options)
      for (const [list, type] of [[page.calls, 'call'], [page.puts, 'put']] as const)
        for (const x of list) {
          const c = parseOcc(x.contractSymbol);
          if (!c || c.type !== type) continue;
          const bid = pos(x.bid);
          const ask = pos(x.ask);
          const last = pos(x.lastPrice);
          const mark = bid !== null && ask !== null ? (bid + ask) / 2 : last;
          const T = yearsTo(c.expiry, now);
          const dividends = discrete ? divsFor(T) : undefined;
          const iv = (px: number | null) => (px === null || T <= 0 ? null : impliedVolAmerican(px, c, { S: spot, T, r: rate, b, dividends, steps: dividends?.length ? DIVIDEND_TREE_STEPS : undefined }));
          const pvDivs = (dividends ?? []).reduce((a, d) => a + d.amount * Math.exp(-rate * d.t), 0);
          quotes.push({
            contract: c,
            bid,
            ask,
            mark,
            markIv: iv(mark),
            bidIv: iv(bid),
            askIv: iv(ask),
            // the smile's forward: (S − PV(dividends))·e^{rT} with discrete dividends, S·e^{(r−q)T} with a yield
            underlyingPrice: (spot - pvDivs) * Math.exp(b * T),
            dividends: dividends?.length ? schedule.filter((d) => d.time > now && d.time <= c.expiry) : undefined,
            dividendYield: discrete ? undefined : q,
            indexPrice: spot,
            openInterest: x.openInterest ?? 0,
            volume: x.volume ?? 0,
            source: 'yahoo',
            time: x.lastTradeDate ?? Math.floor(now),
          });
        }
  quotes.sort((a, b) => a.contract.expiry - b.contract.expiry || a.contract.strike - b.contract.strike);
  return { symbol: sym, spot, rate, dividendYield: q, dividends: schedule, expirations: res.expirationDates, quotes };
}

// ---------------------------------------------------------------- Yahoo (exchange futures contract months)

/** Futures roots with free monthly contracts on Yahoo, and their exchange suffix. */
export const YAHOO_FUTURES: Record<string, { exchange: string; name: string }> = {
  CL: { exchange: 'NYM', name: 'WTI crude oil' },
  BZ: { exchange: 'NYM', name: 'Brent crude oil' },
  NG: { exchange: 'NYM', name: 'Natural gas' },
  HO: { exchange: 'NYM', name: 'Heating oil' },
  RB: { exchange: 'NYM', name: 'RBOB gasoline' },
  GC: { exchange: 'CMX', name: 'Gold' },
  SI: { exchange: 'CMX', name: 'Silver' },
  HG: { exchange: 'CMX', name: 'Copper' },
  PL: { exchange: 'NYM', name: 'Platinum' },
  ZC: { exchange: 'CBT', name: 'Corn' },
  ZW: { exchange: 'CBT', name: 'Wheat' },
  ZS: { exchange: 'CBT', name: 'Soybeans' },
  ES: { exchange: 'CME', name: 'S&P 500 E-mini' },
  NQ: { exchange: 'CME', name: 'Nasdaq 100 E-mini' },
  ZN: { exchange: 'CBT', name: '10-year T-note' },
  '6E': { exchange: 'CME', name: 'Euro FX' },
};
const MONTH_CODES = 'FGHJKMNQUVXZ';

/**
 * The term structure of an exchange future from its listed contract months (one Yahoo quote call).
 * Carry is measured against the front month (there is no free spot for most of these): `basis` = contract ÷
 * front − 1 and `annualized` = the implied annual roll yield between the front and that contract. Positive =
 * contango (holding a long rolls at a loss), negative = backwardation.
 */
export async function yahooFuturesCurve(root: string, o: { months?: number; fetch?: Fetch; now?: number } = {}): Promise<FuturesQuote[]> {
  const f = o.fetch ?? fetch;
  const r = root.toUpperCase();
  const spec = YAHOO_FUTURES[r];
  if (!spec) throw new Error(`no free futures curve for ${r} (have: ${Object.keys(YAHOO_FUTURES).join(', ')})`);
  const now = o.now ?? Date.now() / 1000;
  const d = new Date(now * 1000);
  const syms: string[] = [];
  for (let i = 0; i < (o.months ?? 24); i++) {
    const m = (d.getUTCMonth() + i) % 12;
    const y = d.getUTCFullYear() + Math.floor((d.getUTCMonth() + i) / 12);
    syms.push(`${r}${MONTH_CODES[m]}${String(y).slice(2)}.${spec.exchange}`);
  }
  let rows: { symbol: string; regularMarketPrice?: number; bid?: number; ask?: number; expireDate?: number; openInterest?: number; regularMarketVolume?: number }[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const { cookie, crumb } = await yahooAuth(f, attempt > 0);
    const res = await f(`https://query2.finance.yahoo.com/v7/finance/quote?symbols=${encodeURIComponent(syms.join(','))}&crumb=${encodeURIComponent(crumb)}`, { headers: { 'User-Agent': UA, Cookie: cookie }, signal: AbortSignal.timeout(15000) });
    if (res.status === 401 && attempt === 0) continue;
    const text = await res.text();
    if (!res.ok) throw new Error(`Yahoo futures HTTP ${res.status}: ${text.slice(0, 120)}`);
    rows = (JSON.parse(text) as { quoteResponse: { result: typeof rows } }).quoteResponse.result ?? [];
    break;
  }
  const live = rows.filter((x) => pos(x.regularMarketPrice) !== null && x.expireDate && x.expireDate > now).sort((a, b) => a.expireDate! - b.expireDate!);
  if (!live.length) return [];
  const front = live[0];
  const F0 = front.regularMarketPrice!;
  // thin back months often show a days-old last trade: flag a print that sits far off the line through its
  // neighbours, so the carry isn't read from it
  const px = live.map((x) => x.regularMarketPrice!);
  const suspect = (i: number) => {
    if (i === 0 || i === px.length - 1) return undefined;
    const mid = (px[i - 1] + px[i + 1]) / 2;
    const off = px[i] / mid - 1;
    const step = Math.abs(px[i + 1] / px[i - 1] - 1);
    return Math.abs(off) > Math.max(0.03, 3 * step) ? `${(off * 100).toFixed(1)}% off its neighbours — likely a stale last trade` : undefined;
  };
  return live.map((x, i) => {
    const P = x.regularMarketPrice!;
    const dt = (x.expireDate! - front.expireDate!) / (365 * 86400);
    return {
      symbol: x.symbol,
      root: r,
      expiry: x.expireDate!,
      mark: P,
      index: F0,
      bid: pos(x.bid),
      ask: pos(x.ask),
      openInterest: x.openInterest ?? 0,
      volume: x.regularMarketVolume ?? 0,
      basis: P / F0 - 1,
      annualized: dt > 1 / 365 ? Math.pow(P / F0, 1 / dt) - 1 : null,
      days: (x.expireDate! - now) / 86400,
      source: 'yahoo' as const,
      suspect: suspect(i),
    };
  });
}

/** Any futures curve: Deribit for crypto roots, Yahoo contract months for the rest. */
export async function futuresCurve(root: string, o: { fetch?: Fetch; months?: number } = {}): Promise<FuturesQuote[]> {
  const r = root.toUpperCase().replace(/USDT?$/, '');
  return isDeribitRoot(r) ? deribitFutures(r, o.fetch) : yahooFuturesCurve(r, o);
}

/** Coins Deribit lists options on; anything else is treated as a US equity / ETF root. */
export const isDeribitRoot = (root: string) => (DERIBIT_CURRENCIES as readonly string[]).includes(root.toUpperCase().replace(/USDT?$/, ''));

/** One chain for any root: BTC/ETH/SOL/XRP from Deribit, anything else from Yahoo. */
export async function optionChain(root: string, o: { expiries?: number; expiry?: number | string; rate?: number; fetch?: Fetch } = {}): Promise<{ root: string; spot: number; rate: number; dividendYield: number; dividends: { time: number; amount: number }[]; source: 'deribit' | 'yahoo'; quotes: OptionQuote[] }> {
  const r = root.toUpperCase().replace(/USDT?$/, '');
  if (isDeribitRoot(r)) {
    const quotes = await deribitOptions(r, o.fetch);
    const exp = typeof o.expiry === 'string' ? Math.floor(Date.parse(`${o.expiry}T08:00:00Z`) / 1000) : o.expiry;
    const qs = exp ? quotes.filter((q) => q.contract.expiry === exp) : quotes;
    return { root: r, spot: quotes[0]?.indexPrice ?? 0, rate: 0, dividendYield: 0, dividends: [], source: 'deribit', quotes: qs };
  }
  const c = await yahooOptionChain(r, o);
  return { root: r, spot: c.spot, rate: c.rate, dividendYield: c.dividendYield, dividends: c.dividends, source: 'yahoo', quotes: c.quotes };
}

/** Reset the cached Yahoo session (tests). */
export const _resetYahooSession = () => void (yahooSession = null);
