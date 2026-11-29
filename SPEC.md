> **Historical document.** This is the v0.1 design draft. It is out of date: real broker routing, options and many data sources have since been added, and "real everything except money" overstates it — paper fills are a model, measured against a broker's paper account, not a live venue. **README.md and docs/THE-BAR.md are the current source of truth.**

# The Trader — Product Spec (v0.1, draft for review)

A local trading simulator: real markets, real prices, real order mechanics, fake money.
A TradingView-style workspace with a built-in learning system, and Claude (via Claude Code) as the personal coach.

---

## 1. Principles

1. **Real everything except money.** Live prices, real spreads, slippage, fees, market hours, margin and liquidation.
2. **Freestyle.** Nothing is locked or gated. All markets, order types, leverage, tools and lessons are available from day one.
3. **Learn by doing.** Every concept is taught on the chart: one concept, one visual, one task, about 2 minutes. Depth is optional, one click away.
4. **Honest feedback.** The app never hides results. Resets are logged, stats are permanent, and mistakes get flagged.
5. **Local only.** Runs on `localhost`, stores everything in one SQLite file, no cloud, no AI APIs.

---

## 2. Markets & Data

| Market | Source | Signup | Real-time | History |
|---|---|---|---|---|
| Crypto | Binance public REST + WebSocket (fallback: Coinbase / Kraken) | None | Yes, tick level | Years of klines |
| Forex | OANDA v20 practice account | Free | Yes, streaming bid/ask | Years of candles |
| Stocks / ETFs | Alpaca Market Data (IEX feed) | Free | Yes (IEX) | Years of bars |
| PSX equities (Pakistan) | TradingView / Yahoo (`.KA`) | None | Yes (PKR) | Daily+ |

- Keys live in a local `.env`, never committed.
- **Crypto feed fallback:** Binance by default. If it's unreachable from the user's network, the app automatically switches to Bybit, OKX, Kraken or Coinbase (all public, no signup). It works with or without a VPN, and nothing is region-restricted in the app.
- **Starter watchlist** (user can add any symbol the source supports):
  - Crypto: BTCUSDT, ETHUSDT, SOLUSDT, XRPUSDT, BNBUSDT
  - Forex: EUR/USD, GBP/USD, USD/JPY, AUD/USD, XAU/USD (gold)
  - Stocks: SPY, QQQ, AAPL, NVDA, TSLA, MSFT
- Candles are cached locally in SQLite, so replay works offline once data is fetched.
- A data adapter interface (`MarketDataProvider`) makes adding more sources (e.g., futures, indices) a plug-in task.

---

## 3. Trading Engine

### 3.1 Account
- Starting balance **$10,000** (configurable). Base currency USD.
- Tracks balance, equity, used margin, free margin, margin level %, and realized/unrealized P&L.
- **Reset** gives a fresh account. Every reset is logged with the reason and the final stats of the previous run.
- Multiple accounts are allowed (e.g., "Crypto swing", "Forex experiments").

### 3.2 Order types
Market, Limit, Stop, Stop-Limit, Trailing Stop (by price or %), Bracket (entry + SL + TP), OCO.
Time-in-force: GTC, Day, IOC, FOK.
Orders can be modified by dragging their lines on the chart, like on TradingView.

### 3.3 Fill realism
- Market orders fill against **bid/ask**, not the last price.
- **Slippage** scales with order size and volatility (configurable: off / realistic / harsh).
- Limit orders fill only when price trades through the limit.
- Stops trigger and then fill as market orders, so they can slip, including across gaps.
- **Weekend and overnight gaps** are honored: a stop can fill far beyond its level.

### 3.4 Costs (per market, broker-like defaults, all configurable)
- Crypto: maker/taker fees (e.g., 0.02% / 0.05%), funding rate on leveraged perps.
- Forex: spread from the live feed, plus **swap** (overnight financing) charged at rollover.
- Stocks: $0 commission by default, real spread, plus optional SEC/TAF fees.

