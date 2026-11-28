# The Bar

This is the standard The Trader holds itself to. It is deliberately set where no free tool — and few paid ones —
fully clears it. Every line is a test you can run, not an adjective. A line only counts as met when the check in
its last column passes; "mostly" is unmet.

Rules of the bar:

1. **Free only.** Nothing may need a paid data feed, a paid API tier, or a paid service. If a requirement can only
   be met with paid data, it stays on the bar, marked **paid-only**, so nobody mistakes the gap for a feature.
2. **Never flatter.** Every number the app shows about a strategy or a trader must be the honest one: after costs,
   after luck deflation, out of sample, after tax where tax applies. A missing assumption is shown as a warning.
3. **Same code everywhere.** Backtest, paper and live use one broker model and one strategy API. A strategy file
   that passes the Lab must run forward unchanged.
4. **Measured, not claimed.** Simulator realism is proven by comparing its fills to a real broker's, continuously.
5. **Safe by default.** Nothing reaches real money without an explicit environment switch, and every routed order is
   logged, limited and killable.

Status: ✅ met · 🟡 partial · ❌ not yet · 💰 paid-only (out of scope by rule 1)

---

## 1. Execution realism

| # | Requirement | Check | Status |
|---|---|---|---|
| E1 | Real bid/ask on every market that has one; synthetic spread labelled where it doesn't | quote carries `source` and `synthetic` flag | ✅ |
| E2 | Fees per venue to the published schedule (US SEC/TAF, PSX laga/SECP/NCCPL/CDC/SST, crypto maker/taker) | unit tests against worked examples | ✅ |
| E3 | Size-dependent market impact, causal, with a participation cap | impact tests; >10% ADV refused | ✅ |
| E4 | Limit orders fill only on trade-through; stops gap | broker tests | ✅ |
| E5 | Historical financing: funding, FX carry and margin interest at the rate in force that day | backtest uses dated series | ✅ |
| E6 | **Execution evidence**: paper shadow fills check integration and simulator consistency only; they cannot validate live slippage, queue position or impact | Live venue fills compared to the venue mid | 🟡 Alpaca crypto paper n=3 is a consistency check, not live validation; live execution evidence remains unmeasured |
| E7 | **Cost calibration**: fit each market and venue environment separately with a confidence interval | `trader calibrate` reports evidence class and CI | 🟡 Paper/practice are consistency checks; only live samples can carry `validated: live-execution`. Applied fits retain their evidence class |
| E8 | Tick-level replay for crypto from free exchange trade archives (aggTrades), so intrabar order is data, not assumption | backtest `--ticks` on BTCUSDT reproduces bar OHLC exactly | ✅ Binance spot archive, SHA-256 verified, cached. 1h bars rebuilt from 2026-11-26 prints match Binance's 24/24 (OHLC and volume). Up to 90 days per run (~15 MB/day for BTC); bars outside the tick window use the synthetic path, and the report says how many |
| E9 | Queue-position model for resting limits using real trade prints | limit fill probability depends on traded volume at the price | 🟡 in tick mode: fills after opposite-side volume at the price exceeds queue-ahead + own size; trade-through fills at once; repricing loses the place. Queue-ahead = factor × depth inferred from prints (no free L2 history), which for 1-cent BTC levels is tiny, so the default is optimistic — raise `--queue` |
| E10 | Order-book (L2) history for equities | — | 💰 |

## 2. Research integrity

