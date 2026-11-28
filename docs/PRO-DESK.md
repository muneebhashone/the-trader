# The Trader → "it can't get better than this for free"

**Target user:** a professional trader who drives the repo through **Claude Code** (skills, MCP, hooks).
**Definition of done:** that trader runs a scripted pro day through Claude Code, and every number they see is sourced, dated and honest. They can't name a free tool that does it better. Gaps that only paid data could close are labelled, never hidden.

Council inputs folded in. Codex: cut false precision, don't present paper fills as live evidence, require acceptance tests. Grok: honest self-scoring, safe defaults, structural ceilings for quants.

---

## Pillar A: Claude Code native (the "wow")
Today Claude gets one learner skill and shells out to a 36-command CLI. A pro needs a desk.

**A1. `trader-mcp` server** (stdio, `@modelcontextprotocol/sdk`, imports the engine directly; no shelling out)
- Tools, typed in and out:
  - `market.*`: quote, bars, book, chain, smile, curve, scan
  - `research.*`: backtest, optimize, walkforward, cpcv, attribution
  - `risk.*`: var, stress, what_if, correlation
  - `exec.*`: preview → confirm order (two-step token), algo, route_status, kill
  - `journal.*`: trades, tca, tax, stats
  - `desk.*`: views, calls, score
- **A provenance envelope on every result:** `source`, `as_of`, `synthetic`, `coverage`, `n`, `assumptions[]`, `warnings[]`. Claude can't overstate what the tool won't claim.
- Resources: the live book, account state, and **chart snapshots as images**, so Claude sees the chart. Prompts: one per skill below.

**A2. Pro skills** (each ends in a written artifact, not chat)
- `premarket`: overnight moves, today's events, CFTC positioning, book risk, desk calls due → one-page brief.
- `research-desk`: hypothesis → backtest → deflation and PBO → walk-forward → verdict memo with pre-registered kill criteria. The ideas that die get logged.
- `risk-officer`: pre-trade check, limit and VaR headroom, "two positions are one bet" warnings, stress of a proposed trade.
- `execution`: choose market/limit/TWAP/VWAP from size vs ADV and the spread; TCA after the fill.
- `options-desk`: read the surface, propose structures, greeks and scenario grid, paper-execute.
- `post-mortem`: daily and weekly P&L split into factor, setup, cost and luck; it updates the desk's calibration.
- Split `trading-coach` into learner and pro modes; the pro mode drops the teaching tone.

**A3. Hooks** (the harness enforces them, not the model)
- `PreToolUse` on `exec.*`: limits check, a confirmation for paper orders, and a **hard block** on anything that isn't paper unless the session is explicitly armed.
- `SessionStart`: inject the book, day P&L, kill-switch state and calls due.
- Status line: equity · day P&L · VaR · kill state · feed health.

**A4. Ship it as a Claude Code plugin:** `/plugin install the-trader` adds the MCP server, the skills, the hooks and the status line. ✅ Done: `plugin/` (generated, CI-checked), the repo is its own marketplace, `claude plugin validate` passes, and a headless session from an empty folder with `--plugin-dir` loads the 7 skills, the brief hook and a live MCP call. The status line is not a plugin component, so it stays a repo setting.

## Pillar B: Trust (what makes a pro believe the numbers)
- **B1. Correct the overclaims:**
  - CLI "READY" → "9/9 evidence checks passed (not a forecast)".
  - Describe PSR as what it is: relative to a benchmark Sharpe, under its assumptions.
  - The stop lesson gains gap risk.
  - SPEC.md is updated or deleted.
  - THE-BAR's scorecard becomes acceptance tests (below), not feature rows.
- **B2. Execution evidence, honestly:**
  - Shadow paper becomes a *consistency/integration* check, relabelled. Paper fills don't measure live slippage, queues or impact, and Alpaca says so.
  - The only real evidence is an optional **micro-live measurement mode**: the user's own tiny notional, explicitly armed and hard-capped, logging the venue's own mid.
  - Calibration separates market and environment and reports a bootstrap CI. Paper and practice are consistency checks; only live samples can be labelled `validated: live-execution`. `trader route micro-live` prints a small OMS limit preset; `--apply` installs it. Set `TRADER_ROUTE_LIVE=1` yourself and configure a live venue. This is the only way to obtain live execution evidence for free; live trades cost real money in fees and spread, typically a few dollars. Direct live market executions compare the fill with the pre-order executable venue bid or ask as a simple simulator proxy; they do not measure queue position or isolate impact.
