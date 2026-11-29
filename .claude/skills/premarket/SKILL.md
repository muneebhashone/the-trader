---
name: premarket
description: Pre-market / pre-session desk brief for a professional trader in The Trader. Use when the user says "premarket", "brief me", "morning brief", "what's on today", "set me up for the session", or starts a trading day. Pulls the book, overnight moves, macro board, positioning, event risk and the desk's open calls through the trader MCP tools and writes a one-page brief.
---

# Pre-market brief

## Folders

Say both paths in the first lines of the reply.

- The server scores calls from `desk_snapshot.deskDir`. Write `calls.json`, `views.json`, `lessons.md`, `macro.md` and dossiers there.
- Reports stay in the project folder `bridge/desk/reports/`.
- When the snapshot has no `deskDir`, resolve the folder in this order: `TRADER_ROOT`, otherwise `CLAUDE_PLUGIN_DATA`, otherwise this repo's coach desk only when the current working directory is this repo, otherwise `~/.the-trader`. Under that root, use `.claude/skills/trading-coach/desk` when it already contains `lessons.md` or `calls.json`; otherwise `<root>/bridge/desk`. Do not use this repo's coach desk from any other folder. `desk_snapshot.deskSource` names the root that was scored. When `TRADER_ROOT` and `CLAUDE_PLUGIN_DATA` name the same folder, `deskSource` is `TRADER_ROOT`. Fields, types, status values and how a call is scored: `../trading-coach/schemas/desk.schema.json`.
- If that path and `deskDir` differ, write calls and views to `deskDir` and say so.

Output: a one-page brief the trader can read in two minutes, saved to `bridge/desk/reports/<YYYY-MM-DD>-premarket.md` and summarised in chat (5 lines max). Desk tone: terse, numbers first, no teaching.

## Rules
- **Every number carries its source and as-of time** from the tool's `provenance` block. If a quote is `stale`, `delayed` or has a `syntheticSpread`, say so next to the number. A closed market is "closed since <time>", never presented as live.
- No forecasts without a probability, a level that proves it wrong, and a deadline. Calls go in the desk (`desk_snapshot` shows the scored ones); don't invent a track record.
- If `market_feeds` shows a provider down or data older than a few minutes during market hours, put that at the very top. An instrument listed as unavailable (the venue does not offer it) is not a provider outage: say it once and keep going.
- `account_state.mode` is the label. `paper (live market data)` is the paper book on live prices. `replay` is the historical book. `storedMode` `live` is that paper book. Never call it real money.

