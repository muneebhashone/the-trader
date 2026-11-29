---
name: post-mortem
description: Daily or weekly post-mortem for a professional trader in The Trader. Use when the user says "post-mortem", "review my day/week", "how did I do", "end of day", "weekly review", or "what am I doing wrong". Splits P&L into setup, cost, factor exposure and luck, checks the desk's calls and calibration, and writes the review with the one change to make next.
---

# Post-mortem

## Folders

Say both paths in the first lines of the reply.

- The server scores calls from `desk_snapshot.deskDir`. Write `calls.json`, `views.json`, `lessons.md`, `macro.md` and dossiers there.
- Reports stay in the project folder `bridge/desk/reports/`.
- When the snapshot has no `deskDir`, resolve the folder in this order: `TRADER_ROOT`, otherwise `CLAUDE_PLUGIN_DATA`, otherwise this repo's coach desk only when the current working directory is this repo, otherwise `~/.the-trader`. Under that root, use `.claude/skills/trading-coach/desk` when it already contains `lessons.md` or `calls.json`; otherwise `<root>/bridge/desk`. Do not use this repo's coach desk from any other folder. `desk_snapshot.deskSource` names the root that was scored. When `TRADER_ROOT` and `CLAUDE_PLUGIN_DATA` name the same folder, `deskSource` is `TRADER_ROOT`. Fields, types, status values and how a call is scored: `../trading-coach/schemas/desk.schema.json`.
- If that path and `deskDir` differ, write calls and views to `deskDir` and say so.

Output: `bridge/desk/reports/<YYYY-MM-DD>-postmortem-<day|week>.md` and a 5-line summary in chat. Desk tone: direct, specific, no consolation.

## Steps
1. **What happened:** `journal_trades` for the period (closed and open) and `journal_stats` with `days`: net P&L, trades, win rate, expectancy in R, profit factor, max drawdown, rule breaches, mistake flags (no stop, moved stop, oversize, revenge size).
1b. **Options and resets:** Read the `kind: options-package` rows in `journal_trades` for each structure's entry premium, entry max-loss R, realised and marked P&L, and fees. Use `allRuns: true` across a reset and group the rows by run. `journal_stats.options` (package count, entry max-loss R, realised and marked P&L, closed-package expectancy and MAE/MFE where historical marks exist; disclose unknown excursions and incomplete fill history, and resolve held rule breaches first; realised, fees, fills since the last reset, and the greeks attribution of each open leg: delta / gamma / vega / theta / residual; legs anchored at `first-mark` cover only the time since `since`), `journal_tca.options` (spread paid vs mid + fees as % of premium). If `journal_stats.lastReset` falls in the period, report its `runPnl`: money made or lost before the reset is still the period's result, even though equity restarted.
2. **Where the money came from:** group by setup (from trade notes), symbol, side and hour. Expectancy and count per group; groups with fewer than 30 trades are "too few to tell".
3. **What it cost:** `journal_tca`: total implementation shortfall split into delay, half-spread, impact and fees, as bp and as a % of gross P&L. Name the most expensive habit (market orders into wide spreads, chasing, trading the open).
4. **Was it skill or beta:** for a week or longer, `journal_benchmark` (alpha with its t-stat, beta) and `journal_attribution` (FF5 + momentum). A t-stat under 2 is "not distinguishable from zero"; say it.
5. **Luck check:** the bootstrap CI of expectancy in `journal_stats.readiness`. If it straddles zero, the period proves nothing either way.
6. **Execution quality vs plan:** for each loser, did it hit the planned stop, or gap through it? MAE/MFE: winners cut early (MFE ≫ exit) or losers held past the stop.
7. **The desk's calls:** `desk_snapshot`: calls resolved this period, hit rate vs stated probabilities, Brier. Append one line per miss that teaches something to `lessons.md` in `deskDir`. When the snapshot did not answer, resolve the data root in this order: `TRADER_ROOT`, otherwise `CLAUDE_PLUGIN_DATA`, otherwise this repo's coach desk only when the current working directory is this repo, otherwise `~/.the-trader`. Under that root, use `.claude/skills/trading-coach/desk` when it already contains `lessons.md` or `calls.json`; otherwise `<root>/bridge/desk`. Do not use this repo's coach desk from any other folder. `desk_snapshot.deskSource` names the root that was scored. If `lessons.md` is missing, create it there and continue. Never fail the review because the file was absent. Note a `feeds.mismatch` on any call you cite.

## Review layout
```
# Post-mortem — <period>
Result: net $X (Y R) · N trades · win% · expectancy R (95% CI lo..hi) · PF · max DD
Options: <packages, closed expectancy R, realised + marked P&L, entry risk, MAE/MFE or unknown, held rule breaches>
By setup: <setup: n, expectancy R, $>   (n < 30 marked)
Costs: shortfall $C = Z% of gross · delay/spread/impact/fees · worst habit
Skill vs beta: alpha (t) · beta · factor loadings   (week+ only)
Mistakes: <flagged trades, $ cost of each class>
Calls: <resolved, hits vs expected, Brier>
Keep doing: <1> · Stop doing: <1> · The one change for next period: <1, measurable>
```