| # | Requirement | Check | Status |
|---|---|---|---|
| R1 | No lookahead by construction; audit re-runs on truncated data | `--audit` PASS | ✅ |
| R2 | Optimiser reports Deflated Sharpe and plateau; walk-forward reports efficiency and churn | Lab output | ✅ |
| R3 | Portfolio backtests on one shared account | portfolio tests | ✅ |
| R4 | **Point-in-time universes** where free data exists (S&P 500 membership history), with members that later left the index kept in the test | `@sp500-pit` universe; a backtest in 2008 includes names removed since | ✅ only members on each date can be held; leavers are sold; benchmark is the equal-weight index of members. `@sp500-pit:40` from 2008: 84.7% of member-days had free prices, 7 of 40 listed as missing (R5). Reused tickers can resolve to a later company |
| R5 | Delisted-stock prices | — | 💰 (members with no free price history are listed, never silently dropped) |
| R6 | **Forward test**: a Lab strategy runs unchanged on live data on the paper account, and its live results are compared with what the backtest predicted for the same period | `trader run <strategy>`; drift report | ✅ `trader run start`: the same `runBacktest` code drives the paper account bar by bar; `trader run drift` reports gap, tracking error and entry slippage vs the backtest of the same bars |
| R7 | Factor attribution: returns explained by market, size, value, momentum (Fama–French, free) with alpha and its t-stat | `trader attribution` | ✅ FF5 + momentum, Newey–West t-stats, for the account and for backtests. Backtests are total return (dividends credited on the ex-date, hold reinvests); the account curve uses broker cash, so paid dividends count |
| R9 | Headline edge test: CPCV paths, PBO, Deflated Sharpe, MinBTL, SPA vs cash and vs buy-and-hold, one verdict | López de Prado AFML ch. 12, Bailey et al. 2014, Hansen 2005 | ✅ `packages/shared/src/overfit.ts`, `packages/backtest/src/cpcv.ts`; `trader cpcv`, Lab/MCP mode `cpcv`, single symbols and portfolio universes (pairs, baskets; equal-weight hold benchmark). The alpha SPA re-fits β on every bootstrap draw and buy-and-hold pays a round trip; DSR and MinBTL use effective trials (participation ratio, floored), with the raw-count DSR beside it; a positive OOS median is never called overfit; likely-real is withheld when the purge cap binds. Trials go into the ledger. Caveat: configs are simulated once over the full sample and CPCV selects on purged/embargoed per-bar returns, so a trade can straddle a block boundary (purge limits the leakage into selection) |
| R8 | Multiple-testing ledger: every optimisation run is recorded and the deflation counts all trials ever run on that dataset, not just this one | trials ledger in the DB | ✅ `trials_ledger` (symbols@tf, ≥50% range overlap, across strategies); DSR uses cumulative N and pooled trial variance; `trader trials`, `/api/trials` |
| R9 | Typed strategy parameters and causal reference assets | grid and mismatched-clock tests | 🟡 numbers, enums and booleans; read-only extra symbols at the same timeframe, loaded by backtest and forward runner. Single-strategy orders still trade the main symbol |
| R10 | User-supplied price history and provenance | CSV quality tests | 🟡 CSV only, with source and quality warnings; duplicate or unsorted times rejected. Parquet is not supported; gap counts include market closures |
| R11 | Python strategies use the same broker and lookahead audit | SMA parity and audit tests | 🟡 stdlib JSON-lines subprocess bridge, per-bar timeout; Python must be installed. Python code itself is not sandboxed |

## 3. Order management (pro desk)

| # | Requirement | Check | Status |
|---|---|---|---|
| O1 | Broker order state streamed (Alpaca trade updates, OANDA transaction stream), not polled | stream reconnects; state matches broker | ✅ Alpaca `trade_updates` websocket + OANDA transaction stream, heartbeat, reconnect with backoff, deduped |
| O2 | Reconciliation: positions and open orders compared with the broker on a schedule; breaks raised | `trader route reconcile` | ✅ baseline + our streamed fills vs broker positions every 15 min; breaks alerted, fee-in-coin dust separated, orders we did not send flagged |
| O3 | Pre-route risk limits: max order notional, max position, max daily routed notional, symbol allow-list, price collar vs last quote | routed order outside a limit is refused with the reason | ✅ allow-list, max order / position / daily USD, price collar, quote age; refusals carry the reason and are audited |
| O4 | Kill switch: one command cancels every routed open order and blocks new ones | `trader route kill` | ✅ `trader route kill`: cancels at every venue, blocks until `rearm`; state survives restart |
| O5 | Immutable audit log of every routed order request and response | append-only table; `trader route audit` | ✅ `route_audit` table; UPDATE/DELETE raise in SQLite triggers |
| O6 | Idempotent submission with client ids and lookup-before-retry | tests | ✅ unique `trader-…` client ids; a timeout / network error / 5xx triggers a lookup by client id (Alpaca `by_client_order_id`, OANDA `@id`) and never a blind resubmit; a 4xx is final |
| O7 | Alerts on fills, breaks, limit hits and kill — to a free channel (webhook / ntfy / Telegram) | alert delivered | ✅ webhook / ntfy / Telegram from env vars; fills, breaks, limit refusals, kill; repeats collapsed for 60 s |
| O8 | TWAP / VWAP with implementation shortfall | broker tests | ✅ |

## 4. Analytics