## Steps (run the independent calls in parallel)
1. **Book:** `account_state`, `risk_book` (VaR95/ES, tail contributors, "two positions are one bet" warnings), `exec_algos`, `deriv_book` if options are held. Use `modeLabel` (or `account.mode`, which is already the label). Flag positions without a stop and any position whose loss to its stop exceeds 1% of equity. A silent quote stream and a REST outage are separate. Use the venue and transport on each print, and report any failover.
2. **Tape:** `market_scan` (the watchlist by absolute move), `market_macro` (DXY, US2Y/10Y and 2s10s, VIX, SPX/NDX, gold, oil, BTC), `market_feeds`. `changePct` on both is percent (`changeUnit`). Macro `changeBasis` is the previous daily close (TradingView session). Scan `changeBasis` is 24h rolling on crypto venues and the previous daily close otherwise. A scan row with `closedMarket` is shut: say `closedSince` (the last session close) and do not quote `ageSec`. `wideSpread` is not a tradable price. The row `unit` on the macro board is the level (yields are already in percent), not the change.
3. **Positioning and plumbing:** `market_positioning` (public sources, no credentials, works from any folder). Read `relevant` first. That is the book's underlyings and the watchlist, in full. Pass `relevantTo` only to override that default. `other` is a count and one line per feed, not the full rows: a crypto-only book does not carry the PSX snapshot, the Reg SHO list or fails-to-deliver. The note on `other` says those rows come back when their symbols are passed as `relevantTo`. Cite `cot.freshness.status` and `cot.freshness.note` (Tuesday data, normally released Friday 15:30 America/New_York; a federal holiday such as Thanksgiving delays the release). When the book or the watchlist has crypto, cite the TFF rows for CME bitcoin and ether (asset managers, leveraged funds, dealers) with the same percentile treatment as COT. Spot ETF net flows are US$ millions on `etfFlows` (source and as-of on the table). A negative number is an outflow. Pass `refresh: true` only when the 6h cache is too old for the session.
4. **Event risk:** call `market_events` for the active book and next 14 days. Flag today's macro releases and central-bank decisions (FOMC statement 14:00 America/New_York and the press conference 14:30, BoJ's estimated midday Tokyo window, ECB, BoE, OPEC ministerial when listed), Deribit listing/delisting/maintenance/settlement announcements, token unlocks, and index rebalances (the 16:00 America/New_York stamp is a cash-close convention), plus earnings for held names and events within each held option's life (extend `to` to the latest expiry). Report estimated dates, source coverage, stale schedule constants, dated fallbacks and outages; never imply coverage you don't have. Read `coverage` to see whether BLS, the FRED API, the FRED public calendar, Deribit announcements, the unlock page, or a dated snapshot answered. FOMC, ECB, BoJ and BoE are the live official page when that row is `answered`, and the dated constants when it is `fallback`. A FRED last-good row is `answered` and names its age. A Deribit announcement uses the effective time from the title or body when one is named (`publishedAt` stays the publication); otherwise the time is the publication.
5. **Desk calls:** `desk_snapshot`: open calls, those due within 48h, and the Brier score. The snapshot is the server's read of `deskDir`. For each open call, read `feeds`: the feed that scored it, the board's feed, and `mismatch`. Say so when the venues differ (spread or basis). Write new calls into `deskDir`.
6. **Desk versus the board, before the brief repeats any desk claim.** `desk_snapshot.contradictions` is this check already done: each row is a claim, the file and view it came from, the board value, and as-of. The session brief prints `Desk contradictions:` from that array. An empty array means the parser found none. It ignores past prints that carry their own date, and targets, invalidations and stops. Open views and calls come from `desk_snapshot` (`views[].summary`, `views[].flip`, `calls[].claim`, `calls[].reasoning`). Read `macro.md` and `<asset>.md` from `deskDir`. The snapshot does not include those files. When the snapshot did not answer, resolve the data root in this order: `TRADER_ROOT`, otherwise `CLAUDE_PLUGIN_DATA`, otherwise this repo's coach desk only when the current working directory is this repo, otherwise `~/.the-trader`. Under that root, use `.claude/skills/trading-coach/desk` when it already contains `lessons.md` or `calls.json`; otherwise `<root>/bridge/desk`. Do not use this repo's coach desk from any other folder. `desk_snapshot.deskSource` names the root that was scored. If `macro.md`, `lessons.md`, `README.md`, `views.json` or `calls.json` are missing, create them in that folder and continue. Never fail the brief because they were absent.
   - **Numeric claims.** Check every sentence that says where the market is now. Map it to `market_macro` rows (`US10Y`, `US02Y`, `DXY`, `VIX`, `SPX500`, `NAS100`, `XAUUSD`, `USOIL`, `USDJPY`, `BTCUSDT`, `BTC.D`; use `last`). A name the macro board does not list comes from `market_quotes`. "above X" is contradicted when `last` is less than or equal to X. "below X" is contradicted when `last` is greater than or equal to X. Example: a view says "US 10y above 5%" and `US10Y.last` is 4.94. A past print with its own date ("5.15% on Nov 13") stays a past print. Targets, invalidations, stops, and levels the text says price still has to reach are conditions. Do not flag those.
   - **Event dates.** Collect dates tied to the same event (FOMC, CPI, jobs, PCE, GDP, BoJ, ECB, BoE, OPEC / ONOMM / JMMC) across views, calls, `macro.md` and dossiers. Date-only mentions one calendar day apart are not a conflict (a US evening event is the next morning in Pakistan). "Dec 10 00:00 PKT" and "Dec 9 14:00 America/New_York" are the same FOMC instant. Flag only when both texts carry clocks that are different instants, the dates are more than one day apart, or the date matches the `market_events` instant in neither UTC, New York, nor Asia/Karachi. The brief uses `market_events` for the schedule and says the desk files disagree.
   - Put each flag on the `Contradictions` line with the claim, the file or view it came from, and the board or calendar value plus its provenance. Do not repeat a contradicted claim as fact.
7. **Vol:** for held or watched optionable names, `deriv_surface` (ATM IV, 25Δ RR, the expected move to the nearest expiry). Say `excluded` when suspect points were left out, and quote `realized.ivRv` with its source and as-of when the bars are there.

## Brief layout
```
# Pre-market — <date, time PKT / NY>
Feeds: <ok | issues>
Book: <paper (live market data) | replay> · equity $X · open P&L · VaR95 $Y (Z% eq) · ES97.5 · largest tail contributor
Positions: <symbol side size, P&L, stop, risk-to-stop % eq>  (flag NO STOP)
Overnight: <top movers with % and source/as-of>
Macro: <one line each: rates, dollar, vol, equities, commodities, crypto>
Positioning: <relevant crowded names, percentile, freshness status and report date; TFF and ETF flows when the book has crypto>
Events today: <known> · Unknown/not covered: <…>
Contradictions: <claim vs board, or desk dates that disagree> or none
Desk calls due: <claim, prob, target, invalidation, deadline, progress>
Plan: <3 bullets max: what would make you add, cut or do nothing>
```
End with the file path.
