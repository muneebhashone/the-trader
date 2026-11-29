# Contributing

Thanks for helping. The most useful contribution is a **specific number you think is wrong**, with how you checked it.

## Reporting a bug

[Open an issue](https://github.com/muneebhashone/the-trader/issues) with:

- the tool, skill, command or screen;
- what you asked or ran;
- what it returned, and the `provenance` block if it came from an MCP tool;
- what you expected, and how you checked it (another source, a calculation, the CLI).

Pull the latest `main` and run `npm install` first: it may already be fixed.

## Development setup

```bash
git clone https://github.com/muneebhashone/the-trader.git
cd the-trader
npm install
npm run dev
```

## Checks every change passes

CI runs these on every pull request. Run them before you push:

```bash
npm run typecheck              # every workspace
npm run plugin                 # rebuild plugin/ from the repo
npm run plugin:check           # fails if plugin/ is stale
npm run docs:tools             # regenerate docs/reference/mcp-tools.md
npm run docs:tools -- --check  # fails if the catalog is stale
npm test                       # vitest
npm run build                  # the web app
```

`plugin/` and `docs/reference/mcp-tools.md` are generated: edit their sources (`.claude/`, `apps/mcp/src/`) and
rebuild, never the generated files.

## Ground rules

- **Free only.** Nothing may need a paid feed, API tier or service. A gap only paid data could close stays, labelled.
- **Never flatter.** A number about a strategy or a book is the honest one: after costs, after luck deflation, out of
  sample, with its source and as-of time. A missing assumption is a warning, not a silent default.
- **Paper by default.** Nothing may route real money from a Claude session, loosen limits or re-arm the kill switch
  without a human.
- **Tests with fixes.** A bug fix comes with a test that fails without it.
- **No user data in commits.** `data/`, `bridge/`, `.env` and the desk memory files
  (`.claude/skills/trading-coach/desk/*.json`, `*.md`) stay local.

[docs/THE-BAR.md](docs/THE-BAR.md) is the full standard, as runnable checks.

## Where things live

See [configuration](docs/reference/configuration.md#where-things-live).
