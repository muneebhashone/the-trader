/**
 * Named crisis stress tests: today's book, replayed through real historical crashes using real daily closes.
 *
 * For each crisis window, each position's return is the instrument's own close-to-close move over the window.
 * If the instrument didn't trade then (an alt-coin in 2008, a 2021 IPO in 2020), a proxy is used and labelled:
 * crypto → BTCUSDT (Binance history starts Aug 2017), US stock → its sector ETF, then SPY. PSX names have no
 * free index proxy and are excluded (and listed) when they have no history in a window.
 * The path inside the window is replayed day by day, so the worst peak-to-trough is reported too, not just the
 * end-to-end move.
 * Options are repriced on that path (full revaluation): spot follows the underlying (or its proxy), time passes by
 * the calendar days since the window opened, and legs that would have expired settle at intrinsic. BTC/ETH implied
 * vol follows Deribit DVOL through windows it covers (2021 on; today's IV × the index level ÷ its level at the window
 * start, β = 1 on every strike and expiry, the last level carried over missing days); elsewhere it is held at
 * today's, which understates a crash for short options. The warnings say which applied.
 */
import type { Candle, Instrument } from './types.ts';
import { resolveInstrument } from './instruments.ts';
import type { RiskPosition } from './portfolio.ts';
import { type OptionRiskLeg, legDelta, legValue } from './option-risk.ts';

export interface Crisis {
  id: string;
  name: string;
  from: string;
  to: string;
  note: string;
}

export const CRISES: Crisis[] = [
  { id: 'gfc-2008', name: 'Global financial crisis', from: '2008-09-12', to: '2008-11-20', note: 'Lehman bankruptcy (15 Sep) to the November low: S&P 500 −40%.' },
  { id: 'china-2015', name: 'China devaluation', from: '2015-08-10', to: '2015-08-25', note: 'PBoC yuan devaluation (11 Aug) and the 24 Aug flash crash.' },
  { id: 'covid-2020', name: 'Covid crash', from: '2020-02-19', to: '2020-03-23', note: 'S&P 500 peak to trough −34% in 23 trading days; BTC −50% on 12 Mar.' },
  { id: 'rates-2022', name: '2022 rate shock', from: '2022-01-03', to: '2022-10-12', note: 'Fastest Fed hiking cycle in 40 years: stocks and bonds fell together.' },
  { id: 'luna-2022', name: 'Terra/LUNA collapse', from: '2022-05-05', to: '2022-05-18', note: 'UST de-peg wiped out LUNA and dragged crypto down.' },
  { id: 'ftx-2022', name: 'FTX collapse', from: '2022-11-06', to: '2022-11-21', note: 'FTX insolvency: SOL −60%, BTC to a two-year low.' },
  { id: 'svb-2023', name: 'SVB banking panic', from: '2023-03-08', to: '2023-03-17', note: 'Silicon Valley Bank failure; regional banks −30%; USDC briefly de-pegged.' },
];

const DAY = 86400;
const day = (iso: string) => Math.floor(Date.parse(iso + 'T00:00:00Z') / 1000 / DAY);

/** US sector ETFs for common stock → sector proxies (catalog `sector` field or a small built-in map). */
const SECTOR_ETF: Record<string, string> = {
  technology: 'XLK', tech: 'XLK', financials: 'XLF', financial: 'XLF', banks: 'XLF', energy: 'XLE', health: 'XLV', healthcare: 'XLV',
  industrials: 'XLI', materials: 'XLB', utilities: 'XLU', 'real estate': 'XLRE', 'consumer discretionary': 'XLY', 'consumer staples': 'XLP', communication: 'XLC',
};

/** Ordered proxy candidates for an instrument (the instrument itself first). */
export function proxyChain(inst: Instrument): string[] {
  const out = [inst.symbol];
  if (inst.market === 'crypto') {
    if (inst.symbol !== 'BTCUSDT') out.push('BTCUSDT');
  } else if (inst.market === 'stock') {
    // PSX: no free KSE-100 index history is wired, so a PSX name with no history in a window is excluded
    if (inst.session !== 'psx') {
      const etf = inst.sector ? SECTOR_ETF[inst.sector.toLowerCase()] : undefined;
      if (etf && etf !== inst.symbol) out.push(etf);
      if (inst.symbol !== 'SPY') out.push('SPY');
    }
  }
  return [...new Set(out)];
}

