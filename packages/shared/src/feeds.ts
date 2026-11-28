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
  const prefixed = text.match(/(?:^|\s)([A-Za-z][A-Za-z0-9]*):/);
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
}

/** Compare the feed that scored a call with the board's feed. A stored resolution is not re-scored and is not a mismatch. */
export function compareFeeds(scoring: string | null, board: string | null, opts?: { resolved?: boolean; failed?: boolean }): FeedCompare {
  if (opts?.resolved) {
    return { scoring: null, board, mismatch: false, note: 'Not re-scored; the stored resolution stands.' };
  }
  if (!scoring) {
    return {
      scoring: null,
      board,
      mismatch: false,
      note: opts?.failed ? 'No candles, so the call was not scored against a feed.' : 'No scoring feed was recorded.',
    };
  }
  const sv = venueOf(scoring);
  const bv = venueOf(board);
  const mismatch = sv != null && bv != null && sv !== bv;
  const note = mismatch
    ? `Scored on ${scoring}. The board prices this instrument on ${board}. Different venues can differ by spread or basis.`
    : board
      ? `Scored on ${scoring}. The board uses ${board}.`
      : `Scored on ${scoring}. The board has no feed for this instrument.`;
  return { scoring, board, mismatch, note };
}
