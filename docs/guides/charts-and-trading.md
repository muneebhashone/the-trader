# The Chart screen

The trading screen: charts, the order ticket, the watchlist, and the journal, stats and risk panels under the chart.
Open it with **Chart** in the top bar.

![The Chart screen](../assets/chart.png)

## Charts

- Candles, Heikin Ashi, bars, line and area.
- Any timeframe, including custom ones such as `2h` or `3d`.
- Layouts of 1, 2 or 4 charts.
- Indicators: SMA, EMA, VWAP, Bollinger, Volume, RSI, MACD, Stochastic, ATR, volume profile and anchored VWAP.
  Any TradingView indicator through the CLI (`trader tv-indicator`).
- Forex session bands, and the market-hours strip at the bottom with when each market opens.
- Price alerts from the chart (`+ Alert`).

## Drawing tools

- Trend line, ray, horizontal line, horizontal ray, vertical line.
- Rectangle, channel, fib retracement and extension.
- Long/short planner (with "Use in ticket"), text and measure.
- Magnet snapping and undo.

## The order ticket

- Market, limit, stop, stop-limit, trailing and OCO orders.
- Stop and target by price, ATR multiple or R multiple, draggable on the chart.
- Size by risk (the stop loses that share of equity) or by quantity, with the risk and reward in dollars.
- **Execution**: TWAP and VWAP algos for large orders. See [orders and execution](orders-and-execution.md).

## The panels under the chart

| Tab | What it shows |
|---|---|
| Positions / Orders | Linear positions and working orders. Options are on the Desk screen and in the Options panel. |
| History | Closed trades and fills. |
| Journal | Every trade with entry and exit snapshots, R-multiple, MAE and MFE, mistake flags and your notes. Option packages are journaled as packages. |
| Stats | Win rate, expectancy, profit factor, drawdown, the equity curve, breakdowns by symbol, setup, weekday, hour and side, and the readiness checks. |
| Risk | Book VaR and ES, correlations, each position's share of the tail, the worst days, crisis stress, and a what-if box. |
| Runs | Forward tests: a Lab strategy running unchanged on live data, and its drift from the backtest. |
| Account | Balance, resets, trading rules, leverage, and the broker bridge settings. |

## Bar Replay

Pick a date, hide the future, and trade candle by candle on a separate Replay account. Forex, commodity and stock
intraday history reaches about two years back on 1h and 4h; daily goes back decades; crypto works on any timeframe
since 2018.

## Top bar tools

- **Edge**: the [edge library](edge-library.md).
- **Lab**: the [Strategy Lab](strategy-lab.md).
- **Options**: chains, smiles, surfaces, futures curves, the payoff builder and paper options. See
  [options and futures](options-and-futures.md).
- `Ctrl K`: the command palette.

## Hotkeys

| Key | Action |
|---|---|
| start typing | symbol search |
| `Ctrl K` | command palette |
| `Alt` + `T` / `H` / `J` / `V` / `R` / `C` / `F` | trend, horizontal line, horizontal ray, vertical line, rectangle, channel, fib |
| `Alt` + `L` / `S` | long / short planner |
| `Alt` + `X` / `M` | text / measure |
| `Esc` | cursor; `Delete` removes the selected drawing; `Ctrl Z` undoes |
| `Shift F` | focus mode (chart only) |
| `→` / `Shift →` / `Space` | replay: next bar / +10 bars / play-pause |

## Accounts

- New accounts start at $10,000 with safe defaults: a stop on every trade, 1% max risk, a 3% daily loss limit, a
  cool-off after three losses, and ESMA retail leverage caps (30:1 major FX, 10:1 commodities, 5:1 stocks, 2:1
  crypto). Raise them under Account → Settings.
- Resets are logged, so a blown account stays visible in the record.
- Trading rules are enforced by the broker the way a prop firm enforces them. They block new risk only; a position
  held before a rule applied is shown as a breach, not closed.
