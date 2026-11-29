# Orders and execution

Every order is a **paper order**: it fills in the local broker simulator against live market prices. The same
simulator fills backtests and forward tests, so there is no second, friendlier cost model.

## Orders and costs

- Market, limit, stop, stop-limit, trailing and OCO, with stop-loss and take-profit brackets.
- Realistic costs: the real spread where the feed has a bid/ask, slippage, fees, swap or funding, margin calls and
  liquidation.
- **Market impact grows with size**, using the square-root law: impact = σ_daily × √(order ÷ average daily volume). An
  order above 10% of a day's volume is refused, because no real venue would fill it at one price.
- A market order on a closed market is refused with "market closed". A resting limit does not fill on a stale quote.
- FX carry uses the broker's financing rate, or the central-bank policy-rate differential from FRED when the broker
  has none.

## Through Claude: preview, then place

1. `exec_preview` runs the broker's own checks: size, margin, brackets, trading rules, PSX rules and the volume cap.
   It re-risks the book with the trade added and returns a single-use token valid for 120 seconds.
2. `exec_place` takes only that token. The guard hook asks you first, showing the exact order the preview checked.

Option packages work the same way with `exec_combo_preview`: the rules are judged on the structure after the package,
so a fix that brings a book inside its limit is allowed even when one leg alone would not be.

Sizing errors say what is wrong: the market is closed, there is no quote, or the stop is at the entry. `riskPct` is a
fraction: `0.005` is 0.5% of equity.

## TWAP and VWAP

Work a big order over minutes or hours in slices (Order panel → *Execution*, `trader algo`, or `/execution`). VWAP
follows the intraday volume curve. A limit price skips slices that would pay more. Each algo reports its average price
against the arrival price: the implementation shortfall in basis points.

## Transaction-cost analysis

`trader tca`, `journal_tca`, or `/execution` after a fill: every fill's implementation shortfall against the arrival
price, split into delay, half-spread, impact and fees, by symbol, size against daily volume, order type, maker or
taker and hour. Option fills report fees, and the spread paid against the stored mid.

## Broker bridge (paper accounts)

Account → Settings, or `trader route`.

- Connects to **Alpaca** (US stocks and crypto) and **OANDA** (FX and spot metals) **paper** accounts.
- **Shadow mode** mirrors every paper fill to the broker's paper account and logs both prices, which audits how
  realistic the simulator is. The gap is measured against each venue's own mid, so a price difference between venues
  is not counted as execution cost.
- **Pre-route limits**: symbol allow-list, max order, position and daily notional in USD, a price collar around the
  last quote, and a maximum quote age. A refused order says which limit it hit.
- **Kill switch**: `route kill` cancels every open order at every broker and blocks new ones until `route rearm`. The
  state survives a restart.
- **Streamed order state** from Alpaca `trade_updates` and the OANDA transaction stream, reconnecting by themselves.
- **Reconciliation** every 15 minutes against the baseline plus our own streamed fills. Breaks raise an alert, and
  broker orders we did not send are flagged.
- **Idempotent submission**: every order carries a client id, so a timed-out request is looked up, not sent twice.
- **Append-only audit log** of every request and response (`route audit`); SQLite triggers refuse edits and deletes.
- **Alerts** to free channels: a webhook, ntfy or Telegram.

Real-money endpoints need `TRADER_ROUTE_LIVE=1`, and shadow mode never uses them. See [safety](../reference/safety.md).

## Cost calibration

`trader calibrate` fits each market's extra slippage from the shadow log, with a bootstrap 95% interval. A value is
recommended only with at least 20 samples and an interval that excludes zero. `--apply` makes the paper broker use
it, and `backtest --calibrated` makes a backtest use it.

## Forward tests

`trader run start donchian-breakout BTCUSDT 1h` (or the *Runs* tab) runs a Lab strategy **unchanged** on live data. On
every closed bar the ordinary backtest re-runs and a paper account is moved to the position the backtest holds.
`trader run drift <id>` compares the live result with the backtest of the same bars: return gap, tracking error,
trades matched and entry slippage.