### 3.5 Leverage, margin, liquidation
- Leverage is unlocked from the start and mirrors the international/offshore brokers commonly used from Pakistan: crypto up to 125x, forex up to 1:2000 (default 1:100), stocks up to 4:1 intraday. Every limit can be changed in settings.
- Margin calls and **liquidation** work as at a real broker. A liquidation is recorded and highlighted in the journal.

### 3.6 Market rules
- Stock market hours (pre-market, regular, after-hours), forex sessions (Sydney, Tokyo, London, New York) shown on the chart, crypto 24/7.
- **All times are shown in Pakistan time (PKT, UTC+5)** by default, with automatic daylight-saving shifts for London and New York (e.g., the London open is 12:00 or 13:00 PKT, the New York stock open is 18:30 or 19:30 PKT).
- Account currency is USD, with an optional PKR equivalent shown next to balances.
- Instrument specs: tick size, lot size (forex standard/mini/micro), pip value, minimum order size, fractional shares.

---

## 4. Dashboard (TradingView-style)

Built on **TradingView Lightweight Charts** (open source). The layout and workflow will feel familiar, but it won't copy TradingView's branding.

```
┌───────────────────────────────────────────────────────────────────────┐
│ Symbol search │ Timeframes │ Chart type │ Indicators │ Replay │ Layout│
├──┬──────────────────────────────────────────────────┬─────────────────┤
│✏ │                                                  │ Watchlist       │
│📏│                                                  │                 │
│〰│                  CHART                           ├─────────────────┤
│▭ │     (candles, drawings, indicators,              │ Order panel     │
│🔢│      position lines, coach annotations)          │ Buy/Sell, size, │
│📐│                                                  │ SL/TP, risk $/% │
│  │                                                  ├─────────────────┤
│  │                                                  │ Order book /    │
│  │                                                  │ Lesson / Coach  │
├──┴──────────────────────────────────────────────────┴─────────────────┤
│ Positions │ Orders │ History │ Journal │ Stats │ Account               │
└───────────────────────────────────────────────────────────────────────┘
```

- **Timeframes:** 1m, 5m, 15m, 1H, 4H, 1D, 1W, plus custom.
- **Chart types:** candles, Heikin-Ashi, bars, line, area.
- **Drawing tools:** trendline, ray, horizontal line/ray, vertical line, rectangle, parallel channel, Fibonacci retracement and extension, long/short position tool, text note, price range and measure.
- **Indicators:** SMA, EMA, VWAP, Bollinger Bands, RSI, MACD, Stochastic, ATR, Volume, Volume Profile (later). Multiple instances with custom settings.
- **Multi-chart layouts:** 1, 2, or 4 charts.
- **Hotkeys:** TradingView-like (Alt+H horizontal line, Alt+T trendline, etc.).
- **Risk-first order panel:** set the stop, then size by risk ("risk 1% = $100 → 0.42 ETH"). R:R is shown before you submit.
- **Hover glossary:** any term (spread, pip, R, margin level) shows a short explanation with a tiny visual.
- Dark and light themes.

---

## 5. Bar Replay

- Pick any symbol, timeframe and start date. The future is hidden.
- Controls: step one bar, play/pause, speed (1x to 50x), jump to date, exit back to live.
- Trading inside replay uses the same engine (fills, costs, gaps). Replay trades are tagged `replay` in the journal and kept separate from live paper stats.
- **Scenario library:** curated historical moments, e.g., the COVID crash (Mar 2020), the BTC top (Nov 2021), the FTX collapse (Nov 2022), the CHF de-peg (Jan 2015), NVDA's AI run (2023), the GME squeeze (Jan 2021).

---

## 6. Learning System

### 6.1 Lesson format
Every lesson is a JSON file: a short card, a chart setup, a task, and an automatic check.

```json
{
  "id": "sr-01",
  "title": "Resistance",
  "card": "Price tends to stall where sellers showed up before.",
  "setup": { "symbol": "BTCUSDT", "tf": "4h", "replay_from": "2024-03-01" },
  "task": "Draw a horizontal line at the most recent swing high.",
  "check": { "type": "drawing_near_level", "level": "auto:last_swing_high", "tolerance_pct": 0.5 },
  "reveal": "Play 30 bars and watch what price does at your line.",
  "deeper": "markdown/sr-01-deeper.md"
}
```

