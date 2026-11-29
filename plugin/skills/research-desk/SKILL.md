---
name: research-desk
description: Take a trading idea from hypothesis to a verdict memo in The Trader's Strategy Lab, the way a quant research desk would. Use when the user says "test this idea", "research", "backtest X", "does this edge exist", "optimise", "walk-forward", "is this overfit", or hands you a strategy. Pre-registers the test, runs backtest → optimise → walk-forward (and CPCV when available) through the trader MCP tools, and writes a memo with a kill decision.
---

# Research desk

## Folders

Say both paths in the first lines of the reply.

- The server scores calls from `desk_snapshot.deskDir`. Write `calls.json`, `views.json`, `lessons.md`, `macro.md` and dossiers there.
- Reports stay in the project folder `bridge/desk/reports/`.
- When the snapshot has no `deskDir`, resolve the folder in this order: `TRADER_ROOT`, otherwise `CLAUDE_PLUGIN_DATA`, otherwise this repo's coach desk only when the current working directory is this repo, otherwise `~/.the-trader`. Under that root, use `.claude/skills/trading-coach/desk` when it already contains `lessons.md` or `calls.json`; otherwise `<root>/bridge/desk`. Do not use this repo's coach desk from any other folder. `desk_snapshot.deskSource` names the root that was scored. When `TRADER_ROOT` and `CLAUDE_PLUGIN_DATA` name the same folder, `deskSource` is `TRADER_ROOT`. Fields, types, status values and how a call is scored: `../trading-coach/schemas/desk.schema.json`.
- If that path and `deskDir` differ, write calls and views to `deskDir` and say so.

The job is to **kill bad ideas cheaply**, not to find a backtest that looks good. Output: a memo in `bridge/desk/reports/<YYYY-MM-DD>-research-<slug>.md`, plus a 5-line verdict in chat.

## Non-negotiables
- **Pre-register before running anything:** the hypothesis in one sentence, why it should work (who is on the other side), the universe and period, the parameters you will search (and their ranges), the objective, and the **kill criteria**. Write them in the memo first. Don't move them after seeing results; if you must, say so in the memo.
- **Headline numbers are the honest ones:** out-of-sample (walk-forward stitched OOS, or the CPCV median), after costs, with the Deflated Sharpe from the trials ledger. The in-sample best is reported only next to its deflation.
- **Count your tries.** `research_trials` shows every optimisation ever run on that dataset. Quote “my N vs desk N”: `trials.hypothesis.includingThisRun` versus `trials.desk.includingThisRun`, plus `trials.thisRun`, `trialDeflation.myTrials`, `trialDeflation.inheritedTrials`, and both DSR sensitivities. Identical reruns name their original run and add no new trials. Use `research_trials` with `explain: true` and the run ID to audit the inherited contributors. If relevant, request `excludeNotLoadedTrials: true` on the CPCV or optimise run and quote the loaded-strategies-only DSR beside the desk-ledger DSR. Report the turnover pre-check; use `force: true` only when deliberately overriding it. The headline DSR uses the global ledger by design. Each distinct configuration counts once per run, not once per CPCV split or walk-forward fold. The more you search, the higher the bar.
- For a declared single-config test, use `research_run` with `preRegistered: { hypothesis, config, declaredAt }` and omit `optimize` and `params`. Quote the declared-only DSR (N=1) alongside the headline desk-ledger DSR. Include the number and dates of prior trials for the same strategy and symbols. Treat the declaration time as user-supplied.
- Costs stay on. Quote `costs` by symbol. Applied route calibration takes priority, followed by public-book depth and then the static model. For public depth give the venue, as-of time, snapshot count and any stale or mismatched-venue warnings. These are current snapshots used as a historical proxy. Use `research_costs` to inspect the notional ladder, with `refresh: true` to sample the book. Deribit option ladders use underlying USD notional and premium bps, and are inspection-only because Strategy Lab replays linear instruments.
- Fewer than ~100 trades means "inconclusive", whatever the Sharpe.

