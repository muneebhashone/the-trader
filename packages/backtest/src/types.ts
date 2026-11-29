import type { BenchmarkStats } from '@trader/shared';
import type { Candle, Instrument, Trade, TickTape } from '@trader/shared';
import type { MonteCarloResult } from '@trader/shared';

export interface ParamSpec {
  default: number | string | boolean;
  type?: 'number' | 'enum' | 'bool';
  options?: (string | number)[];
  min?: number;
  max?: number;
  step?: number;
  /** what the parameter does, shown in `trader strategies` */
  label?: string;
}

export type Params = Record<string, number | string | boolean>;

/** A read-only series of closed bars for another symbol. */
export interface AssetView {
  readonly bars: number;
  open(back?: number): number;
  high(back?: number): number;
  low(back?: number): number;
  close(back?: number): number;
  volume(back?: number): number;
  candle(back?: number): Readonly<Candle>;
  highest(n: number, back?: number): number;
  lowest(n: number, back?: number): number;
  readonly ind: Indicators;
}

export interface EntryRequest {
  /** units to trade; if omitted, size comes from `risk` (needs `stop`) or from `notional` */
  qty?: number;
  /** fraction of equity to lose if the stop is hit, e.g. 0.01. Default: the run's `risk` setting */
  risk?: number;
  /** Entry notional as a fraction of current equity when there is no stop. Quantity is fixed thereafter; exposure can drift. */
  notional?: number;
  /** 'market' fills at the next bar's open. 'limit' / 'stop' rest at `price` until filled or cancelled */
  type?: 'market' | 'limit' | 'stop';
  price?: number;
  stop?: number;
  target?: number;
  /** cancel a resting entry after this many bars (default: never) */
  expireBars?: number;
  tag?: string;
}

export interface PositionView {
  side: 'long' | 'short';
  qty: number;
  entry: number;
  /** bars since the position opened (0 on the bar it opened) */
  bars: number;
  unrealized: number;
  stop?: number;
  target?: number;
}

/** Everything a strategy can see on a bar. Prices are only ever up to the current (closed) bar. */
export interface BarContext<P extends Params = Params> {
  readonly i: number;
  readonly time: number;
  readonly params: P;
  readonly inst: Instrument;
  /** price of bar `i - back` (back = 0 is the bar that just closed) */
  open(back?: number): number;
  high(back?: number): number;
  low(back?: number): number;
  close(back?: number): number;
  volume(back?: number): number;
  candle(back?: number): Candle;
  /** highest high / lowest low of the last `n` bars ending `back` bars ago */
  highest(n: number, back?: number): number;
  lowest(n: number, back?: number): number;
  /** causal indicator values at bar `i - back` (null during warm-up) */
  ind: Indicators;
  asset(symbol: string): AssetView;
  readonly position: PositionView | null;
  readonly equity: number;
  readonly balance: number;
  /** number of resting (unfilled) entry orders */
  readonly pendingEntries: number;
  buy(req?: EntryRequest): void;
  sell(req?: EntryRequest): void;
  /** close the open position at the next bar's open */
  exit(reason?: string): void;
  /** move / set / remove (null) the stop and target of the open position */
  setStops(s: { stop?: number | null; target?: number | null }): void;
  /** cancel resting entry orders */
  cancelEntries(): void;
  /** free-form state that persists across bars of one run */
  state: Record<string, unknown>;
  /** record a value for this bar (plotted / exported with the result) */
  plot(name: string, value: number | null): void;
}

export interface Indicators {
  sma(period: number, back?: number): number | null;
  ema(period: number, back?: number): number | null;
  rsi(period?: number, back?: number): number | null;
  atr(period?: number, back?: number): number | null;
  stdev(period: number, back?: number): number | null;
  bb(period?: number, mult?: number, back?: number): { upper: number; middle: number; lower: number } | null;
  macd(fast?: number, slow?: number, signal?: number, back?: number): { macd: number; signal: number; hist: number } | null;
  stoch(k?: number, smooth?: number, d?: number, back?: number): { k: number; d: number } | null;
  /** donchian channel of the `n` bars *before* bar i - back (so a breakout of it is visible on bar i) */
  donchian(n: number, back?: number): { upper: number; lower: number } | null;
  /**
   * Your own indicator: `compute` gets the full candle array once and returns one value per bar
   * (memoised by `name`). It must be causal — value[i] may only use candles[0..i]. Pivots, zigzags and
   * centred averages usually are not; the lookahead audit (`trader backtest --audit`) catches them.
   */
  custom(name: string, compute: (candles: readonly Candle[]) => (number | null)[], back?: number): number | null;
  /** session VWAP (resets at UTC midnight) */
  vwap(back?: number): number | null;
}

