# GROK-CODE-DONE

On `grok-work` (not pushed).

## What changed

**Desk contradictions.** `deskContradictions` in `packages/shared/src/desk-claims.ts` reads open views and calls. A level claim is flagged only when the sentence names a board instrument and says it is above or below a number, and the live print disagrees. Targets, invalidations, stops, closes, squeezes, flushes, and a number that carries its own date are left alone. Two texts that give different dates for the same event (Fed, CPI, jobs, PCE, GDP, BoJ, ECB, BoE, OPEC) are flagged. The same instant in two zones is not: Dec 10 00:00 PKT and Dec 9 14:00 America/New_York agree. `GET /api/desk` returns `contradictions` (claim, file, view, board value, as-of). The macro board is raced at 3 seconds so a stuck TradingView socket cannot hang the brief. The SessionStart hook prints `Desk contradictions:` when that array is non-empty. Premarket step 6 says the snapshot already did this check. `macro.md` and the dossiers are still not in the snapshot.

**Event clocks.** Each `market_events` row now has `iso` (UTC), `local` (wall clock in the event's own zone, `YYYY-MM-DD HH:MM Zone`), and `inDays`. FRED's public page stays America/Chicago. A BLS time stamped Z is still shown in America/New_York. Date-only FOMC and OPEC stay UTC.

**Off-hours quotes.** `market_quotes` sets `closedMarket` when the instrument's session is not the regular open, and `wideSpread` when an equity or ETF spread is over 100bp or a major FX spread is over 30bp. Equality at 100bp or 30bp is not wide. Crypto and gold are not judged on the FX line. Provenance lists those symbols and warns `not a tradable price`.

**Payoff value.** `greeks.value` is the structure's current mark in USD (signed). The old mark-minus-entry figure is `greeks.pnl`. `greeks.valuePerUnit` is each leg's model price per share or coin, before the contract multiplier. The options panel was not changed.

## Tests

Mock fetch only. No test opens the network.

- `npm run plugin` — rebuilt
- `npm run -s typecheck` — pass
- `npm run -s plugin:check` — plugin is up to date
- `npx vitest run` — 50 files, 439 tests, all passed

Fixture desk text covers the 5% yield, DXY at 105, BTC 60k, VIX 20, the skips, the dated print beside a live claim, a missing board, Fed Dec 9 vs Dec 10, the PKT/New York pair, and a resolved call. The hook is spawned against a local server. Quote flags use a frozen Saturday and a Wednesday regular session.

## What I could not verify

- No browser pass. The options panel does not render `greeks.value`, and nothing in the web UI was edited.
- No live `/api/desk` against TradingView. The snapshot wiring is fail-soft and timed, and the parser tests use fixture strings and a fixture board.
- No live Alpaca quote. Spread and session flags are computed from the quote and `isMarketOpen`, with the clock injected.
