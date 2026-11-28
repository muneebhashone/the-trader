# BTC 2-minute scalp calls — 2026-11-28 (Sat)

Session: 5 calls, one every 2 min, each scored on the price 2 min after the call (hit = direction right).
Context at start (18:56 PKT): 5m lower highs since 14:30 (59,664 → 59,367). Dip to 58,960 at 18:49, bounce to 59,133. 1m ATR ≈ $55, 1m EMA50 59,144, 5m level 59,190. Saturday = thin book.

| # | Made (PKT) | Ref | Call | Prob | Reason | Result (T+2m) | Lesson |
|---|---|---|---|---|---|---|---|
| 1 | 18:56:25 | 59,116 | DOWN | 0.55 | Bounce off 58,960 tagged 59,133 and is fading under 1m EMA50 / 5m 59,190 inside a 5m down-sequence. | **HIT** 59,094 (−$22). Went $20 against first (59,137). | Fade-the-bounce under EMA50 worked; 0.4 ATR adverse wiggle before it paid. |
| 2 | 18:58:32 | 59,094 | DOWN | 0.53 | Lower high 59,137 (vs 59,367 on 5m), two red 1m bars. Risk: 5m level 59,065 just below can catch it. | **MISS** 59,134 (+$40). | Chased a move already spent (0.4 ATR done, sellers dried at 59,091), and ran into the 19:00 PKT hourly-open burst. Call at levels, don't chase. |
| 3 | 19:00:40 | 59,134 | DOWN | 0.52 | Retest of the 18:56 high 59,137 (double top). Fading at a level per lesson #2. Risk: hourly-open bar closed at its high = momentum. | **MISS** 59,142 (+$8, ~0.15 ATR = noise). Ran to 59,179 first. | Faded a single 1m wick, not a level. The real level (5m 59,190) held twice at 59,177/59,179. Direction-only scoring counts noise as a miss. |
| 4 | 19:02:51 | 59,142 | DOWN | 0.55 | Two rejections just under 5m level 59,190 (59,177 / 59,179); 1m bar left a $37 upper wick. Fading the real level. | **SCRATCH** 59,142 (±$0). | Level held (high 59,171) but no follow-through: thin book turned a rejection into a 59,128–59,171 range. Mid-range direction calls are coin flips; 'no trade' should be an option. |
| 5 | 19:05:00 | 59,142 | DOWN | 0.51 | Lower highs 59,179 → 59,171 under 59,190, but mid-range. Would pass with real money. | **HIT** 59,125 (−$17). | Right, but a 0.51 call that hits is luck, not skill. |

## Session result
2 hit · 2 miss · 1 scratch. Brier (4 decided) 0.249 = coin flip (0.25). Net if each was a 1 BTC short: +22 −40 −8 +0 +17 = **−$9 before costs**.
Costs: Binance taker 0.1%/side ≈ $118 per 1 BTC round trip vs an average 2-min move of ~$17. Costs are 7× the edge.

## What 2-minute calls taught me
1. Fade levels, don't chase: the one bad miss (#2) was chasing a move already spent.
2. Use real (5m+) levels, not single 1m wicks (#3).
3. Hourly opens (xx:00) inject noise bursts; avoid calling into them (#2).
4. Thin weekend book: rejections turn into ranges, not trends (#4). Mid-range = no trade.
5. At 2 minutes, signal < noise < costs. The skill is in the 1h–4h calls in calls.json.
