import type { Candle, Instrument, Market, Quote } from '@trader/shared';

export interface CandleRange {
  from?: number; // unix seconds, inclusive
  to?: number; // unix seconds, inclusive
  limit: number;
  prefer?: string;
  onVenue?: (venue: string | null) => void;
}

export interface BookLevel {
  price: number;
  qty: number;
}
export interface OrderBook {
  symbol: string;
  bids: BookLevel[];
  asks: BookLevel[];
  time: number;
}

export interface SearchResult {
  symbol: string;
  name: string;
  market: Market;
  exchange?: string;
}

export interface MarketDataProvider {
  readonly id: string;
  readonly markets: Market[];
  /** native candle sizes in seconds */
  readonly nativeTfs: number[];
  canServe(inst: Instrument): boolean;
  /** ascending candles for a native timeframe */
  fetchCandles(inst: Instrument, tfSec: number, range: CandleRange): Promise<Candle[]>;
  /** Whether this provider can explicitly request the reference venue. */
  supportsVenue?(inst: Instrument, venue: string): boolean;
  /** latest quotes (batched REST snapshot) */
  fetchQuotes(insts: Instrument[]): Promise<Quote[]>;
  /** optional push streaming */
  streamQuotes?(insts: Instrument[], onQuote: (q: Quote) => void): void;
  streamKline?(inst: Instrument, tfSec: number, onCandle: (c: Candle) => void): () => void;
  streamBook?(inst: Instrument, onBook: (b: OrderBook) => void): () => void;
  search?(query: string): Promise<SearchResult[]>;
  close?(): void;
  /** maximum lookback for a timeframe (seconds), if limited */
  maxLookback?(tfSec: number): number | undefined;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    public readonly blocked = false,
    /**
     * Set when the provider is up but could not cover the whole request (an access/history limit, or a
     * symbol it cannot list). The hub tries the next provider without marking this one down, and keeps these
     * bars (native timeframe, ascending) if nobody does better.
     */
    public readonly partial?: Candle[],
  ) {
    super(message);
  }
}
