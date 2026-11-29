/**
 * /api/tca, /api/benchmark, /api/attribution, /api/tax, /api/stress
 */
import { parseOptionAdds } from '@trader/shared';
import { deribitDvolHistory } from '@trader/data';
import { netOptionLegs } from '@trader/engine';
import { factorAttribution, resolveInstrument } from '@trader/shared';
import * as repo from './repo.ts';
import { type CandleFetch, accountBenchmark, accountLevels, accountTax, accountTca, loadFactorData, positionsStress } from './analytics.ts';

interface Deps {
  /** resolve ?accountId (or the active account) */
  acct: (id?: string) => string;
  /** live broker for the account: positions, equity, starting balance */
  broker: (id: string) => { positions: Map<string, { symbol: string; qty: number }>; summary(): { equity: number }; account: { startingBalance: number } };
  run: (id: string) => number;
  getCandles: CandleFetch;
  /** the account's option legs, for stress (empty when it has none) */
  optionLegs?: (id: string) => import('@trader/shared').OptionRiskLeg[];
  optionsTca?: (id: string) => unknown;
  proposedOptionLegs?: (id: string, extra: { symbol: string; qty: number }[]) => Promise<{ legs: import('@trader/shared').OptionRiskLeg[]; unpriced: string[] }>;
}

export function registerAnalyticsRoutes(app: any, d: Deps) {
  const fetch: CandleFetch = (s, tf, r) => d.getCandles(s, tf, { ...r, limit: r.limit ?? 1000 });
  const tradesOf = (q: any) => {
    const accountId = d.acct(q.accountId);
    const run = q.run === 'all' ? undefined : q.run !== undefined ? Number(q.run) : d.run(accountId);
    return { accountId, trades: repo.queryTrades({ accountId, run, mode: q.mode }) };
  };

  app.get('/api/tca', async (req: any) => {
    const accountId = d.acct(req.query.accountId);
    const out = await accountTca(accountId, fetch, { days: req.query.days ? Number(req.query.days) : undefined });
    const options = d.optionsTca?.(accountId) ?? null;
    return options ? { ...out, options: { ...options, note: 'options: spread paid vs the mid at each fill, plus fees, since the last reset' } } : out;
  });

  app.get('/api/benchmark', async (req: any) => {
    const { accountId, trades } = tradesOf(req.query);
    const benchmark = await accountBenchmark(trades, d.broker(accountId).account.startingBalance, fetch, req.query.benchmark ? resolveInstrument(String(req.query.benchmark)).symbol : undefined);
    if (benchmark) return { benchmark };
    const closed = trades.filter((t: any) => t.status === 'closed').length;
    return {
      benchmark: null,
      reason: `needs closed linear trades on at least 3 different days in this run to build a daily equity curve; this run has ${trades.length} trade(s), ${closed} closed${trades.length ? '' : ' (option packages are journalled separately and are not benchmarked here; open legs are marked, not closed)'}`,
      see: 'journal_trades for option packages; risk_book for the book as it stands',
    };
  });

  app.get('/api/attribution', async (req: any) => {
    const { accountId, trades } = tradesOf(req.query);
    const data = await loadFactorData();
    const lv = accountLevels(trades, d.broker(accountId).account.startingBalance);
    return { attribution: factorAttribution(lv, data, undefined, { priceOnly: trades.some((t) => t.market === 'stock') }), factorDataTo: data.to, note: 'Realised equity curve (closed trades). Needs 60+ days with closed trades that overlap the factor data.' };
  });

  app.get('/api/tax', async (req: any) => {
    const { accountId, trades } = tradesOf({ ...req.query, run: req.query.run ?? 'all' });
    return accountTax(accountId, trades, { method: req.query.method, jurisdiction: req.query.jurisdiction === 'psx' ? 'psx' : 'us', filer: req.query.filer !== 'false' });
  });

  app.get('/api/stress', async (req: any) => {
    const accountId = d.acct(req.query.accountId);
    const b = d.broker(accountId);
    const add = String(req.query.add ?? '')
      .split(',')
      .filter(Boolean)
      .map((x) => ({ symbol: x.split(':')[0], exposureUsd: Number(x.split(':')[1]) }))
      .filter((x) => x.symbol && Number.isFinite(x.exposureUsd));
    const proposed = (await d.proposedOptionLegs?.(accountId, parseOptionAdds(req.query.addOptions))) ?? { legs: [], unpriced: [] };
    const legs = netOptionLegs(d.optionLegs?.(accountId) ?? [], proposed.legs).legs;
    // crypto option IVs follow Deribit DVOL through the crises it covers (2021 on); free and public
    const volIndex: Record<string, Map<number, number>> = {};
    const now = Math.floor(Date.now() / 1000);
    for (const u of new Set(legs.filter((l) => l.style === 'crypto').map((l) => l.underlying))) {
      try {
        const m = await deribitDvolHistory(u.replace(/USDT?$/, ''), Date.parse('2021-01-01') / 1000, now);
        if (m.size) volIndex[u] = m;
      } catch {
        /* frozen IV, labelled */
      }
    }
    const book = [...b.positions.values()].map((p) => ({ symbol: p.symbol, qty: p.qty }));
    const equity = b.summary().equity;
    const rollAsked = req.query.roll === '1' || req.query.roll === 'true';
    const optionTreatment = legs.length ? {
      mode: rollAsked ? 'constant-tenor' : 'held',
      note: 'Held settles expiring legs at intrinsic and keeps the cash. Constant tenor reopens them at the same moneyness and tenor at model mid, without roll fees or spread.',
    } : undefined;
    // Held and rolled stress must use the exact same data, even if a venue changes during the request.
    const fetched = new Map<string, ReturnType<CandleFetch>>();
    const sharedFetch: CandleFetch = (symbol, tf, range) => {
      const key = JSON.stringify([symbol, tf, range]);
      let result = fetched.get(key);
      if (!result) {
        result = fetch(symbol, tf, range);
        fetched.set(key, result);
      }
      return result;
    };
    const out: any = await positionsStress(book, add, equity, sharedFetch, legs, volIndex, { roll: rollAsked });
    // options that expire inside a window turn a held replay into the structure's max loss in every window: show the
    // rolled replay (re-opened at the same moneyness and tenor) next to it by default, unless roll was set either way
    const expiresInside = (out.warnings ?? []).some((w: string) => /expire .* into a .*window/.test(w));
    if (!rollAsked && req.query.roll === undefined && expiresInside) {
      const rolled: any = await positionsStress(book, add, equity, sharedFetch, legs, volIndex, { roll: true });
      out.rolled = {
        note: optionTreatment?.note,
        results: (rolled.results ?? []).map((r: any) => ({ crisis: { id: r.crisis.id, name: r.crisis.name }, pnl: r.pnl, pnlPct: r.pnlPct, worstDrawdown: r.worstDrawdown, complete: r.complete })),
      };
    }
    return { ...out, optionTreatment };
  });
}