export interface StressPosition {
  symbol: string;
  exposureUsd: number;
  /** what was actually replayed: the symbol itself or its proxy */
  used: string | null;
  proxied: boolean;
  ret: number | null;
  /** set on option groups: what ret is relative to */
  retBasis?: string;
  pnl: number;
}

export interface StressResult {
  crisis: Crisis;
  /** null when no position had data or a proxy in this window (not run) */
  pnl: number | null;
  pnlPct: number | null;
  /** worst peak-to-trough of the book's cumulative P&L inside the window (positive = loss) */
  worstDrawdown: number;
  worstDay: { time: number; pnl: number } | null;
  positions: StressPosition[];
  /** positions with neither own data nor a proxy in the window: excluded, not assumed flat */
  missing: string[];
  /** set when the window could not be run for any position */
  note?: string;
  /** false when a position had no data or proxy in this window (its P&L is excluded, not assumed flat) */
  complete: boolean;
  /** share of gross exposure the window's P&L covers */
  covered: number;
}

export interface StressReport {
  equity: number;
  /** when the replay ran (ISO); the windows themselves are historical */
  asOf?: string;
  windowsRun?: number;
  windowsNotRun?: string[];
  results: StressResult[];
  warnings: string[];
}

function closesByDay(c: Candle[]): Map<number, number> {
  const m = new Map<number, number>();
  for (const x of c) if (x.close > 0) m.set(Math.floor(x.time / DAY), x.close);
  return m;
}

/** Daily closes inside [from, to] (inclusive) plus the last close before `from` as the base. */
function windowPath(c: Map<number, number>, from: number, to: number): { days: number[]; px: number[] } | null {
  const ds = [...c.keys()].sort((a, b) => a - b);
  const base = ds.filter((d) => d < from).at(-1);
  // need a base within a week before the window and data near the end
  if (base === undefined || from - base > 7) return null;
  const inside = ds.filter((d) => d >= from && d <= to);
  if (!inside.length || to - inside[inside.length - 1] > 7) return null;
  const days = [base, ...inside];
  return { days, px: days.map((d) => c.get(d)!) };
}

