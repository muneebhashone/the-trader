import { resolveInstrument } from './instruments.ts';

/**
 * Venue behind a feed string. `tradingview` alone is the transport, so the venue is the symbol prefix
 * (`OANDA:XAUUSD` → oanda). `okx-tradfi` is okx. A cache hit is not a venue.
 */
export function venueOf(feed: string | null | undefined): string | null {
  if (!feed) return null;
  const text = feed.trim();
  if (!text) return null;
  const lower = text.toLowerCase();
  if (lower === 'cache' || lower === 'tradingview') return null;
  const prefixed = text.match(/(?:^|\s)([A-Za-z][A-Za-z0-9_.-]*):/);
  if (prefixed) {
    const venue = prefixed[1].toLowerCase();
    if (venue === 'tradingview') return null;
    return venue === 'okx-tradfi' ? 'okx' : venue;
  }
  if (lower.startsWith('okx')) return 'okx';
  const head = lower.split(/\s+/)[0];
  if (head === 'cache' || head === 'tradingview') return null;
  return head || null;
}

/**
 * Venue a provider id actually prices. `cache` is not a venue. `tradingview` takes the catalog symbol's
 * exchange prefix (`BINANCE:BTCUSDT` → binance), so a TradingView quote of Binance is still Binance.
 * `okx` and `okx-tradfi` are both okx.
 */
export function providerVenue(providerId: string | null | undefined, symbol?: string): string | null {
  if (!providerId) return null;
  const id = providerId.trim().toLowerCase();
  if (!id || id === 'cache') return null;
  if (id === 'tradingview') {
    if (!symbol) return null;
    const tv = resolveInstrument(symbol).sources.tradingview;
    return tv ? venueOf(tv) : null;
  }
  if (id === 'okx' || id === 'okx-tradfi') return 'okx';
  return id;
}

export type FeedTransport = 'rest' | 'stream' | 'websocket' | 'cache' | 'file';

export interface CandleFeed {
  source: string;
  venue: string | null;
  transport: FeedTransport;
  failover?: string;
}

export interface CandleInput extends Omit<Partial<CandleFeed>, 'source'> {
  candles: import('./types.ts').Candle[];
  source?: string;
}

export function candleFeed(result: CandleInput, symbol: string): CandleFeed | null {
  if (!result.source) return null;
  return {
    source: result.source,
    venue: result.venue === undefined ? providerVenue(result.source, symbol) : result.venue,
    transport: result.transport ?? (result.source === 'cache' ? 'cache' : result.source === 'tradingview' ? 'websocket' : 'rest'),
    ...(result.failover ? { failover: result.failover } : {}),
  };
}

export interface CandleSource extends CandleFeed {
  symbol: string;
  bars: number;
  from?: number;
  to?: number;
}

export function captureCandleSource(sources: CandleSource[], symbol: string, result: CandleInput) {
  const feed = candleFeed(result, symbol);
  if (!feed) return;
  const { candles } = result;
  const row = { symbol, ...feed, bars: candles.length, from: candles[0]?.time, to: candles.at(-1)?.time };
  if (!sources.some(s => s.symbol === row.symbol && s.source === row.source && s.venue === row.venue && s.transport === row.transport && s.failover === row.failover && s.from === row.from && s.to === row.to && s.bars === row.bars)) sources.push(row);
}

export function venueFailover(preferred: string, venue: string | null, source: string) {
  return `failover from ${preferred} to ${venue ?? (source === 'cache' ? 'cache (venue unknown)' : source)}`;
}

/** Provider id plus the instrument id that provider actually scored, when the catalog has one. */
export function describeScoringFeed(providerId: string | null | undefined, symbol: string): string | null {
  if (!providerId || providerId === 'cache') return null;
  const inst = resolveInstrument(symbol);
  const id = providerId === 'tradingview' ? inst.sources.tradingview
    : providerId === 'okx-tradfi' || providerId === 'okx' ? inst.sources.okx
    : providerId === 'yahoo' ? inst.sources.yahoo
    : providerId === 'binance' ? inst.sources.binance
    : providerId === 'bybit' ? inst.sources.bybit
    : providerId === 'oanda' ? inst.sources.oanda
    : providerId === 'alpaca' ? inst.sources.alpaca
    : undefined;
  return id ? `${providerId} ${id}` : providerId;
}

export interface FeedCompare {
  /** Feed that scored the call. Null when the call was not re-scored. */
  scoring: string | null;
  /** Feed the board uses for the same instrument. */
  board: string | null;
  /** True when both venues are known and they differ. Venues can differ by spread or basis. */
  mismatch: boolean;
  note: string;
  scoringVenue: string | null;
  boardVenue: string | null;
}

/** Compare the feed that scored a call with the board's feed. A stored resolution is not re-scored and is not a mismatch. */
export function compareFeeds(scoring: string | null, board: string | null, opts?: { resolved?: boolean; failed?: boolean; scoringVenue?: string | null; boardVenue?: string | null }): FeedCompare {
  const scoringVenue = opts?.scoringVenue === undefined ? venueOf(scoring) : opts.scoringVenue;
  const boardVenue = opts?.boardVenue === undefined ? venueOf(board) : opts.boardVenue;
  const mismatch = !opts?.resolved && scoringVenue != null && boardVenue != null && scoringVenue !== boardVenue;
  const note = opts?.resolved ? 'Not re-scored; the stored resolution stands.'
    : !scoring ? (opts?.failed ? 'No candles, so the call was not scored against a feed.' : 'No scoring feed was recorded.')
    : mismatch ? `Scored on ${scoring}. The board prices this instrument on ${board}. Different venues can differ by spread or basis.`
    : board ? `Scored on ${scoring}. The board uses ${board}.`
    : `Scored on ${scoring}. The board has no feed for this instrument.`;
  return { scoring, board, mismatch, note, scoringVenue, boardVenue };
}
