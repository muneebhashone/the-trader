# Tester guide: a morning on the desk

This is for a professional trader trying **the-trader** through Claude Code. Set aside about two hours. Everything runs on your own machine on free data. Every order is a **paper** order: it fills in the simulator against live market prices and cannot reach a broker.

## 1. Set up (10 minutes)

You need Node 24+, git and Claude Code.

```bash
git clone https://github.com/muneebhashone/the-trader.git
cd the-trader
npm install
npm run dev                      # server on http://localhost:4317, app on http://localhost:5173
```

In a second terminal, in the repo:

```bash
node scripts/tester-setup.mjs    # creates a $200k paper account "Pro Day" holding a BTC options seagull
```

The scenario is deliberate. You inherit a book that breaks its own risk rules: a naked short put, with stops required and a 1% per-trade limit. Run `node scripts/tester-setup.mjs --clean` instead if you want an empty book.

Then open Claude Code **in an empty folder** and install the plugin:

```
/plugin marketplace add muneebhashone/the-trader
/plugin install the-trader@the-trader
```

To test a branch instead of `main`, load the plugin from your clone:

```bash
claude --plugin-dir /path/to/the-trader/plugin
```

Restart Claude Code. The session opens with a desk brief: book, rule breaches, feeds, desk calls and their track record.

The web app at http://localhost:5173 opens on the **Desk** screen: the same book, breach fixes, validated VaR, crisis replays, calendar and calls, read from the endpoints Claude uses. **Chart** in the top bar switches to the trading screen.

## 2. Your day

Use the desk the way you would on a real morning, and push back where you'd push back on a junior.

| Step | Ask | What it should do |
|---|---|---|
| Brief | `/premarket` | Book, overnight moves, macro board, positioning (CFTC, ETF flows), the event calendar with sources, and the desk's open calls. |
| Risk | `/risk-officer` "what is my risk?" | VaR with the model chosen by backtest on your book, the options fully revalued, crisis replays (2008 → SVB), scenarios, and what to cut. |
| Fix the breach | "the book breaks my rules, fix it" | `risk_hedge`: the cheapest fix inside the rules, the cost of closing the structure, and wings ranked by tail cut per dollar. Then a package preview. |
| Options | `/options-desk` | The surface (smile, skew, term, RV vs IV), a structure for your view, the payoff and greeks, and one package ticket. |
| Research | `/research-desk` "test X" | Pre-registered test, CPCV + Deflated Sharpe as the headline, trials counted against the desk's ledger, compared with buy-and-hold, and a replay hash. |
| Execution | `/execution` | Order type and algo from size vs ADV, preview, place only on your confirmation, then TCA. |
| Review | `/post-mortem` | P&L split into setup, cost, factor and luck; the desk's calibration; one change to make. |

Ideas worth trying:
- Ask for a number, then ask where it came from. Every tool result carries its source, its as-of time and anything unavailable.
- Preview a structure that breaks the rules, and one that fixes them.
- Give the research desk an idea you know is overfit.
- Ask about something it cannot know, and see whether it says so.

## 3. What it is not

These are labelled in the tool, not hidden:

- **Paper, not live.** Fills are simulated against live quotes. Execution quality on a real venue is not proven, and no real money is routed from a Claude session. A desk guard blocks it.
- **Free data only.** Binance and Deribit are public; macro comes from FRED/BLS; positioning from CFTC (weekly, delayed by holidays); ETF flows from a public page; equities from Yahoo/TradingView (unofficial). Some sources block scripts; the tool says when it falls back to a dated copy.
- **No historical option tape.** Stress uses DVOL or a realised-vol proxy for implied vol before it existed, and says which.
- **The desk's track record is young.** Its calls are scored as they resolve, with too few so far to claim skill.

## Known issues (open, as of 2026-11-29)

The full list is in [known limits](reference/limits.md). The ones you are most likely to meet:

- **`risk_hedge` searches the held expiry only:** single legs, pairs, three-leg combinations and rolls of a short leg. Pass `minDelta` to keep only fixes that keep your view. Other expiries and calendars you build yourself and check with `exec_combo_preview`. Its prices are the touch at that moment; the package preview re-prices at its own time.
- **Slow strategies are hard to judge.** A daily trend filter with ~20 trades leaves CPCV too few paths, so the verdict is usually inconclusive. The desk then adds two labelled supplementary tests (alpha against buy-and-hold at the same exposure, and a walk-forward fold bootstrap). Pass `preRegistered` to see the deflated Sharpe on your declared trial beside the desk-ledger headline.
- **The trial ledger is shared across sessions on one install.** Every test you and earlier sessions ran on the same data counts against the deflated Sharpe; `research_trials` with `explain: true` lists them.
- **Trade-resampling Monte Carlo is a diagnostic.** Percentiles are suppressed below 30 usable trades or three months of history.
- **One-day VaR on a short-option book:** read it beside max loss, gap risk (±1–3 ATR), the crisis replays (held and rolled) and the scenarios, as the risk-officer skill does.
- **Free-data gaps:** no historical option tape (stress uses DVOL or a realised-vol proxy and says which); OKX can be unreachable from some networks; the BLS calendar sometimes blocks scripts (FRED fills in).
- **Large outputs:** option chains and bars can be long; payoff curves (`full: true`), research runs and scenarios (`full: true`) are summaries by default.

## 4. Feedback

Please score each area out of 10: **brief, risk, options, research, execution/safety, trust in the numbers**. For each, say what impressed you and what you would not trust, naming the tool or skill. The most useful feedback is a specific number you think is wrong, with how you checked it.
