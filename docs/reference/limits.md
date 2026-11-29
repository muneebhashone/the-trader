# Known limits

These are labelled in the tools where they apply, not hidden. Open as of 2026-11-29.

## By design

- **Paper, not live.** Fills are simulated against live quotes. Execution quality on a real venue is not proven by
  paper fills, and no real money is routed from a Claude session.
- **Free data only.** Where only paid data could close a gap, the gap stays and is labelled.
- **No FIX connectivity.** The broker bridge uses the brokers' REST and streaming APIs.

## Data

- **No historical option tape.** Stress tests use Deribit DVOL, or a realised-vol proxy before DVOL existed, for
  implied vol, and say which. Crisis windows before an instrument existed use a labelled proxy or are "not run".
- **Unofficial and fragile sources.** TradingView goes through an unofficial client. OKX can be unreachable from some
  networks. The BLS calendar sometimes blocks scripts (FRED fills in). OPEC and some calendars come from dated
  fallbacks. Each failure is listed in `unavailable`.
- **FX history has gaps.** Dukascopy's free archive deepens EURUSD 4h history back to 2018, but some months are
  missing; research reports the gaps and caps the verdict below 90% coverage.
- **CFTC positioning is weekly** and delayed by holidays; its freshness is labelled.
- **Trading costs in research** come from a public order-book snapshot used as a historical proxy.

## Risk

- **One-day VaR on a short-option book understates it.** Read it beside the max loss, gap risk, crisis replays and
  scenarios.
- **`risk_hedge` searches the held expiry only.** Calendars and other expiries you build yourself and check with
  `exec_combo_preview`. Its prices are the touch at that moment; the package preview re-prices at its own time.
- **Factor betas can be weak.** Each shows its R²; weak fits are separated from scenario totals.

## Research

- **Slow strategies are hard to judge.** A daily trend filter with about 20 trades leaves CPCV too few paths, so the
  verdict is usually inconclusive. The desk adds two labelled supplementary tests: alpha against buy-and-hold at the
  same exposure, and a walk-forward fold bootstrap.
- **CPCV runs on one symbol for single-symbol strategies.** To test a strategy across several coins you run one CPCV
  per coin, and the trial ledger counts each separately, so the family of tests is undercounted.
- **Pre-registration is not enforced.** A declaration timed after the run is accepted; declare before you run.
- **The trial ledger is shared across sessions on one install.** Every test you and earlier sessions ran on the same
  data counts; `research_trials` with `explain: true` lists them.
- **Monte Carlo is a diagnostic.** Percentiles are suppressed below 30 usable trades or three months of history.

## The desk

- **The desk's track record is young.** Calls are scored as they resolve; with few resolved, there is no claim of skill.
- **Desk memory is per install, not per account.** Views, calls, lessons and reports are shared by every account on
  one install.

## Output size

Option chains and bars can be long. Payoff curves, research runs and scenarios are summaries by default; pass
`full: true` for everything. A CPCV result can still be large.
