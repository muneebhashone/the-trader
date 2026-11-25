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

**Bar Replay**
- Pick a date, hide the future, and trade candle by candle on a separate Replay account.

**Journal**
- Every trade gets entry/exit snapshots, R-multiple, MAE/MFE and mistake flags.
- Space for your notes and coach feedback.

**Stats**
- Win rate, expectancy, profit factor, drawdown and equity curve.
- Breakdowns by symbol, setup, weekday, hour and side.

**Learn**
- 51 short hands-on lessons that check your work on the chart.
- 12 famous market scenarios to replay.
- A 120-term glossary.
- Everything is unlocked.

**Accounts**
- $10,000 start. Resets are logged so blow-ups stay visible.

## Hotkeys

| Key | Action |
|---|---|
| start typing | symbol search |
| Alt+T / H / J / V / R / C / F | trend, horizontal line, horizontal ray, vertical line, rectangle, channel, fib |
| Alt+L / Alt+S | long / short planner (with “Use in ticket”) |
| Alt+X / Alt+M | text / measure |
| Esc | cursor; Delete removes the selected drawing; Ctrl+Z undoes |
| → / Shift+→ / Space | replay: next bar / +10 bars / play-pause |

## Your coach (Claude Code)

Open Claude Code in this folder while the app is running and ask things like:

- “review my last 5 trades”
- “what am I looking at?”
- “give me a mission”
- “quiz me”
- “how am I doing?”

The `trading-coach` skill (`.claude/skills/trading-coach/`) reads your live state, journal and chart snapshots. It replies by drawing on your chart, grading trades in the journal, and adding missions and messages to the **Coach** tab.

The coach uses a command-line tool you can also run yourself:

```
npm run -s trader -- help
npm run -s trader -- trades --last 10
npm run -s trader -- stats
```

## Folders

- `data/trader.db`: your accounts, trades and journal (SQLite).
- `bridge/`: the app ↔ coach exchange: `state.json`, `snapshots/`, `coach-inbox/`.
- `content/`: lessons, glossary and scenarios as JSON.
- `packages/engine`: the broker simulator (tested: `npm test`).
- `packages/data`: market data feeds.
- `apps/server`: API + websocket.
- `apps/web`: the UI.
- `cli`: the coach CLI.

## Notes

- Bid/ask is real on TradingView, OANDA and crypto feeds. A few gauges (indices such as DXY) and the Yahoo fallback have no bid/ask, so the spread is simulated around the real price (labelled "synthetic spread").
- History without a TradingView account: about 10 days of 1m bars and roughly 5 000 bars on other intraday timeframes (about 3 weeks of 5m, 11 months of 1h). Older intraday ranges are filled from Yahoo, which covers about 2 years back (1h/4h) or about 60 days (30m and below). Daily goes back decades. Crypto history goes back to 2017–2018 on any timeframe.
- TradingView data comes through the community `@mathieuc/tradingview` client, which is unofficial. Set `TRADER_NO_TRADINGVIEW=1` to turn it off.
- Everything runs locally and only binds to 127.0.0.1.
