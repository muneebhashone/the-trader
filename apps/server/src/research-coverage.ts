import { dukascopyFxHistory, supportsDukascopyFx } from '@trader/data';
import { loadHistory } from '@trader/backtest';
import { resolveInstrument, tfSeconds, type Candle } from '@trader/shared';

const WEEK = 7 * 86400;
const date = (t: number | null) => t === null ? 'unavailable' : new Date(t * 1000).toISOString().slice(0, 10);

export function researchCoverage(candles: readonly Candle[], tf: string, req: { from?: number; to?: number }, now = Math.floor(Date.now() / 1000)) {
  const sec = tfSeconds(tf);
  const sample = candles.filter(c => (req.from === undefined || c.time >= req.from) && (req.to === undefined || c.time <= req.to));
  const actual = { from: sample[0]?.time ?? null, to: sample.at(-1)?.time ?? null };
  const requested = { from: req.from ?? actual.from, to: req.to ?? (req.from === undefined ? actual.to : now) };
  const covered = actual.from === null || actual.to === null || requested.from === null || requested.to === null ? 0
    : Math.max(0, Math.min(actual.to + sec, requested.to + sec) - Math.max(actual.from, requested.from));
  // Week-long gaps are data holes. Shorter gaps can legitimately be market closures.
  const missingSeconds = sample.slice(1).reduce((n, c, i) => {
    const gap = c.time - sample[i].time - sec;
    return n + (gap >= WEEK ? gap : 0);
  }, 0);
  const missingWeeks = missingSeconds / WEEK;
  const duration = requested.from === null || requested.to === null ? 0 : Math.max(0, requested.to - requested.from + sec);
  const fraction = duration > 0 ? Math.max(0, covered - missingSeconds) / duration : 0;
  const note = `Requested ${date(requested.from)} to ${date(requested.to)} (start ${req.from === undefined ? 'source default' : 'specified'}); evaluated ${date(actual.from)} to ${date(actual.to)} (${(fraction * 100).toFixed(1)}% calendar coverage${missingWeeks ? `, ${missingWeeks.toFixed(1)} interior weeks missing` : ''}).`;
  return { requested, actual, fraction, missingWeeks, meetsMinimum: fraction >= 0.9, note };
}

export async function loadResearchHistory(fetch: Parameters<typeof loadHistory>[0], symbol: string, tf: string, opts: NonNullable<Parameters<typeof loadHistory>[3]>, request: { from?: number; to?: number }) {
  if (request.from === undefined || opts.from === undefined || (tf !== '4h' && tf !== '1d') || resolveInstrument(symbol).market !== 'forex') return loadHistory(fetch, symbol, tf, opts);
  let primary: Awaited<ReturnType<typeof loadHistory>> | undefined;
  let failure: string | undefined;
  try { primary = await loadHistory(fetch, symbol, tf, opts); } catch (e) { failure = (e as Error).message; }
  const primaryCoverage = researchCoverage(primary?.candles ?? [], tf, request);
  if (primary && primaryCoverage.meetsMinimum) return primary;
  let warning: string;
  try {
    if (!supportsDukascopyFx(symbol)) throw new Error('major-currency archive does not cover this pair');
    const archive = await dukascopyFxHistory(symbol, tf, opts.from, opts.to ?? Math.floor(Date.now() / 1000));
    const fallbackCoverage = researchCoverage(archive.candles, tf, request);
    if (fallbackCoverage.fraction > primaryCoverage.fraction) {
      const { candles, source, venue, transport } = archive;
      return { candles, sources: [source], feeds: [{ symbol, source, venue, transport, from: candles[0].time, to: candles.at(-1)!.time }],
        warnings: [...archive.warnings, `${symbol}: used Dukascopy BID hourly bars aggregated to ${tf} UTC because the primary FX history ${failure ? `failed (${failure})` : `covered only ${(primaryCoverage.fraction * 100).toFixed(1)}% of the requested window`}; used one venue for the whole window.`] };
    }
    warning = ['Dukascopy did not extend FX coverage', ...archive.warnings].join(' ');
  } catch (e) { warning = `Deeper Dukascopy FX history unavailable: ${(e as Error).message}`; }
  if (!primary) throw new Error(`${symbol}: primary history failed (${failure}). ${warning}.`);
  return { ...primary, warnings: [...primary.warnings, `${symbol}: ${warning}.`] };
}

export type ResearchCoverage = ReturnType<typeof researchCoverage>;

export function applyResearchCoverage(out: any, coverage?: ResearchCoverage) {
  if (!coverage) return;
  const headline = out.result.headline ??= {};
  headline.coverage = coverage;
  const reasons: string[] = headline.reasons ??= [];
  reasons.unshift(coverage.note);
  if (coverage.meetsMinimum) return;
  headline.verdict = 'inconclusive';
  const reason = 'INCONCLUSIVE: less than 90% of the requested history was covered. Extend the available history or explicitly shorten the request.';
  reasons.splice(1, 0, reason);
  (out.result.warnings ??= []).push(reason);
  if (typeof out.result.verdict === 'string') out.result.verdict = reason;
  if (typeof out.verdict === 'string') out.verdict = reason;
}
