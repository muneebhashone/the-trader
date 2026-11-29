/**
 * Derivatives API: option chains / smiles / surface (Deribit + Yahoo), futures curves (Deribit + Yahoo contract
 * months), a payoff calculator, and paper options trading on live accounts through the engine's OptionsBook.
 */
import type { FastifyInstance } from 'fastify';
import { cryptoDerivsSnapshot, deribitSettlement, estimatedNextDividend, futuresCurve, optionChain } from '@trader/data';
import { OptionsBook, OrderError, type OptionsState } from '@trader/engine';
import { candleFeed, type FuturesQuote, type OptionContract, type OptionQuote, buildSmile, parseLegs, parseOption, payoff, realizedVol, termSummary, volSurface } from '@trader/shared';
import { chainPageAsked, pageChainQuotes, readChainPage } from './chain-page.ts';
import type { MarketHub } from '@trader/data';
import type { BrokerManager } from './brokers.ts';
import type { Bus } from './bus.ts';
import * as repo from './repo.ts';
import { archiveLegacyOptionFills, optionPackagesByRun } from './options-journal.ts';

type Chain = Awaited<ReturnType<typeof optionChain>>;

export interface DerivativesDeps {
  brokers: BrokerManager;
  hub: MarketHub;
  bus: Bus;
  acct: (id?: string) => string;
}

const ymd = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);

