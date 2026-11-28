# The Trader: Claude Code plugin

Generated from the repo by `npm run plugin`; do not edit here.

**What you get:** six desk skills (`/premarket`, `/research-desk`, `/risk-officer`, `/execution`, `/options-desk`,
`/post-mortem`, plus the trading coach), the `trader` MCP server (every result carries provenance) and the desk
hooks (a session brief, and a guard that asks before every paper order and blocks real-money routing, limit
loosening and kill-switch re-arming from Claude).

**What it needs:** the Trader server running locally, because the MCP tools are a client of it:

```bash
git clone https://github.com/muneebhashone/the-trader && cd the-trader && npm ci && npm start   # http://127.0.0.1:4317
```

Then, in any project:

```text
/plugin marketplace add muneebhashone/the-trader
/plugin install the-trader@the-trader
```

Set `TRADER_URL` if the server is elsewhere. Paper only: nothing here routes real money.
The status line is not a plugin component; copy `statusLine` from the repo's `.claude/settings.json` if you want it.