| # | Requirement | Check | Status |
|---|---|---|---|
| A1 | VaR / ES / correlations / tail share / what-if | Risk tab | ✅ historical simulation, plus EWMA-filtered HS. The model is backtested on the book (Kupiec POF, Christoffersen independence, Basel zone) and the one that passes is recommended |
| A6 | Options in the book's VaR and crisis stress by full revaluation, not delta | short-straddle test: delta-only understates the 99% VaR | ✅ every option is repriced on every historical day, aged by that day's calendar gap (BSM on the forward for crypto; BAW, or a dividend tree, for equity), with delta-only VaR, theta and a ±5/10-point vega stress beside it. **BTC/ETH implied vol moves with Deribit's DVOL history in each scenario**, so a crash brings its vol spike. Equity IVs are frozen at today's (no free IV history), and the report says which applied, how many days were vol-scaled, that DVOL is applied with β = 1 to every strike and expiry (no skew dynamics), and the scenario step (`horizon`: calendar day for crypto, trading day when stocks are in the book). Crisis replays reprice options along the path |
| A2 | **Transaction-cost analysis**: shortfall vs arrival, spread paid, impact, by symbol/size/hour | `trader tca` | ✅ delay / half-spread / impact / fees per fill. The broker now records the arrival mid, fill mid and spread; older fills are estimated from 1m bars and counted separately |
| A3 | Benchmark-relative performance: alpha, beta, tracking error, information ratio, up/down capture | Stats | ✅ account (realised equity) vs an SPY/BTC blend or any symbol; every backtest gets `vsHold` |
| A4 | Tax lots (FIFO / LIFO / HIFO), US wash-sale detection, PSX CGT | `trader tax` | ✅ FIFO/LIFO/HIFO, short/long-term, stock wash sales (±30 days, basis and holding period carried over), PSX CGT. "Substantially identical" = same symbol only |
| A5 | Stress tests from named historical crises (2008, 2020, 2022 rates, LUNA/FTX) replayed on today's book | Risk tab | ✅ 7 crises from real closes, labelled proxies, worst peak-to-trough. Close-to-close only; PSX names have no free index proxy |
| A7 | Modelled factor shocks on today's book (equities, rates, USD, crude, BTC with an IV spike, user-defined), labelled as models | β-mapped and direct positions, options fully revalued | ✅ `risk_scenarios` / `POST /api/risk/scenarios`: joint OLS β and R² per position on ≤ 500 common days, options repriced at the shocked spot and IV, unmapped or unpriced positions make the scenario `complete: false` instead of zero |
| A8 | Event risk: a dated, sourced calendar of what can move the book | sources answer or fall back, labelled | ✅ `market_events`: FOMC, CPI, jobs, GDP/PCE, earnings, projected ex-dividends, crypto expiries; each source reported as answered / fallback / unavailable. BLS blocks scripted access, so its dates come from a dated snapshot (checked against bls.gov) that needs refreshing when a new year is published |

## 5. Derivatives

| # | Requirement | Check | Status |
|---|---|---|---|
| D1 | Option chains from a free source (Deribit for BTC/ETH; Yahoo for US equities) | `trader options BTC` | ✅ Deribit (BTC/ETH/SOL/XRP, whole chain in one call, coin premium × forward) and Yahoo (any US ticker, cookie + crumb). Yahoo's own IVs are discarded and re-solved from the mid with the trailing dividend yield. Yahoo quotes are delayed and can be stale off-hours |
| D2 | Black–Scholes / Black-76 pricing, greeks, implied vol solver | unit tests vs reference values | ✅ generalised BSM (BS / Merton / Black-76), full greeks, Newton + bisection IV solver; tested against Hull Ex 15.6, Hull ch.19 greeks and Haug. On 606 live Deribit options, Black-76 at r=0 reproduces Deribit's mark to 0.066%. American equity model marks and greeks use BAW; a Leisen–Reimer tree supports escrowed discrete cash dividends and exercise boundaries. BAW is an approximation |
| D3 | Implied-vol smile and term structure / surface | chart | ✅ smile per expiry (ATM IV at the forward, 25Δ risk reversal and butterfly), term structure and a delta-by-tenor surface; charted in the Options panel and `trader smile` / `surface` |
| D4 | Multi-leg payoff builder with greeks at any date and price | UI + CLI | ✅ `trader payoff` and the Options panel's builder: options plus underlying legs, P&L at expiry and on any date, net greeks, breakevens, max profit and loss, legs added from the chain and paper-traded in one click |
| D5 | Futures term structure, basis and annualised carry (Deribit futures; exchange contract months) | `trader curve BTC` | ✅ Deribit futures and perpetual (basis vs the index), plus Yahoo contract months for 16 roots (CL, BZ, NG, HO, RB, GC, SI, HG, PL, ZC, ZW, ZS, ES, NQ, ZN, 6E) with carry vs the front month. Stale prints that break the curve are flagged, not plotted |
| D6 | Paper trading of options with expiry and exercise | broker tests | ✅ `OptionsBook` on the paper account: premium, marks, limit trade-through, fees, CBOE Reg-T and Deribit-style short margin with spread and covered-call offsets, cash settlement (crypto) and physical exercise and assignment (equity), stop-out. Equity short calls can be assigned after the preceding NYSE close using projected, estimated Yahoo dividends; option stop-out is covered by tests. Crypto uses Deribit delivery prices or complete 30-minute index history when available, otherwise falls back to the settlement/spot price and labels the fill |

