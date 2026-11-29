import { fetchPublicBook, publicBookMarket, type BookMarket, type BookProduct, type BookVenue, type PublicBookObservation } from '@trader/data';
import { type BookCostCurve, type Instrument, quantile, resolveInstrument } from '@trader/shared';
import type { BacktestConfig, HistoryFeed } from '@trader/backtest';
import * as repo from './repo.ts';

const DAY = 86400;
const STALE = 7 * DAY;
const REFRESH = DAY;
const MAX_SAMPLES = 12;

type Calibration = BacktestConfig['calibration'];
type Evidence = BacktestConfig['calibrationEvidence'];

interface BookSnapshot extends BookCostCurve {
  venue: BookVenue;
  asOf: number;
  sampleCount: number;
  sourceUrl: string;
  buyDepthUsd: number;
  sellDepthUsd: number;
}
type CostSource =
  | { source: 'calibrated-route'; extraSlippageBps: number; evidence?: NonNullable<Evidence>[keyof NonNullable<Evidence>] }
  | { source: 'public-book snapshot'; venue: BookVenue; asOf: number; sampleCount: number; halfSpreadBps: number; sourceUrl: string }
  | { source: 'static default' };

export interface ResearchCostReport {
  label: string;
  costMultiplier: number;
  spreadOverride?: number;
  impactEnabled: boolean;
  slippageMode: NonNullable<BacktestConfig['slippage']>;
  sourceCounts: Record<CostSource['source'], number>;
  bySymbol: ({ symbol: string; product: BookProduct } & CostSource)[];
  warnings: string[];
}

const routeSettings = () => repo.kvGet<NonNullable<Calibration>>('calibration', {});
const evidence = () => repo.kvGet<NonNullable<Evidence>>('calibration:evidence', {});
const keyFor = (market: BookMarket, venue: BookVenue) => `research:book-cost:v1:${market.product}:${market.symbol}:${venue}`;
const median = (xs: number[]) => quantile(xs.sort((a, b) => a - b), 0.5);
const measured = (xs: (number | null)[]) => xs.some(x => x === null) ? null : median(xs as number[]);

function summarize(history: PublicBookObservation[], now: number): BookSnapshot | null {
  const latest = history.at(-1);
  if (!latest) return null;
  const recent = history.filter(o => o.asOf >= now - STALE);
  const xs = recent.length ? recent : history.filter(o => o.asOf >= latest.asOf - STALE);
  return {
    venue: latest.venue, asOf: latest.asOf, sourceUrl: latest.sourceUrl, sampleCount: xs.length,
    halfSpreadBps: median(xs.map(o => o.halfSpreadBps)),
    buyDepthUsd: Math.min(...xs.map(o => o.buyDepthUsd)),
    sellDepthUsd: Math.min(...xs.map(o => o.sellDepthUsd)),
    ladder: latest.ladder.map(({ notionalUsd }, i) => ({
      notionalUsd,
      buyImpactBps: measured(xs.map(o => o.ladder[i].buyImpactBps)),
      sellImpactBps: measured(xs.map(o => o.ladder[i].sellImpactBps)),
    })),
  };
}

export class ResearchCostService {
  private pending = new Map<string, Promise<PublicBookObservation>>();
  private failures = new Map<string, { at: number; reason: string }>();

  constructor(private observe = fetchPublicBook, private now = () => Date.now() / 1000) {}

  private async refreshVenue(market: BookMarket, venue: BookVenue, force: boolean) {
    const key = keyFor(market, venue);
    const failed = this.failures.get(key);
    if (!force && failed && this.now() - failed.at < 600) throw new Error(failed.reason);
    let pending = this.pending.get(key);
    if (!pending) {
      pending = this.observe(market, venue).then(sample => {
        const prior = repo.kvGet<PublicBookObservation[]>(key, []);
        const history = [...prior.filter(o => o.id !== sample.id), sample].sort((a, b) => a.asOf - b.asOf);
        repo.kvSet(key, history.slice(-MAX_SAMPLES));
        this.failures.delete(key);
        return sample;
      }).catch(err => {
        this.failures.set(key, { at: this.now(), reason: (err as Error).message });
        throw err;
      }).finally(() => this.pending.delete(key));
      this.pending.set(key, pending);
    }
    await pending;
  }

  private async snapshot(market: BookMarket, prefer: string | undefined, mode: 'auto' | 'show' | 'refresh') {
    const venues = [...market.venues].sort((a, b) => Number(b === prefer) - Number(a === prefer));
    const read = (venue: BookVenue) => summarize(repo.kvGet<PublicBookObservation[]>(keyFor(market, venue), []), this.now());
    const warnings: string[] = [];
    let cached: BookSnapshot | null = null;
    for (const venue of venues) {
      const existing = read(venue);
      if (mode !== 'refresh' && existing && this.now() - existing.asOf <= (mode === 'show' ? STALE : REFRESH)) return { snapshot: existing, warnings };
      if (mode !== 'show') {
        try {
          await this.refreshVenue(market, venue, mode === 'refresh');
          const refreshed = read(venue);
          if (refreshed && this.now() - refreshed.asOf <= STALE) return { snapshot: refreshed, warnings };
          cached ??= refreshed;
        } catch (e) {
          warnings.push(`${market.symbol}: ${venue} ${market.product} depth unavailable (${(e as Error).message}).`);
        }
      }
      if (existing && this.now() - existing.asOf <= STALE) return { snapshot: existing, warnings };
      cached ??= existing;
    }
    if (cached && this.now() - cached.asOf > STALE) warnings.push(`${market.symbol}: ${cached.venue} public-book snapshot is older than 7 days.`);
    return { snapshot: cached, warnings };
  }