Checker types (extensible): `drawing_near_level`, `trendline_touches`, `order_has_stop`, `risk_below_pct`, `rr_at_least`, `trade_count`, `indicator_added`, `quiz_answer`.

### 6.2 Lesson library (all open, take in any order)
A suggested path is shown, but nothing is locked.

| Track | Lessons |
|---|---|
| **Foundations** | What a market is · Candles · Timeframes · Bid/ask & spread · Order types · Long vs short |
| **Price action** | Trend & market structure · Support/resistance · Breakouts & fake-outs · Pullbacks · Ranges · Candlestick patterns |
| **Indicators** | Moving averages · RSI · MACD · Bollinger · ATR · Volume · VWAP · Why indicators lag |
| **Risk** | Position sizing · Stop placement · R-multiples · Risk/reward · Expectancy · Drawdown · Leverage & liquidation |
| **Markets** | Crypto specifics · Forex: pips, lots, sessions, swap · Stocks: hours, gaps, earnings |
| **Strategy** | Building a trading plan · Swing pullback · Breakout · Range fade · Backtesting in replay |
| **Psychology** | FOMO · Revenge trading · Overtrading · Moving stops · Journaling habits |

### 6.3 Challenges
Goal-based missions, either built in or written by the coach. Example: "10 replay trades on EUR/USD 4H, max 1% risk each, every trade has a stop, finish positive."

---

## 7. Journal & Analytics

- **Auto-journal:** every trade records entry/exit, size, risk, R result, fees, duration, and chart snapshots (PNG) at entry and exit.
- **Manual notes:** setup tag, reason for entry, emotion rating, lesson learned.
- **Auto-flags:** no stop · stop moved further away · risk > 2% · oversized after a loss (revenge) · trading outside your plan's hours · liquidation.
- **Stats:** win rate, average R, expectancy, profit factor, max drawdown, equity curve, and performance by symbol, setup, weekday, and hour.

---

## 8. Coach Bridge (Claude ⇄ App)

The app and Claude share files in the project folder. The app watches the inbox and live-updates.

```
bridge/
├── state.json            # app → coach: live view (symbol, tf, visible range, drawings, indicators, positions, orders, account)
├── snapshots/            # app → coach: chart PNGs (on trade events + on demand)
└── coach-inbox/          # coach → app
    ├── annotations/*.json   # markers, lines, zones, labels drawn on the user's chart, styled as "Coach"
    ├── missions/*.json      # custom lessons/challenges (same format as §6.1)
    ├── feedback/*.json      # trade reviews attached to journal entries
    └── messages/*.json      # short notes shown in the Coach panel
```

**CLI** (`npm run trader -- <cmd>`), so the coach can query reliable data instead of guessing:
- `trades --last 10 [--symbol X] [--json]`
- `stats [--range 30d]`
- `candles BTCUSDT 4h --from 2024-01-01 --to 2024-02-01`
- `state` — dump the current view
- `snapshot` — ask the app to capture the current chart
- `indicators ETHUSDT 1d rsi,ema:50`

---

## 9. `trading-coach` Skill

Location: `.claude/skills/trading-coach/`

| File | Purpose |
|---|---|
| `SKILL.md` | Teaching playbook: tone (concise, no hand-holding), how to use the CLI and bridge, review rubric |
| `learner-profile.md` | Maintained by the coach: level, concepts covered, strengths, recurring mistakes, goals |
| `rubric.md` | Trade review criteria: setup quality, entry, stop logic, sizing, management, exit, plan adherence |
| `schemas/` | JSON schemas for annotations, missions, feedback |

