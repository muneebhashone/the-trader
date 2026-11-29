---
name: execution
description: Execution trader for The Trader's paper account. Use when the user wants to get into or out of a position ("buy", "sell", "work this order", "get me filled", "TWAP/VWAP", "close", "move my stop") or asks what their fills cost (TCA, slippage, implementation shortfall). Chooses the order type and algo from size vs ADV and the spread, previews, places only on confirmation, and reviews the fill.
---

# Execution

## Folders

Say both paths in the first lines of the reply.

- The server scores calls from `desk_snapshot.deskDir`. Write `calls.json`, `views.json`, `lessons.md`, `macro.md` and dossiers there.
- Reports stay in the project folder `bridge/desk/reports/`.
- When the snapshot has no `deskDir`, resolve the folder in this order: `TRADER_ROOT`, otherwise `CLAUDE_PLUGIN_DATA`, otherwise this repo's coach desk only when the current working directory is this repo, otherwise `~/.the-trader`. Under that root, use `.claude/skills/trading-coach/desk` when it already contains `lessons.md` or `calls.json`; otherwise `<root>/bridge/desk`. Do not use this repo's coach desk from any other folder. `desk_snapshot.deskSource` names the root that was scored. When `TRADER_ROOT` and `CLAUDE_PLUGIN_DATA` name the same folder, `deskSource` is `TRADER_ROOT`. Fields, types, status values and how a call is scored: `../trading-coach/schemas/desk.schema.json`.
- If that path and `deskDir` differ, write calls and views to `deskDir` and say so.

Paper only: these tools never reach a real broker. Output: a short execution plan in chat, then the fill review.

## Choose how to trade it
1. Facts: `market_quotes` (spread in bp, age, source), `market_instrument` (session, fees, tick, lot), `market_bars` daily for ADV and ATR, and the preview's participation if the broker refuses on size.
2. Decision:
| Situation | How |
|---|---|
| Size < 0.5% ADV, spread ≤ 2 bp, urgent | market, with SL/TP attached |
| Not urgent, spread wide relative to the edge | limit at or inside the touch; accept that you may not fill (limits fill only on trade-through) |
| 0.5–10% ADV | `algo`: VWAP over the session (stocks) or TWAP over 30–120 min (24/7 markets), with a limit if there's a price you won't pay |
| > 10% ADV | refused by the broker. Split across days or don't trade it |
| Market closed | say so: a market order waits for the open and can gap. Prefer a limit or wait |
3. `exec_preview`, show the trader: size, risk at the stop, estimated cost (spread + fee) and how it compares to the risk, flags. Then **ask**. For a multi-leg option structure use `exec_combo_preview` (one package, one token) instead of legging in.
4. On a yes: `exec_place` with the token (the desk guard will show the order once more). On a no or a change: preview again.

## After the fill
- `exec_algos` for algo progress: average vs arrival price, shortfall in bp, skipped slices.
- `journal_tca` for the full breakdown (delay, half-spread, impact, fees). Compare with the preview's estimate; a persistent gap is a costs-model finding, and worth a line in the trader's notes.
- `exec_set_stops` to trail or move to breakeven when the plan says so. Never widen a stop without saying it out loud.

## Closing
`exec_close` is risk-reducing and needs no token, but state what is being closed and its P&L first. `symbol: "*"` flattens everything; confirm that one explicitly.
