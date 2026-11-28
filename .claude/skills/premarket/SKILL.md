---
name: premarket
description: Pre-market / pre-session desk brief for a professional trader in The Trader. Use when the user says "premarket", "brief me", "morning brief", "what's on today", "set me up for the session", or starts a trading day. Pulls the book, overnight moves, macro board, positioning, event risk and the desk's open calls through the trader MCP tools and writes a one-page brief.
---

# Pre-market brief

Output: a one-page brief the trader can read in two minutes, saved to `bridge/desk/reports/<YYYY-MM-DD>-premarket.md` and summarised in chat (5 lines max). Desk tone: terse, numbers first, no teaching.

## Rules
- **Every number carries its source and as-of time** from the tool's `provenance` block. If a quote is `stale`, `delayed` or has a `syntheticSpread`, say so next to the number. A closed market is "closed since <time>", never presented as live.
- No forecasts without a probability, a level that proves it wrong, and a deadline. Calls go in the desk (`desk_snapshot` shows the scored ones); don't invent a track record.
- If `market_feeds` shows a provider down or data older than a few minutes during market hours, put that at the very top.

## Steps (run the independent calls in parallel)
1. **Book:** `account_state`, `risk_book` (VaR95/ES, tail contributors, "two positions are one bet" warnings), `exec_algos`, `deriv_book` if options are held. Flag positions without a stop and any position whose loss to its stop exceeds 1% of equity.
2. **Tape:** `market_scan` (the watchlist by absolute move), `market_macro` (DXY, US2Y/10Y and 2s10s, VIX, SPX/NDX, gold, oil, BTC), `market_feeds`.
3. **Positioning and plumbing:** run `npm run -s trader -- edge-live --json` for CFTC crowding percentiles, the Reg SHO threshold list and fails-to-deliver against the watchlist. Cite the report date (CFTC is Tuesday data published Friday).
4. **Event risk:** call `market_events` for the active book and next 14 days. Flag today's macro releases and central-bank decisions (FOMC, BoJ, ECB, BoE) and earnings for held names, and events within each held option's life (extend `to` to the latest expiry). Report estimated dates, source coverage, stale schedule constants, dated fallbacks and outages; never imply coverage you don't have.
5. **Desk calls:** `desk_snapshot`: open calls, those due within 48h, and the Brier score.
6. **Vol:** for held or watched optionable names, `deriv_surface` (ATM IV, 25Δ RR, the expected move to the nearest expiry).

## Brief layout
```
# Pre-market — <date, time PKT / NY>
Feeds: <ok | issues>
Book: equity $X · open P&L · VaR95 $Y (Z% eq) · ES97.5 · largest tail contributor
Positions: <symbol side size, P&L, stop, risk-to-stop % eq>  (flag NO STOP)
Overnight: <top movers with % and source/as-of>
Macro: <one line each: rates, dollar, vol, equities, commodities, crypto>
Positioning: <crowded longs/shorts with percentile + report date>
Events today: <known> · Unknown/not covered: <…>
Desk calls due: <claim, prob, target, invalidation, deadline, progress>
Plan: <3 bullets max: what would make you add, cut or do nothing>
```
End with the file path.
