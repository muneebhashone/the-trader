# Lessons from my own calls

_Write one entry each time a call resolves with something to learn — especially misses. Short: what I thought, what happened, what I misread, the rule to keep._

## Working principles (starting set; revise as the scoreboard says)
- Ask what's priced in. Known events move price only by the surprise.
- In forced liquidations, everything liquid falls together; gold tends to recover before risk assets.
- Oversold (RSI < 25) after a capitulation week → bounces are common, but trends rarely reverse without a higher low.
- Broken support becomes resistance more often than not; first retest is the test.
- Holiday-thin markets exaggerate moves; don't over-read them.
- In a Fed-driven sell-off the bottom comes from the Fed (2018: pivot, not valuation). "Cheap" is not a catalyst.
- Leaders that break on accounting/governance questions rarely V-bottom (Cisco 2000, Enron, Wirecard). The discount lasts until the facts are out.
- Check the data before the story: continuous futures jump on roll days (NATGAS Nov 20: +12% gap that was a roll, not demand).
- Intervention lines (USDJPY 160) make payoffs asymmetric: grinding up slowly, dropping fast. Don't sit long at the line.

## Track record summary
- Live scoreboard: `npm run -s trader -- calls` (Brier score + buckets). Don't hand-copy numbers here; write lessons instead.
- 2026-11-22: 10 calls open, 0 resolved.
- 2026-11-28: merged the Nov 25 day calls (old calls-log #5-#11) into calls.json as #13-#19; #13 is a MISS.

## Entries
- 2026-11-25 data lesson: I read a "sweep and reject" off 10-min-delayed COMEX futures during a contract roll. Spot showed acceptance below the level. Rule: liquidity/sweep calls only on the real-time instrument the learner trades; check the feed (`quote` age + source) before calling a sweep.
- 2026-11-25 #13 (was #5 in the old log; 60%, gold holds 3500 today): MISS by $3.70 on hot core PCE. I set the line *at* the obvious level where every stop sits. Rule: obvious levels get swept before they hold. Put invalidation beyond the liquidity (below the stops), not on the level itself; and don't call 60% on a level in the hour of a top-tier data release.
- 2026-11-28 BTC 2-min scalp session (desk/btc-scalps.md): 2/2/1, Brier 0.249 = no edge. The 2-min move (~$17) is 1/7 of a taker round trip (~$118 per BTC). Rules: fade real 5m levels, never chase a spent move, skip xx:00 hourly opens, mid-range = no call. Sub-15m direction calls are noise; don't sell them as skill.
- 2026-11-28 #7 (70%, NVDA no close > 150 by YE): MISS the very next day, close 165.19 (+31%). 150 was only ~2.3 ATR away on an 8.5%-ATR name, and a scandal discount resolves on headlines, not on a schedule. Rule: a hold-call needs ≥ 4 ATR of room for its horizon, or the prob comes down to ≤ 55%. The "governance breaks don't V-bottom" principle is about the trend, not about a 5-week ceiling.
- 2026-11-28 #18/#19 (gold, Nov 25): I priced the bullish sweep thesis at 50% and the bearish extension at 35%. The bearish one hit within ~1h and the bullish one was invalidated in its own creation bar. Rule: when spot has already accepted below the level, the sweep thesis is dead before the call is made, so don't make it. Write the scoring instrument and the price basis into every call, and use the spot level when the feed is spot.
- 2026-11-28 calibration: 9 resolved, Brier 0.231. A constant 66.7% (the realised hit rate) would have scored 0.222. My differentiated probabilities added nothing over the base rate. Rule: start from the base rate for the call type and move off it only with a named reason. Benchmark the Brier against the base rate, not just against 0.25.
