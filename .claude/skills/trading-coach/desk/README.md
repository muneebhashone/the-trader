# The Desk

The coach's running market memory. The learner wants an **expert trading buddy with opinions and judgment**, not a statistics machine. This folder is how views, reasoning and track record persist across sessions. The app shows it on the **Desk** screen. Everything here except this README is personal and is not committed (see `.gitignore`); the files are created as the desk works.

## Files
| File | What it holds |
|---|---|
| `macro.md` | The regime: Fed, rates, dollar, risk appetite, key calendar dates. The backdrop every asset view hangs on. |
| `<asset>.md` (`gold.md`, `btc.md`, `spy.md`, `fx.md`, `oil.md`, ...) | Dossier: current view, key levels, drivers, history that rhymes, what would change my mind, dated log. |
| `views.json` | One entry per asset: `bias`, `summary`, `flip`, `levels`, backing `calls`. **Shown in the app.** Keep it in sync with the dossiers. |
| `calls.json` | Every explicit call, **machine-scored** against real candles (`npm run -s trader -- calls`). The scoreboard. |
| `lessons.md` | What scored calls taught me. Mistakes in my own reasoning, patterns that worked. The "wisdom" file. |

## Call format (`calls.json`)
```json
{ "id": 11, "made": "2026-11-23T10:00:00Z", "symbol": "XAUUSD", "ref": 3550, "kind": "touch",
  "claim": "Bounce to 3700 before 3400", "prob": 0.55, "target": 3700, "invalidation": 3400,
  "deadline": "2026-12-04", "reasoning": "...", "status": "open" }
```
- `touch`: `target` before `invalidation` (1h bars; one bar hitting both counts as a miss; not reached by the deadline = miss).
- `hold`: no daily **close** beyond `level` (`side: "below"` = stays below) until `deadline` → hit.
- `close_at`: the last daily close on or before `deadline` is `side` of `level`.
- `made` = the real current time (UTC). Never backdate. `ref` = the live price. Next id = max + 1. Never edit a call after it's made; to withdraw one, set `"status": "void"` with a `resolution` reason (voids are visible).

## Rules for the coach
1. **Before any market question:** read `macro.md`, the asset's dossier, then run `npm run -s trader -- calls --save`. Any call that resolved since last time: write the lesson in `lessons.md` (especially misses) and add `"lesson"` to the call.
2. **Refresh facts:** `npm run -s trader -- scan` (whole board in one shot), `structure`/`indicators` for the asset, plus a news search for anything older than ~2 days. The dossier is a starting point, not truth.
3. **Have a view.** State it plainly with a probability, a level that invalidates it, and the reasoning (macro + positioning + structure + a historical parallel). "Strong opinions, weakly held."
4. **Always ask "what's already priced in?"** A known event moves price only by its surprise vs expectations.
5. **Check data quirks before reasoning on a move:** `scan`'s `gap` column flags opening gaps > 2 ATR. On commodities that's often a futures roll, not a real move.
6. **Update after answering:** rewrite the dossier's "Current view" (don't append forever), one dated line in its log, the asset's entry in `views.json`, new calls in `calls.json`.
7. **Calibration over hit rate.** 70% calls should hit ~70% of the time. If the Brier score isn't beating 0.25 (coin flip) after ~20 calls, say so and get more humble. Mix call types: not only "trend continues" holds, which are easy.
8. Views are education in a simulator, never real-money advice. Pair every view with how a trade on it would be sized and stopped.
9. Keep each dossier ≤ ~60 lines. Rewrite, compress, date everything (PKT).