export interface Strategy<P extends Params = Params> {
  name: string;
  description: string;
  source?: string;
  params: { [K in keyof P]: ParamSpec };
  /** Additional symbols to load at the same timeframe. */
  assets?: string[];
  /** bars needed before the first signal (default: the largest period-like parameter + 1) */
  warmup?: (p: P) => number;
  onBar: (ctx: BarContext<P>) => void;
}

export type ExposureRebalance = 'none' | 'daily' | 'weekly';

export interface BacktestConfig {
  /** Perpetuals only: reset to entry exposure at the first observed open of each UTC day or ISO week. */
  rebalance?: ExposureRebalance;
  balance?: number;
  /** default risk per trade (fraction of equity) when a stop is given and no qty: 0.01 */
  risk?: number;
  leverage?: number;
  /** absolute spread override; default the instrument's typical spread */
  spread?: number;
  slippage?: 'off' | 'realistic' | 'harsh';
  /** Frozen per-symbol public depth curves supplied by the research service. */
  publicBooks?: Record<string, import('@trader/shared').BookCostCurve>;
  /** Reprice non-negative fees and adverse execution on the default fill path; does not resize or refill orders. */
  costMultiplier?: number;
  /** resting limits (entries and targets): 'through' (default) needs price to trade beyond them; 'touch' fills at a touch */
  limitFill?: 'touch' | 'through';
  /** 'next_open' (default, no lookahead) or 'close' (fill on the signal bar's close; optimistic) */
  fill?: 'next_open' | 'close';
  /** charge overnight financing using the instrument's catalog rates (default true) */
  financing?: boolean;
  /**
   * lower-timeframe bars used to walk each bar intrabar (the "bar magnifier"). Without it, every bar is
   * walked open → nearer extreme → farther extreme → close, which decides which of stop or target hit first.
   */
  magnifier?: Candle[];
  /**
   * Real trade prints (e.g. the Binance archive). Each bar they cover is walked print by print instead of a
   * synthetic or lower-timeframe path, so the order of stop and target hits is the order trades happened.
   * Takes precedence over `magnifier` for the bars it covers.
   */
  ticks?: TickTape;
  /**
   * Queue model for resting limits in tick mode: queue ahead = factor × the level depth inferred from the
   * previous bar's prints (default 1). 0 = no one ahead (fills once your own size trades at your price).
   * false = off (limits use the bar-mode trade-through rule on prints).
   */
  queueFactor?: number | false;
  /** first bar index allowed to open trades (walk-forward uses this to keep warm-up out of the test) */
  tradeFrom?: number;
  /** credit / charge cash dividends on the ex-date (default true when dividends are supplied) */
  dividends?: boolean;
  /** extra adverse slippage per market, bp, fitted from real broker fills (see `trader calibrate`) */
  calibration?: Partial<Record<import('@trader/shared').Market, number>>;
  calibrationEvidence?: Partial<Record<import('@trader/shared').Market, { env: 'paper' | 'practice' | 'live'; evidence: 'consistency-check' | 'validated: live-execution' }>>;
  /** close any open position at the last bar (default true) */
  closeAtEnd?: boolean;
  /** skip the per-trade Monte Carlo and bootstrap (faster, used inside the optimiser) */
  fast?: boolean;
  /** square-root market impact on taker fills for stocks/crypto, from causal 20-day ADV and volatility (default true) */
  impact?: boolean;
}