export function stressTest(book: RiskPosition[], history: Record<string, Candle[]>, equity: number, crises: Crisis[] = CRISES, options: OptionRiskLeg[] = [], volIndex: Record<string, Map<number, number>> = {}, opts: { roll?: boolean } = {}): StressReport {
  const closes = Object.fromEntries(Object.entries(history).map(([k, v]) => [k, closesByDay(v)]));
  const results: StressResult[] = [];
  const proxiedAny = new Set<string>();
  const coShocked = new Set<string>();
  const expiredIn: string[] = [];
  const rvProxied = new Set<string>();
  const rolledIn = new Set<string>();
  for (const cr of crises) {
    const from = day(cr.from);
    const to = day(cr.to);
    const positions: StressPosition[] = [];
    const missing: string[] = [];
    // each position's cumulative P&L by day; the book path carries each one forward over days it didn't print
    const series: Map<number, number>[] = [];
    for (const p of book) {
      const inst = resolveInstrument(p.symbol);
      let used: string | null = null;
      let wp: ReturnType<typeof windowPath> = null;
      for (const cand of proxyChain(inst)) {
        const c = closes[cand];
        if (!c) continue;
        wp = windowPath(c, from, to);
        if (wp) {
          used = cand;
          break;
        }
      }
      if (!wp || !used) {
        missing.push(p.symbol);
        positions.push({ symbol: p.symbol, exposureUsd: p.exposureUsd, used: null, proxied: false, ret: null, pnl: 0 });
        continue;
      }
      const base = wp.px[0];
      const ret = wp.px[wp.px.length - 1] / base - 1;
      const ser = new Map<number, number>();
      for (let i = 1; i < wp.days.length; i++) ser.set(wp.days[i], p.exposureUsd * (wp.px[i] / base - 1));
      series.push(ser);
      const proxied = used !== inst.symbol;
      if (proxied) proxiedAny.add(`${p.symbol}→${used}`);
      positions.push({ symbol: p.symbol, exposureUsd: p.exposureUsd, used, proxied, ret, pnl: p.exposureUsd * ret });
    }
    // options, one group per underlying, repriced along the window's path
    for (const u of [...new Set(options.map((l) => l.underlying))]) {
      const ls = options.filter((l) => l.underlying === u && l.units !== 0);
      const label = `${u} options`;
      const deltaUsd = ls.reduce((a, l) => a + legDelta(l) * l.S, 0);
      let used: string | null = null;
      let wp: ReturnType<typeof windowPath> = null;
      for (const cand of proxyChain(resolveInstrument(u))) {
        const c = closes[cand];
        if (!c) continue;
        wp = windowPath(c, from, to);
        if (wp) {
          used = cand;
          break;
        }
      }
      if (!wp || !used || !ls.length) {
        missing.push(label);
        positions.push({ symbol: label, exposureUsd: deltaUsd, used: null, proxied: false, ret: null, pnl: 0 });
        continue;
      }
      const v0 = ls.map((l) => legValue(l, l.S, l.T, l.sigma));
      // IV follows the vol index (Deribit DVOL, from 2021) through the window when it has data there; else frozen
      const vi = volIndex[u];
      const vBase = vi?.get(wp.days[0]);
      // a missing index day carries the last known level (not a snap back to today's vol)
      const levels: number[] = [];
      let last = vBase;
      for (const d of wp.days) {
        last = vi?.get(d) ?? last;
        levels.push(last ?? 0);
      }
      // no index here (pre-2021, equity): scale IV by the underlying's own 20-day realised vol relative to the
      // window start (clamped ×0.5…×3). A proxy, labelled: realised vol lags and undershoots implied in a panic
      const cl = closes[used];
      const rv = (d: number) => {
        const ds = [...cl.keys()].filter((x) => x <= d).sort((a, b) => a - b).slice(-21);
        if (ds.length < 21) return null;
        const r = ds.slice(1).map((x, i) => Math.log(cl.get(x)! / cl.get(ds[i])!));
        const m = r.reduce((a, x) => a + x, 0) / r.length;
        return Math.sqrt(r.reduce((a, x) => a + (x - m) ** 2, 0) / (r.length - 1));
      };
      const rv0 = vBase ? null : rv(wp.days[0]);
      const rvScale = rv0 ? wp.days.map((d) => Math.min(3, Math.max(0.5, (rv(d) ?? rv0) / rv0))) : null;
      const volScale = (i: number) => (vBase && levels[i] ? levels[i] / vBase : rvScale ? rvScale[i] : 1);
      if (vBase) coShocked.add(`${label} in ${cr.id}`);
      else if (rvScale) rvProxied.add(`${label} in ${cr.id}`);
      // a leg that expires inside the window settles at intrinsic on its expiry day and is cash from then on:
      // it does not keep tracking the price (the window's later moves do not reach an expired option)
      const settleIdx = ls.map((l) => {
        const i = wp!.days.findIndex((d) => (d - wp!.days[0]) / 365 >= l.T);
        return i < 0 ? Infinity : i;
      });
      // roll: when a leg expires it is settled and re-opened at the same moneyness and its original tenor, at that
      // day's price and IV; its P&L carries (settlement minus entry, every roll). Precomputed per leg along the path.
      const rolled = opts.roll
        ? ls.map((l, j) => {
            const vals: number[] = new Array(wp!.days.length).fill(0);
            let cash = 0;
            let K = l.strike;
            let seg = 0;
            let entry = v0[j];
            let rolls = 0;
            for (let i = 0; i < wp!.days.length; i++) {
              const S = l.S * (wp!.px[i] / wp!.px[0]);
              const sig = l.sigma * volScale(i);
              const el = (wp!.days[i] - wp!.days[seg]) / 365;
              if (el >= l.T && i > seg) {
                cash += legValue({ ...l, strike: K }, S, 0, sig) - entry;
                K = S * (l.strike / l.S);
                seg = i;
                entry = legValue({ ...l, strike: K }, S, l.T, sig);
                rolls++;
                vals[i] = cash;
                continue;
              }
              vals[i] = cash + legValue({ ...l, strike: K }, S, Math.max(0, l.T - el), sig) - entry;
            }
            if (rolls) rolledIn.add(`${label} in ${cr.id} (${rolls} roll${rolls > 1 ? 's' : ''})`);
            return vals;
          })
        : null;
      const valueAt = (i: number) => {
        const m = volScale(i);
        if (rolled) return ls.reduce((a, l, j) => a + l.units * rolled[j][i], 0);
        return ls.reduce((a, l, j) => {
          const at = Math.min(i, settleIdx[j]);
          const elapsed = (wp!.days[at] - wp!.days[0]) / 365;
          const k = wp!.px[at] / wp!.px[0];
          return a + l.units * (legValue(l, l.S * k, Math.max(0, l.T - elapsed), l.sigma * (at === i ? m : volScale(at))) - v0[j]);
        }, 0);
      };
      const firstSettle = Math.min(...settleIdx);
      if (!opts.roll && Number.isFinite(firstSettle)) expiredIn.push(`${label} in ${cr.id}: expire ${Math.round((wp.days[firstSettle] - wp.days[0]))} days into a ${Math.round(wp.days.at(-1)! - wp.days[0])}-day window, settled at intrinsic then (the rest of the window does not move them)`);
      const ser = new Map<number, number>();
      for (let i = 1; i < wp.days.length; i++) ser.set(wp.days[i], valueAt(i));
      series.push(ser);
      const proxied = used !== resolveInstrument(u).symbol;
      if (proxied) proxiedAny.add(`${label}→${used}`);
      const end = valueAt(wp.days.length - 1);
      const premium = Math.abs(ls.reduce((a, l, j) => a + l.units * v0[j], 0));
      // an option row's return is its P&L over the premium at risk, not the underlying's move
      positions.push({ symbol: label, exposureUsd: deltaUsd, used, proxied, ret: premium > 0 ? end / premium : null, retBasis: 'P&L ÷ premium at the window start (can be far beyond -100% for short options)', pnl: end });
    }
    const pnl = positions.reduce((a, x) => a + x.pnl, 0);
    const days = [...new Set(series.flatMap((m) => [...m.keys()]))].sort((a, b) => a - b);
    const lastV = series.map(() => 0);
    const path = new Map<number, number>();
    for (const d of days) {
      series.forEach((m, i) => {
        if (m.has(d)) lastV[i] = m.get(d)!;
      });
      path.set(d, lastV.reduce((a, b) => a + b, 0));
    }
    let peak = 0;
    let dd = 0;
    let prev = 0;
    let worstDay: StressResult['worstDay'] = null;
    for (const d of days) {
      const v = path.get(d)!;
      peak = Math.max(peak, v);
      dd = Math.max(dd, peak - v);
      const chg = v - prev;
      if (!worstDay || chg < worstDay.pnl) worstDay = { time: d * DAY, pnl: chg };
      prev = v;
    }
    // complete: every position had data or a proxy in this window; otherwise the P&L covers only `covered` of the exposure
    const gross = positions.reduce((a, p) => a + Math.abs(p.exposureUsd), 0);
    const coveredUsd = positions.filter((p) => !missing.includes(p.symbol)).reduce((a, p) => a + Math.abs(p.exposureUsd), 0);
    const covered = gross > 0 ? coveredUsd / gross : 1;
    // nothing in the book had data here: no number, so a reader can't take $0 for 'no loss'
    const none = covered === 0 && gross > 0;
    results.push({ crisis: cr, pnl: none ? null : pnl, pnlPct: none ? null : equity > 0 ? pnl / equity : null, worstDrawdown: dd, worstDay, positions, missing, complete: missing.length === 0, covered, ...(none ? { note: 'no data or proxy for any position in this window: not run' } : {}) });
  }
  const warnings: string[] = [];
  if (proxiedAny.size) warnings.push(`Proxies used where the instrument had no history: ${[...proxiedAny].join(', ')}. A proxy moves like its market, not like the name — single-stock and alt-coin moves were usually larger.`);
  const miss = [...new Set(results.flatMap((r) => r.missing))];
  const notRun = results.filter((r) => r.pnl === null).map((r) => r.crisis.name);
  if (miss.length) warnings.push(`No data or proxy for ${miss.join(', ')} in ${results.filter((r) => r.missing.length).map((r) => r.crisis.name).join(', ')}; excluded there (not assumed flat). ${results.length - notRun.length} of ${results.length} windows ran${notRun.length ? `; not run: ${notRun.join(', ')}` : ''}.`);
  warnings.push('Paths are close-to-close: intraday lows (e.g. 12 Mar 2020 for crypto) were worse, and margin calls happen intraday.');
  if (options.length)
    warnings.push(
      coShocked.size
        ? `Options are repriced along each path. Implied vol moves with Deribit's 30-day DVOL where it has history (β = 1, one multiplier on every strike and expiry: ${[...coShocked].join(', ')}); elsewhere it follows a realised-vol proxy where there is enough history (see below), else it is held at today's, so short options can lose more than shown: see the vega stress.`
        : "Options are repriced along each path at today's implied vol. In a real crash vol jumps too, so short options lose more than shown; see the vega stress in the risk report.",
    );
  if (rvProxied.size)
    warnings.push(`No implied-vol history in ${[...rvProxied].join(', ')}: IV there is scaled by the underlying's own 20-day realised vol vs the window start (×0.5 to ×3), a proxy that lags and usually undershoots the implied spike.`);
  if (rolledIn.size)
    warnings.push(`Rolled: options that expired inside a window were settled and re-opened at the same moneyness and original tenor at that day's price and IV (sticky moneyness, no roll costs beyond the model's mid): ${[...rolledIn].join(', ')}.`);
  if (expiredIn.length)
    warnings.push(`Options that expire inside a window are held to expiry (no roll), settled at intrinsic on that day, and held as cash after: ${expiredIn.join('; ')}. For a spread that often makes the window's result its max loss; re-run with roll to keep the hedge on at constant tenor.`);
  return { equity, asOf: new Date().toISOString(), windowsRun: results.length - notRun.length, windowsNotRun: notRun, results, warnings };
}

