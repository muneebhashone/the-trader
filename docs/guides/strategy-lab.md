# Strategy Lab

Take an idea from hypothesis to verdict: ask `/research-desk`, use `research_run`, open **Lab** in the top bar, or
use the CLI. Every backtest fill goes through **the same broker as the paper account**, so a backtest pays the same
spread, fees, slippage, swaps and stop-outs.

## The headline test: CPCV and the Deflated Sharpe

`research_run` with mode `cpcv`, or `trader cpcv`:

- Every configuration runs once with costs. Over every choice of k of N purged, embargoed blocks, the configuration
  that was best in training is scored out of sample. That gives a **distribution** of out-of-sample Sharpes across the
  paths, not one number.
- The **Deflated Sharpe** asks whether the winner beats the best of N worthless tries, where N is every configuration
  ever tried on that data (the trial ledger), with an effective N for correlated trials. Run-only DSR is shown beside
  it.
- Also: PBO (how often the in-sample winner is below the median out of sample), MinBTL (is the sample long enough for
  this many tries?) and Hansen's SPA against cash **and against buy-and-hold**.
- One verdict: `likely-real`, `inconclusive`, `likely-overfit` or `no-edge`, with the reasons. Beating cash on a rising
  market can be beta, so `likely-real` also needs a stronger out-of-sample Sharpe than holding and statistically
  supported positive alpha.

## The trial ledger

Every optimise, walk-forward and CPCV is recorded per dataset (`trader trials`, `research_trials`). The next one on
overlapping data is deflated against **all** trials ever run there, across strategies and sessions.

- `research_trials` with `explain: true` lists what is counted.
- `preRegistered` declares the test, and the deflated Sharpe on your declared trial is shown beside the ledger
  headline. Declare before the first run: the server does not yet refuse a declaration timed after it.
- Rerunning an identical configuration, or changing only the cost multiplier, adds no trials.
- Multiple strategies and symbols are corrected with Holm.

## Honest headlines

- **Data coverage**: the headline shows the requested and the evaluated dates. Below 90% coverage, the verdict is
  capped at INCONCLUSIVE.
- **Costs only make things worse**: the cost multiplier reprices fees and adverse execution on the same fills and
  quantities, so Sharpe and return never improve as costs rise. Tests check this for crypto, FX and stocks.
  `research_costs` estimates costs from public order books.
- **In-sample is labelled**: a full-sample backtest is never marked out of sample.
- **Alpha against holding**: verdicts lean on alpha against buy-and-hold at the same exposure, not Sharpe against zero.
- Small samples: trade-resampling Monte Carlo percentiles are suppressed below 30 usable trades or three months.

## Backtest, optimise, walk-forward

- **No lookahead by construction.** A strategy sees bars up to the one that just closed, and its orders fill at the
  next bar's open. A stop the next bar gaps through fills at the gap.
- **Bar magnifier** (`--magnify 1h`): walk each bar with real lower-timeframe bars, so real data decides whether the
  stop or the target came first.
- **Tick replay** for crypto (`--ticks 14`): the last 14 days print by print from the free Binance trade archive,
  checksum-verified, with a queue model for resting limits.
- The report: return, CAGR, Sharpe, Sortino, Calmar, drawdown and its duration, exposure, the Probabilistic Sharpe
  Ratio, a bootstrap interval of expectancy, a block-bootstrap Monte Carlo of drawdown and ruin, a buy-and-hold
  benchmark, and plain-language warnings.
- **Optimiser**: grid search with the Deflated Sharpe and a plateau score (do neighbouring settings work too?).
- **Walk-forward**: tune on one window, trade the next unseen one, repeat, and stitch only the unseen results, with
  efficiency, parameter churn and a fold bootstrap.
- **Lookahead audit** (`--audit`): re-runs the strategy on truncated history and checks custom indicators for
  repainting.

## Realism

- **Total return**: stock and ETF backtests credit each cash dividend on its ex-date (and charge it to shorts).
- **Historical financing**: the swap, funding or margin interest that applied at the time. Perps (`--perp`) pay the
  real 8-hourly Bybit funding history; FX carry follows central-bank policy rates (FRED).
- **Point-in-time S&P 500** (`@sp500-pit:60`): only names that were in the index on each date, with coverage reported.
- **Deeper FX history** from Dukascopy's free archive, with missing months reported.

## Portfolios

`trader portfolio`, or Lab → *Portfolio*: one strategy across a universe on one shared account. Built-in universes are
`@crypto`, `@sectors`, `@assets`, `@allweather`, `@megacaps`, `@fx`, `@kse100` and `@kse_liquid`, or give your own
list. Built-in strategies: equal weight, cross-sectional momentum, risk parity, a trend portfolio and `pairs-spread`.
Optimise and walk-forward work on portfolios too, with the same deflation, and a survivorship warning.

## Your own strategies

- TypeScript in `strategies/*.ts`; `strategies/example-breakout.ts` documents the API.
- Python in `strategies/*.py`, with the standard-library helper in `strategies/python/trader_strategy.py`.
- Parameters can be numbers, enums or booleans. A strategy can read other symbols (`assets: ['SPY']`).
- Your own bars: `trader backtest sma-cross 1d --symbol AAPL --data path.csv` (`time,open,high,low,close,volume`).

## Reproducible runs

Every Lab run, from the app, the API or Claude, is recorded in `data/runs/` with a data snapshot, the code commit, a
hash of the engine, backtester and strategies, and hashes of the data and the result. `trader lab-replay <id>` (or
`research_replay`) re-runs it and reports MATCH, or which side changed.