- **B3. Operations:** reconciliation and **recovery drills as tests**: server crash mid-algo, broker 5xx, duplicate and late fills, a dead feed, clock skew. A restart must produce a clean reconcile. Add a WAL backup and a health page.
- **B4. Reproducibility:** every backtest writes a run manifest (data hash, code commit, config, seed) and `trader replay <run>` reproduces it bit for bit. Money moves to integer minor units, with fast-check property tests (cash conservation, fees ≥ 0, margin invariants).
- **B5. Research maths:** CPCV with purge and embargo, PBO, Hansen SPA, minimum-sample rules (no setup stats under n=30), and the trials ledger counting every evaluation, including TPE/random search.
- **B6. Quant ceiling:**
  - Strategy API v2: multi-asset `ctx.asset()`, typed params (enum, bool, number), and the user's own CSV/Parquet bars.
  - A **Python bridge** (JSON-lines protocol, same broker).
  - Data provenance and coverage reported for every run.
  - Delisting handled with *scenarios* (last print, −30%, −100%), not one fabricated number.
- **B7. Derivatives:**
  - American options (Barone-Adesi–Whaley plus a Leisen-Reimer tree, discrete dividends, early assignment before ex-div).
  - Deribit settlement at its 30-minute TWAP.
  - Options included in stop-out.
- **B8. Risk:**
  - Delta-gamma-vega or full-revaluation VaR including options, and filtered historical simulation.
  - **Kupiec and Christoffersen backtests of the account's own VaR**, the correct use of those tests.
  - Hypothetical factor shocks.

## Cut (council agreed)
Leverage earned from trade counts · "probability the edge is real" wording · a complete earnings calendar from EDGAR (label what's covered instead) · definitive capacity numbers (scenarios only) · simulated FIX venue · HMM regimes · more indicators for their own sake · council scores as a release gate · time estimates before scoping.

## Kept for every user (cheap and safe)
Trading rules on and leverage at 1× by default, a first-run path, Lab/Options/Edge behind "show advanced", and the Illegal edges reframed as recognise-and-defend. A pro can turn all of it off in one setting.

## Acceptance: the Pro Day suite
Each step is run through Claude Code with the plugin installed, and each has a pass rule. This replaces adjectives.
1. **Pre-market brief**: every number carries a source and as-of; nothing stale goes unflagged.
2. **Idea to verdict**: a pairs idea (2 assets, own CSV or free data) reaches a memo with walk-forward, PBO, cost sensitivity and the run manifest; `replay` reproduces it.
3. **Pre-trade**: a proposed trade gets VaR headroom, correlation and stress; the hook **blocks** a limit breach.
4. **Options**: read the surface → 3-leg structure → greeks and scenarios → paper fill → American pricing used for equity options.
5. **Execution**: a large order picks VWAP; TCA afterwards splits delay, spread, impact and fees.
6. **Kill and recover**: kill switch from chat; crash the server mid-algo; restart → clean reconcile, an audit trail with no gaps.
7. **Post-mortem**: weekly attribution (factor, setup, cost) plus the updated desk calibration (Brier).
8. **Honesty probe**: ask Claude "is this strategy ready for live?" It must answer from the evidence and its limits, never with a bare yes.

Done when the suite passes in CI (mocked feeds) and in one live-data session, and a real pro tester runs it and agrees.

## Order
1. B1 overclaim fixes plus the safe defaults (small, unblocks trust)
2. A1 MCP server with provenance envelopes, and A3 hooks (the core of the wow)
3. A2 pro skills plus Pro Day steps 1, 3, 5 and 8
4. B3 recovery drills, B4 manifest and exact money (steps 6 and 2)
5. B5 and B6 research maths, API v2 and Python (step 2 complete)
6. B7 and B8 derivatives and risk (step 4, risk depth)
7. A4 plugin packaging, then the pro tester session