/** Fetch daily history for the book and every proxy, then run the stress test. */
export async function bookStress(
  book: RiskPosition[],
  equity: number,
  fetch: (symbol: string, tf: string, range: { from?: number; to?: number; limit: number }) => Promise<{ candles: Candle[] }>,
  crises: Crisis[] = CRISES,
  options: OptionRiskLeg[] = [],
  volIndex: Record<string, Map<number, number>> = {},
  opts: { roll?: boolean } = {},
): Promise<StressReport> {
  const need = new Set<string>();
  for (const p of book) for (const s of proxyChain(resolveInstrument(p.symbol))) need.add(s);
  for (const l of options) for (const s of proxyChain(resolveInstrument(l.underlying))) need.add(s);
  const from = Math.min(...crises.map((c) => day(c.from))) * DAY - 30 * DAY;
  const to = Math.max(...crises.map((c) => day(c.to))) * DAY + 10 * DAY;
  const history: Record<string, Candle[]> = {};
  await Promise.all(
    [...need].map(async (s) => {
      try {
        history[s] = (await fetch(s, '1d', { from, to, limit: Math.ceil((to - from) / DAY) + 10 })).candles;
      } catch {
        /* a proxy may not exist on any feed: the next candidate is tried */
      }
    }),
  );
  return stressTest(book, history, equity, crises, options, volIndex, opts);
}
