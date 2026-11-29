# Options and futures

Ask `/options-desk`, use the `deriv_*` tools, or open **Options** in the top bar of the Chart screen.

## Chains, smiles and surfaces

- Live option chains with bid, ask, implied vol and open interest: **Deribit** for BTC, ETH, SOL and XRP, and
  **Yahoo** for any US stock or ETF. Yahoo's implied vols are re-solved with American pricing using the trailing
  dividend yield.
- The smile per expiry: ATM IV, 25-delta risk reversal and butterfly, and the expected move.
- The term structure and the vol surface. Points that do not fit their neighbours are flagged as outliers.
- Realised vol against implied vol.

## Futures curves

Basis and annualised carry: Deribit futures and perpetuals, and exchange contract months for oil, gas, metals, grains,
index, bond and FX futures. Stale prints are flagged.

## Crypto derivatives

`market_crypto_derivs` (and the `/premarket` brief): perp funding from Bybit and OKX in basis points per interval and
annualised, the 30-day mean and the latest print's percentile, Deribit DVOL with its 1-year percentile and 7-day change,
perp open interest with its 7-day change, and options open interest with the put/call ratio and the largest strikes.

## Payoffs and greeks

- `deriv_payoff`, or the payoff builder: P&L at expiry and on any date, net greeks, breakevens, max profit and loss.
- The dollar change per 1% move in the underlying (delta and gamma), and the value at zero and at three times spot.
- About 25 points by default (the ends, the strikes and the breakevens); `full: true` returns the whole curve.

## Paper options

- Longs are paid in full; shorts carry CBOE / Deribit-style margin with spread offsets.
- Expiry settles automatically: crypto in cash at the Deribit delivery price (or a complete 30-minute index history
  when available, otherwise a labelled fallback); stock options deliver 100 shares.
- Equity marks and greeks use American pricing. Short calls can be assigned after the previous NYSE close, using
  estimated ex-dividend dates projected from Yahoo's dividend history.
- **Packages**: up to six legs placed as one ticket with `exec_combo_preview`. The per-trade max-loss rule is judged on
  the structure after the package.
- The journal books packages, not tickets. A ticket that closes legs of a held structure and opens new ones is
  booked as an adjustment of that structure, with 1R restated on what it can still lose.

## The options rule

New accounts limit the max loss at expiry of any options structure to 1% of equity. An undefined-risk structure (a
naked short) is refused at entry. A structure held before the rule applied is shown as a breach; `risk_hedge` gives the
cheapest fix. See [risk](risk.md#hedges-that-fit-the-rules).

## CLI

```bash
npm run -s trader -- options BTC
npm run -s trader -- smile SPY
npm run -s trader -- surface ETH
npm run -s trader -- curve CL
npm run -s trader -- payoff "long 1 BTC-25DEC26-60000-C, short 1 BTC-25DEC26-70000-C"
npm run -s trader -- option-order …
npm run -s trader -- option-book
```

## What it cannot do

There is no free historical option tape. Stress tests use DVOL, or a realised-vol proxy before DVOL existed, for
implied vol, and say which. `risk_hedge` searches the held expiry only; calendars and other expiries you build yourself
and check with `exec_combo_preview`.
