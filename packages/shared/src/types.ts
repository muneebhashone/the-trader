export type Market = 'crypto' | 'forex' | 'stock' | 'commodity';
/** cme = energy/metals futures (Globex), cbot_grains = corn/wheat/soy, ice_softs = coffee/sugar/cocoa */
export type SessionKind = 'crypto' | 'forex' | 'us_equity' | 'psx' | 'cme' | 'cbot_grains' | 'ice_softs';
export type Side = 'buy' | 'sell';
export type OrderType = 'market' | 'limit' | 'stop' | 'stop_limit' | 'trailing_stop';
export type TimeInForce = 'GTC' | 'DAY' | 'IOC' | 'FOK';
export type OrderStatus = 'pending' | 'open' | 'filled' | 'cancelled' | 'rejected' | 'expired';
export type OrderKind = 'entry' | 'sl' | 'tp' | 'close' | 'liquidation';
export type AccountMode = 'live' | 'replay';
export type SlippageMode = 'off' | 'realistic' | 'harsh';

export interface Candle {
  time: number; // unix seconds, bar open
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/** kind: live tick | synthetic intrabar path tick (replay) | bar-open tick (gap-capable) */
export type QuoteKind = 'live' | 'path' | 'open';

export interface Quote {
  symbol: string;
  bid: number;
  ask: number;
  last: number;
  time: number; // unix seconds (fractional allowed)
  kind?: QuoteKind;
  prevClose?: number;
  changePct?: number;
  source?: string;
  /** Exchange or index the price belongs to. TradingView is a transport; `BINANCE:BTCUSDT` is venue binance. */
  venue?: string;
  /** How the price arrived. The venue is the price; stream and REST are transports. */
  transport?: 'stream' | 'rest' | 'websocket';
  /** Set when a silent stream failed over to another venue's quote. */
  failover?: string;
  synthSpread?: boolean;
  /** feed lag in seconds when the source is not real-time (e.g. Yahoo CME futures ~600s) */
  delayedSec?: number;
  /** tick replay: this quote is a real trade print of `tradeQty` at `last` (drives the limit queue model) */
  tradeQty?: number;
  /** tick replay: side of the aggressor of that print ('sell' = a seller hit the bid) */
  aggressor?: 'buy' | 'sell';
  /** tick replay: estimated quantity resting at one price level near the touch, inferred causally from prints */
  levelDepth?: number;
}

/**
 * A tape of real trade prints, columnar (a day of BTCUSDT is ~1M prints). Consecutive prints at the same price
 * with the same aggressor may be merged into one step with the summed quantity — the price path and the
 * volume traded at each price are preserved exactly.
 */
export interface TickTape {
  symbol: string;
  /** unix seconds, fractional (microsecond precision from the archive) */
  time: Float64Array;
  price: Float64Array;
  qty: Float64Array;
  /** 1 = buyer was the aggressor (lifted the ask), 0 = seller was the aggressor (hit the bid) */
  buy: Uint8Array;
  length: number;
  source: string;
}

export interface InstrumentSources {
  binance?: string;
  bybit?: string;
  okx?: string;
  yahoo?: string;
  oanda?: string;
  alpaca?: string;
  /** TradingView symbol (EXCHANGE:TICKER). Stocks resolve from the bare ticker; see packages/data/src/tradingview.ts */
  tradingview?: string;
}

export interface Instrument {
  symbol: string;
  display: string;
  name: string;
  market: Market;
  base: string;
  quote: string;
  pricePrecision: number;
  tickSize: number;
  qtyStep: number;
  minQty: number;
  /** units per "lot" for display (forex 100000) */
  lotSize: number;
  pipSize?: number;
  maxLeverage: number;
  /** absolute price; used when the feed has no bid/ask */
  defaultSpread: number;
  makerFee: number;
  takerFee: number;
  commissionPerShare?: number;
  minCommission?: number;
  /** annual financing rates (fraction, negative = you pay) */
  swapLong: number;
  swapShort: number;
  /** perp funding per funding period (fraction, positive = longs pay) */
  fundingRate?: number;
  /**
   * How positions are financed. Set from live sources at runtime (see apps/server/src/financing.ts):
   * 'swap' = daily rollover at 17:00 NY using swapLong/swapShort and swapDays;
   * 'funding' = perp funding at nextFundingTime every fundingIntervalSec using fundingRate;
   * 'margin' = stock margin interest / borrow fee; 'none' = no real rate available, nothing charged.
   */
  financing?: 'swap' | 'funding' | 'margin' | 'none';
  /** industry / sector (PSX names carry the PSX sector) */
  sector?: string;
  /** a perpetual swap: pays/receives funding even at 1× (spot crypto at 1× does not) */
  perp?: boolean;
  /** days charged per rollover, indexed by New York weekday (0 = Sun … 6 = Sat), e.g. Wed = 3 */
  swapDays?: number[];
  fundingIntervalSec?: number;
  nextFundingTime?: number;
  /** where the financing numbers came from and when, for display */
  financingSource?: string;
  financingAsOf?: number;
  session: SessionKind;
  sources: InstrumentSources;
}

export interface OrderRequest {
  symbol: string;
  side: Side;
  type: OrderType;
  qty: number;
  price?: number; // limit price
  stopPrice?: number; // trigger price
  trailAmount?: number;
  trailPercent?: number;
  tif?: TimeInForce;
  reduceOnly?: boolean;
  leverage?: number;
  stopLoss?: number;
  takeProfit?: number;
  ocoGroup?: string;
  kind?: OrderKind;
  note?: string;
  /** child of an execution algo (TWAP/VWAP) */
  algoId?: string;
}

export type AlgoStyle = 'twap' | 'vwap';

export interface AlgoRequest {
  symbol: string;
  side: Side;
  qty: number;
  style: AlgoStyle;
  /** execution window in seconds from now (or from the next open if the market is closed) */
  durationSec: number;
  /** number of child orders (default: one per minute, 5..120) */
  slices?: number;
  /** never buy above / sell below this price; slices that would are skipped and caught up later */
  limitPrice?: number;
  leverage?: number;
  reduceOnly?: boolean;
}

export interface AlgoOrder extends AlgoRequest {
  id: string;
  accountId: string;
  status: 'active' | 'done' | 'cancelled';
  createdAt: number;
  start: number;
  end: number;
  slices: number;
  filledQty: number;
  /** cost of what has filled (price × qty, quote currency) */
  notional: number;
  childCount: number;
  skipped: number;
  /** mid price when the algo started (the benchmark for implementation shortfall) */
  arrivalPrice?: number;
  avgPrice?: number;
  /** (avg − arrival) / arrival, signed so that positive = cost; in basis points */
  shortfallBps?: number;
  /** interval VWAP of the market over the execution window, when known */
  marketVwap?: number;
  updatedAt: number;
  note?: string;
}

export interface Order extends OrderRequest {
  id: string;
  accountId: string;
  tif: TimeInForce;
  status: OrderStatus;
  kind: OrderKind;
  filledQty: number;
  avgFillPrice?: number;
  createdAt: number;
  updatedAt: number;
  triggered?: boolean;
  trailRef?: number;
  parentId?: string;
  rejectReason?: string;
  /** limit order was marketable on placement => taker */
  marketable?: boolean;
  /** mid quote when the order was placed: the arrival price for transaction-cost analysis */
  arrivalMid?: number;
  /** tick queue model: quantity estimated ahead of this order at its price, fixed when it starts resting */
  queueAhead?: number;
  /** tick queue model: opposite-side volume printed at this order's price since then */
  queueTraded?: number;
}

export interface Position {
  symbol: string;
  qty: number; // signed: + long, - short
  avgPrice: number;
  leverage: number;
  openedAt: number;
  tradeId: string;
  realizedPnl: number;
  fees: number;
  swap: number;
  /** cash dividends received (long) or paid (short), account currency */
  dividends?: number;
}

/** A cash dividend: `amount` per share in the instrument's quote currency, paid to holders before `exTime`. */
export interface Dividend {
  exTime: number;
  amount: number;
}

export interface Fill {
  id: string;
  accountId: string;
  orderId: string;
  symbol: string;
  side: Side;
  qty: number;
  price: number;
  fee: number;
  time: number;
  liquidity: 'maker' | 'taker';
  realizedPnl: number;
  kind: OrderKind;
  tradeId: string;
  /** mid quote at the moment of the fill (half-spread paid = |price - mid|) */
  mid?: number;
  /** quoted ask - bid at the fill */
  spread?: number;
  /** mid quote when the parent order was placed (implementation shortfall reference) */
  arrivalMid?: number;
  /** order type that produced the fill */
  orderType?: OrderType;
}

export type TradeFlag =
  | 'no_stop'
  | 'stop_added_late'
  | 'stop_moved_away'
  | 'risk_over_2pct'
  | 'revenge_size'
  | 'liquidated'
  | 'high_leverage'
  | 'averaged_down';

export interface Trade {
  id: string;
  accountId: string;
  symbol: string;
  market: Market;
  mode: AccountMode;
  side: 'long' | 'short';
  status: 'open' | 'closed';
  openedAt: number;
  closedAt?: number;
  entryPrice: number;
  exitPrice?: number;
  qty: number; // max abs size
  openQty: number;
  pnl: number; // realized, net of fees & swap
  grossPnl: number;
  fees: number;
  swap: number;
  leverage: number;
  initialStop?: number;
  currentStop?: number;
  takeProfit?: number;
  initialRisk?: number; // USD
  rMultiple?: number;
  equityAtOpen: number;
  /** Largest entry notional observed at an opening or sizing fill, in USD. */
  maxEntryNotionalUsd?: number;
  mae: number; // max adverse excursion (USD, <=0)
  mfe: number; // max favorable excursion (USD, >=0)
  flags: TradeFlag[];
  exitReason?: 'manual' | 'signal' | 'sl' | 'tp' | 'liquidation' | 'reversal' | 'order' | 'replay_end' | 'reset' | 'delisting';
}

/**
 * Self-imposed guardrails, enforced by the broker the way a prop firm enforces its rules.
 * Each limit is off at 0. They block new exposure only; they never close what you already hold.
 */
export interface TradingRules {
  enabled: boolean;
  /** every new position must carry a stop loss */
  requireStop: boolean;
  /** max loss at the stop, as a fraction of equity (0.01 = 1%) */
  maxRiskPct: number;
  /** stop opening trades for the rest of the (UTC) day once the day's drawdown reaches this fraction */
  maxDailyLossPct: number;
  maxTradesPerDay: number;
  /** after this many losing trades in a row, wait `cooldownMinutes` before the next entry */
  cooldownAfterLosses: number;
  cooldownMinutes: number;
}

export interface AccountSettings {
  slippage: SlippageMode;
  /**
   * How resting limit orders fill on simulated (bar-path) prices, i.e. in replay and backtests.
   * 'touch': filled as soon as the bar reaches the price. 'through': price must trade beyond it —
   * at exactly your price you would be in a queue behind earlier orders and often not filled.
   * Live quotes always use the real bid/ask, where a touch is a genuine cross.
   */
  limitFill?: 'touch' | 'through';
  /**
   * Square-root market impact for taker fills when no live order book is walked:
   * price moves against you by y × σ_daily × √(qty / ADV), from volume and volatility known before
   * the fill. Orders adding more than `maxParticipation` of ADV are refused (there is no liquidity
   * for them at any sane price). Stocks, PSX and crypto only — FX/CFD volume is not real volume.
   */
  impact?: { enabled: boolean; y: number; maxParticipation: number };
  /**
   * Queue model for resting limits on real trade prints (tick replay only). A limit at P fills at once when a
   * print trades through P; at exactly P it waits until opposite-side volume traded at P exceeds the queue
   * ahead of it (factor × the level depth estimated when the order was placed) plus its own size.
   */
  queue?: { factor: number };
  rules?: TradingRules;
  /**
   * Broker bridge. shadow: mirror every fill of this (live paper) account to the broker's paper account
   * (Alpaca for US stocks/crypto, OANDA for FX/metals) and log real vs simulated fill prices.
   */
  route?: { shadow: boolean };
  /**
   * Extra adverse slippage per market in basis points, fitted from real broker fills (`trader calibrate`).
   * Applied on top of the model whenever slippage is not 'off'.
   */
  calibration?: Partial<Record<Market, number>>;
  stopOutLevel: number; // margin level fraction, e.g. 0.5
  marginCallLevel: number; // e.g. 1.0
  defaultLeverage: Record<Market, number>;
  maxLeverage: Record<Market, number>;
  secFees: boolean;
  swaps: boolean;
  showPkr: boolean;
}

export interface Account {
  id: string;
  name: string;
  mode: AccountMode;
  startingBalance: number;
  balance: number;
  createdAt: number;
  settings: AccountSettings;
}

export interface AccountSummary {
  id: string;
  name: string;
  mode: AccountMode;
  balance: number;
  equity: number;
  unrealizedPnl: number;
  usedMargin: number;
  freeMargin: number;
  marginLevel: number | null;
  startingBalance: number;
}

export type BrokerEvent =
  | { type: 'order'; order: Order }
  | { type: 'fill'; fill: Fill }
  | { type: 'position'; position: Position | null; symbol: string }
  | { type: 'trade'; trade: Trade }
  | { type: 'trade_opened'; trade: Trade }
  | { type: 'trade_closed'; trade: Trade }
  | { type: 'balance'; balance: number; reason: string; amount: number; symbol?: string }
  | { type: 'margin_call'; marginLevel: number }
  | { type: 'liquidation'; symbol: string; marginLevel: number }
  | { type: 'notice'; level: 'info' | 'warn' | 'error'; message: string }
  | { type: 'algo'; algo: AlgoOrder };

export interface DrawingPoint {
  t: number; // unix seconds
  p: number; // price
}

export type DrawingType =
  | 'trend'
  | 'ray'
  | 'extended'
  | 'hline'
  | 'hray'
  | 'vline'
  | 'rect'
  | 'channel'
  | 'fib'
  | 'fibext'
  | 'long'
  | 'short'
  | 'text'
  | 'measure'
  | 'marker'
  | 'volumeProfile'
  | 'anchoredVwap';

export interface Drawing {
  id: string;
  symbol: string;
  type: DrawingType;
  points: DrawingPoint[];
  text?: string;
  color?: string;
  author?: 'user' | 'coach';
  createdAt: number;
  locked?: boolean;
  bands?: 0 | 1 | 2;
}

export type IndicatorType =
  | 'sma'
  | 'ema'
  | 'vwap'
  | 'bb'
  | 'rsi'
  | 'macd'
  | 'stoch'
  | 'atr'
  | 'volume';

export interface IndicatorConfig {
  id: string;
  type: IndicatorType;
  params: Record<string, number>;
  color?: string;
}

export type ChartType = 'candles' | 'heikin' | 'bars' | 'line' | 'area';
