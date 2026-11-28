# GROK-CODE-DONE

On `grok-work` (not pushed).

## What changed

**CFTC freshness.** `presentEdge` computes it at request time, so the 6h cache cannot freeze the answer. Tuesday data, released Friday 15:30 America/New_York. A US federal holiday on Wednesday, Thursday, or Friday of that week moves the release to the next weekday (Thanksgiving 2026: the Nov 24 report is due Monday Nov 30). NYSE holidays are not this calendar: Good Friday does not delay it, Veterans Day does. Status is `current`, `delayed-by-holiday`, or `stale`, and `cot.freshness.note` always says which. A holiday does not excuse a report older than the one that should already be public. The same object is on the TFF section. Cache key is `edgeData:v2`.

**TFF.** Traders in Financial Futures, futures only (`gpe5-46if`): CME bitcoin and ether cash-settled. Asset managers, leveraged funds, and dealers, each with net, open-interest share, week change, and a percentile against that side's own history. Micro, nano, and bitcoin-cash names do not match. Both rows are in `relevant` when the book or the watchlist has any crypto.

**Relevance.** `GET /api/edge-data?relevantTo=BTCUSDT,ETHUSDT` and `market_positioning` `relevantTo`. Omitted, the server uses the active account's positions, option underlyings, and the watchlist. `relevant` is that book. `other` is the rest. A bitcoin book does not lead with the Reg SHO sample or the PSX board. The top-level `cot` / `threshold` / `ftd` / `psx` arrays are still there. `edge-live` prints the same split.

**OANDA.** `USD_PKR` (and `PKR_USD`) is never sent. After the account catalog loads, any other name it does not list is skipped the same way, and a failed catalog call is retried next time. `fetchQuotes` filters before the pricing request, so one missing pair cannot 400 the batch or mark the feed down. `health.feeds.unavailable` is `{ source, status, detail }` and the desk brief prints `Unavailable:` once. Yahoo or TradingView can still quote the pair.

**Account mode.** Stored `mode` stays `live` or `replay`. `account_state` returns `mode` / `modeLabel` as `paper (live market data)` or `replay`, and `storedMode` as the database value, with a provenance note that `live` is paper on live prices. The session brief uses the same words.

**Spot ETF flows.** Farside's bitcoin and ether tables are in `etfFlows` (source URL, as-of, unit US$m, last 15 sessions). Parentheses are outflows. The fetch sends a browser User-Agent. A page with no dated rows is an error on that table, not a zero-flow day. Bitcoin flows are relevant for a bitcoin book; ether flows for an ether book.

## Tests

Mock fetch only. No test opens the network.

- `npm run plugin` — rebuilt
- `npm run -s typecheck` — pass
- `npm run -s plugin:check` — plugin is up to date
- `npx vitest run` — 51 files, 459 tests, all passed

Freshness fixtures cover the 2026 Thanksgiving gap (Friday, Sunday, Monday 15:29 and 15:31), Veterans Day, Christmas, Juneteenth, Independence Day observed, and Good Friday. The OANDA test stubs `fetch`. The brief is spawned against a local server.

## What I could not verify

- No browser pass. `AccountTab` still renders the stored mode, so the chip on a paper account still says `live`. Nothing in the web UI was edited.
- No live CFTC, Farside, or OANDA call in this run. Parsers and the skip use fixtures. An earlier probe got HTTP 200 from `farside.co.uk/btc/` with a browser User-Agent and a static `table.etf`; PowerShell's client got 403. That is why the flow table is included.
- The default watchlist includes OGDC, so a default install still ranks the PSX board as relevant. A bitcoin-only `relevantTo` puts it under `other`.
