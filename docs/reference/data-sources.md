# Data sources

Every source is free. Every tool result names the source and venue it used, and a source that fell back or failed is
listed in the result's `unavailable` block. `trader feeds` (or `market_feeds`) shows which feed serves each market now.

## Prices

| Market | Primary | Fallbacks | Notes |
|---|---|---|---|
| Crypto spot | Binance (live stream and order book) | Bybit, OKX | Real bid/ask. History back to 2017–2018 on any timeframe. |
| FX, metals | TradingView (real-time, real bid/ask, no key) | OANDA with a key (takes priority), Yahoo | Dukascopy's free archive deepens FX history for research, with missing months reported. |
| US stocks and ETFs | TradingView | Alpaca with a key (takes priority), Yahoo | Dividends from Yahoo, back decades. |
| Commodities | TradingView spot CFDs: gold, silver, platinum, palladium, WTI and Brent, natural gas, copper, corn, wheat, soybeans, coffee, sugar, cocoa | OKX perps, Yahoo futures | Traded in lots of one exchange contract, on real exchange hours. |
| Indices (DXY and others) | TradingView | Yahoo | No bid/ask on these: the spread is simulated around the real price and labelled "synthetic spread". |
| Pakistan Stock Exchange | TradingView / Yahoo (the full KSE-100 in PKR) | | See [the PSX section](#pakistan-stock-exchange). |

The feed reconnects by itself. When TradingView cannot serve a request (older intraday history, an outage), the next
feed does.

History without a TradingView account: about 10 days of 1m bars and roughly 5,000 bars on other intraday timeframes
(about 3 weeks of 5m, 11 months of 1h). Older intraday ranges come from Yahoo, which covers about two years back on 1h
and 4h, or about 60 days at 30m and below. Daily goes back decades.

## Derivatives

| Data | Source |
|---|---|
| Crypto option chains, futures, perpetuals, DVOL, delivery prices | Deribit (public API) |
| US equity option chains | Yahoo (IVs re-solved with American pricing) |
| Perp funding (current and history), perp open interest | Bybit, OKX |
| Exchange futures curves (energy, metals, grains, index, bond, FX) | Yahoo contract months |

## Macro, calendar and positioning

| Data | Source |
|---|---|
| Rates, policy rates, macro series | FRED |
| CPI and jobs report dates | BLS, with FRED as the fallback |
| FOMC, ECB, OPEC, Treasury auctions, ISM, JOLTS, index reviews | the publishers' own calendars, with dated fallbacks labelled as such |
| Crypto exchange announcements, option expiries | Deribit, exchange APIs |
| CFTC positioning (COT, TFF) | CFTC |
| Spot crypto ETF flows | Farside Investors (public tables) |
| Reg SHO threshold list, fails-to-deliver | Nasdaq Trader, SEC |
| Factor returns | Ken French's data library |
| S&P 500 membership history | fja05680/sp500 (MIT) |

## Pakistan Stock Exchange

The full KSE-100 (as of 2026-11-27, with sectors) quotes in PKR on the real PSX session: Mon–Thu 09:32–15:30, and
Friday 09:17–12:00 and 14:32–16:30 PKT. Ramadan hours switch in by themselves. The holiday calendar covers 2026 and
2027 (2027's Islamic dates are moon-sighting estimates and are marked as such).

- Sizing is cash-only (no leverage, whole shares), because PSX retail is a cash market.
- Real per-side costs: brokerage of 0.15% or Rs 0.03 a share, whichever is higher, plus PSX laga, the SECP levy, NCCPL
  and CDC charges, and 15% sales tax on all of them.
- The ±10% daily price band is enforced, and blank short selling is refused.
- After-tax stats apply capital-gains tax by July–June tax year: 15% for filers, 30% for non-filers, with losses
  carried forward three years.
- Any other PSX name opens by its Yahoo form, for example `FFC.KA`. PKR converts to the USD account at the live USDPKR
  rate.

## Unofficial sources

TradingView data comes through the community `@mathieuc/tradingview` client, which is unofficial. Set
`TRADER_NO_TRADINGVIEW=1` to turn it off; Yahoo and the keyed feeds still work. Some public pages block scripts; when
they do, the tool falls back to a dated copy and says so.