What you can ask the coach to do:
- **Review:** "Review my last N trades." Reads the journal and snapshots, grades them against the rubric, writes feedback into the app, and updates the profile.
- **Explain:** "What am I looking at?" Reads state and candles, explains the structure, and draws annotations on your chart.
- **Mission:** "Give me a challenge." Writes a mission aimed at your weak spots.
- **Quiz:** short concept checks, results saved to the profile.
- **Progress:** "How am I doing?" Stats trend plus an honest assessment.
- **Ask anything:** free-form teaching, always tied back to your own chart and trades.

---

## 10. Architecture & Stack

```
Browser (React UI)  ⇄ WebSocket/REST ⇄  Local Node server  ⇄  Binance / OANDA / Alpaca
                                          │
                                          ├── Matching engine (orders, fills, margin)
                                          ├── SQLite (trader.db)
                                          └── Bridge watcher (bridge/ folder)
CLI ───────────────────────────────────────┘
```

- **Frontend:** Vite + React + TypeScript, Lightweight Charts v5, Zustand (state), Tailwind.
- **Backend:** Node + TypeScript, Fastify + `ws`, better-sqlite3, chokidar (bridge watcher).
- **Engine:** pure TypeScript module with no I/O, fully unit-tested (fills, margin, liquidation, swap).
- **Repo layout:** npm workspaces — `apps/web`, `apps/server`, `packages/engine`, `packages/data-providers`, `packages/shared`, `cli`, `content/lessons`, `bridge`.
- One command to start: `npm run dev`, then open `http://localhost:5173`.

### Core data model (SQLite)
`accounts` · `resets` · `instruments` · `candles` (cache) · `orders` · `fills` · `positions` · `trades` · `journal_notes` · `snapshots` · `drawings` · `lesson_progress` · `mission_progress` · `coach_feedback`

---

## 11. Build Phases

| Phase | Deliverable | Done when |
|---|---|---|
| **1. Chart + engine** | Crypto live chart, watchlist, account, market/limit/stop orders, positions panel | You can place and close a BTC paper trade on a live chart |
| **2. Realism + tools** | Bid/ask fills, slippage, fees, bracket/OCO/trailing, drag-to-modify, drawing tools, indicators | It feels like a real broker on TradingView |
| **3. Replay + journal** | Bar Replay, auto-journal with snapshots, stats dashboard | You can practice a week of trading in 20 minutes and see the stats |
| **4. Coach bridge + skill** | `state.json`, snapshots, CLI, coach inbox, `trading-coach` skill | Claude can review your trades and draw on your chart |
| **5. Forex + stocks** | OANDA + Alpaca providers, sessions/hours, lots/pips, swap, gaps, leverage/liquidation | All three markets trade with correct rules |
| **6. Learning content** | Lesson engine + checkers, full lesson library, scenario library, challenges | Every lesson in §6.2 is playable |

---

## 12. Out of Scope (for now)
- Real-money trading or connecting to a real broker account
- Options and futures beyond crypto perps
- Mobile app or access from other devices
- Social features, sharing, leaderboards

## 13. Decisions Log
- User is in Pakistan: PKT time display, no region restrictions, automatic crypto feed fallback, offshore-style leverage limits.
- Starter watchlist: defaults in §2 (includes gold, XAU/USD, which is very popular with traders in Pakistan). Any symbol can be added later from the search bar.
- Everything is unlocked (freestyle). Resets and liquidations are still logged.
- PSX is modelled as the cash market it is: `maxLeverage` 1, whole shares, no overnight financing, session 09:32–15:30 PKT Mon–Fri. `USDPKR` is subscribed unconditionally so the engine converts PKR notionals to the USD account; without that rate `ccyToUsd` falls back to 1:1 and would price a ₨310 share as $310.

## Implementation notes (v0.1 as built)
- Crypto fallbacks implemented: Bybit and OKX (REST polling). Kraken/Coinbase not implemented.
- Money math uses JS numbers with explicit rounding to instrument tick/step (decimal.js not used).
- "Trading outside your plan's hours" journal flag not implemented yet (no trading-plan feature).
- `/api/stats` computes weekday/hour breakdowns in PKT; the ledger is not filtered by run.
