---
name: options-desk
description: Options and futures desk in The Trader. Use when the user asks about implied vol, the smile or skew, the term structure, the futures curve, basis or carry, expected moves, or wants an options structure (spread, straddle, collar, condor, covered call), greeks, a payoff, or to paper-trade options. Reads the surface, proposes structures that express the view, shows greeks and scenarios, and paper-trades on confirmation.
---

# Options desk

## Folders

Say both paths in the first lines of the reply.

- The server scores calls from `desk_snapshot.deskDir`. Write `calls.json`, `views.json`, `lessons.md`, `macro.md` and dossiers there.
- Reports stay in the project folder `bridge/desk/reports/`.
- When the snapshot has no `deskDir`, resolve the folder in this order: `TRADER_ROOT`, otherwise `CLAUDE_PLUGIN_DATA`, otherwise this repo's coach desk only when the current working directory is this repo, otherwise `~/.the-trader`. Under that root, use `.claude/skills/trading-coach/desk` when it already contains `lessons.md` or `calls.json`; otherwise `<root>/bridge/desk`. Do not use this repo's coach desk from any other folder. `desk_snapshot.deskSource` names the root that was scored. When `TRADER_ROOT` and `CLAUDE_PLUGIN_DATA` name the same folder, `deskSource` is `TRADER_ROOT`. Fields, types, status values and how a call is scored: `../trading-coach/schemas/desk.schema.json`.
- If that path and `deskDir` differ, write calls and views to `deskDir` and say so.

Data: Deribit (BTC, ETH, SOL, XRP; real-time, Black-76) and Yahoo (US stocks/ETFs; delayed, IVs re-solved from mids). Equity options are American: priced with Barone-Adesi–Whaley, or a Leisen–Reimer tree when a discrete dividend falls before expiry. Say which model priced each leg, and say when a quote is delayed or stale.

## Read the market first
1. `deriv_surface <root>`: ATM IV per expiry, 25Δ risk reversal (skew direction) and butterfly (wings), term-structure slope, expected move to each expiry. `excluded` is how many smile points were `suspect: true` and left out of those numbers. Quote the reason when you use that expiry. `atmSource` `atmFromFit` means the at-the-money quote was suspect and ATM IV was taken from the total-variance fit. On an expiry under one day, `note` says `0DTE quotes are thin`. `deriv_chain` carries the same summary.
2. Realised vs implied is on `deriv_surface` (and `deriv_chain`): `realized.rv10`, `rv20`, `rv60` are close-to-close and annualised, `parkinson20` is the high/low estimator, and `ivRv` is ATM 30-day IV minus RV20. Cite `realized.source`, `realized.asOf` and `realized.annualization` (365 for crypto, 252 for equities). A null window means the daily bars were short. Use `market_bars` only when `realized.unavailable` is set.
3. `deriv_curve <root>`: basis and annualised carry. Contango vs backwardation, and whether the perp funds positive.

## Express the view
Pick the structure from the view on **direction, vol and time**, not from a menu:
| View | Typical structure |
|---|---|
| Up, IV cheap | long call / call spread |
| Up, IV rich | short put spread / risk reversal (if skew pays) |
| Big move, either way, IV cheap vs expected | long straddle / strangle |
| Range, IV rich | short strangle with wings (iron condor) |
| Own the stock, want income or protection | covered call / collar |
Then `deriv_chain` for the expiry, and `deriv_payoff` with the legs (`"long 1 BTC-25DEC26-60000-C, short 1 BTC-25DEC26-70000-C"`): P&L at expiry and at a date, net greeks, breakevens, max profit/loss.

## Present
```
View: <direction / vol / horizon>  ·  Why now: <IV vs RV, skew, term structure, carry>
Structure: <legs, debit/credit, max loss, max gain, breakevens>
Greeks: Δ Γ ν Θ (per 1% / per day)  ·  Model per leg
Scenarios: spot ±1/2 expected moves × IV ±5 vol, at expiry and in N days
Risks: pin, early assignment (short ITM calls before ex-div), liquidity (bid/ask as % of premium), delayed quotes
```
**Risk it before it is on:** `risk_book`, `risk_stress` and `risk_scenarios` with `addOptions` = the structure (`[{symbol, qty}]`, negative qty to sell). The proposed legs are fully revalued with the book (same pricing, calendar gap and DVOL rule as held options), so report VaR99 and the worst crisis before → after, not a delta-dollar guess.

**Multi-leg structures go as one package:** `exec_combo_preview` with all legs (up to 6) and, if the trader has one, `netLimit` (worst net USD; positive = pay). It prices every leg at the touch, judges the rules on the final structure (so a spread is not refused for the order its legs are typed in), re-risks the book with all legs, and returns one token; the token carries price protection (previewed net + 2%) when no limit is given. Protective legs fill first. Use single-leg tickets only for one leg.

**Single legs: paper-trade only on confirmation, one leg per token:** `exec_preview` with the option symbol, `side`, `qty` (contracts) and `type` market/limit (`price` = limit). The preview is the options book's own check: fill at the touch, the fee it will charge (Deribit: min(0.03% of spot, 12.5% of premium) per contract), margin needed vs free, 24/7 hours for crypto, and the structure's max loss/gain at expiry after the leg (`after`). Defined-risk structures need no stop; net short calls are flagged undefined risk: size those from stress and scenarios. Show the preview, ask, then `exec_place` with the token (the desk guard asks the human too). Place the protective leg first when legging into a spread. Quote the preview's `ruleAfter` flag. When the held structure breaches the rules, `risk_hedge` gives the cheapest fixes, the cost of closing it all, and the closest partial fixes. Then `deriv_book` for margin and greeks by underlying.
