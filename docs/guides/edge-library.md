# The edge library

**Edge** in the top bar of the Chart screen, `Ctrl K` → *Edge library*, or `trader edge`.

65 entries on where trading profits actually come from, and who holds each advantage:

- **Data**: open data nobody reads.
- **Structure**: market plumbing (order flow, dark pools, index rebalances, dealer gamma, borrow).
- **Access**: capital and access advantages.
- **Flows**: forced flows.
- **Playbooks**: the professional trades: basis, carry, the variance premium, merger and convertible arbitrage.
- **China**: T+1 and price limits, the dragon-tiger list, the northbound flow that stopped being published in 2024,
  off-exchange margin finance (场外配资), snowballs and DMA, the day short selling was switched off, the legal
  definition of HFT, A-share options routed through Hong Kong, the QDII premium, the policy put.
- **Russia**: blocked assets and the OTC exit, Type-C accounts, stablecoin rails, mirror trades, the
  sanctioned-commodity discount, trapped rupees.
- **Illegal**: insider trading, spoofing, front-running, painting the tape, naked shorting, pumps, window dressing,
  expert networks. These are described so you can recognise and defend against them.

Every entry answers the same four questions: **who holds it**, **the mechanism**, **how you exploit it or defend
against it**, and **why it decays and how it kills you**. The tier is accessibility, not quality: T1 you can act on
this week, T5 needs an entity or a jurisdiction.

## Live signals

The datasets the entries point at, fetched from the publishers and cached locally, each with its own as-of date
(`trader edge-live`, `market_positioning`):

- CFTC positioning (COT and TFF) for gold, silver, WTI, BTC and ES, with crowding percentiles against each contract's
  own history, and its freshness: current, delayed by a holiday, stale or unavailable.
- Spot crypto ETF flows.
- Today's Reg SHO threshold list, cross-referenced against your watchlist.
- SEC fails-to-deliver from the latest half-month archive, aggregated per symbol.
- PSX indices and the day's trades, volume and value.

Nothing is estimated: a failed feed reports its error instead of a number.

## What applies to me

Set your capital band and the markets you trade, and the library hides the edges you structurally cannot reach (prime
brokerage, IPO allocation, institutional basis trades).
