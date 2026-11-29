<div align="center">

# The Trader

### A professional trading desk inside Claude Code, on free data.

**Brief, risk, options, research and execution, with every number sourced, dated and checked against itself.**

[![CI](https://img.shields.io/github/actions/workflow/status/muneebhashone/the-trader/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/muneebhashone/the-trader/actions/workflows/ci.yml)
[![MIT license](https://img.shields.io/badge/license-MIT-f4c430?style=flat-square)](LICENSE)
[![Node 24+](https://img.shields.io/badge/node-24%2B-339933?style=flat-square&logo=node.js&logoColor=white)](docs/getting-started/installation.md)
[![Claude Code plugin](https://img.shields.io/badge/Claude%20Code-plugin-d97757?style=flat-square)](docs/getting-started/claude-code.md)
[![Paper trading only](https://img.shields.io/badge/orders-paper%20only-4493F8?style=flat-square)](docs/reference/safety.md)
[![Free data](https://img.shields.io/badge/data-free%20feeds-2ea44f?style=flat-square)](docs/reference/data-sources.md)

[Quick start](#quick-start) · [A morning on the desk](#a-morning-on-the-desk) · [How it works](#how-it-works) · [What it covers](#what-it-covers) · [FAQ](#faq) · [Documentation](#documentation)

<code>/plugin marketplace add muneebhashone/the-trader</code>

</div>

> [!IMPORTANT]
> **Paper trading and research only.** Orders fill in a local simulator against live market prices. Nothing here
> routes real money from a Claude session, and nothing here is investment advice. See [DISCLAIMER.md](DISCLAIMER.md).

<div align="center">
<br />
<img src="docs/assets/desk.png" alt="The Desk screen: an options book that breaks its 1% per-trade rule, the three cheapest fixes priced at the touch, the validated 99% VaR, gap risk at plus and minus 1 to 3 ATR, crisis replays, and the event calendar" width="1200" />
<br /><br />
</div>

---

Ask Claude for a morning brief, a risk check, an options structure or a backtest, and it answers like a desk would: with
the source and time of every number, the model behind it, and what it could not get. The Trader gives Claude six desk
skills and 56 typed tools over a local server that runs a paper broker, a risk engine and a quant research lab on free
market data.

It is built to be hard to fool. VaR backtests itself and refuses to headline a level that fails. Research counts every
configuration ever tried on a market and deflates the result. Options are revalued in full, not by delta. A closed
market says when it closed. A feed that fell back or failed says so.

The same numbers are on a local web app: a **Desk** screen for the book, risk, events, calls and research, and a
**Chart** screen for trading.

## Quick start

You need [Node.js 24+](https://nodejs.org/), git and [Claude Code](https://claude.com/claude-code).

### 1. Run the desk server

```bash
git clone https://github.com/muneebhashone/the-trader.git
cd the-trader
npm install
npm run dev        # server on http://localhost:4317, web app on http://localhost:5173
```

### 2. Connect Claude Code

In any folder, in Claude Code:

```text
/plugin marketplace add muneebhashone/the-trader
/plugin install the-trader@the-trader
```

Restart Claude Code. The session opens with a desk brief: your book, rule breaches, feeds, and the desk's open calls
with their track record. Working inside the repo instead needs no plugin: the repo configures the MCP server, skills
and hooks itself. See [Claude Code setup](docs/getting-started/claude-code.md).

### 3. Try it

```text
/premarket
```

```text
The book breaks my risk rules. Find the cheapest fix and show me the package before I place it.
```

```text
/research-desk test a 20-day Donchian breakout on BTC, ETH and SOL since 2019. Is it real or is it beta?
```

Want a ready-made scenario? `node scripts/tester-setup.mjs` creates a $200k paper account holding a BTC options seagull
that breaks its own 1% risk rule. [A morning on the desk](docs/TESTER-GUIDE.md) walks a professional through the day.

### Use it from the terminal

Everything Claude does is also a command:

```bash
npm run -s trader -- macro                                    # the cross-asset board
npm run -s trader -- risk --stress                            # VaR, ES and crisis replays of the open book
npm run -s trader -- cpcv donchian-breakout BTCUSDT 1d --from 2019-01-01
```

See the [CLI guide](docs/getting-started/cli.md).

### Update

```bash
git pull && npm install
```

Then, in Claude Code, `/plugin marketplace update the-trader` and restart.

## A morning on the desk

These come from scripted sessions in which Claude, given the plugin and a professional's brief, ran a full paper day on
a fresh install. The numbers are from those runs; yours will differ with the market.

<table>
<tbody>
<tr>
<td>
<h3>Fix an inherited options book that breaks its rules</h3>
<p>A BTC seagull with a naked 54k put: max loss <b>$54,979, 27.5% of equity</b> against a 1% limit.
<code>risk_hedge</code> searched single legs, pairs, three-leg combinations and rolls, priced each at the touch with
fees, and ranked the ones that keep the view. The chosen 60/65 call spread cut the max loss to <b>$1,810 (0.91%)</b>,
the validated VaR99 from $2,558 to $601 and the Covid replay from −$25.5k to −$1.76k, for $1,003. The fill matched the
package preview to the cent.</p>
<a href="docs/guides/options-and-futures.md">Options desk guide</a> · <a href="docs/guides/risk.md">Risk guide</a>
</td>
</tr>
<tr>
<td>
<h3>Kill a backtest that only looked like an edge</h3>
<p>A 20-day Donchian breakout on five coins beat cash on every one, which is where most tools stop. The research desk
pre-registered the test, ran combinatorial purged cross-validation, deflated the Sharpe against every configuration
on the ledger and tested alpha against buy-and-hold. Verdict: <b>INCONCLUSIVE</b>, closer to beta with a drawdown
filter than an edge: it never beat holding on total return, and the best corrected alpha p-value was 0.088.</p>
<a href="docs/guides/strategy-lab.md">Strategy Lab guide</a>
</td>
</tr>
<tr>
<td>
<h3>Trade a weekend without trusting a stale price</h3>
<p>On a Sunday the brief labelled every closed market with the time it closed, including the Black Friday early close.
A market order on closed EURUSD was refused, and the limit order rested and correctly did not fill on a 30-hour-old
quote. VaR99 passed its own backtest; VaR95 failed on clustered breaks and was reported as a diagnostic only.</p>
<a href="docs/guides/orders-and-execution.md">Execution guide</a>
</td>
</tr>
</tbody>
</table>

## How it works

<div align="center">
<img src="docs/assets/how-it-works.svg" alt="Claude Code with the desk skills and hooks calls the trader MCP server; the MCP server calls the local Trader server, which runs the paper broker, risk engine and research lab on free market data feeds; the web app reads the same server; paper broker accounts at Alpaca and OANDA sit behind a kill switch" width="900" />
</div>

- **Claude Code** gets the desk through a plugin: six skills (`/premarket`, `/risk-officer`, `/options-desk`,
  `/research-desk`, `/execution`, `/post-mortem`), hooks that brief each session and guard every order, and the
  `trader` MCP server.
- **The MCP server** exposes [56 typed tools](docs/reference/mcp-tools.md). Every result carries a provenance block:
  sources, the newest observation, the sample behind the number, the model, and anything unavailable or synthetic.
- **The Trader server** runs locally on `127.0.0.1`. One broker simulator handles paper orders, backtests and forward
  tests alike, so a backtest pays the same spread, fees, slippage, financing and stop-outs as the paper account.
- **Orders are two-step.** `exec_preview` runs the broker's checks and re-risks the book; `exec_place` takes only the
  single-use token from that preview, and the guard hook asks you first. Real-money routing is blocked from Claude.

## What it covers

| Desk | What you get |
|---|---|
| **Brief** | Book, overnight moves, a cross-asset macro board, CFTC positioning with crowding percentiles, ETF flows, crypto funding, DVOL and open interest, and an event calendar that names its sources and gaps. |
| **Risk** | 1-day VaR and ES that backtest themselves (Kupiec, Christoffersen, Basel zone) and pick the model; options revalued in full; gap risk at ±1–3 ATR; seven crisis replays, held and rolled; factor scenarios with their fit; hedges that fit the rules. |
| **Options and futures** | Chains, smiles and surfaces (Deribit, US equities), futures curves with basis and carry, payoffs and greeks, package tickets, paper options with margin and expiry settlement. |
| **Research** | Backtest, optimise, walk-forward and CPCV with the Deflated Sharpe as the headline, a trial ledger across sessions, alpha against buy-and-hold, cost sensitivity that only gets worse with cost, and runs that replay bit for bit. |
| **Execution** | Order type and algo from size against daily volume, TWAP and VWAP, square-root market impact, transaction-cost analysis, a broker bridge to Alpaca and OANDA paper accounts with limits, reconciliation and a kill switch. |
| **Review** | Journal with R-multiples and option packages, stats, readiness checks, benchmark alpha, Fama–French attribution, tax lots, and the desk's calls scored with a Brier score. |

Markets: crypto (Binance, Bybit, OKX, Deribit), FX, metals, US stocks and ETFs, commodities and the Pakistan Stock
Exchange. See [data sources](docs/reference/data-sources.md) for what each feed covers and where it falls short.

<div align="center">
<br />
<img src="docs/assets/chart.png" alt="The Chart screen: a BTC/USDT 4-hour chart with the watchlist and an order ticket sized by risk with a stop and target" width="1000" />
<br /><br />
</div>

## FAQ

<details>
<summary><strong>Is it really free?</strong></summary>

Yes. Every feed it needs is free and needs no key. Free OANDA and Alpaca paper keys add broker-grade FX quotes and a
paper broker to mirror fills against; a free TradingView login adds longer intraday history. Where only paid data
could close a gap, such as a historical option tape, the tool labels the gap instead of guessing.
See [data sources](docs/reference/data-sources.md).

</details>

<details>
<summary><strong>Can it trade real money?</strong></summary>

Not from Claude. Every order Claude places is a paper order in the local simulator. The broker bridge connects to
Alpaca and OANDA **paper** accounts; real-money endpoints need `TRADER_ROUTE_LIVE=1` set by you, and the desk guard
blocks Claude from switching routing on, loosening limits or re-arming the kill switch. See [safety](docs/reference/safety.md).

</details>

<details>
<summary><strong>Do I need the repo, or just the plugin?</strong></summary>

Both. The plugin gives Claude the skills, hooks and MCP server; the MCP tools are a client of the Trader server, which
runs from the repo on your machine. Set `TRADER_URL` if the server runs elsewhere.

</details>

<details>
<summary><strong>Why should I trust the numbers?</strong></summary>

You shouldn't, until you check them, and the tool makes that possible. Every result names its source and as-of time.
VaR shows its own backtest. A research verdict shows the trial count it was deflated against and a replay hash. A
fallback feed, a synthetic spread, a short data range or a weak factor fit is flagged where the number appears.
See [provenance](docs/reference/provenance.md) and [known limits](docs/reference/limits.md).

</details>

<details>
<summary><strong>Does it send my data anywhere?</strong></summary>

The server binds to `127.0.0.1` and keeps accounts, trades and research runs in a local SQLite database. It fetches
market data from public endpoints. Claude receives the tool results, and its model provider has its own data policy.

</details>

<details>
<summary><strong>What if I hit a bug?</strong></summary>

Pull the latest `main`, run `npm install`, restart the server and Claude Code, and retry. If it persists,
[open an issue](https://github.com/muneebhashone/the-trader/issues) with the tool or skill, what you asked, the number
you think is wrong and how you checked it.

</details>

## Documentation

Start with [the documentation index](docs/README.md). The most used pages:

- [Installation](docs/getting-started/installation.md): requirements, optional keys, ports, update and uninstall.
- [Claude Code setup](docs/getting-started/claude-code.md): the plugin, skills, hooks and prompts to try.
- [A morning on the desk](docs/TESTER-GUIDE.md): a two-hour professional walkthrough with a scripted book.
- [The Desk screen](docs/guides/desk-screen.md) and [the Chart screen](docs/guides/charts-and-trading.md).
- [MCP tool catalog](docs/reference/mcp-tools.md): all 56 tools, generated from the code.
- [Safety](docs/reference/safety.md) and [known limits](docs/reference/limits.md).

## Contributing

Bug reports with a specific wrong number are the most useful thing you can send. For code, see
[CONTRIBUTING.md](CONTRIBUTING.md): the checks every change passes, how the plugin is built, and where things live.
[docs/THE-BAR.md](docs/THE-BAR.md) is the standard the project holds itself to.
Please follow the [code of conduct](CODE_OF_CONDUCT.md), and report security problems privately as
[SECURITY.md](SECURITY.md) describes. Release notes are in the [changelog](CHANGELOG.md).

## License

[MIT](LICENSE). Market data belongs to its publishers and is used under their terms; the TradingView feed goes through
the unofficial community client `@mathieuc/tradingview` and can be turned off with `TRADER_NO_TRADINGVIEW=1`.
