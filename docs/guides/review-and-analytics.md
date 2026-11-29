# Review and analytics

Ask `/post-mortem`, use the `journal_*` tools, open Journal and Stats under the chart, or use the CLI.

## Journal

- Every trade gets entry and exit chart snapshots, the R-multiple, MAE and MFE, and mistake flags.
- Your notes: setup, reason, lesson.
- Option packages are journaled as packages: 1R is the structure's max loss at entry plus fees. A later ticket that
  adjusts the structure is booked against it, with 1R restated on what it can still lose.

## Stats

Win rate, expectancy, profit factor, drawdown and the equity curve, broken down by symbol, setup, weekday, hour and
side.

## Readiness

`trader readiness`, or the top of Stats: nine checks on whether your record supports real money.

- 100 or more trades
- an edge whose 95% bootstrap interval clears zero
- expectancy of at least 0.1R
- drawdown of 20% or less
- a stop on every trade
- consistent sizing
- no tilt flags
- no stop-outs
- consistency across the record

It ends with the next thing to fix.

## Post-mortem

`/post-mortem` splits P&L into **setup** (what the idea earned), **cost** (spread, fees, impact, financing),
**factor** (what the market, size, value and momentum exposure explain) and **luck**, scores the desk's calls that
resolved, and names the one change to make next.

## Pro analytics

- **Transaction-cost analysis** (`trader tca`, `journal_tca`): implementation shortfall by component, symbol, size,
  order type, maker or taker and hour, plus algo shortfalls and the shadow gap against real broker fills.
- **Versus the market** (`trader benchmark`, `journal_benchmark`): alpha with its t-stat, beta, tracking error,
  information ratio and up/down capture against SPY, BTC or any symbol.
- **Factor attribution** (`trader attribution`, `journal_attribution`): a Fama–French five-factor plus momentum
  regression on Ken French's free daily data, with Newey–West t-stats.
- **Tax lots** (`trader tax`, `journal_tax`): FIFO, LIFO or HIFO matching, short- and long-term gains, and US wash
  sales with the disallowed loss carried into the replacement shares. PSX capital-gains tax with
  `--jurisdiction psx`.

## The desk's calls

The trading coach keeps market views and makes probabilistic calls: a claim, a probability, a target, an
invalidation and a deadline. Every call is scored automatically against real candles, misses included, on the venue
locked when it was first scored. The track record reports hits against the hits the stated odds expected, and a Brier
score (0.25 is a coin flip; lower is better). `trader calls`, `desk_snapshot`, or the Desk screen.

The desk's memory (views, calls, lessons, reports) belongs to the desk folder, not to an account: every account on one
install shares it.
