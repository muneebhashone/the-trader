/**
 * /api/tca, /api/benchmark, /api/attribution, /api/tax, /api/stress
 */
import { parseOptionAdds } from '@trader/shared';
import { deribitDvolHistory } from '@trader/data';
import { factorAttribution, resolveInstrument } from '@trader/shared';
import * as repo from './repo.ts';
import { type CandleFetch, accountBenchmark, accountLevels, accountTax, accountTca, loadFactorData, positionsStress } from './analytics.ts';

interface Deps {
  /** resolve ?accountId (or the active account) */
  acct: (id?: string) => string;
  /** live broker for the account: positions, equity, starting balance */
  broker: (id: string) => { positions: Map<string, { symbol: string; qty: number }>; summary(): { equity: number }; account: { startingBalance: number } };
  run: (id: string) => number;
  getCandles: (symbol: string, tf: string, range: { from?: number; to?: number; limit: number }) => Promise<{ candles: any[] }>;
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
    return { benchmark: await accountBenchmark(trades, d.broker(accountId).account.startingBalance, fetch, req.query.benchmark ? resolveInstrument(String(req.query.benchmark)).symbol : undefined) };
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
    const legs = [...(d.optionLegs?.(accountId) ?? []), ...proposed.legs];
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
    return positionsStress([...b.positions.values()].map((p) => ({ symbol: p.symbol, qty: p.qty })), add, b.summary().equity, fetch, legs, volIndex, { roll: req.query.roll === '1' || req.query.roll === 'true' });
  });
}
