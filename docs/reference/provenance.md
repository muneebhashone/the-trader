# Provenance

Every `trader` MCP tool result starts with a `provenance` block: where its numbers came from and what is weak about
them. The aim is that Claude cannot state a number more confidently than the data behind it allows. The desk skills
tell Claude to cite it.

| Field | Meaning |
|---|---|
| `endpoint` | The server endpoint the tool called. |
| `fetchedAt` | When the tool fetched the result. |
| `asOf` | The newest observation in the data: a quote's or bar's time, a run's end. It differs from `fetchedAt` for cached data and closed markets. |
| `sources` | The data sources and venues behind the numbers. |
| `sample` | The sample: how many bars, days or trials, and the span they cover. |
| `assumptions` | Model and method labels: the VaR method and horizon, the calibration state, the pricing model. |
| `syntheticSpread` | Symbols priced with a simulated spread, because that feed has no real bid/ask. |
| `delayed` | Symbols on a delayed feed, with the delay in seconds. |
| `stale` | Quotes older than five minutes, often just a closed market. |
| `closedMarket` | Symbols whose session is not open (pre-market, after hours or shut). |
| `wideSpread` | Symbols whose bid/ask is too wide to trade: over 100bp for stocks, 30bp for major FX, 100bp for other FX, 50bp for crypto and commodities. |
| `unavailable` | Sources that fell back or did not answer, and instruments or windows with no data. A gap is never silent. |
| `complete` | `false` when anything is unavailable or the scan was cut short. |
| `warnings` | Every warning the server attached to the result. |
| `truncated` | Large arrays that were downsampled to fit the context. |

## Where it matters most

- **VaR** says which model and level passed its own backtest, and calls the rest diagnostics.
- **Research** shows the trial count the Deflated Sharpe was computed against, the requested and evaluated dates, and
  the result hash that replays the run.
- **Factor scenarios** show each beta's R², and separate weak fits from the total.
- **The calendar** lists the sources that fell back to a dated copy or did not cover the window.
- **Desk calls** name the venue each call is scored on, and flag a mismatch with the venue on the macro board.

## Checking a number

Ask Claude where a number came from. It should give the source, the venue and the as-of time from this block. To
check independently, use the CLI (`trader quote`, `trader candles`, `trader risk`) or the endpoint in `endpoint`
against `http://127.0.0.1:4317/api/…`.
