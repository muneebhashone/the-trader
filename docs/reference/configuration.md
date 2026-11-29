# Configuration

Settings are environment variables, read from `.env` in the repo (see `.env.example`) or from your shell.

## Data feeds

| Variable | Default | Effect |
|---|---|---|
| `OANDA_TOKEN`, `OANDA_ENV` | unset, `practice` | OANDA quotes and paper broker. Takes priority over TradingView for FX and metals. |
| `ALPACA_KEY_ID`, `ALPACA_SECRET` | unset | Alpaca quotes and paper broker for US stocks and crypto. |
| `TV_SESSION`, `TV_SIGNATURE` | unset | TradingView login cookies: Pine indicators and longer intraday history, as your plan allows. |
| `TRADER_NO_TRADINGVIEW` | unset | `1` turns TradingView off. |
| `INFISICAL_CLIENT_ID`, `INFISICAL_CLIENT_SECRET`, `INFISICAL_ENV`, `INFISICAL_PROJECT_ID`, `INFISICAL_SITE_URL` | unset | Pull the keys above from Infisical. |
| `TRADER_NO_INFISICAL` | unset | `1` skips Infisical. |

## Server and paths

| Variable | Default | Effect |
|---|---|---|
| `PORT` | `4317` | Server port. |
| `TRADER_URL` | `http://127.0.0.1:4317` | Where the MCP server, CLI and scripts find the server. |
| `TRADER_ROOT` | the repo | Data root: database, desk memory, bridge folder and runs. The plugin sets it from Claude Code's plugin data folder for the MCP server. |
| `TRADER_DB` | `<root>/data/trader.db` | The SQLite database. |
| `TRADER_STRATEGIES` | `<TRADER_ROOT or ~/.the-trader>/strategies` | An extra folder of your own strategies, besides `strategies/` in the repo. |
| `TRADER_NO_ROUTE_STREAMS` | unset | `1` turns off the broker order streams (for test servers). |

## Claude Code and safety

| Variable | Default | Effect |
|---|---|---|
| `TRADER_DESK_AUTOCONFIRM` | unset | `1` lets previewed paper orders through without the guard's prompt. |
| `TRADER_ALLOW_ROUTE` | unset | `1` lets Claude run the routing commands the guard blocks, for that session. |
| `TRADER_ROUTE_LIVE` | unset | `1` allows the broker bridge's real-money endpoints. Set it yourself, in the server's environment. |

## Alerts

| Variable | Effect |
|---|---|
| `TRADER_ALERT_WEBHOOK` | POST alerts to a webhook. |
| `TRADER_NTFY_TOPIC`, `TRADER_NTFY_SERVER` | Push alerts to an ntfy topic (`https://ntfy.sh` unless you self-host). |
| `TRADER_TELEGRAM_TOKEN`, `TRADER_TELEGRAM_CHAT` | Send alerts to a Telegram chat. |

`trader alerts test` sends a test alert to every configured channel.

## Where things live

| Path | Contents |
|---|---|
| `data/trader.db` | Accounts, trades, journal, the trial ledger and broker audit log (SQLite). |
| `data/runs/` | Recorded Strategy Lab runs, replayable by id. |
| `data/ticks/` | Cached Binance trade archives for tick replay. |
| `bridge/` | The app ↔ Claude exchange: `state.json`, chart `snapshots/`, and `desk/` (reports, pending confirmations, the order log). |
| `.claude/skills/trading-coach/desk/` | The repo's desk memory: views, calls and lessons. The plugin keeps its own in the plugin data folder. |
| `strategies/` | Your strategies, TypeScript or Python. |
| `content/` | The edge library, glossary and scenarios. |
| `packages/engine` | The broker simulator, risk and options book. |
| `packages/backtest` | Backtester, optimiser, walk-forward and CPCV. |
| `packages/data` | Market data feeds. |
| `packages/shared` | Shared models: instruments, options pricing, portfolio risk. |
| `apps/server` | The API and websocket server. |
| `apps/web` | The web app. |
| `apps/mcp` | The `trader` MCP server. |
| `cli/` | The `trader` CLI. |
| `plugin/` | The generated Claude Code plugin (`npm run plugin`). |