export interface EquityPoint {
  time: number;
  equity: number;
  /** Equity on the frozen default execution path, present for cost-only sensitivities. */
  referenceEquity?: number;
  /** buy-and-hold equity on the same capital */
  hold: number;
  exposure: number; // signed position notional / equity
}

export type PositionSizing =
  | {
      method: 'entry-orders';
      defaultStopRiskFraction: number;
      filledEntries: { stopRisk: number; notional: number; explicitQty: number };
      stopRiskFractionRange: [number, number] | null;
      notionalFractionRange: [number, number] | null;
      peakNotionalToEquity: number;
      note: string;
    }
  | { method: 'portfolio-weights'; peakNotionalToEquity: number; note: string };

export interface BacktestMetrics {
  bars: number;
  years: number;
  barsPerYear: number;
  startEquity: number;
  endEquity: number;
  totalReturn: number;
  cagr: number;
  annVol: number;
  sharpe: number; // annualised
  sortino: number; // annualised
  calmar: number | null;
  maxDrawdown: number; // fraction (mark-to-market, per bar)
  maxDrawdownBars: number;
  ulcer: number;
  exposure: number; // fraction of bars in the market
  /** Peak absolute position notional / equity at bar closes; not an intrabar maximum. */
  maxExposure: number;
  positionSizing?: PositionSizing;
  executionSensitivity?: { reference: Pick<BacktestMetrics, 'sharpe' | 'sortino' | 'totalReturn' | 'calmar' | 'expectancyR' | 'expectancyUsd' | 'profitFactor' | 'maxDrawdown'>; conventionalSharpe: number; label: string };
  perpExposure?: {
    rebalance: ExposureRebalance;
    maxExposureToTarget: number | null;
    rebalanceOrders: number;
    missedRebalances: number;
    fundingNetUsd: number;
    peakAbsoluteCumulativeFundingUsd: number;
  };
  trades: number;
  winRate: number;
  profitFactor: number | null;
  expectancyUsd: number;
  expectancyR: number | null;
  avgWinR: number | null;
  avgLossR: number | null;
  avgHoldBars: number;
  fees: number;
  financing: number;
  longestLossStreak: number;
  /** P(true Sharpe > 0), given sample size, skew and tails */
  psr: number | null;
  holdReturn: number;
  holdMaxDrawdown: number;
  holdSharpe: number;
  /** 95% bootstrap interval of expectancy in R */
  expectancyRCI: { lo: number; hi: number } | null;
  monteCarlo: MonteCarloResult | null;
  rejectedOrders: number;
  /** benchmark-relative stats vs the buy-and-hold column (null in fast mode or with < 20 days) */
  vsHold?: BenchmarkStats | null;
}

export interface BacktestTrade extends Trade {
  tag?: string;
  entryBar: number;
  exitBar?: number;
  /** pnl as a fraction of equity at entry */
  ret: number;
}

export interface BacktestResult {
  strategy: string;
  params: Params;
  symbol: string;
  tf: string;
  from: number;
  to: number;
  config: Required<Omit<BacktestConfig, 'magnifier' | 'spread' | 'ticks' | 'queueFactor' | 'publicBooks' | 'calibration' | 'calibrationEvidence'>> & { spread: number; magnifier: boolean; financingSource?: string; calibration?: BacktestConfig['calibration']; calibrationEvidence?: BacktestConfig['calibrationEvidence']; ticks?: { bars: number; prints: number; source: string; queueFactor: number | false } };
  metrics: BacktestMetrics;
  trades: BacktestTrade[];
  equity: EquityPoint[];
  plots: Record<string, (number | null)[]>;
  /** every buy/sell/exit call, by the bar that made it (used by the lookahead audit) */
  signals: { bar: number; action: string }[];
  warnings: string[];
  /** state at the last bar before any end-of-run close: open position, resting orders, equity */
  final?: {
    position: { qty: number; avgPrice: number; openedAt?: number; sl?: number; tp?: number } | null;
    orders: { side: 'buy' | 'sell'; type: string; qty: number; price?: number; stopPrice?: number; kind?: string; reduceOnly?: boolean; stopLoss?: number; takeProfit?: number }[];
    equity: number;
  };
}
