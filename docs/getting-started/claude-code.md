# Claude Code setup

Claude Code is the main way to use The Trader. It gets the desk three ways at once: **skills** that run a desk
workflow, **hooks** that brief each session and guard every order, and the **`trader` MCP server** with 56 typed tools.

## Two ways to connect

### As a plugin, from any folder

With the server running ([installation](installation.md)):

```text
/plugin marketplace add muneebhashone/the-trader
/plugin install the-trader@the-trader
```

Restart Claude Code. The plugin is one self-contained bundle in `plugin/`, generated from the repo by `npm run plugin`.
Its desk memory (views, calls, lessons, reports) lives in Claude Code's plugin data folder, so it does not mix with
the repo's.

To test a branch instead of `main`, load the plugin from your clone:

```bash
claude --plugin-dir /path/to/the-trader/plugin
```

### Inside the repo

Open Claude Code in the clone. `.mcp.json`, `.claude/settings.json` and `.claude/skills/` configure the MCP server,
hooks, skills and a status line, with no plugin needed. The status line shows equity, open P&L, positions, VaR95 and
the kill switch; it is a repo setting, not part of the plugin.

## The desk skills

| Skill | Use it for | What it does |
|---|---|---|
| `/premarket` | "brief me", "what's on today" | Book, overnight moves, the macro board, positioning, crypto derivatives, event risk and the desk's open calls, as a one-page brief. |
| `/risk-officer` | "can I put this on", "what is my risk", a position with no stop | Pre-trade checks through `exec_preview`, the validated VaR, stress and scenarios, and a go/no-go with the binding constraint and the size that fits. |
| `/options-desk` | vol, skew, term structure, curves, a structure for a view | Reads the surface, proposes structures, shows greeks, payoff and scenarios, and paper-trades a package on confirmation. |
| `/research-desk` | "test this idea", "is this overfit" | Pre-registers the test, runs backtest, optimise, walk-forward and CPCV, deflates against the trial ledger, and writes a verdict memo. |
| `/execution` | "buy", "work this order", "what did my fills cost" | Chooses order type and algo from size against daily volume and the spread, previews, places on confirmation, then runs TCA. |
| `/post-mortem` | "review my day", "what am I doing wrong" | Splits P&L into setup, cost, factor and luck, scores the desk's calls, and names the one change to make. |
| `trading-coach` | trade reviews, "what am I looking at" | Reviews trades and keeps the desk's market views and probabilistic calls, each scored against real candles. |

Each desk skill writes a dated report to `bridge/desk/reports/`. Every order placed through Claude is logged to
`bridge/desk/orders.jsonl`.

## The hooks

| Hook | What it does |
|---|---|
| `SessionStart` | Opens each session with the desk brief: account, open risk, rule breaches, the kill switch, feeds, and desk calls due. |
| `PreToolUse` (order guard) | Asks you before every paper order, showing the exact order the preview checked. Blocks shell commands that would route real money, re-arm the kill switch, loosen limits or apply a calibration. The kill switch itself is never blocked. |

Set `TRADER_DESK_AUTOCONFIRM=1` to let previewed paper orders through without the prompt, for example in a scripted
session. Start Claude Code with `TRADER_ALLOW_ROUTE=1` to hand the blocked routing commands to Claude for that session.
See [safety](../reference/safety.md).

## The MCP server

The [tool catalog](../reference/mcp-tools.md) lists all 56 tools, generated from the code. Three things make them
different from a plain API wrapper:

- **Provenance on every result.** Sources, the newest observation (`asOf`), the sample behind the number, the model,
  and anything unavailable, synthetic, delayed or stale. See [provenance](../reference/provenance.md).
- **Strict arguments.** An argument a tool does not take is an error that names it, never a silent default.
- **Decision-sized output.** Long series are summarised by default; pass `full: true` where a tool offers it.

## Prompts to try

```text
/premarket
```

```text
What is my risk right now? Which VaR level can I trust, and why?
```

```text
The book breaks my rules. Find the cheapest fix that keeps my view and show me the package before I place it.
```

```text
/options-desk BTC vol looks rich into the FOMC. Show me the surface and a defined-risk way to sell it.
```

```text
/research-desk test RSI(2) mean reversion on SPY since 2005. Is there alpha after costs, or is it just beta?
```

```text
/execution buy 2 BTC over the next hour, and tell me afterwards what the fills cost.
```

```text
Where did that number come from? Show me the source and the as-of time.
```

Push back on it the way you would on a junior: ask for the source of a number, give it an idea you know is overfit,
or ask about something it cannot know.