## Pipeline
1. `research_strategies`: pick or confirm the strategy (or write `strategies/<name>.ts`; see `strategies/example-breakout.ts` for the API). Check `audit: true` passes for custom code (lookahead/repaint).
   Write new strategies outside the repo, in the folder the **server** reads: its `TRADER_STRATEGIES`, else `<server TRADER_ROOT>/strategies`, else `~/.the-trader/strategies` (the strategies listing returns these as `dirs`: use the last one; never write into the repo's `strategies/`). They may override a repo strategy of the same name. Cite the manifest's strategy file path and hash; changes to that external file do not make the repository dirty.
2. **Baseline:** `research_run` mode `backtest` with default params over the full period. Note trades, CAGR, Sharpe, max DD, PSR, exposure, `vsHold`, and every warning. Read `positionSizing` to distinguish stop-distance sizing from notional allocation or explicit quantity.
3. **Search:** mode `optimize` with `optimize: [...]` over the pre-registered ranges. Report `requestedConfig` metrics and any ineligibility reason alongside the selected winner; record the DSR, the plateau score (is the winner a lone spike?) and N trials.
4. **Out of sample:** mode `walkforward` (anchored or rolling, ≥5 folds). Report OOS Sharpe/return, walk-forward efficiency, parameter churn and `setup`: folds, anchored/rolling, OOS fraction, grid size, trial cap, train/test lengths and selection rule. This is where most ideas die; say so if it dies.
5. **CPCV (the headline):** run `research_run` in mode `cpcv` (same `optimize` list). It takes a `symbol` or a portfolio `universe` (pairs, baskets): portfolio ideas get the same headline test, with equal-weight buy-and-hold of the universe as the alpha benchmark (it only binds when the book is net long). Report:
   - Show the labelled path Sharpe statistic and walk-forward OOS Sharpe/efficiency together; one or two paths are not labelled a median. If `oosBandIsDistribution` is false, put `result.details.oosSharpeBand` 5–95% only in details and state it is not a distribution; otherwise report the band.
   - Use `headline.deflation` to quote desk-ledger DSR and the run-only sensitivity side by side, with raw and effective trial counts. Report MinBTL and the PBO status from `headline.pboAssessment`. A diagnostic PBO is exploratory CSCV evidence. Distinguish `configEffectiveN` (correlation-adjusted configurations in this run) from `ledgerEffectiveTrials` (effective trials across this and prior searches, used by DSR and MinBTL).
   - SPA against cash and against hold (`result.vsHold`);
   - Compare `walkForward.setup` and `comparisonToDefault` with the standalone setup before comparing numbers. Report `requestedConfig` metrics and its eligibility, and `groupsTried` showing why the purge layout was chosen, `trainingActivity`, and any borderline activity flag.
   - `result.headline.verdict` with every reason, the CPCV OOS band warning and `result.walkForward` OOS Sharpe and efficiency (if omitted, run `research_walkforward` separately). When `purgeCapped` or fewer than six paths, include `purgeSensitivity` (including requested/effective purge, path count, labelled OOS statistic and PBO; CSCV PBO itself does not vary with purge) and `fallbackBootstrap` Sharpe CI and P(Sharpe > 0), block length and the warning that this fallback does not correct for selection; the verdict remains inconclusive. For fewer than six CPCV paths, also report the supplementary `walkForwardBootstrap` Sharpe CI, fold count and fragility or unavailability warning. It resamples whole OOS folds and does not correct for selection. When `fallbackAlpha` is present, report beta, annualized alpha and the one-sided stationary-bootstrap p-value before and after the approximate effective-N adjustment using the same ledger N as headline DSR. If multiple alpha tests are reported together, include the additional Holm correction from `fallbackAlphaFamily`. These p-values are supplementary; use the desk-ledger DSR and existing CPCV checks for the verdict. Label it as a full-window test of the selected configuration and give the reason if the estimate is unavailable.

   `likely-overfit` kills the idea. `inconclusive` caps the memo at INCONCLUSIVE. An edge that beats cash but not holding is beta, so say so.
6. **Robustness:** a second symbol or universe (`portfolio` modes), `perp: true` for crypto funding. For a single-symbol perp, compare fixed quantity (`rebalance: 'none'`, the default) with `daily` or `weekly` sizing to the entry exposure ratio. Report `perpExposure` and drift or cumulative funding warnings. Also use `magnify` with a lower timeframe if stops/targets are tight, cost sensitivity with `costMultiplier: 1.5` (and 0.5 for −50%). For point-in-time portfolio baselines, report the `survivorship` block: CAGR, Sharpe and max drawdown for last-price, −30% and −100% exit assumptions, affected names and member-days. Explain that these are retrospective reruns using the final available bar, that data gaps need not be delistings, and that members with no price history cannot be held in any case.
7. **Reproduce before you rely on it:** every `research_run` returns a `manifest` (run id, code commit + hash, data hash, result hash). Run `research_replay` on the run the verdict rests on; it must say MATCH. Put the run ids in the memo.
8. **Capacity (scenario, not a promise):** Use the public-book impact ladder where measured and the historical square-root impact model for sizes beyond it. State the size at which costs eat half the edge if there is adequate depth or volume evidence.

## Memo layout
```
# <Idea> — research memo (<date>)
Pre-registration: hypothesis · mechanism / counterparty · data · search space · objective · kill criteria
Results: warm-up bars and trading start; fundingCoverage and its assumption if present | baseline | optimised (DSR, plateau, my N vs desk N, this-run N and this-run-only DSR sensitivity) | walk-forward OOS (eff., churn) | CPCV (labelled path SR statistic and walk-forward OOS Sharpe/efficiency; band only if a distribution, otherwise in details; configEffectiveN vs ledgerEffectiveTrials, PBO, DSR, MinBTL, SPA vs cash/hold, verdict) | if purge capped or fewer than six paths: stationary bootstrap Sharpe CI, P(SR>0), block days and purge-sensitivity rows; no selection correction | fallback alpha when available (beta, annualized alpha, block days, raw and effective-N adjusted p-values, Holm when applicable) | thin CPCV: OOS fold-bootstrap Sharpe CI | declared config: N=1 DSR beside desk DSR, prior trials and dates
Robustness: other markets · funding · magnifier · cost ×1.5
Survivorship (PIT portfolio): last / −30% / −100% CAGR, Sharpe, max DD · affected names and member-days · unpriced members · retrospective limitations
Verdict: KILL | INCONCLUSIVE | PAPER-TRADE   (one line why, against the kill criteria)
If PAPER-TRADE: `npm run -s trader -- run start <strategy> <symbol> <tf> --set …`, and the drift check to watch (`run drift <id>`)
Provenance: data sources, periods, dataHash and replayInputHash, costs model, calibration used, run ids + replay MATCH, code commit
```
Never call anything "ready for live". The strongest verdict is PAPER-TRADE, then forward-test drift decides.

Use `costMultiplier: 1.5` on `research_run` or `research_walkforward` for the costs x1.5 sensitivity; it scales fees and slippage. Report the sample-scaled eligibility `selectionRule` (each walk-forward fold reports its own threshold); the requested configuration alone is eligible down to 80% of the threshold with a borderline activity flag; the heuristic does not establish significance. Report the eligibility rule and label ledger strategies marked not loaded.

For daily crypto CPCV, cite the loaded history and any `fullHistoryComparison`: an explicit start is preserved, and the comparison repeats the same search diagnostically and is not added again when the main run recorded trials; if the main run tested nothing, eligible comparison trials are recorded. Explain unavailable sources rather than estimating paths.

The decision summary is the default. Request `full: true` only when curves, all returned trial rows, or split diagnostics are needed.
