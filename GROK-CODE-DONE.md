# GROK-CODE-DONE

On `grok-work` (not pushed). Eighth pass.

## What changed

**Short-dated suspect smile.** A quote is judged in total variance, `w = iv² × T`, against log-moneyness. Four or more remaining neighbours get a quadratic; fewer get a line. The point furthest from that fit in IV is dropped and the curve refit while its gap is more than `max(0.15, 25% of the fit)`. The point nearest `k = 0` is checked first, including when it is an endpoint, so an ATM hole cannot bend the fit and flag a neighbour. Other endpoints are not variance-flagged. The Black-76 (`b = 0`) strike-convexity check is unchanged, and a one-vol-point bump still stays. Suspect points remain on the smile and stay out of ATM, 25Δ, the expected move, and surface interpolation. When the ATM point itself is suspect, ATM IV is `sqrt(wFit(0) / T)` and `atmSource` is `atmFromFit`. The surface point at exactly 0 uses that IV. An expiry under one day carries `note`: `0DTE quotes are thin`. A smooth short smile with huge wings is not flagged.

**Positioning relevance.** `market_positioning` runs `slimEdgePayload` on `GET /api/edge-data`. The HTTP route, the web UI, and `edge-live` still return the full feeds. A payload with no `relevant` / `other` is unchanged. On a partitioned payload, `relevant` stays full rows. Top-level COT, TFF, and ETF tables are those relevant rows. Reg SHO `sample` / `watchlist` and fails-to-deliver `top` / `watchlist` are kept only when the book has those names; otherwise the row arrays are dropped and the as-of, list count, and file stay. PSX `indices` and `stats` stay only when `relevant.psx` is set. `other` is a `count` and one `line` per feed, plus a note that full rows come back by passing those symbols as `relevantTo`.

**Desk folder.** The MCP process, the session brief, and the desk guard resolve the data root as `TRADER_ROOT`, else `CLAUDE_PLUGIN_DATA`, else this repo when the working directory is inside it (`package.json` name `the-trader`), else `~/.the-trader`. The hook file's location is not used. Pending confirmations stay in `<root>/bridge/desk`, the same folder the MCP writes. The coach desk under that root is `.claude/skills/trading-coach/desk` when it already has `lessons.md` or `calls.json`, else `<root>/bridge/desk`. `desk_snapshot` sends that `deskDir` and `deskSource` to `GET /api/desk`. The server scores that folder, caches per directory, writes resolutions into that folder's `calls.json`, and returns `deskDir`, `deskSource`, and `deskNote`. A request with neither `deskDir` nor `root` still scores the server's own desk. The seven desk skills say not to use this repo's coach desk from any other folder.

## Tests

Mocked. No test opens the network.

The 0.33-day shape uses `w/T = 0.49 + 56.8 k²` (70% at the money, 79.5% at −5% moneyness). The clean smile has `excluded` 0. The hole (ATM 31.5%, ±2% at 40%) marks the ATM point, leaves the −5% wing, sets `atmSource` to `atmFromFit`, and notes that 0DTE quotes are thin. The older broken-ATM, one-vol bump, convex wing, rich middle, and adjacent-bad cases still hold.

A crypto-only book no longer carries the Microsoft fails-to-deliver row or the PSX index level. Bitcoin COT and both TFF rows stay in full. `other.psx` is count 1, line `KSE100`. An equity name and a PSX board stay in full when they are the book.

`desk_snapshot` with `TRADER_ROOT` set to a temp dir asks for that temp coach desk and `deskSource=TRADER_ROOT`. A snapshot given another directory does not return the server desk's calls, and a resolution is written only there. The desk guard, started outside this repo with those env vars cleared, reads `pending.json` from a fake repo working directory and from `~/.the-trader` under a stand-in home.

`npm run plugin`, `npm run -s typecheck`, `npm run -s plugin:check`, and `npx vitest run` passed: 57 files, 514 tests.
