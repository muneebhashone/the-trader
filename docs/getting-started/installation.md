# Installation

The Trader is two parts: a **server** that runs on your machine (the paper broker, risk engine, research lab and web
app), and a **Claude Code plugin** that gives Claude the desk skills, hooks and the `trader` MCP server. The plugin is a
client of the server, so the server has to be running.

## Requirements

- **Node.js 24 or newer.** The server uses the built-in `node:sqlite`.
- **git.**
- **Claude Code**, for the desk. The web app and CLI work without it.
- Windows, macOS or Linux. Python 3 is optional, for strategies written in Python.

No API key is needed. See [optional keys](#optional-keys) for what free keys add.

## Run the server

```bash
git clone https://github.com/muneebhashone/the-trader.git
cd the-trader
npm install
npm run dev
```

`npm run dev` starts the server on **http://localhost:4317** and the web app with live reload on
**http://localhost:5173**. Stop it with `Ctrl+C`.

To run without the dev tooling, `npm start` builds the web app once and serves everything from
**http://localhost:4317**.

The server binds to `127.0.0.1` only. Your accounts, trades and research runs live in `data/trader.db` (SQLite).

## Connect Claude Code

See [Claude Code setup](claude-code.md). In short, in any folder:

```text
/plugin marketplace add muneebhashone/the-trader
/plugin install the-trader@the-trader
```

Then restart Claude Code. If the server is not on `http://127.0.0.1:4317`, set `TRADER_URL` before starting Claude
Code.

## Optional keys

Copy `.env.example` to `.env` and fill in what you want. Keyed feeds take priority over the free ones when set.

| Key | What it adds | Where to get it (free) |
|---|---|---|
| `OANDA_TOKEN`, `OANDA_ENV=practice` | Broker-grade FX and metals quotes, a paper broker to mirror fills against, and FX financing rates | OANDA practice account → Manage API Access |
| `ALPACA_KEY_ID`, `ALPACA_SECRET` | US stock and crypto quotes from a broker, and a paper broker to mirror fills against | Alpaca → Paper account → API Keys |
| `TV_SESSION`, `TV_SIGNATURE` | What your TradingView plan allows: Pine indicators and longer intraday history | the `sessionid` and `sessionid_sign` cookies from tradingview.com while logged in |
| `INFISICAL_*` | Pull the keys above from Infisical instead of `.env` | an Infisical Machine Identity with Universal Auth |

Without keys, FX, metals, stocks and commodities stream from TradingView with a real bid/ask, with Yahoo as the
fallback, and crypto streams from Binance. See [data sources](../reference/data-sources.md) and
[configuration](../reference/configuration.md) for every setting.

## Try the scripted scenario

```bash
node scripts/tester-setup.mjs          # a $200k paper account holding a BTC options seagull that breaks its 1% rule
node scripts/tester-setup.mjs --clean  # the same account with an empty book
```

It needs the server running, and it activates the account it creates. [A morning on the desk](../TESTER-GUIDE.md)
walks through the day.

## Check that it works

```bash
curl http://127.0.0.1:4317/api/health
npm run -s trader -- feeds     # which feed serves each market right now
npm run -s trader -- quote BTCUSDT
```

In Claude Code, the session should open with a desk brief. If it does not, see [troubleshooting](#troubleshooting).

## Update

```bash
git pull
npm install
```

Restart the server. In Claude Code, run `/plugin marketplace update the-trader`, then restart Claude Code.

## Uninstall

- In Claude Code: `/plugin uninstall the-trader@the-trader`, and `/plugin marketplace remove the-trader`.
- Delete the clone. Your accounts and runs are in its `data/` folder; keep that folder if you want them.
- The plugin keeps its desk memory (views, calls, reports) in Claude Code's plugin data folder for `the-trader`.

## Troubleshooting

<details>
<summary><strong>Claude says it cannot reach the server</strong></summary>

Start the server with `npm run dev` or `npm start` in the clone and check `curl http://127.0.0.1:4317/api/health`.
If the server runs on another port or host, set `TRADER_URL` (for example `TRADER_URL=http://127.0.0.1:4400`) before
starting Claude Code.

</details>

<details>
<summary><strong>Port 4317 is in use</strong></summary>

Set `PORT` for the server and `TRADER_URL` for Claude Code to the same address. The web dev server proxies to 4317,
so use `npm start` on a custom port.

</details>

<details>
<summary><strong>A paper order waits forever in a non-interactive session</strong></summary>

The guard hook asks a human before every `exec_place`. In a scripted or unattended session nobody can answer, so set
`TRADER_DESK_AUTOCONFIRM=1` to let previewed paper orders through. Real-money routing stays blocked either way.
See [safety](../reference/safety.md).

</details>

<details>
<summary><strong>A market shows as closed, stale or "not listed on OANDA"</strong></summary>

That is usually the truth: weekends, holidays and early closes are labelled with the time the market closed. "Not
listed on OANDA" means OANDA does not offer that instrument; another feed still quotes it and each result names the
venue used. `npm run -s trader -- feeds` shows the current feed for each market.

</details>

<details>
<summary><strong>OKX, BLS or another source fails</strong></summary>

Some public sources block scripts or are unreachable from some networks. The tool falls back to the next source or a
dated copy and says so in the result's `unavailable` list. See [known limits](../reference/limits.md).

</details>

<details>
<summary><strong>Tests fail after pulling</strong></summary>

Run `npm install`: a new dependency may have been added. Then `npm test`.

</details>
