# The Trader

A local trading simulator with real market data and fake money. It works like TradingView, with a built-in course and Claude as your coach.

## Run it

```
npm install          # once
npm run dev          # starts the server (4317) + app (5173)
```

Open **http://localhost:5173**. Stop with `Ctrl+C`.

To run without the dev tooling, use `npm start`, which builds the app and serves everything on http://localhost:4317.

Requires Node 24+ (it uses the built-in `node:sqlite`).

## What's inside

**Markets**
- Crypto: live Binance prices and order book, with Bybit/OKX as fallbacks.
- Forex, metals and US stocks/ETFs stream in real time from TradingView with a real bid/ask, with no keys needed. Yahoo is the fallback.
- Commodities stream in real time from TradingView spot CFDs: gold, silver, platinum, palladium, WTI and Brent oil, natural gas, copper, corn, wheat, soybeans, coffee, sugar and cocoa. They trade in lots of one exchange contract, with real exchange hours. OKX perps and Yahoo futures are the fallbacks.
- PSX (Pakistan Stock Exchange): the **full KSE-100** (as of 2026-11-27, with sectors) quotes in PKR through the same feeds, on the real PSX session: Mon–Thu 09:32–15:30, and Friday 09:17–12:00 and 14:32–16:30 PKT. **Ramadan hours** switch in by themselves (Mon–Thu 09:17–13:30, Fri 09:17–12:30). The holiday calendar covers 2026 and 2027 (2027's Islamic dates are moon-sighting estimates and are marked as such). Sizing is cash-only (no leverage, whole shares) because PSX retail is a cash market. Real per-side costs are charged: brokerage of 0.15% or Rs 0.03/share, whichever is higher, plus PSX laga, the SECP levy, NCCPL and CDC charges, and 15% sales tax on all of them. The ±10% daily price band is enforced, and blank short selling is refused, as the PSX rulebook requires. **Stats → After-tax (PSX)** applies capital-gains tax by July–June tax year: 15% for filers and 30% for non-filers, with losses carried forward three years (`trader stats --non-filer`). Any other PSX name can be opened by typing its Yahoo form, e.g. `FFC.KA`. PKR is converted to the USD account through the live USDPKR rate.
- Optional free OANDA / Alpaca keys in `.env` (see `.env.example`) take priority over TradingView when set. Optional TradingView account cookies unlock what your plan allows (Pine indicators, longer intraday history).
- The feed reconnects by itself. When TradingView can't serve a request (older intraday history, an outage), the next feed does, so charts never go blank.

**Charts**
- Candles, Heikin Ashi, bars, line and area.
- Any timeframe, including custom ones like `2h` or `3d`.
- Layouts of 1, 2 or 4 charts.
- Indicators: SMA, EMA, VWAP, Bollinger, Volume, RSI, MACD, Stochastic, ATR.
- Forex session bands.

**Drawing tools**
- Trend line, ray, horizontal line, horizontal ray, vertical line.
- Rectangle, channel, fib retracement and extension.
- Long/short planner, text, and measure.
- Magnet snapping and undo.

**Orders**
- Market, limit, stop, stop-limit, trailing and OCO.
- SL/TP brackets you can drag on the chart.
- Size by risk %, with leverage and margin.
- Realistic costs: spread, slippage, fees, swap/funding, margin call and liquidation.
- **Market impact grows with size**, using the square-root law: impact = σ_daily × √(order ÷ average daily volume). An order above 10% of a day's volume is refused, because no real venue would fill it at one price.
- **TWAP / VWAP execution algos** (Order panel → *Execution*, or `trader algo`): work a big order over minutes or hours in slices. VWAP follows the intraday volume curve. A limit price skips slices that would pay more. Each algo reports its average price against the arrival price, which is the implementation shortfall in basis points.
- **Broker bridge** (Account → Settings, `trader route`): connects to Alpaca for US stocks and crypto, and to OANDA for FX and spot metals. **Shadow mode** mirrors every paper fill to the broker's *paper* account and logs both prices, which audits how realistic the simulator is. Real-money endpoints need `TRADER_ROUTE_LIVE=1` and are never used by shadow mode. The gap is measured against **each venue's own mid**, so a price difference between venues (Binance BTC/USDT vs Alpaca BTC/USD) is not counted as execution cost.
- **Order management for routed orders** (the same panel, `trader route …`):
  - **Pre-route limits:** symbol allow-list, max order / position / daily notional in USD, a price collar around the last quote, and a maximum quote age. A refused order says which limit it hit (`route limits --max-order-usd 2000`).
  - **Kill switch:** `route kill` cancels every open order at every broker and blocks new ones until `route rearm`. The state survives a restart.
  - **Streamed order state:** Alpaca `trade_updates` and the OANDA transaction stream, reconnecting by themselves.
  - **Reconciliation** every 15 minutes: broker positions against the baseline plus our own streamed fills. Breaks raise an alert, the coin Alpaca keeps as its crypto fee is shown separately as dust, and broker orders we did not send are flagged (`route reconcile`, `--adopt` to take the broker's book as the new baseline).
  - **Idempotent submission:** every order carries a client id. If a request times out, the order is looked up by that id at the broker instead of being sent twice.
  - **Append-only audit log** of every request and response (`route audit`); SQLite triggers refuse edits and deletes.
  - **Alerts** to free channels: a webhook, ntfy or Telegram (`TRADER_ALERT_WEBHOOK`, `TRADER_NTFY_TOPIC`, `TRADER_TELEGRAM_TOKEN` + `TRADER_TELEGRAM_CHAT`; `trader alerts test`).
- **Cost calibration** (`trader calibrate`): fits each market's extra slippage from the shadow log, with a bootstrap 95% CI. A value is recommended only with at least 20 samples and a CI that excludes zero; `--apply` makes the paper broker use it, and `backtest --calibrated` makes a backtest use it.
- **Forward test** (bottom panel → *Runs*, `trader run start donchian-breakout BTCUSDT 1h`): a Lab strategy runs **unchanged** on live data. On every closed bar the ordinary backtest re-runs and a paper account is moved to the position the backtest holds. `trader run drift <id>` compares the live result with the backtest of the same bars: return gap, tracking error, trades matched and entry slippage. Add `--shadow` to mirror its fills to the broker's paper account too.

**Strategy Lab: backtest, optimise, walk-forward** (top bar → *Lab*, or the CLI)
- Every backtest fill goes through **the same broker as the paper account**, so a backtest pays the same spread, fees, slippage, swaps and stop-outs. There is no second, friendlier cost model.
- No lookahead by construction. A strategy sees bars up to the one that just closed, and its orders fill at the **next bar's open**. A stop the next bar gaps through fills at the gap.
- **Bar magnifier:** walk each bar with real lower-timeframe bars, so when a bar touches both your stop and your target, real data decides which came first. Without it, the backtest counts those bars and warns you.
- **Tick replay (crypto):** `--ticks 14` walks the last 14 days of bars print by print from the free Binance trade archive (checksum-verified, cached in `data/ticks`). Stop-vs-target order is data, not an assumption; bars rebuilt from the prints match the exchange's bars exactly (`trader ticks BTCUSDT`). Resting limits then use a **queue model**: the order fills only after the volume traded at its price exceeds the size queued ahead of it (`--queue F`: F × the level depth inferred from the previous bar's prints) plus its own size; a print through the price fills it at once.
- **Point-in-time S&P 500:** `portfolio equal-weight @sp500-pit:60 1d --from 2008-01-01` trades only names that were in the index on each date (membership history from fja05680/sp500, MIT) and sells a holding the day it leaves. Members with no free price history (delisted or renamed) are listed, and the report shows what fraction of member-days had data.
- **Multiple-testing ledger:** every optimise and walk-forward is recorded per dataset. The next optimisation on overlapping data deflates its winner against **all** trials ever run there, across strategies (`trader trials`).
- **Trade-through limit fills** by default: a resting limit needs price to trade beyond it, because at exactly your price you would be queued and often missed.
- The report covers return, CAGR, Sharpe, Sortino, Calmar, drawdown and its duration, and exposure. Alongside them:
  - the **Probabilistic Sharpe Ratio**: the chance the true Sharpe is above 0 for this one configuration, allowing for skew and fat tails (it does not account for having searched: that is what the Deflated Sharpe below is for)
  - a bootstrap CI of expectancy
  - a trade-order Monte Carlo of drawdown and ruin
  - a buy-and-hold benchmark
  - plain-language warnings
- **Optimiser:** grid search with the **Deflated Sharpe Ratio**, which asks whether the winner beats the best of N worthless tries. It also gives a **plateau score**: do neighbouring settings work too, or is the winner a lone spike? A score heatmap shows which.
- **CPCV, the headline edge test** (`trader cpcv`, Lab/MCP mode `cpcv`): every config runs once with costs. Over every choice of k of N purged, embargoed blocks, the train-best config is scored out of sample, which gives a *distribution* of OOS Sharpes across k/N·C(N,k) paths. It adds PBO (how often the in-sample winner is below median out of sample), the Deflated Sharpe against the ledger, MinBTL (is the sample long enough for this many tries?) and Hansen's SPA against cash **and against buy-and-hold**. The result is one verdict: `likely-real`, `inconclusive`, `likely-overfit` or `no-edge` for a single configuration, with reasons. Beating cash on a rising market can be beta, so `likely-real` also requires beating holding.
- **Walk-forward:** tune on one window, trade the next unseen one, repeat, and stitch only the unseen results. It reports efficiency and parameter churn. This is where most strategies die, and the Lab says so.
- **Reproducible runs:** every Lab run from the app, the API or Claude is recorded in `data/runs/` with a data snapshot, the code commit plus a hash of the engine, backtester and strategies, and hashes of the data and the result. `trader lab-replay <id>` (MCP `research_replay`) re-runs it and reports MATCH, or which side changed: the code or determinism.
- **Lookahead audit:** re-runs the strategy on truncated history and checks custom indicators for repainting.
- **Total return:** stock and ETF backtests credit each cash dividend on its ex-date (and charge it to shorts), and the buy-and-hold benchmark reinvests it. Dividends come from Yahoo, which is free and goes back decades; `--no-dividends` gives the price-only result.
- **Historical financing:** a backtest pays the swap, funding or margin interest that applied *at that time*, not today's. Perps (`--perp`) pay the real 8-hourly funding history from Bybit. FX carry comes from the central-bank policy rates of 13 currencies (FRED). Stock margin interest follows the Fed funds rate.
- **Portfolio backtests** (Lab → *Portfolio*, `trader portfolio`): run one strategy across a whole universe on **one shared account**, with the same broker, margin and costs. Built-in universes are `@crypto`, `@sectors`, `@assets`, `@allweather`, `@megacaps`, `@fx`, `@kse100` and `@kse_liquid`, or give your own list. The built-in strategies are equal weight, cross-sectional momentum, risk parity and a trend portfolio. The result shows equity against an equal-weight hold of the same universe, each symbol's contribution, and the latest weights. Optimise and walk-forward work on portfolios too, with the same luck deflation. A survivorship warning reminds you that a list chosen today hides the losers that were delisted.
- Built-in examples include seven published systems and `pairs-zscore`, which reads SPY and trades the main symbol using a rolling log-price regression. Its `hedge=none` is a placeholder; it does not place a hedge leg. Declare `assets: ['SPY']` and use `ctx.asset('SPY')` for a read-only view of bars closed by the current bar's close. Views use the same timeframe; check `.bars` before reading.
- `pairs-spread` is a two-leg portfolio strategy for exactly two aligned symbols, for example `ETHUSDT,BTCUSDT`. It refits a log-price OLS hedge ratio every 20 bars on a formation window ending 5 bars before the signal (both configurable; formation defaults to lookback), trades opposing legs at the entry z-score and exits at the exit threshold or maximum holding period. The optional gate uses a one-lag residual ADF test and the approximate two-variable 5% Engle–Granger critical value (-3.34); `gateOpenShare` plots the cumulative fraction of eligible observations passing the test. This approximation is sensitive to window size and residual autocorrelation. Portfolio backtest, optimisation, walk-forward and lookahead audit support it.
- Write strategies in `strategies/*.ts` or `strategies/*.py`. Parameters can be numbers, enums, or booleans; optimisation searches enum options and both boolean values. `strategies/example-breakout.ts` documents the TypeScript API.
- Python uses the standard-library helper in `strategies/python/trader_strategy.py`; `strategies/sma_cross.py` is an example. The bridge discovers `python3`, `python`, or `py -3`, sends an init message followed by JSON-lines closed bars, and applies returned actions through the same broker. Responses have a five-second per-bar timeout; `--audit` also checks Python decisions on truncated histories. Metadata is returned by running the file with `--describe` (the helper handles this).
- Supply your own bars with `trader backtest sma-cross 1d --symbol AAPL --data path.csv`, or `data: { "path": "path.csv" }` in a server backtest request. The CSV needs `time,open,high,low,close,volume`, with time in Unix seconds or ISO format. The requested symbol supplies the instrument and costs. Reports include the CSV source and quality counts; duplicate or unsorted timestamps are rejected. Gaps can include market closures. Parquet is not supported.

**Live-money readiness and trading rules**
- **Readiness** (top of Stats, or `trader readiness`) runs nine checks on your journal:
  - 100+ trades
  - an edge whose 95% bootstrap interval clears zero
  - expectancy of at least 0.1R
  - drawdown of 20% or less
  - stops on every trade
  - consistent sizing
  - no tilt flags
  - no stop-outs
  - consistency across the record

  It ends with the next thing to fix.
- **Trading rules** (Account → Settings) are enforced by the broker the way a prop firm enforces them: require a stop, a max risk per trade, a daily loss limit, max trades per day, and a cool-off after a losing streak.

**Portfolio risk** (bottom panel → *Risk*, `trader risk`, `/api/risk`)
- It shows the book's historical 1-day VaR (95/99%), expected shortfall (97.5%), the correlation matrix, each position's share of the tail loss, and the worst real days replayed against today's positions.
- `--add BTCUSDT:3000` tests a trade before you place it. The output warns when two positions are really one bet.
- In the app it is the **Risk** tab under the chart, with a what-if box.
- **Crisis stress test** (Risk tab, `trader risk --stress`): today's book replayed through the 2008 crisis, the 2015 China devaluation, the Covid crash, the 2022 rate shock, LUNA, FTX and SVB, from real daily closes. Instruments that didn't exist yet use a labelled proxy (an alt-coin → BTC, a stock → its sector ETF or SPY).

**Pro analytics** (Stats tab, or the CLI)
- **Transaction-cost analysis** (`trader tca`): every fill's implementation shortfall against the arrival price, split into delay, half-spread, impact and fees, by symbol, size vs daily volume, order type, maker/taker and hour. The report also covers algo shortfalls and the shadow gap between simulated and real broker fills.
- **Versus the market** (`trader benchmark`): alpha with its t-stat, beta, tracking error, information ratio, and up/down capture against SPY, BTC or any symbol. Every backtest reports the same against its own buy-and-hold.
- **Factor attribution** (`trader attribution`, `--backtest STRATEGY SYMBOL`): a Fama–French 5-factor + momentum regression on Ken French's free daily data, with Newey–West t-stats. It shows how much of a return is cheap market, size, value or momentum exposure, and whether any alpha is left.
- **Tax lots** (`trader tax`): FIFO, LIFO or HIFO lot matching, short- vs long-term gains, and US wash sales, with the disallowed loss carried into the replacement shares. PSX CGT is under `--jurisdiction psx`.

**Bar Replay**
- Pick a date, hide the future, and trade candle by candle on a separate Replay account.

**Journal**
- Every trade gets entry/exit snapshots, R-multiple, MAE/MFE and mistake flags.
- Space for your notes and coach feedback.

**Stats**
- Win rate, expectancy, profit factor, drawdown and equity curve.
- Breakdowns by symbol, setup, weekday, hour and side.

**Desk (home screen)**
- The book (linear and options together, with greeks) and any rule breach, with the cheapest fixes from `risk_hedge`: preview the package and place it in one click (paper).
- Risk: the VaR level that passed its own backtest (or "no validated VaR"), full revaluation vs delta-only for options, gap risk at ±1–3 ATR, and crisis replays held vs constant tenor.
- Today: events in the next 14 days with calendar coverage, and the crypto derivatives line (funding, DVOL percentile, perp OI, put/call OI).
- Desk calls with their Brier score, the latest Strategy Lab runs with deflated Sharpe and replay hashes, and the broker bridge, TCA and feed health.
- The same endpoints the MCP tools read, so the screen shows the numbers Claude quotes. **Chart** in the top bar opens the trading screen.

**Edge — the unfair-advantage library** (top bar, or `Ctrl K` → *Edge library*)
- 65 entries on where the money actually comes from: open data nobody reads, market plumbing (order flow, dark pools, rebalances, gamma, borrow), capital and access advantages, forced flows, the professional playbooks (basis, carry, variance premium, merger and convertible arb), and the grey markets.
- **China**: T+1 and price limits, the dragon-tiger list, the northbound flow that stopped being published in 2024, 场外配资, snowballs and DMA, the day short selling was switched off, the legal definition of HFT, A-share options routed through Hong Kong, QDII premium, the policy put.
- **Russia**: blocked assets and the OTC exit, Type-C accounts, stablecoin rails, mirror trades, the sanctioned-commodity discount, trapped rupees.
- **Illegal**: insider trading, spoofing, front-running, painting the tape, naked shorting, pumps, window dressing, expert networks.
- Every entry answers the same four questions: *who holds it*, *the mechanism*, *how you exploit it or defend against it*, *why it decays and how it kills you*. Tier is accessibility, not quality — T1 you can act on this week, T5 needs an entity or a jurisdiction.
- **Live signals** tab: the datasets the entries point at, fetched from the publishers and cached locally, each showing its own as-of date:
  - CFTC positioning for gold, silver, WTI, BTC and ES, with crowding percentiles against each contract's own history.
  - Today's Reg SHO threshold list, cross-referenced against your watchlist.
  - SEC fails-to-deliver, from the latest half-month archive (the ZIP is read with a small built-in reader — no dependency), aggregated per symbol and matched to your watchlist.
  - PSX (Pakistan Stock Exchange): KSE-100, ALLSHR, KSE30 and the other indices plus the day's trades, volume and value, from the data portal snapshot.
  Nothing is estimated: a failed feed reports its error instead of a number.
- **"What applies to me"** filter: set your capital band and the markets you trade, and the library hides the edges you structurally cannot reach (prime brokerage, IPO allocation, institutional basis trades) instead of wasting your attention.

**Options & futures** (top bar *Options*, or `Ctrl K` → *Options & futures*)
- Live option chains with bid/ask, IV and open interest: Deribit for BTC, ETH, SOL and XRP; Yahoo for any US stock or ETF. Yahoo's IVs are re-solved with American pricing using the trailing dividend yield.
- IV smile per expiry (ATM IV, 25Δ risk reversal and butterfly, expected move), term structure, and a vol surface.
- Futures curves with basis and annualised carry: Deribit futures and perpetual, and exchange contract months for oil, gas, metals, grains, index, bond and FX futures. Stale prints are flagged.
- Payoff builder: add legs from the chain with + / −, see P&L at expiry and on any date, net greeks, breakevens and max profit/loss, then paper-trade the whole structure.
- Paper options on your account: longs are paid in full, shorts carry CBOE / Deribit-style margin with spread offsets, and expiry settles automatically (crypto in cash; stock options deliver 100 shares). Equity model marks and greeks use American pricing; short calls can be assigned after the previous NYSE close using estimated ex-dividend dates projected from Yahoo dividend history. Crypto settlement uses Deribit delivery prices, or a complete 30-minute index history when available; otherwise it falls back to settlement or spot with a labelled fill.
- CLI: `trader options BTC`, `trader smile SPY`, `trader surface ETH`, `trader curve CL`, `trader payoff "long 1 BTC-25DEC26-60000-C, short 1 BTC-25DEC26-70000-C"`, `trader option-order …`, `trader option-book`.

**Accounts**
- $10,000 start. Resets are logged so blow-ups stay visible.
- **New accounts start safe:** the trading rules are on (a stop on every trade, 1% max risk, 3% daily loss limit, a cool-off after 3 losses) and leverage follows the ESMA retail caps (30:1 major FX, 10:1 commodities, 5:1 stocks, 2:1 crypto). Raise them under Account → Settings. Backtests and forward-test runs use the research defaults, so results don't change.

## Hotkeys

| Key | Action |
|---|---|
| start typing | symbol search |
| Alt+T / H / J / V / R / C / F | trend, horizontal line, horizontal ray, vertical line, rectangle, channel, fib |
| Alt+L / Alt+S | long / short planner (with “Use in ticket”) |
| Alt+X / Alt+M | text / measure |
| Esc | cursor; Delete removes the selected drawing; Ctrl+Z undoes |
| → / Shift+→ / Space | replay: next bar / +10 bars / play-pause |

## The desk in Claude Code (MCP, skills, hooks)

**Trying it as a professional:** [docs/TESTER-GUIDE.md](docs/TESTER-GUIDE.md) covers setup, a scripted scenario (`node scripts/tester-setup.mjs`: a $200k paper account holding a BTC seagull that breaks its own risk rules), the day to run, and what the tool does not claim.

Open Claude Code in this folder while the app is running. The repo configures everything itself:

**From any other project, as a plugin:** with the app running, `/plugin marketplace add muneebhashone/the-trader` then `/plugin install the-trader@the-trader` installs the same MCP server (one self-contained bundle), the desk skills and the guard hooks (`plugin/`, generated by `npm run plugin`; CI fails if it is stale). The status line stays a repo setting.


- **`trader` MCP server** (`.mcp.json` → `apps/mcp`): 48 typed tools over the running app: `account_state`, `market_quotes / bars / scan / chart`, `deriv_chain / surface / curve / payoff`, `research_run` (backtest, optimise, walk-forward, portfolio), `risk_book / stress`, `journal_stats / tca / benchmark / attribution / tax`, `exec_preview → exec_place`, `route_status / reconcile / kill`, `desk_snapshot`. Every result carries a **provenance** block: sources, the newest observation (`asOf`, not just when it was fetched), the sample behind the numbers (n and span), the model assumptions (VaR method, horizon, calibration state), sources that fell back or didn't answer (`unavailable`), synthetic spreads, delayed or stale quotes, the server's warnings, what was downsampled to fit, and `complete: false` if the scan was cut short, so Claude can't state a number more confidently than its data.
- **Two-step paper execution:** `exec_preview` runs the broker's own checks (`POST /api/orders/preview`: size, margin, brackets, trading rules, PSX rules, the volume cap) and re-risks the book with the trade added. It returns a single-use token valid for 120 s; `exec_place` takes only that token. No tool can send an order to a real broker.
- **Hooks** (`.claude/settings.json`, enforced by Claude Code itself):
  - `PreToolUse` asks you before every paper order, showing the exact order (set `TRADER_DESK_AUTOCONFIRM=1` to skip). It blocks commands that would route real money from the shell: switching live routing on, the broker order and re-arm endpoints, loosening the limits, applying a calibration. Those stay with you at your own terminal; start Claude Code with `TRADER_ALLOW_ROUTE=1` to hand them over. The kill switch is never blocked.
  - `SessionStart` opens each session with the desk brief: account, open risk, kill switch, feeds, desk calls due.
  - The status line shows equity · open P&L · positions · VaR95 · kill switch.
- **Desk skills:** `/premarket` (one-page brief), `/research-desk` (pre-registered idea → backtest → deflation → walk-forward → kill/paper verdict memo), `/risk-officer` (pre-trade go/no-go with the binding constraint), `/execution` (order type and algo from size vs ADV, then TCA), `/options-desk` (surface → structure → greeks and scenarios), `/post-mortem` (P&L split into setup, cost, factor and luck). Each writes a dated report to `bridge/desk/reports/`. Every order placed through Claude is logged to `bridge/desk/orders.jsonl`.

## Your coach (Claude Code)

Open Claude Code in this folder while the app is running and ask things like:

- “brief me on the markets” / “what do you think of gold?”
- “review my last 5 trades”
- “what am I looking at?”
- “give me a mission”
- “quiz me”
- “how am I doing?”

The `trading-coach` skill (`.claude/skills/trading-coach/`) reads your live state, journal and chart snapshots. It replies by grading trades in the journal and keeping the desk's views and calls.

**The Desk.** The coach keeps market views and makes probabilistic calls (probability, target, invalidation, deadline) in `.claude/skills/trading-coach/desk/`. Every call is scored automatically against real candles, misses included, with a calibration (Brier) score. You can see the open calls and the track record on the **Desk** screen.

The coach uses a command-line tool you can also run yourself:

```
npm run -s trader -- help
npm run -s trader -- trades --last 10
npm run -s trader -- stats
npm run -s trader -- scan     # the whole market board in one table
npm run -s trader -- calls    # the coach's calls and its track record
npm run -s trader -- edge     # the unfair-advantage library (add a word to search)
npm run -s trader -- edge-live # CFTC positioning + Reg SHO threshold list, live
npm run -s trader -- readiness # are you ready for real money?
npm run -s trader -- risk      # VaR / ES / correlations of the open book
npm run -s trader -- strategies
npm run -s trader -- backtest donchian-breakout BTCUSDT 1d --from 2018-01-01 --audit
npm run -s trader -- optimize donchian-breakout BTCUSDT 1d --from 2018-01-01 --only entry,exit
npm run -s trader -- walkforward donchian-breakout BTCUSDT 1d --from 2018-01-01 --only entry,exit
npm run -s trader -- universes
npm run -s trader -- portfolio xs-momentum @crypto 1d --from 2021-01-01 --audit
npm run -s trader -- portfolio-walkforward risk-parity @allweather 1d --from 2008-01-01
npm run -s trader -- algo BTCUSDT buy 2 --style vwap --minutes 60
npm run -s trader -- route status   # Alpaca / OANDA paper connection, limits, streams, kill switch
npm run -s trader -- route reconcile
npm run -s trader -- calibrate      # fitted slippage per market, with a CI
npm run -s trader -- run start sma-cross BTCUSDT 15m --set fast=10,slow=30
npm run -s trader -- run drift <id>
npm run -s trader -- tca           # what your fills really cost
npm run -s trader -- attribution --backtest donchian-breakout SPY 1d --from 2005-01-01
npm run -s trader -- tax --method hifo
npm run -s trader -- risk --stress --hypothetical --equity 25000 --add BTCUSDT:5000,SPY:10000
```

## Folders

- `data/trader.db`: your accounts, trades and journal (SQLite).
- `bridge/`: the app ↔ coach exchange: `state.json`, `snapshots/`, `coach-inbox/`.
- `content/`: lessons, glossary and scenarios as JSON.
- `packages/engine`: the broker simulator (tested: `npm test`).
- `packages/backtest`: the backtester, optimiser and walk-forward, on top of the broker.
- `strategies/`: your own strategies (one `.ts` file each).
- `packages/data`: market data feeds.
- `apps/server`: API + websocket.
- `apps/web`: the UI.
- `cli`: the coach CLI.

## Notes

- Bid/ask is real on TradingView, OANDA and crypto feeds. A few gauges (indices such as DXY) and the Yahoo fallback have no bid/ask, so the spread is simulated around the real price (labelled "synthetic spread").
- History without a TradingView account: about 10 days of 1m bars and roughly 5 000 bars on other intraday timeframes (about 3 weeks of 5m, 11 months of 1h). Older intraday ranges are filled from Yahoo, which covers about 2 years back (1h/4h) or about 60 days (30m and below). Daily goes back decades. Crypto history goes back to 2017–2018 on any timeframe.
- TradingView data comes through the community `@mathieuc/tradingview` client, which is unofficial. Set `TRADER_NO_TRADINGVIEW=1` to turn it off.
- Everything runs locally and only binds to 127.0.0.1.

## License

MIT. See [LICENSE](LICENSE). Paper trading and research only: nothing here is investment advice.
