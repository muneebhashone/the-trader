# Risk

Ask `/risk-officer`, use `risk_book`, `risk_stress`, `risk_scenarios` and `risk_hedge`, or open the Desk screen. The risk
engine replays today's book over about 500 real days, revalues options in full, and tests its own numbers before it
quotes them.

## VaR that backtests itself

- 1-day VaR at 95% and 99% and expected shortfall at 97.5%, by historical simulation (HS) and filtered historical
  simulation (FHS, which scales history to today's volatility).
- Each model is backtested on the last 250 days: Kupiec (are there as many breaks as expected?), Christoffersen (do
  breaks cluster?) and the Basel traffic-light zone.
- **The headline is the level that passes**, with the model that passed. If neither passes, the result says "no
  validated VaR" and the numbers are diagnostics only. A failure says which way it fails: too many breaks, too few, or
  clustering.
- The same VaR level is used before and after a proposed trade, so the comparison is like for like.
- Volatility is stated with its denominator (daily P&L standard deviation × √252, over gross USD exposure, with options
  in delta dollars).

## Options in the book

- **Full revaluation**: each leg is repriced at the scenario's spot and implied vol, not approximated by delta.
  Full-revaluation VaR is shown beside delta-only VaR; a large gap is short gamma.
- **Gap risk** at ±1, ±2 and ±3 ATR, instantaneous, with implied vol moved the way DVOL (or a realised-vol proxy)
  historically moves with spot.
- Per-leg tail contributions: which leg drives the expected shortfall.
- Vega stress by underlying.

## Crisis replays

Today's book through seven windows, from real daily closes: the 2008 financial crisis, the 2015 China devaluation, the
Covid crash, the 2022 rate shock, LUNA, FTX and SVB.

- Instruments that did not exist yet use a labelled proxy (an alt-coin → BTC, a stock → its sector ETF or SPY).
- Options are replayed two ways: **held** (expiring legs settle at intrinsic and the cash is kept) and **constant
  tenor** (they reopen at the same moneyness and tenor at model mid, without roll costs).
- A window with no data and no proxy for any position is "not run", never zero.

## Scenarios and factors

`risk_scenarios` shocks factors (equities, rates, the dollar, oil, crypto, vol) and maps each position by its fitted
beta. Every beta shows its R². A weak fit is greyed out and its contribution is shown separately, with the total
excluding it. FX is aligned to the 16:00 New York close before betas are fitted against US-session instruments, and an
FX beta that is implausible against the dollar index is flagged. Rates scenarios include the 2-year spread.

## Hedges that fit the rules

When a held options structure breaks the per-trade max-loss rule, `risk_hedge` finds the cheapest fixes:

- It searches single legs, pairs, three-leg combinations and **rolls** (buy back a short leg and sell another strike),
  on the held expiry.
- Each fix is priced at the touch with fees, with the max loss after (all-in, including what closing realises), the
  delta before and after, and whether it keeps your view. A fix that flips the sign of delta or keeps less than a
  quarter of it is a **view change**.
- `minDelta` and `maxDelta` keep only fixes inside the delta range you want.
- It also gives the cost of closing the whole structure, and protective wings ranked by tail cut per dollar.
- Proposed legs are netted against held legs, so a fix that closes a leg is valued as closing it.

Then preview the fix as one package with `exec_combo_preview`, or with **Preview** on the Desk screen.

## Before a trade

`exec_preview` re-risks the book with the trade added. In the CLI, `trader risk --add BTCUSDT:3000` does the same for
any hypothetical trade, and warns when two positions are really one bet.

## Reading a short-option book

One-day VaR understates a short-option book. Read it beside the max loss, the gap risk, the crisis replays (held and
rolled) and the scenarios, as the risk-officer skill does.
