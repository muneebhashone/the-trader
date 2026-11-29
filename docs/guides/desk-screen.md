# The Desk screen

The web app opens on the **Desk**: what you need before you touch a chart, on one screen. Every panel reads an
endpoint the MCP tools also use, so the numbers here are the numbers Claude quotes, from the same model with the same
provenance. **Chart** in the top bar switches to the [trading screen](charts-and-trading.md).

![The Desk screen](../assets/desk.png)

## Book

- Equity, unrealised P&L, margin used and free margin, with options included.
- Linear positions with entry, mark, stop and P&L. A position with no stop shows `none` in red.
- Option legs with average price, mark, implied vol and P&L, and the greeks per underlying (delta, gamma, vega per
  vol point, theta per day).
- **Rule breaches.** A held structure whose max loss at expiry is over the per-trade limit gets a red card with the
  max loss, its share of equity and the limit. Under it are the cheapest fixes from `risk_hedge`, priced at the touch
  with fees: cash in or out, max loss after (all-in, with its share of equity), and delta before and after. A fix
  that changes your view is marked.
- **Preview** prices the fix as one package: premium, fees, spread paid against the mid, margin needed, and whether
  the book after it is defined-risk and inside the rule. **Place package (paper)** puts it on. Your click is the
  confirmation; the fill is a paper fill at the touch.

## Risk

- The **VaR headline is the level that passed its own backtest**, with the model the backtest chose (historical or
  filtered historical simulation). If neither level passes, it says "no validated VaR" rather than quoting one.
- The backtest line under it: breaks against expected, the Basel zone, and pass or fail for each level.
- ES 97.5 from the same model, and gross and net exposure.
- For options: full-revaluation VaR against delta-only VaR. A large gap is short gamma.
- **Gap risk**: the option book's P&L at ±1, ±2 and ±3 ATR moves, with implied vol moved the way it historically
  moves with spot.
- **Crisis replays**: today's book through 2008, the 2015 China devaluation, Covid, the 2022 rate shock, LUNA, FTX
  and SVB, held to expiry and rolled at constant tenor. A window with no data or proxy says "not run".

## Today

- Events in the next 14 days with their time in the source's own timezone. High-importance events are marked;
  date-only events (an OPEC meeting) are shown as all-day today, not as past.
- Calendar coverage: which sources fell back to a dated copy or did not cover the window.
- BTC and ETH derivatives: perp funding in basis points per interval and annualised, the 30-day mean and where the
  latest print sits, DVOL with its 1-year percentile and 7-day change, perp open interest with its 7-day change, and
  the options put/call open-interest ratio. A source that failed is listed as missing.

## Desk calls

The desk's open probabilistic calls (claim, probability, target, invalidation, deadline), the track record (hits,
expected hits from the stated odds, Brier score), and contradictions between a call and the live macro board. With few
resolved calls it says the record is too short to read.

## Research

The latest Strategy Lab runs: mode, strategy and market, trades, Sharpe, deflated Sharpe, whether the number is out of
sample, and the result hash that replays it. **Open Lab** opens the [Strategy Lab](strategy-lab.md).

## Execution

The broker bridge (kill switch state, real-money routing, each paper venue and its equity), fill quality from TCA, and
the health of every data feed.
