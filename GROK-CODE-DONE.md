# GROK-CODE-DONE

On `grok-work` (not pushed). Fifth pass.

## What changed

**Event dates.** `deskContradictions` flags two mentions of the same event only when (a) both carry a clock and a zone and those instants differ by more than a minute, (b) the calendar dates are more than one day apart, or (c) a date matches none of the calendar instant's local dates in UTC, America/New_York, and the desk zone (Asia/Karachi). "Not before the Fed Dec 9." and "If the Fed blinks on Dec 10." are one FOMC: 9 Dec 2026 14:00 America/New_York is 10 Dec 00:00 PKT. The snapshot passes `staticMacroInstants()` (the dated FOMC, BoJ, ECB, BoE, OPEC, CPI, and jobs clocks, no network). Premarket uses the same rule.

**Shut quotes.** `annotateQuote` sets `closedMarket` and `wideSpread` for `market_quotes` and `market_scan`. There is no `market_watchlist` tool. When the session is not in its regular open, `ageSec` is omitted and `closedSince` is the last regular close (US equity Saturday 28 Nov 2026 → Friday 27 Nov 16:00 America/New_York; forex → Friday 17:00). Crypto stays open. A wide book is an equity or ETF over 100bp, or a major FX pair over 30bp. Macro `closedSince` is unchanged: it is still the last print when the feed is older than 15 minutes.

**Change units.** MCP `market_macro` and `market_scan` both return `changePct` in percent with `changeUnit: 'percent'`. Macro is converted from the fraction at the MCP layer; the web UI is untouched. `changeBasis` is `previous daily close (TradingView session)` on the macro board, `24h rolling` for Binance, Bybit, OKX, and OKX tradfi (and a crypto symbol with no source), and `previous daily close` otherwise (Yahoo, Alpaca). The macro row `unit` is still the level (`%` on the yields).

**ETF flows.** Order is Farside, then NinjaTools (bitcoin and ether), then Bitbo's HTML table (bitcoin only). The first source with dated rows wins. Each table keeps that URL and as-of. Newest-first pages are sorted oldest-first and cut to 15 sessions. An em dash is null, not zero. Values are US$ millions (`M` already millions, `B` × 1000, `K` ÷ 1000, Bitbo cells already signed millions). If every source fails, the error stays.

**Desk files.** Trading-coach, post-mortem, and premarket resolve the desk as: `$TRADER_ROOT/.claude/skills/trading-coach/desk` when `lessons.md` or `calls.json` is already there (this repo, which the server still reads); else `$TRADER_ROOT/bridge/desk`; else `$CLAUDE_PLUGIN_DATA/bridge/desk`; else `~/.the-trader/bridge/desk`. Missing `lessons.md`, `macro.md`, `README.md`, `views.json`, and `calls.json` are created. Existing files are not overwritten. The MCP startup, the server `ensureDirs`, and the session brief hook all do this and swallow errors. The plugin build still omits the desk folder.

## ETF sources tried

Plain Node `fetch`, browser User-Agent, no API key. Adopted:

- `https://ninjatools.io/tools/bitcoin-etf-flows` and `https://ninjatools.io/tools/ethereum-etf-flows` — HTTP 200, static HTML, caption "Last 15 trading days by fund (USD)", cells like `-$389.00M` / `-$69.40M`, `<time datetime>`, em dash = not reported.
- `https://bitbo.io/treasuries/etf-flows/` — HTTP 200, heading "Bitcoin ETF Flow (US$m)", `stats-table`, signed millions (IBIT `-326.3` on 25 Nov 2026). Bitcoin only.

Tried and not used:

- `https://farside.co.uk/btc/`, `/eth/`, `www.farside.co.uk` for both, and `wp-json`: HTTP 403, Cloudflare "Just a moment...". Still tried first.
- SoSoValue: `openapi.sosovalue.com` summary-history returns 401 "API Key is invalid". `api.sosovalue.com` historicalInflow failed to connect. `openapi/v2` historicalInflowChart is ENOTFOUND. The site and `/api/v1/etf/historicalInflowChart` are 403. `etfs.sosovalue.com` is ENOTFOUND.
- Bitbo JSON (`/api/etf-flows`, `/api/v1/etf/flows`, `treasuries/etf-flows.json`, `treasuries/api/etf-flows/`, `api.bitbo.io/v1/etf/flows`): 404. The documented flow endpoints need a Bitbo Pro key. `charts.bitbo.io` is a chart, not a daily table. Guessed ether URLs (`/treasuries/ethereum-etf-flows/`, `/ethereum-etf/`, `/eth-etf-flows/`, `/etf-flows-eth/`, `/spot-ethereum-etf-flows/`) are not a flow table (no ETHA, no Nov 2026 dates). `/ethereum-etf-flows/` is 404. The US ETF page is bitcoin AUM only.
- CoinGlass open-api v4 `etf/bitcoin/flow-history`: 200 with "API key missing". Old public v2 and open-api v3: 500. `capi.coinglass.com` flow paths: 404. The bitcoin and ether ETF pages are 200 HTML whose `__NEXT_DATA__` is i18n only.
- iShares / BlackRock IBIT pages: 200 HTML, no daily flow series. Yahoo chart for IBIT is prices only.
- `api.ethereum-etf.com`: TLS unrecognized name.
- `theblock.co` bitcoin-etf-flows API: 410 retired. The data page: 403 Cloudflare. cryptoquant.com: 403.
- CoinGecko `exchange_rates`: 200, not flows.
- `legulegu.com/api/etf`: EAI_AGAIN.
- Also returned 200 with a table but were not parsed, because Ninja and Bitbo already did: `openliquid.io/tools/ethereum-etf-flows/`, `cryptoetfflows.xyz/`, `bykaranteli.com/etf/eth`.

## Tests

Mock fetch only. No test opens the network.

- `npm run plugin` — rebuilt
- `npm run -s typecheck` — pass
- `npm run -s plugin:check` — plugin is up to date
- `npx vitest run` — 53 files, 485 tests, all passed

Fixtures use the exact sentences "Not before the Fed Dec 9." and "If the Fed blinks on Dec 10.", plus Dec 9 10:00 vs 14:00 New York, Dec 7 vs Dec 9, and Dec 11 / Dec 8 against the 14:00 New York FOMC instant. Saturday 28 Nov 2026 scan rows for SPY, QQQ, and NVDA expect `closedSince` and no `ageSec`. Macro `0.0123` becomes `1.23` percent and the US10Y level unit stays `%`.
