# GROK-CODE-DONE

On `grok-work` (not pushed). Ninth pass.

## What changed

**Deribit announcements.** A notice is still fetched from the public feed. When the title or body names a date, `time` is that effective instant and `publishedAt` stays the publication. A clock is applied only when the same text names UTC or GMT (`09:00 AM UTC`, `09:00 UTC`, `9:00 PM GMT`). The title's date wins; a title clock wins over a body clock. A date with no clock is 00:00 UTC. When no date is found, `time` stays the publication and `timeIs` is `publication`.

**Central-bank calendars.** FOMC, ECB, BoJ and BoE are fetched from the official pages, cached for 24 hours, and stamped on the published clocks. Coverage is `answered` and the source is that URL. A cached hit says so, with its age. If the fetch fails or the page is not a calendar, the dated constants are used, coverage is `fallback`, and the detail says the live page was not used. A parsed page that does not span the request warns. The ECB page lists upcoming meetings, so a successful parse does not fill dates the page has already dropped.

**FRED.** CPI, jobs, GDP and PCE try the FRED API once, wait 400ms, and try once more, then the public calendar the same way. A transient failure serves the last good release from the past 24 hours, labelled with its age, before the dated BLS or BEA snapshot. A fresh page still beats a stale API cache.

**Desk root.** `TRADER_ROOT`, then `CLAUDE_PLUGIN_DATA`, then this repo, then `~/.the-trader`. Blank or whitespace is unset. Both names are resolved, and when they are the same folder `deskSource` is `TRADER_ROOT`. `GET /api/desk` keeps the scored payload for five minutes and stamps `deskDir`, `deskSource` and `deskNote` from the request in hand, so a hook and the MCP can name one folder without inheriting each other's label.

**Desk schema.** `calls.json` and `views.json` are documented in `.claude/skills/trading-coach/schemas/desk.schema.json`: fields, types, status values, and how touch, hold and close_at are scored, including the Brier rule. The seven skills that write calls link it. When both env vars name the same folder, those skills say `deskSource` is `TRADER_ROOT`.

## Tests

Mocked fetch. No test opens the network.

A maintenance title dated Saturday, 5 December 2026 at 09:00 AM UTC is 2026-12-05 09:00 UTC, published 25 November, and it is absent from a November window. An undated listing stays on the publication time with `timeIs: publication`.

Live FOMC, ECB, BoJ and BoE fixtures come back `answered` on the official URLs, with no dated-fallback stamp. Two hours later the pages are not fetched again and the coverage names the cache age. After 25 hours, and when the HTML is not a calendar, the dated constants return and the coverage says the live page was not used.

FRED records one 400ms pause and a second attempt, then serves a 2.0h last-good row instead of the BLS snapshot. After 25 hours the snapshot returns. The API key stays redacted.

The same folder under `TRADER_ROOT` and `CLAUDE_PLUGIN_DATA` resolves to `TRADER_ROOT` twice in a row, including a trailing slash. A blank `TRADER_ROOT` falls through. Two `GET /api/desk` calls for one directory return the source of each call.

`npm run plugin`, `npm run -s typecheck`, `npm run -s plugin:check`, and `npx vitest run` passed: 58 files, 523 tests.