  async inspect(symbol: string, perp: boolean, prefer: BookVenue | undefined, refresh: boolean) {
    const market = publicBookMarket(symbol, perp);
    const { snapshot, warnings } = await this.snapshot(market, prefer, refresh ? 'refresh' : 'show');
    const inst = market.product === 'option' ? undefined : resolveInstrument(symbol);
    const marketType = inst?.market;
    const extra = marketType ? routeSettings()[marketType] : undefined;
    const routeCalibration = marketType && extra && extra > 0 ? { source: 'calibrated-route', extraSlippageBps: extra, evidence: evidence()[marketType] } : null;
    return {
      symbol: market.symbol, product: market.product,
      source: routeCalibration ? routeCalibration.source : snapshot ? 'public-book snapshot' : 'static default',
      snapshot, routeCalibration,
      warnings: snapshot || warnings.length ? warnings : [market.venues.length
        ? 'No public book cached. Request refresh to collect a snapshot.'
        : 'No supported public depth source for this product.'],
      label: market.product === 'option'
        ? 'Deribit ladder uses USD underlying notional; half-spread and impact are in option premium bps. Historical Strategy Lab runs trade linear instruments.'
        : 'One-way half-spread and impact beyond the best quote, in bps. Median across distinct recent snapshots. Rungs require enough visible depth in every retained snapshot. Stablecoin quote is treated as USD.',
    };
  }

  async forBacktest(instruments: Instrument[], feeds: HistoryFeed[], config: BacktestConfig | undefined, calibrated?: boolean) {
    const settings = calibrated === false || config?.slippage === 'off' ? {} : routeSettings();
    const routeEvidence = evidence();
    const calibration: NonNullable<Calibration> = {};
    const calibrationEvidence: NonNullable<Evidence> = {};
    const publicBooks: Record<string, BookCostCurve> = {};
    const report: ResearchCostReport = {
      label: 'Execution costs per symbol. Public depth is a current snapshot proxy for historical spread and market/stop impact. Above measured sizes the historical impact model applies with the last measured impact as a floor. Fees use the instrument schedule. The CPCV hold benchmark has separate cost assumptions.',
      costMultiplier: config?.costMultiplier ?? 1,
      spreadOverride: config?.spread, impactEnabled: config?.impact !== false, slippageMode: config?.slippage ?? 'realistic',
      sourceCounts: { 'calibrated-route': 0, 'public-book snapshot': 0, 'static default': 0 },
      bySymbol: [], warnings: [],
    };
    let next = 0;
    const rows = await Promise.all(Array.from({ length: Math.min(4, instruments.length) }, async () => {
      const batch: { index: number; row: ResearchCostReport['bySymbol'][number]; warnings: string[] }[] = [];
      while (next < instruments.length) {
        const index = next++;
        const inst = instruments[index];
        const market = publicBookMarket(inst.symbol, inst.perp);
        const base = { symbol: inst.symbol, product: market.product };
        const extra = settings[inst.market];
        if (extra && extra > 0) {
          calibration[inst.market] = extra;
          const sourceEvidence = routeEvidence[inst.market];
          if (sourceEvidence) calibrationEvidence[inst.market] = sourceEvidence;
          batch.push({ index, row: { ...base, source: 'calibrated-route', extraSlippageBps: extra, evidence: routeEvidence[inst.market] }, warnings: [] });
          continue;
        }
        const venues = [...new Set(feeds.filter(f => f.symbol === inst.symbol && f.venue).map(f => f.venue!))];
        const prefer = venues.find(v => market.venues.some(supported => supported === v));
        const { snapshot, warnings } = market.product !== 'option' && (config?.spread === undefined || config.impact !== false)
          ? await this.snapshot(market, prefer, 'auto') : { snapshot: null, warnings: [] };
        if (!snapshot) {
          batch.push({ index, row: { ...base, source: 'static default' }, warnings });
          continue;
        }
        publicBooks[inst.symbol] = { halfSpreadBps: snapshot.halfSpreadBps, ladder: snapshot.ladder };
        if (!venues.length) warnings.push(`${inst.symbol}: bar venue is unknown; cannot verify the public-book venue match.`);
        if (market.product === 'usdt-perp') warnings.push(`${inst.symbol}: public depth is from a USDT perpetual book; the historical bar feed can be a spot-price proxy.`);
        if (venues.some(v => v !== snapshot.venue)) warnings.push(`${inst.symbol}: public-book snapshot venue ${snapshot.venue} differs from bar venue(s) ${venues.join(', ')}.`);
        const { venue, asOf, sampleCount, halfSpreadBps, sourceUrl } = snapshot;
        batch.push({ index, row: { ...base, source: 'public-book snapshot', venue, asOf, sampleCount, halfSpreadBps, sourceUrl }, warnings });
      }
      return batch;
    }));
    for (const { row, warnings } of rows.flat().sort((a, b) => a.index - b.index)) {
      report.bySymbol.push(row);
      report.sourceCounts[row.source]++;
      report.warnings.push(...warnings);
    }
    return {
      report,
      calibration: Object.keys(calibration).length ? calibration : undefined,
      calibrationEvidence: Object.keys(calibrationEvidence).length ? calibrationEvidence : undefined,
      publicBooks: Object.keys(publicBooks).length ? publicBooks : undefined,
    };
  }
}
