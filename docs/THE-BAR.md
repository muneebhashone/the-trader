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
| E6 | **Shadow-measured fills**: every paper fill can be mirrored to a real broker paper account and the gap logged | `trader route shadow` shows ≥1 mirrored fill per venue | 🟡 |
| E7 | **Self-calibrating costs**: slippage/impact parameters fitted from the shadow log per market, with a confidence interval, and applied on request | `trader calibrate` prints fitted parameters + CI | ❌ |
| E8 | Tick-level replay for crypto from free exchange trade archives (aggTrades), so intrabar order is data, not assumption | backtest `--ticks` on BTCUSDT reproduces bar OHLC exactly | ❌ |
| E9 | Queue-position model for resting limits using real trade prints | limit fill probability depends on traded volume at the price | ❌ |
| E10 | Order-book (L2) history for equities | — | 💰 |

## 2. Research integrity

| # | Requirement | Check | Status |
|---|---|---|---|
| R1 | No lookahead by construction; audit re-runs on truncated data | `--audit` PASS | ✅ |
| R2 | Optimiser reports Deflated Sharpe and plateau; walk-forward reports efficiency and churn | Lab output | ✅ |
| R3 | Portfolio backtests on one shared account | portfolio tests | ✅ |
| R4 | **Point-in-time universes** where free data exists (S&P 500 membership history), with members that later left the index kept in the test | `@sp500-pit` universe; a backtest in 2008 includes names removed since | ❌ |
| R5 | Delisted-stock prices | — | 💰 (members with no free price history are listed, never silently dropped) |
| R6 | **Forward test**: a Lab strategy runs unchanged on live data on the paper account, and its live results are compared with what the backtest predicted for the same period | `trader run <strategy>`; drift report | ❌ |
| R7 | Factor attribution: returns explained by market, size, value, momentum (Fama–French, free) with alpha and its t-stat | `trader attribution` | ❌ |
| R8 | Multiple-testing ledger: every optimisation run is recorded and the deflation counts all trials ever run on that dataset, not just this one | trials ledger in the DB | ❌ |

## 3. Order management (pro desk)

| # | Requirement | Check | Status |
|---|---|---|---|
| O1 | Broker order state streamed (Alpaca trade updates, OANDA transaction stream), not polled | stream reconnects; state matches broker | ❌ |
| O2 | Reconciliation: positions and open orders compared with the broker on a schedule; breaks raised | `trader route reconcile` | ❌ |
| O3 | Pre-route risk limits: max order notional, max position, max daily routed notional, symbol allow-list, price collar vs last quote | routed order outside a limit is refused with the reason | ❌ |
| O4 | Kill switch: one command cancels every routed open order and blocks new ones | `trader route kill` | ❌ |
| O5 | Immutable audit log of every routed order request and response | append-only table; `trader route audit` | ❌ |
| O6 | Idempotent submission with client ids and lookup-before-retry | tests | 🟡 |
| O7 | Alerts on fills, breaks, limit hits and kill — to a free channel (webhook / ntfy / Telegram) | alert delivered | ❌ |
| O8 | TWAP / VWAP with implementation shortfall | broker tests | ✅ |

## 4. Analytics

| # | Requirement | Check | Status |
|---|---|---|---|
| A1 | VaR / ES / correlations / tail share / what-if | Risk tab | ✅ |
| A2 | **Transaction-cost analysis**: shortfall vs arrival, spread paid, impact, by symbol/size/hour | `trader tca` | ❌ |
| A3 | Benchmark-relative performance: alpha, beta, tracking error, information ratio, up/down capture | Stats | ❌ |
| A4 | Tax lots (FIFO / LIFO / HIFO), US wash-sale detection, PSX CGT | `trader tax` | 🟡 (PSX only) |
| A5 | Stress tests from named historical crises (2008, 2020, 2022 rates, LUNA/FTX) replayed on today's book | Risk tab | 🟡 (worst days only) |

## 5. Derivatives

| # | Requirement | Check | Status |
|---|---|---|---|
| D1 | Option chains from a free source (Deribit for BTC/ETH; Yahoo for US equities) | `trader options BTC` | ✅ Deribit (BTC/ETH/SOL/XRP, whole chain in one call, coin premium × forward) and Yahoo (any US ticker, cookie + crumb). Yahoo's own IVs are discarded and re-solved from the mid with the trailing dividend yield. Yahoo quotes are delayed and can be stale off-hours |
| D2 | Black–Scholes / Black-76 pricing, greeks, implied vol solver | unit tests vs reference values | ✅ generalised BSM (BS / Merton / Black-76), full greeks, Newton + bisection IV solver; tested against Hull Ex 15.6, Hull ch.19 greeks and Haug. On 606 live Deribit options, Black-76 at r=0 reproduces Deribit's mark to 0.066%. European only: American early exercise is not priced |
| D3 | Implied-vol smile and term structure / surface | chart | ✅ smile per expiry (ATM IV at the forward, 25Δ risk reversal and butterfly), term structure and a delta-by-tenor surface; charted in the Options panel and `trader smile` / `surface` |
| D4 | Multi-leg payoff builder with greeks at any date and price | UI + CLI | ✅ `trader payoff` and the Options panel's builder: options plus underlying legs, P&L at expiry and on any date, net greeks, breakevens, max profit and loss, legs added from the chain and paper-traded in one click |
| D5 | Futures term structure, basis and annualised carry (Deribit futures; exchange contract months) | `trader curve BTC` | ✅ Deribit futures and perpetual (basis vs the index), plus Yahoo contract months for 16 roots (CL, BZ, NG, HO, RB, GC, SI, HG, PL, ZC, ZW, ZS, ES, NQ, ZN, 6E) with carry vs the front month. Stale prints that break the curve are flagged, not plotted |
| D6 | Paper trading of options with expiry and exercise | broker tests | ✅ `OptionsBook` on the paper account: premium, marks, limit trade-through, fees, CBOE Reg-T and Deribit-style short margin with spread and covered-call offsets, cash settlement (crypto) and physical exercise and assignment (equity), stop-out. 13 tests. Not modelled: American early exercise and early assignment; crypto settles at spot, not Deribit's 30-minute TWAP; linear stop-out does not close option positions |

## 6. Engineering

| # | Requirement | Check | Status |
|---|---|---|---|
| G1 | CI: typecheck + tests on every PR | GitHub Actions green | ❌ |
| G2 | Every new module has tests; broker changes need a test that would fail without them | review rule | 🟡 |
| G3 | Every external API is mocked in tests; no test touches the network or places an order | tests pass offline | ✅ |
| G4 | Docs: README, coach skill and this file updated in the same PR as the feature | review rule | ✅ |

---

### Scorecard by trader type

A type is **ultra-high** only when every free requirement relevant to it is ✅.

| Type | Relevant sections | Ultra-high when |
|---|---|---|
| Beginner | E1–E4, R1, A1 | ✅ today |
| Discretionary | E1–E6, A1–A3, O8 | E6, A2, A3 met |
| PSX | E2, A4 (PSX), R1–R3 | ✅ today, except PSX point-in-time index membership (no free machine-readable history) |
| Algo / quant | E1–E9, R1–R8 | every R and E line met |
| Pro | all of sections 1, 3, 4, 5, 6 | every non-💰 line met |
