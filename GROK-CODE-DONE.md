# GROK-CODE-DONE

On `grok-work` (not pushed).

## What changed

**Deribit expiries.** `market_events` calls Deribit's public `public/get_instruments` for BTC and ETH, `kind=option` and `kind=future`, with no API key. Each expiry in the window is labelled quarterly, monthly, weekly, or daily. `settlement_period` has no quarter value, so a month expiry on the last Friday of March, June, September, or December is labelled quarterly. A live listing is `estimated: false`. An empty result is an answer and does not invent dates. The old last-Friday estimate is used only when both kinds fail, and that coverage row says `fallback`.

**BLS and BEA through FRED.** When bls.gov or bea.gov fails, the calendar tries FRED before the dated snapshot. If `FRED_API_KEY` is set it calls `fred/release/dates` (CPI 10, Employment Situation 50, GDP 53, Personal Income and Outlays 54). The key is not written into events, coverage, or errors. Dates from that feed have no clock, so the time is 8:30 America/New_York, which is the published release time. If the key is missing, or the API misses a series, it tries the public release calendar page. That page states US Central Time, and the event uses the clock on the row. Coverage says which of the two answered. A series neither one answers still uses the dated snapshot, and coverage says so.

**Central-bank clocks.** FOMC statement is 14:00 America/New_York and the press conference is 14:30, both on the second day, `estimated: false`. The 2027-10-27 strategy meeting stays date-only: no policy decision is scheduled. BoJ is 12:00 Asia/Tokyo, `estimated: true`, and the title says "decision usually around midday Tokyo, no fixed time". ECB stays 14:15 Europe/Berlin and BoE stays 12:00 Europe/London.

**OPEC+.** Two ministerial dates are on the calendar, kind `opec`, date only, `estimated: false`: the 41st ONOMM on 2026-06-07 and the 42nd on 2026-11-29. Source is the 41st press statement, https://www.opec.org/pr-detail/605-7-june-2026.html. Point 8 of that statement sets the 42nd. Point 3 says the JMMC meets every two months and gives no dates, so no JMMC dates were added.

**Positioning from any folder.** `GET /api/edge-data` was already the payload `edge-live` prints: CFTC COT, the Reg SHO threshold list, SEC fails-to-deliver, and the PSX snapshot. It takes no credentials. There was no MCP tool for it. `market_positioning` now calls that route (`refresh: true` sends `refresh=1`). The premarket skill uses `market_positioning` instead of `npm run -s trader -- edge-live`.

**Premarket contradictions.** Before the brief repeats desk claims, step 6 compares open views and calls (`desk_snapshot`, and `macro.md` / `desk/<asset>.md` when those files are on disk) with `market_macro` / `market_quotes` and `market_events`. "Above X" is contradicted when the board's last is at or below X, and "below X" when it is at or above X. A past print that carries its own date stays a past print. Targets, invalidations, and stops are conditions. Dates for the same event that name different instants, or a desk date the calendar does not list, go on the `Contradictions` line.

## Tests

Mock fetch only. No test opens the network.

- `npm run plugin` — rebuilt
- `npm run -s typecheck` — pass
- `npm run -s plugin:check` — plugin is up to date
- `npx vitest run` — 48 files, 417 tests, all passed
- `npx vitest run packages/data/test/event-calendar.test.ts` — 9 tests passed again after the OPEC coverage sentence was tightened

## What I could not verify

- No live `get_instruments` call from this machine. Quarterly vs monthly is inferred from the expiry date, as above.
- No live FRED API or FRED calendar fetch from this machine. An earlier local request to FRED was reset; the page parser follows the public page's "All times are US Central Time" line and `/release?rid=` rows. Tests use fixtures, including a 9:00 Central clock so it cannot pass if the code ignores the row and stamps 8:30 New York.
- The OPEC Bulletin was not opened. The two dates rest on the 7 June 2026 press statement (the page is the 41st, and the URL is dated 7 June 2026) and on point 8 for 29 November 2026. Same-day reports from OPEC's own account, SPA, and Shana also date the 41st to 7 June 2026. JMMC still has no dated list.
- `edge-live` does not print a FINRA daily short-volume series. That feed was not added. The Reg SHO threshold list is the FINRA-related list the command does print, and `market_positioning` returns it.
- The premarket contradiction step is skill text. Nothing executes that skill against the desk files.
