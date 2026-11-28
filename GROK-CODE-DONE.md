# GROK-CODE-DONE

On `grok-work` (not pushed). Sixth pass.

## What changed

**Suspect smile points.** `buildSmile` still lists every out-of-the-money quote. An interior point is `suspect: true`, with a `reason`, when its IV sits outside the immediate-neighbour band and is more than `max(0.15, 25% of the fit)` away from the straight line in log-moneyness, or when Black-76 call prices (`b = 0`) break strike convexity by more than `max(1e-6, 1e-4 × forward)`. Endpoints are not flagged: a convex wing is not a bad print. A second pass rechecks against the nearest still-clean neighbours, so two adjacent bad prints both go. A one-vol-point bump does not. A spike next to a good quote does not make that neighbour fail convexity. Suspect points stay on the smile and are left out of ATM, 25Δ risk reversal, 25Δ butterfly, the expected move, and vol-surface interpolation. `excluded` is on every smile and every surface row (0 when the smile is clean).

**Realised vol.** `realized` on `GET /api/options/surface` and `GET /api/options/chain` (including a compact page) carries `rv10`, `rv20`, `rv60`, `parkinson20`, `atm30`, `ivRv`, `annualization`, `source`, `asOf`, and `bars`. Close-to-close is `sqrt((annualization / N) × Σ ln(C_i/C_{i−1})²)` over the last N returns, zero-mean, not a sample standard deviation. Parkinson RV20 uses the last 20 high/low bars. Annualization is 365 for Deribit (daily bars include weekends) and 252 for Yahoo. `atm30` interpolates total variance between the straddling expiries; outside the listed range it uses the nearest expiry only within 7 days, otherwise null. `ivRv` is `atm30 − rv20`. Bars come from `MarketHub.getCandles` on the chain's underlying (`quotes[0].contract.underlying`, else `${root}USDT` on Deribit, else the root), limit 90. A failed read sets `unavailable` and null RVs and does not fail the surface. `options-desk` reads this instead of computing RV from `market_bars` by hand.

**Crypto and index events.** `market_events` always fetches Deribit `public/get_announcements` (no key) and keeps listing, delisting, maintenance, and settlement notices. The time is `publication_timestamp`. It also fetches the NinjaTools token-unlock table. Index rebalances are dated constants, coverage `fallback`, and they do not add a coverage-gap warning. The stamp is 16:00 America/New_York, labelled as the US cash-close convention, on the weekday before the effective open.

**Feed provenance.** Each call on `desk_snapshot` has `feeds`: `scoring` (provider plus the instrument id it scored), `board` (the board's feed for that name), `mismatch`, and a note. Gold scored on `okx-tradfi XAU-USDT-SWAP` against the board's `tradingview OANDA:XAUUSD` is a mismatch. `tradingview OANDA:XAUUSD` against the same board is not. Binance against `BINANCE:BTCUSDT` is not. `tradingview` alone is a transport; the venue is the symbol prefix. A cache hit is not a venue. A stored resolution is not re-fetched and is not a mismatch. The historical gold call text in `calls.json` was not rewritten. The CLI `calls` table and the session brief print a mismatch when one is present.

**Desk folder.** `desk_snapshot.deskDir` is the folder the server scores (`calls.json`, `views.json`, lessons, macro, dossiers). All seven desk skills say, at the start, to write those there and to keep reports in the project `bridge/desk/reports/`. When the snapshot does not answer, they use the same resolution as the server: `TRADER_ROOT`, else this repo when the legacy coach desk already has `lessons.md` or `calls.json`, else `CLAUDE_PLUGIN_DATA`, else `~/.the-trader`, then that legacy desk or `bridge/desk`. The session brief prints the folder.

## Sources checked

Token unlocks, plain fetch, no key. Adopted:

- `https://ninjatools.io/tools/token-unlock-calendar` — HTTP 200, static HTML table. The date cell is like `28 Nov 2026 WAL`. Columns are date, tokens, value, percent of circulating, category, cliff/linear. Footer: data as of a UTC clock, source DefiLlama emissions. The page is a larger-events subset, not the full market, and schedules can be revised. A table that does not match becomes `unavailable` rather than an empty calendar.

Tried and not used:

- `https://api.llama.fi/emissions` returns 402 (paid plan). Not fetched.
- CryptoRank upcoming-token-unlocks requires `X-Api-Key`. Not fetched.

Index rebalances, read on the providers' pages, not invented. Adopted as dated fallbacks (as of 2026-11-29):

- MSCI `https://app2.msci.com/eqb/pressreleases/archive/ir_dates.csv`, with the November 2026 PR confirming the close of 30 Nov 2026 / effective open 1 Dec 2026. Effective opens: 2026-06-01, 2026-09-01, 2026-12-01, 2027-03-01, 2027-05-28, 2027-09-01, 2027-12-01, 2028-03-01. Announcement dates are in the title. MSCI says the dates may change.
- FTSE Russell GEIS, LSEG FAQ `ftse-faq-document-geis-2026.pdf` (July 2026): effective opens 23 Mar, 22 Jun, 21 Sep, and 21 Dec 2026. Notice 2622506: December 2026 changes effective Monday 21 Dec 2026 after the close of Friday 18 Dec 2026. No 2027 GEIS dates were verified, so none were added.
- S&P: only the press release that S&P 500/100/400/600 changes are effective prior to the open on Monday 21 Sep 2026 (`press.spglobal.com/2026-09-04-Bloom-Energy,...`). The event is the close of Friday 18 Sep 2026. The rest of the S&P quarterly series was not verified and was not added. A Dow Jones Global Indices note about third-Friday closes is not an S&P 500 calendar.

Not added: Russell US reconstitution (a different schedule), any JMMC date, any third-Friday S&P series.

Deribit announcements: `https://www.deribit.com/api/v2/public/get_announcements` (public, no key).

## Tests

Mocked. No test opens the network. `npm run plugin`, `npm run -s typecheck`, `npm run -s plugin:check`, and `npx vitest run` passed: 55 files, 500 tests.
