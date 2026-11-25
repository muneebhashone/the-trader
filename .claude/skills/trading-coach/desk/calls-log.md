# Coach calls log

Probabilistic market calls made by the coach, scored when resolved. Purpose: measure whether the coach's views beat a coin flip.
Score: hit = target touched before invalidation; miss = invalidation first; expired = neither by deadline.

| # | Made (PKT) | Symbol | Ref price | Call | Prob | Target | Invalidation | Deadline | Result |
|---|---|---|---|---|---|---|---|---|---|
| 1 | 2026-11-22 | XAUUSD | 3515 (Fri close) | Relief bounce before further low | 55% | 3700 | 3400 | 2026-12-04 | open (Nov 23 high 3691, $9 short) |
| 2 | 2026-11-22 | XAUUSD | 3515 | Daily trend still down: no close above 3880 | 70% | stays < 3880 close | daily close > 3880 | 2026-12-11 | open |
| 3 | 2026-11-22 | BTCUSDT | 60770 | Bounce to key level before new low | 50% | 65300 | 55000 | 2026-12-11 | open (Nov 23 high 64603) |
| 4 | 2026-11-22 | BTCUSDT | 60770 | Bear trend holds: no daily close above 74000 | 75% | stays < 74000 close | daily close > 74000 | 2026-12-31 | open |
| 5 | 2026-11-25 18:35 | XAUUSD | 3535 | Holds Fri low: no trade below 3500 | 60% | stays > 3500 | trade < 3500 | 2026-11-26 03:00 | **MISS** (3496.3 at 18:30 PKT on hot core PCE; swept + closed back above) |
| 6 | 2026-11-25 18:35 | BTCUSDT | 58440 | No new year low | 85% | stays > 55130 | trade < 55130 | 2026-11-26 05:00 | open |
| 7 | 2026-11-25 18:35 | BTCUSDT | 58440 | Tags 57500 before 60000 | 55% | 57500 | 60000 | 2026-11-26 05:00 | open |
| 8 | 2026-11-25 18:35 | QQQ | pre-mkt ~-2% | Closes below Tue close 638.10 | 70% | close < 638.10 | close ≥ 638.10 | 2026-11-25 23:00 | open |
| 9 | 2026-11-25 18:35 | EURUSD | 1.0952 | Stays inside 1.0900–1.1000 | 80% | inside range | trade outside | 2026-11-26 03:00 | open |
| 10 | 2026-11-25 19:00 | XAUUSD | 3514 | Week Nov 30–Dec 4: SSL sweep holds, rotates to POC | 50% | 3621 | 3470 | 2026-12-05 03:00 | open |
| 11 | 2026-11-25 19:00 | XAUUSD | 3514 | Week Nov 30–Dec 4: trades below 2025 range top | 35% | < 3438 | (stays above) | 2026-12-05 03:00 | open |

## Reasoning
- #1: RSI 22 after a -9.5% week on record volume; forced-selling moves tend to exhaust. US Thanksgiving week (thin liquidity) can exaggerate either way. Coin-flip-ish edge only.
- #2: lower highs since Sep, below EMA50/200, Fed hawkish into the December meeting, dollar strong. Broken 3857-3879 floor should act as a ceiling.
- #3: RSI 25, Saturday capitulation low 55,130, already bounced to ~60.7k. But ETF outflows at record pace, so genuinely 50/50.
- #4: lower highs since Sep, below EMA50/200, risk-off + Fed hikes. 74k = EMA200 zone, a long way up in 5 weeks.
- #5: Fri low 3503 = capitulation-volume low; today already used ~91 of a 107 ATR. Thin pre-holiday tape. But trend down + hot PCE risk, so only 60%.
- #6: 55,130 is 5.7% away = ~1.1 daily ATR. Possible, not likely in one session.
- #7: BTC dipped ~$600 on the 18:30 PKT PCE print; lower highs on 4h since 64.6k. Momentum down, holiday liquidity. Thin edge.
- #8: Nasdaq futures -2% pre-market on AI selling; early 13:00 ET close leaves little time to recover the gap.
- #9: EURUSD 5-day range 1.0884–1.1012; ATR ~0.005; holiday. Range days are the base rate.
- 2026-11-25 18:50 update (no edit to calls): core PCE 3.3% y/y vs 3.2% exp (hot). Gold dropped 3535 → 3508 on the print. #5 now looks ~40% (not re-scored; calls are frozen when made).
- #10: PCE candle swept sell-side pools 3511 (equal lows) + 3502.9 (Fri low) to 3496.3 and closed back above = classic stop-run. Price below value (FRVP Nov 20→: POC 3621, VAL 3555); reclaiming VAL usually rotates to POC. Trend + hawkish Fed = only 50%.
- #11: daily lower BB 3487 is being walked; one daily close under the sweep low opens 3438. NFP Fri Dec 4.
- **Price basis change 2026-11-25 19:20 PKT:** XAUUSD now feeds from OKX XAU-USDT-SWAP (spot-priced, real-time). Calls #1, #2, #5, #10, #11 were made on Yahoo GC=F futures (~$6 premium Fri Nov 20, ~$20 on Nov 25 after the Dec→Feb roll). Score those against GC=F levels minus ~$20, or re-express in spot. #10's thesis (sweep rejected) was wrong on spot: Fri low 3509 broke at 16:00 PKT and was accepted.
