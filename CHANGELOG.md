# Changelog

All notable changes. The project follows [semantic versioning](https://semver.org/); before 1.0, a minor version can
change behaviour.

## [0.1.0] - 2026-11-29

The first release: a professional trading desk in Claude Code, on a local paper-trading server with free market data.

### Claude Code desk
- Plugin with six desk skills (`/premarket`, `/risk-officer`, `/options-desk`, `/research-desk`, `/execution`,
  `/post-mortem`) and the trading coach, a session brief hook and an order guard
  ([#6](https://github.com/muneebhashone/the-trader/pull/6)).
- The `trader` MCP server: 56 strict, typed tools, each result with a provenance block (sources, as-of, sample,
  model, anything unavailable or synthetic).
- Two-step paper execution: a preview with a single-use token, then placement on human confirmation. Real-money
  routing blocked from Claude.

### Research
- Strategy Lab: backtest, optimise, walk-forward and CPCV through the paper broker, with the Deflated Sharpe against a
  cross-session trial ledger, alpha against buy-and-hold, and replayable runs
  ([#3](https://github.com/muneebhashone/the-trader/pull/3), [#4](https://github.com/muneebhashone/the-trader/pull/4)).
- Bar magnifier, Binance tick replay with a queue model, point-in-time S&P 500, total return and historical financing
  ([#5](https://github.com/muneebhashone/the-trader/pull/5)).
- Cost sensitivity that only worsens with cost, a coverage cap on the verdict, "no edge" for a losing configuration,
  and deeper free FX history from Dukascopy ([#7](https://github.com/muneebhashone/the-trader/pull/7)).

### Risk and options
- VaR and ES that backtest themselves and headline only a level that passes; full option revaluation; gap risk;
  seven crisis replays, held and rolled; factor scenarios with their fit
  ([#3](https://github.com/muneebhashone/the-trader/pull/3), [#7](https://github.com/muneebhashone/the-trader/pull/7)).
- Options chains, surfaces and curves (Deribit, US equities), paper options with margin and expiry settlement,
  package tickets, and `risk_hedge` fixes for a book that breaks its rules
  ([#5](https://github.com/muneebhashone/the-trader/pull/5), [#7](https://github.com/muneebhashone/the-trader/pull/7)).

### Execution
- Square-root market impact, TWAP and VWAP algos, TCA, and a broker bridge to Alpaca and OANDA paper accounts with
  pre-route limits, reconciliation, an audit log and a kill switch
  ([#4](https://github.com/muneebhashone/the-trader/pull/4), [#5](https://github.com/muneebhashone/the-trader/pull/5)).

### Markets and data
- Real-time free feeds: Binance, Bybit, OKX, TradingView, Yahoo, with optional OANDA and Alpaca keys
  ([#1](https://github.com/muneebhashone/the-trader/pull/1), [#2](https://github.com/muneebhashone/the-trader/pull/2)).
- The full KSE-100 on real PSX sessions, costs, price bands and capital-gains tax
  ([#3](https://github.com/muneebhashone/the-trader/pull/3), [#4](https://github.com/muneebhashone/the-trader/pull/4)).

### Web app
- A Desk home screen: the book with rule breaches and previewed fixes, validated VaR, gap risk, crisis replays,
  events, crypto derivatives, desk calls, research runs and execution
  ([#7](https://github.com/muneebhashone/the-trader/pull/7)).
- A Chart screen with TradingView-style charts, drawing tools, the order ticket, journal, stats and replay.

### Docs
- README and docs in getting-started, guides and reference, with a generated tool catalog checked in CI
  ([#8](https://github.com/muneebhashone/the-trader/pull/8)).

[0.1.0]: https://github.com/muneebhashone/the-trader/releases/tag/v0.1.0
