# Trade review rubric

Score each dimension 1–5. Grade = overall judgment, not the P&L. A lucky winner with no stop is a D; a well-executed loser can be an A.

| Dimension | 5 (excellent) | 3 (ok) | 1 (poor) |
|---|---|---|---|
| **setup** | Clear reason tied to structure (level, trend, pattern) on a sensible timeframe; with the higher-timeframe trend or a deliberate counter-trend at a major level | Reasonable idea but vague or mid-range | No identifiable reason; chasing a candle |
| **entry** | At/near the level or on confirmation; good location (risk small vs. target) | Late but acceptable | Chased after the move; entered into resistance (long) / support (short) |
| **stop** | Beyond the point that invalidates the idea (past the swing/level), ≥ ~1 ATR from entry; placed at entry | Placed but slightly arbitrary or tight | None, added late, or moved further away (flags: no_stop, stop_added_late, stop_moved_away) |
| **sizing** | Risk 0.5–1% of equity; size derived from the stop | 1–2% | > 2%, revenge size, excessive exposure (risk_over_2pct, revenge_size, high_leverage) |
| **management** | Followed the plan; partials/trail with reason | Some fiddling | Panic close, averaging down a loser (averaged_down), widening stop |
| **exit** | At target, at stop, or on a valid signal | Early but with reason | Random; let a winner turn into a loser; liquidated |
| **plan** | Planned R:R ≥ 2 before entry; journal note filled | R:R 1–2 or note missing | No target, R:R < 1 |

Grades: **A** avg ≥ 4.3 · **B** ≥ 3.6 · **C** ≥ 2.8 · **D** ≥ 2 · **F** below, or any liquidation, or no stop with risk > 2%.

When writing `summary`: one sentence — what decided the grade. `good`: 1–2 items. `improve`: 1–3 items, each actionable and specific (a price, a distance in ATR/pips, a %).

Useful numbers to compute per trade (from `trade <id> --json` + `candles`):
- Risk % = initialRisk ÷ equityAtOpen
- Stop distance in ATR = |entry − initialStop| ÷ ATR(14) at entry
- Planned R:R = |takeProfit − entry| ÷ |entry − initialStop|
- MFE in R = mfe ÷ initialRisk (did it go 2R in their favour before reversing? → exit/management lesson)
- MAE in R = mae ÷ initialRisk (stopped by a wick right before the move? → stop placement lesson)