## 6. Engineering

| # | Requirement | Check | Status |
|---|---|---|---|
| G1 | CI: typecheck + tests on every PR | GitHub Actions green | ✅ `.github/workflows/ci.yml`: typecheck, tests, build on every PR and push to main |
| G2 | Every new module has tests; broker changes need a test that would fail without them | review rule | 🟡 |
| G3 | Every external API is mocked in tests; no test touches the network or places an order | tests pass offline | ✅ |
| G4 | Docs: README, coach skill and this file updated in the same PR as the feature | review rule | ✅ |
| G5 | Reproducible research: every Lab run has a manifest (code commit + hash, data hash, result hash, data snapshot) and replays bit for bit | `trader lab-replay <id>` → MATCH | ✅ `data/runs/`, `/api/lab-runs`, MCP `research_runs` / `research_replay`; a mismatch says whether the code changed or determinism broke |
| G6 | Exact-money invariants under random order flow | property tests | ✅ fast-check, 500 random sequences: cash = start + ledger, every fee in the ledger, realised P&L reconciles, position = Σ signed fills, equity = balance + unrealised. Arithmetic is IEEE doubles to a 1e-6 USD tolerance, not decimal |
| G7 | Crash recovery: a restart mid-algo or straight after a trade neither loses nor repeats state | recovery drills | ✅ found and fixed: algo progress and the daily trade counter were saved on a 500 ms debounce, so a crash could resurrect a half-filled TWAP with no algo or reset the trade limit; they are now written in the same tick as the fill |
| G8 | A pro's desk day passes end to end in CI | acceptance suite | ✅ `apps/server/test/acceptance.test.ts`: account → stop rule → trade → VaR → stress → CPCV + manifest → replay → kill switch blocks and audits a routed order → restart keeps book, run and kill switch. Mocked feeds, ~2 s |
| G9 | Installs into any project as a Claude Code plugin | `claude plugin validate`, clean-folder session | ✅ `plugin/` generated by `npm run plugin` (self-contained MCP bundle, skills, guard hooks); CI fails when stale; a headless session from an empty folder loads it and answers live |
| G10 | Provenance says how fresh, how much and on what assumptions, not just where from | provenance tests | ✅ every MCP result: `asOf` (newest observation), `sample` (n, span), `assumptions`, `unavailable`, `complete` |

---

### Scorecard by trader type

A type is **ultra-high** only when every free requirement relevant to it is ✅.

| Type | Relevant sections | Status (2026-11-28) |
|---|---|---|
| Beginner | E1–E4, R1, A1 | ✅ ultra-high |
| Discretionary | E1–E6, A1–A3, O8 | 🟡 one line short: E6 is measured on Alpaca crypto only. FX (OANDA) and US stocks are wired and need market hours plus ≥ 20 samples |
| PSX | E2, A4 (PSX), R1–R3 | ✅ ultra-high, except PSX point-in-time index membership (no free machine-readable history) |
| Algo / quant | E1–E9, R1–R9 | 🟡 E6 as above; E9 stays partial because queue depth is inferred from prints (true depth needs L2 history, 💰) |
| Pro | all of sections 1, 3, 4, 5, 6 | 🟡 E6, E9, G2. Sections 3 (OMS), 4 (analytics) and 5 (derivatives) are fully met |

What would still make each 🟡 a ✅:
- **E6:** paper/practice shadow mode only builds consistency-check samples (≥ 20 per venue × market, then `trader calibrate`); it never upgrades E6. Live execution evidence needs micro-live fills (`MICRO_LIVE_LIMITS`), which only a human can arm.
- **E9:** nothing free closes it; the factor stays a user assumption and the report says so.
- **G2:** a review rule, not a feature: it is met PR by PR, never once and for all.