export function registerDerivatives(app: FastifyInstance, d: DerivativesDeps) {
  // Chain and surface use the same underlying snapshot, including during concurrent requests.
  const rvBars = new Map<string, { expires: number; venue?: string; result: ReturnType<MarketHub['getCandles']> }>();
  const realizedFor = async (c: Chain, now: number) => {
    const smiles = termSummary(c.quotes, now, c.rate);
    const underlying = c.quotes[0]?.contract.underlying || (c.source === 'deribit' ? `${c.root}USDT` : c.root);
    const annualization = c.source === 'deribit' ? 365 : 252;
    let entry = rvBars.get(underlying);
    if (!entry || Date.now() >= entry.expires) {
      const venue = entry?.venue;
      const result = d.hub.getCandles(underlying, '1d', { limit: 90, ...(venue ? { prefer: venue } : {}) });
      entry = { expires: Date.now() + 60_000, venue, result };
      if (rvBars.size >= 64 && !rvBars.has(underlying)) rvBars.delete(rvBars.keys().next().value!);
      rvBars.set(underlying, entry);
    }
    try {
      const result = await entry.result;
      const feed = candleFeed(result, underlying);
      if (result.candles.length) entry.venue ??= feed?.venue ?? undefined;
      return { ...realizedVol({ candles: result.candles, smiles, annualization, source: result.source }), ...feed, underlying };
    } catch (e) {
      entry.expires = 0;
      return { ...realizedVol({ candles: [], smiles, annualization, source: null, unavailable: (e as Error).message }), venue: null, transport: null, underlying };
    }
  };
  // ------------------------------------------------------------ market data caches
  const chains = new Map<string, { at: number; data?: Chain; loading?: Promise<Chain> }>();
  const ttl = (root: string) => (/^(BTC|ETH|SOL|XRP)$/.test(root) ? 30_000 : 90_000);
  const chain = (root: string, fresh = false): Promise<Chain> => {
    const r = root.toUpperCase().replace(/USDT?$/, '');
    const hit = chains.get(r);
    if (hit?.data && !fresh && Date.now() - hit.at < ttl(r)) return Promise.resolve(hit.data);
    if (hit?.loading) return hit.loading;
    const loading = optionChain(r, { expiries: 10 })
      .then((data) => (chains.set(r, { at: Date.now(), data }), data))
      .catch((e) => {
        chains.set(r, { at: hit?.at ?? 0, data: hit?.data });
        throw e;
      });
    chains.set(r, { ...hit, at: hit?.at ?? 0, loading });
    return loading;
  };
  const curves = new Map<string, { at: number; data: FuturesQuote[] }>();
  const curve = async (root: string) => {
    const r = root.toUpperCase();
    const hit = curves.get(r);
    if (hit && Date.now() - hit.at < 60_000) return hit.data;
    const data = await futuresCurve(r);
    curves.set(r, { at: Date.now(), data });
    return data;
  };
  /** synchronous lookups for the book (stale-while-revalidate) */
  const quoteOf = (symbol: string): OptionQuote | undefined => {
    const c = parseOption(symbol);
    if (!c) return undefined;
    return chains.get(c.root)?.data?.quotes.find((q) => q.contract.symbol === c.symbol);
  };
  const spotOf = (underlying: string): number | undefined => {
    const q = d.hub.lastQuote(underlying);
    if (q) return (q.bid + q.ask) / 2;
    const root = underlying.replace(/USDT$/, '');
    return chains.get(root)?.data?.spot || undefined;
  };

  const settlements = new Map<string, number>();
  const dividends = new Map<string, Awaited<ReturnType<typeof estimatedNextDividend>>>();

  // ------------------------------------------------------------ books (one per live account)
  const books = new Map<string, OptionsBook>();
  const save = (id: string) => {
    const b = books.get(id);
    if (b) repo.kvSet(`options:${id}`, b.serialize());
  };
  const bookFor = (accountId: string): OptionsBook => {
    const hit = books.get(accountId);
    if (hit) return hit;
    const broker = d.brokers.get(accountId);
    if (broker.account.mode !== 'live') throw new OrderError('Options trade on live (paper) accounts only — replay has no historical option chains.');
    const state: Partial<OptionsState> = repo.kvGet<OptionsState | null>(`options:${accountId}`, null) ?? {};
    archiveLegacyOptionFills(accountId, d.brokers.run(accountId), state.fills ?? []);
    const book = new OptionsBook(broker, { quote: quoteOf, spot: spotOf, settlementTwap: (c: OptionContract) => settlements.get(c.symbol), nextExDividend: (root: string) => dividends.get(root), settlement: (c: OptionContract) => (c.style === 'crypto' ? chains.get(c.root)?.data?.spot : undefined) ?? spotOf(c.underlying) }, state);
    book.on((e) => {
      if (e.type === 'option_fill') repo.insertOptionJournalFill(accountId, d.brokers.run(accountId), e.fill);
      save(accountId);
      d.brokers.markDirty(accountId);
      d.bus.broadcast({ t: 'event', accountId, e: e.type === 'notice' ? e : { type: 'notice', level: 'info', message: describe(e) } });
    });
    books.set(accountId, book);
    return book;
  };
  const describe = (e: Exclude<Parameters<Parameters<OptionsBook['on']>[0]>[0], { type: 'notice' }>) => {
    if (e.type === 'option_fill') return `Option ${e.fill.kind}: ${e.fill.side} ${e.fill.qty} ${e.fill.symbol} at ${e.fill.price.toFixed(2)}`;
    if (e.type === 'option_order') return `Option order ${e.order.status}: ${e.order.side} ${e.order.qty} ${e.order.symbol}${e.order.reason ? ` (${e.order.reason})` : ''}`;
    return `Option position ${e.symbol}: ${e.position ? e.position.qty : 'closed'}`;
  };
  // re-attach saved books at startup so the account's margin includes them before anyone opens the panel
  for (const b of d.brokers.liveBrokers()) {
    const saved = repo.kvGet<OptionsState | null>(`options:${b.account.id}`, null);
    if (saved && (saved.positions?.length || saved.orders?.length)) bookFor(b.account.id);
  }
  // the clock: refresh the chains the books need, fill resting limits, settle expiries, enforce stop-outs
  const tick = async () => {
    for (const [id, book] of books) {
      if (!book.positions.size && !book.orders.size) continue;
      const roots = new Set([...book.positions.values()].map((p) => p.contract.root).concat([...book.orders.values()].map((o) => parseOption(o.symbol)!.root)));
      await Promise.allSettled([...roots].map((r) => chain(r)));
      await Promise.allSettled([...book.positions.values()].map(async (p) => {
        const c = p.contract;
        if (c.style === 'crypto' && c.expiry <= Date.now() / 1000) {
          const price = await deribitSettlement(c.root, c.expiry);
          if (price !== undefined) settlements.set(c.symbol, price);
        } else if (c.style === 'equity') dividends.set(c.root, await estimatedNextDividend(c.root));
      }));
      book.update();
      save(id);
      d.brokers.markDirty(id);
    }
  };
  const timer = setInterval(() => void tick().catch(() => {}), 15_000);
  app.addHook('onClose', async () => clearInterval(timer));

  const journalMarks = (accountId: string) => {
    const book = books.get(accountId);
    if (!book) return undefined;
    return [...book.positions.values()].map(p => {
      const q = quoteOf(p.symbol);
      const canMark = (q?.mark != null && q.mark >= 0) || (q?.bid != null && q.ask != null) || !!q?.underlyingPrice || !!q?.indexPrice || !!spotOf(p.contract.underlying);
      return { symbol: p.symbol, qty: p.qty, mark: canMark ? book.mark(p.contract) : null };
    });
  };

  const bookView = (id: string) => {
    const book = bookFor(id);
    const positions = [...book.positions.values()].map((p) => {
      const mark = book.mark(p.contract);
      return { ...p, mark, unrealized: p.qty * p.contract.multiplier * (mark - p.avgPrice), quote: quoteOf(p.symbol) ?? null };
    });
    return { accountId: id, positions, orders: [...book.orders.values()], fills: book.fills.slice(-50).map((f) => ({ ...f, open: book.positions.has(f.symbol) })), fillsNote: 'fills is history, closed legs included (open says whether the leg is still on); positions is the book', greeks: book.greeks(), margin: book.margin(), unrealized: book.unrealized(), account: d.brokers.get(id).summary() };
  };

  // ------------------------------------------------------------ routes
  app.get('/api/options/chain', async (req: any) => {
    const c = await chain(String(req.query.root ?? 'BTC'));
    const now = Date.now() / 1000;
    const expiries = [...new Set(c.quotes.map((q) => q.contract.expiry))].filter((e) => e > now).sort((a, b) => a - b);
    const want = req.query.expiry ? expiries.find((e) => ymd(e) === req.query.expiry) : expiries.find((e) => e - now > 7 * 86400) ?? expiries[0];
    if (want === undefined) throw new OrderError(`no expiry ${req.query.expiry ?? ''} for ${c.root}`);
    const quotes = c.quotes.filter((q) => q.contract.expiry === want);
    const smile = buildSmile(c.quotes, want, now, c.rate);
    const realized = await realizedFor(c, now);
    const body = {
      root: c.root,
      source: c.source,
      spot: c.spot,
      rate: c.rate,
      dividendYield: c.dividendYield,
      dividends: c.dividends,
      expiry: want,
      expiries,
      term: termSummary(c.quotes, now, c.rate),
      smile,
      realized,
      quotes,
    };
    // The panel asks for the whole expiry. deriv_chain sends pct/page/limit/fields and gets one page.
    if (!chainPageAsked(req.query)) return body;
    const query = readChainPage(req.query);
    const paged = pageChainQuotes(quotes, c.spot, c.rate, c.dividendYield, now, query);
    // Compact pages drop the strike-by-strike smile; the term summary still carries ATM, 25Δ and the expected move.
    const smileOut = smile && query.fields === 'compact' ? (({ points, ...s }) => s)(smile) : smile;
    return { ...body, ...paged, smile: smileOut };
  });
  app.get('/api/options/surface', async (req: any) => {
    const c = await chain(String(req.query.root ?? 'BTC'));
    const now = Date.now() / 1000;
    // Same term summary the chain returns, so ATM IV, 25Δ RR, 25Δ BF and the expected move agree.
    const term = termSummary(c.quotes, now, c.rate);
    const surface = volSurface(c.quotes, now, undefined, c.rate);
    const warnings = surface.rows.flatMap(row => (row.qualityWarnings ?? []).map(w => `${ymd(row.expiry)}: ${w}`));
    return { root: c.root, source: c.source, spot: c.spot, term, realized: await realizedFor(c, now), ...surface, warnings };
  });
  // one crypto-derivatives line for the brief: funding, DVOL percentile, perp OI, and option OI from the Deribit chain
  const derivsCache = new Map<string, { at: number; data: unknown }>();
  app.get('/api/crypto/derivs', async (req: any) => {
    const root = String(req.query.root ?? 'BTC').toUpperCase().replace(/USDT?$/, '');
    const hit = derivsCache.get(root);
    if (hit && Date.now() - hit.at < 120_000) return hit.data;
    const snap = await cryptoDerivsSnapshot(root);
    let options: Record<string, unknown> | undefined;
    try {
      const c = await chain(root);
      const qs = c.quotes.filter((q) => q.openInterest > 0);
      const oi = (t: 'call' | 'put') => qs.filter((q) => q.contract.type === t).reduce((a, q) => a + q.openInterest, 0);
      const byStrike = new Map<string, number>();
      for (const q of qs) byStrike.set(`${q.contract.strike}${q.contract.type === 'call' ? 'C' : 'P'}`, (byStrike.get(`${q.contract.strike}${q.contract.type === 'call' ? 'C' : 'P'}`) ?? 0) + q.openInterest);
      const top = [...byStrike.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v]) => ({ strike: k, contracts: v }));
      options = { venue: c.source, putCallOiRatio: oi('call') > 0 ? oi('put') / oi('call') : null, callOi: oi('call'), putOi: oi('put'), topStrikesByOi: top, expiriesCovered: new Set(c.quotes.map((q) => q.contract.expiry)).size, units: 'contracts (1 coin each on Deribit)', note: 'summed over the expiries loaded (the nearest 10), not the whole board' };
      if (snap.perpOpenInterest && c.spot) snap.perpOpenInterest.usd = snap.perpOpenInterest.coins * c.spot;
    } catch (e) {
      snap.unavailable.push({ piece: 'options open interest deribit', error: (e as Error).message });
    }
    const data = { ...snap, ...(options ? { options } : {}), note: 'funding: per interval and annualised (simple, + = longs pay); DVOL percentile over the last year of daily closes; venues named per piece' };
    derivsCache.set(root, { at: Date.now(), data });
    return data;
  });
  app.get('/api/futures/curve', async (req: any) => ({ root: String(req.query.root ?? 'BTC').toUpperCase(), curve: await curve(String(req.query.root ?? 'BTC')) }));
  app.post('/api/options/payoff', async (req: any) => {
    const { legs: text, iv, days, range, spot: spotIn } = req.body ?? {};
    if (typeof text !== 'string' || !text.trim()) throw new OrderError('legs required, e.g. "long 1 BTC-27DEC26-100000-C, short 1 BTC-27DEC26-110000-C"');
    const first = text.match(/([A-Z]+-\d{1,2}[A-Z]{3}\d{2}-[\dd.]+-[CP])|([A-Z.]{1,6}\d{6}[CP]\d{8})/i)?.[0];
    const c = first ? await chain(parseOption(first)?.root ?? 'BTC') : null;
    const now = Date.now() / 1000;
    const bySym = new Map((c?.quotes ?? []).map((q) => [q.contract.symbol, q]));
    const spot = Number(spotIn) || (c ? (c.source === 'deribit' ? bySym.get(first!.toUpperCase())?.underlyingPrice ?? c.spot : c.spot) : 0);
    if (!spot) throw new OrderError('spot required');
    const legs = parseLegs(text, (k) => bySym.get(k.symbol)?.mark ?? undefined, spot);
    for (const l of legs) if (l.kind === 'option') l.iv ??= bySym.get(l.contract.symbol!)?.markIv ?? undefined;
    const rate = c?.rate ?? 0;
    // equity: the chain's projected cash dividends when it solved IVs with them (then b = r), else the continuous yield
    const dividends = c?.source === 'yahoo' && c.dividends?.length ? c.dividends : undefined;
    const b = c?.source === 'deribit' ? 0 : dividends ? rate : rate - (c?.dividendYield ?? 0);
    const base = { spot, now, r: rate, b, dividends, iv: Number(iv) || 0.5, range: Number(range) || 0.4, steps: 160 };
    const at = days ? now + Number(days) * 86400 : undefined;
    const curve = payoff(legs, { ...base, at });
    // greeks are a property of the position now; the curve's greeks are at the `days` horizon. Return both, labelled.
    const today = at ? payoff(legs, base) : curve;
    // round-trip-free entry fees the book would charge (Deribit: min(0.03% of spot, 12.5% of premium) per contract;
    // US equity options 0.65 per contract), so max loss is not quoted fee-free
    const fees = legs.reduce((a, l) => {
      if (l.kind !== 'option') return a;
      const n = Math.abs(l.qty);
      return a + (c?.source === 'deribit' ? Math.min(0.0003 * spot, 0.125 * l.price) * n * (l.contract.multiplier ?? 1) : 0.65 * n);
    }, 0);
    // spot × IV grid at the horizon (sticky strike: each leg keeps its own IV and the shift is added to all of them):
    // spot at ±1 / ±2 expected moves over the horizon (ATM IV × √(days/365), at least one day), IV −10 … +10 points
    const legIvs = legs.filter((l) => l.kind === 'option').map((l: any) => l.iv ?? base.iv);
    const atmIv = legIvs.length ? legIvs.reduce((a, x) => a + x, 0) / legIvs.length : base.iv;
    const em = atmIv * Math.sqrt(Math.max(1, Number(days) || 1) / 365);
    const spotMoves = [-2, -1, 0, 1, 2].map((k) => k * em);
    const ivShifts = [-10, -5, 0, 5, 10];
    const grid = ivShifts.map((dv) => ({
      ivShiftPoints: dv,
      pnl: spotMoves.map((mv) => {
        const shifted = legs.map((l: any) => (l.kind === 'option' ? { ...l, iv: Math.max(0.01, (l.iv ?? base.iv) + dv / 100) } : l));
        return payoff(shifted, { ...base, spot: spot * (1 + mv), steps: 4, at }).greeks.pnl;
      }),
    }));
    return {
      spotBasis: c?.source === 'deribit' ? `forward: Deribit's underlying for this expiry (index ${c.spot.toFixed(2)})` : 'spot (equity: dividends handled by the pricing model)',
      basis: 'legs are priced at the mark unless you give a price (e.g. "long 1 X @ 1050"), so max loss here is from marks; exec_combo_preview prices new legs at the touch and the book at its fills (its maxLossUsd), and also reports maxLossFromMarkUsd',
      estimatedFeesUsd: fees,
      maxLossWithFees: curve.maxLoss == null ? null : curve.maxLoss - fees,
      grid: { horizonDays: Number(days) || 0, spotMoves: spotMoves.map((m) => Number(m.toFixed(4))), spots: spotMoves.map((m) => spot * (1 + m)), rows: grid, note: 'P&L in USD vs entry, at the horizon; rows = IV shift in points (added to each leg’s own IV, so the skew keeps its shape), columns = spot moves of ±1 / ±2 expected moves' },
      legs,
      spot,
      ...curve, greeks: today.greeks, greeksNow: today.greeks, greeksAtHorizon: at ? curve.greeks : undefined, horizonDays: days ? Number(days) : 0, note: at ? `curve and greeksAtHorizon are ${Number(days)} days from now at the same IVs; greeks / greeksNow are today's` : undefined };
  });
  app.get('/api/options/book', async (req: any) => bookView(d.acct(req.query.accountId)));
  // cheapest one/two-leg trades that bring each breached underlying inside the rules, from the live chain
  app.get('/api/options/hedge', async (req: any) => {
    const id = d.acct(req.query.accountId);
    const book = bookFor(id);
    const out: Record<string, unknown>[] = [];
    for (const u of new Set([...book.positions.values()].map((p) => p.contract.underlying))) {
      const legs = [...book.positions.values()].filter((p) => p.contract.underlying === u);
      const root = legs[0].contract.root;
      const c = await chain(root, true);
      const expiries = new Set(legs.map((p) => p.contract.expiry));
      const contracts = c.quotes.map((q) => q.contract).filter((k) => expiries.has(k.expiry));
      const num = (x: unknown) => (x === undefined || x === '' ? undefined : Number(x));
      out.push({ underlying: u, ...book.hedgeToRule(u, contracts, Number(req.query.top) || 3, { minDelta: num(req.query.minDelta), maxDelta: num(req.query.maxDelta) }) });
    }
    return { accountId: id, results: out };
  });
  const comboLegs = async (body: any) => {
    const legs = Array.isArray(body?.legs) ? body.legs.map((l: any) => ({ symbol: String(l.symbol ?? '').toUpperCase(), side: l.side === 'sell' ? 'sell' : 'buy', qty: Number(l.qty) })) : [];
    for (const root of new Set(legs.map((l: any) => parseOption(l.symbol)?.root).filter(Boolean) as string[])) await chain(root, true);
    return legs as { symbol: string; side: 'buy' | 'sell'; qty: number }[];
  };
  app.post('/api/options/combo/preview', async (req: any) => {
    const id = d.acct(req.body?.accountId);
    const legs = await comboLegs(req.body);
    return bookFor(id).previewCombo(legs, req.body?.netLimit === undefined ? undefined : Number(req.body.netLimit));
  });
  app.post('/api/options/combo', async (req: any) => {
    const id = d.acct(req.body?.accountId);
    const legs = await comboLegs(req.body);
    const r = bookFor(id).placeCombo(legs, req.body?.netLimit === undefined ? undefined : Number(req.body.netLimit));
    save(id);
    d.brokers.markDirty(id);
    return { ...r, book: bookView(id) };
  });
  app.post('/api/options/orders/preview', async (req: any) => {
    const { accountId, symbol, side, qty, type, limitPrice } = req.body ?? {};
    const id = d.acct(accountId);
    const c = parseOption(String(symbol ?? ''));
    if (c) await chain(c.root, true);
    return bookFor(id).previewOrder({ symbol: c?.symbol ?? String(symbol ?? ''), side, qty: Number(qty), type, limitPrice: limitPrice === undefined ? undefined : Number(limitPrice) });
  });
  app.post('/api/options/orders', async (req: any) => {
    const { accountId, symbol, side, qty, type, limitPrice } = req.body ?? {};
    const id = d.acct(accountId);
    const c = parseOption(String(symbol ?? ''));
    if (!c) throw new OrderError(`${symbol} is not an option symbol`);
    await chain(c.root, true); // trade against a fresh quote
    const order = bookFor(id).placeOrder({ symbol: c.symbol, side, qty: Number(qty), type, limitPrice: limitPrice === undefined ? undefined : Number(limitPrice) });
    save(id);
    d.brokers.markDirty(id);
    return { order, book: bookView(id) };
  });
  app.delete('/api/options/orders/:id', async (req: any) => {
    const id = d.acct(req.query.accountId);
    const order = bookFor(id).cancelOrder(req.params.id);
    save(id);
    return { order };
  });
  app.post('/api/options/close', async (req: any) => {
    const id = d.acct(req.body?.accountId);
    const c = parseOption(String(req.body?.symbol ?? ''));
    if (!c) throw new OrderError('symbol required');
    await chain(c.root, true);
    const order = bookFor(id).closePosition(c.symbol);
    save(id);
    d.brokers.markDirty(id);
    return { order };
  });

  /** option legs of an account for the book's VaR (none when the account has never traded options) */
  return {
    optionLegs: (accountId: string) => (books.has(accountId) || repo.kvGet<OptionsState | null>(`options:${accountId}`, null)?.positions?.length ? bookFor(accountId).riskLegs() : []),
    scenarioOptionLegs: (accountId: string) => (books.has(accountId) || repo.kvGet<OptionsState | null>(`options:${accountId}`, null)?.positions?.length ? bookFor(accountId).riskLegs(true) : []),
    optionPositions: (accountId: string) => {
      const positions = books.get(accountId)?.positions;
      return positions ? [...positions.values()] : (repo.kvGet<OptionsState | null>(`options:${accountId}`, null)?.positions ?? []);
    },
    /**
     * The account's options in one block, for the account view, the session brief and the journal: open legs with
     * marks and P&L, net greeks per underlying, and what options realised and paid in fees since the last reset
     * (from the cash ledger, so it is the same money the balance moved by). null when the account never traded one.
     */
    journalMarks,
    optionsJournal: (accountId: string, since = 0, run?: number) => {
      return optionPackagesByRun(accountId, run, journalMarks(accountId), since);
    },
    optionsSummary: (accountId: string, since = 0) => {
      const hasState = books.has(accountId) || !!repo.kvGet<OptionsState | null>(`options:${accountId}`, null);
      const all = repo.ledger(accountId, 5000);
      // the ledger's own reset row is the exact boundary (the resets table keeps whole seconds)
      const cut = Math.max(since, ...all.filter((r: any) => r.reason === 'reset').map((r: any) => r.time));
      const rows = all.filter((r: any) => r.time > cut && (r.reason === 'option_pnl' || r.reason === 'option_fee' || r.reason === 'option_exercise' || r.reason === 'option_expiry'));
      if (!hasState && !rows.length) return null;
      const book = bookFor(accountId);
      const positions = [...book.positions.values()].map((p) => {
        const mark = book.mark(p.contract);
        return { symbol: p.symbol, underlying: p.contract.underlying, qty: p.qty, avgPrice: p.avgPrice, mark, unrealized: mark == null ? null : p.qty * p.contract.multiplier * (mark - p.avgPrice), expiry: new Date(p.contract.expiry * 1000).toISOString().slice(0, 10) };
      });
      const sum = (f: (r: any) => boolean) => rows.filter(f).reduce((a: number, r: any) => a + r.amount, 0);
      return {
        positions,
        greeks: book.greeks(),
        margin: book.margin(),
        unrealized: book.unrealized(),
        realizedSinceReset: sum((r) => r.reason !== 'option_fee'),
        feesSinceReset: -sum((r) => r.reason === 'option_fee'),
        fillsSinceReset: book.fills.filter((f) => f.time > cut).length,
        ruleBreaches: book.ruleBreaches(),
        tca: book.tca(cut),
        attribution: (() => {
          const a = book.attribution();
          if (a.legs.some((l) => l.anchor === 'first-mark')) save(accountId); // keep first-mark anchors across restarts
          return a;
        })(),
      };
    },
    /** Fully-revalued legs for proposed option trades (fresh chains loaded first); see OptionsBook.proposedLegs. */
    proposedOptionLegs: async (accountId: string, extra: { symbol: string; qty: number }[], requireObservedIv = false) => {
      if (!extra.length) return { legs: [], unpriced: [] };
      for (const root of new Set(extra.map((e) => parseOption(e.symbol)?.root).filter((r): r is string => !!r))) {
        try {
          await chain(root, true);
        } catch {
          /* reported as unpriced */
        }
      }
      return bookFor(accountId).proposedLegs(extra, requireObservedIv);
    },
    optionUnderlyings: (accountId: string) => {
      const positions = books.get(accountId)?.positions;
      return positions ? [...positions.values()].map((p) => p.contract.underlying) : (repo.kvGet<OptionsState | null>(`options:${accountId}`, null)?.positions ?? []).map((p) => p.contract.underlying);
    },
  };
}
