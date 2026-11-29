import type { BacktestResult } from './types.ts';
import type { OptimizeResult, WalkForwardResult } from './optimize.ts';

const pct = (v: number | null | undefined, d = 1) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(d)}%`);
const num = (v: number | null | undefined, d = 2) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(d));
const usd = (v: number) => `${v < 0 ? '-' : ''}$${Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
const date = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);

/** One-line judgement of a single backtest, worst problem first. */
export function backtestVerdict(r: Pick<BacktestResult, 'metrics'>): string {
  const m = r.metrics;
  if (m.totalReturn <= 0) return 'Loses money after costs.';
  const alpha = m.vsHold;
  const relative = m.totalReturn <= m.holdReturn ? 'Beats cash, not the asset on total return.' : 'Beat buy-and-hold on total return.';
  if (!alpha || !Number.isFinite(alpha.alphaT) || !Number.isFinite(alpha.alphaAnn)) return `${relative} Benchmark-adjusted alpha is unavailable. Edge is inconclusive.`;
  const alphaText = `Buy-and-hold-adjusted annualized alpha ${pct(alpha.alphaAnn, 2)} (Newey–West t = ${num(alpha.alphaT, 2)}).`;
  if (alpha.alphaAnn <= 0 || alpha.alphaT < 2) return `${relative} ${alphaText} Positive alpha is not established.`;
  if (m.trades < 30) return `${relative} ${alphaText} Inconclusive with only ${m.trades} trades.`;
  return `${relative} ${alphaText} There is statistically supported positive alpha in this full sample. Check whether it holds out of sample.`;
}

export function formatBacktest(r: BacktestResult): string {
  const m = r.metrics;
  const L: string[] = [];
  L.push(`${r.strategy} on ${r.symbol} ${r.tf}  ${date(r.from)} → ${date(r.to)}  (${m.bars} bars, ${num(m.years, 1)} yrs)`);
  L.push(`params ${Object.entries(r.params).map(([k, v]) => `${k}=${v}`).join(' ') || '(none)'}  · fill ${r.config.fill} · slippage ${r.config.slippage} · limits fill on ${r.config.limitFill} · spread ${r.config.spread} · risk ${pct(r.config.risk, 1)}/trade${r.config.magnifier ? ' · magnifier on' : ''}`);
  L.push('');
  L.push(`  Return      ${pct(m.totalReturn)}  (CAGR ${pct(m.cagr)})        buy & hold ${pct(m.holdReturn)}`);
  L.push(`  Sharpe      ${num(m.sharpe)}  Sortino ${num(m.sortino)}  Calmar ${num(m.calmar)}   buy & hold Sharpe ${num(m.holdSharpe)}`);
  L.push(`  Max DD      ${pct(m.maxDrawdown)}  (longest underwater ${m.maxDrawdownBars} bars)   buy & hold DD ${pct(m.holdMaxDrawdown)}`);
  if (m.vsHold) {
    const b = m.vsHold;
    L.push(`  vs hold     alpha ${pct(b.alphaAnn)}/yr (t ${num(b.alphaT, 1)})  beta ${num(b.beta)}  tracking error ${pct(b.trackingError)}  IR ${num(b.informationRatio)}  capture up ${num(b.upCapture)} / down ${num(b.downCapture)}`);
  }
  L.push(`  Vol (ann.)  ${pct(m.annVol)}  Ulcer ${num(m.ulcer * 100, 1)}  Exposure ${pct(m.exposure, 0)} of bars · peak notional/equity ${num(m.maxExposure, 2)}x (bar closes)`);
  L.push(`  Trades      ${m.trades}  win ${pct(m.winRate, 0)}  PF ${num(m.profitFactor)}  exp ${usd(m.expectancyUsd)}/trade  ${m.expectancyR !== null ? `${num(m.expectancyR)}R` : ''}`);
  if (m.expectancyRCI) L.push(`              95% CI of expectancy: ${num(m.expectancyRCI.lo)}R … ${num(m.expectancyRCI.hi)}R`);
  L.push(`  Avg win/loss ${num(m.avgWinR)}R / ${num(m.avgLossR)}R   avg hold ${num(m.avgHoldBars, 1)} bars   worst losing streak ${m.longestLossStreak}`);
  L.push(`  Costs       fees ${usd(m.fees)}  financing ${usd(m.financing)}${m.rejectedOrders ? `   rejected orders ${m.rejectedOrders}` : ''}`);
  L.push(`  PSR         ${pct(m.psr, 0)} probability the true Sharpe is above 0`);
  if (m.monteCarlo?.reliable) {
    const mc = m.monteCarlo;
    L.push(`  Monte Carlo (${mc.sims} trade block resamples): CAGR p5 ${pct(mc.cagr.p5)} / p50 ${pct(mc.cagr.p50)} / p95 ${pct(mc.cagr.p95)}`);
    L.push(`              closed-trade max DD p5 ${pct(mc.maxDrawdown.p5)} / p50 ${pct(mc.maxDrawdown.p50)} / p95 ${pct(mc.maxDrawdown.p95)} · P(loss) ${pct(mc.probLoss, 0)} · P(DD ≥ ${pct(mc.ruinDrawdown, 0)}) ${pct(mc.probRuin, 0)}`);
  } else if (m.monteCarlo) L.push(`  ${m.monteCarlo.note}`);
  L.push('');
  L.push(`Verdict: ${backtestVerdict(r)}`);
  for (const w of r.warnings) L.push(`  ! ${w}`);
  return L.join('\n');
}

export function formatOptimize(o: OptimizeResult, top = 10): string {
  const L: string[] = [];
  L.push(`Tested ${o.tested} configurations (${o.gridSize} grid combinations plus any separate requested configuration), ranked by ${o.objective}.`);
  const requested = o.requestedConfig;
  L.push(`${requested.label}: ${JSON.stringify(requested.params)} · Sharpe ${num(requested.metrics?.sharpe)} · return ${pct(requested.metrics?.totalReturn)} · max DD ${pct(requested.metrics?.maxDrawdown)} · activity ${requested.activity ?? 'n/a'}`);
  L.push('');
  const rows = o.trials.slice(0, top);
  const keys = rows.length ? Object.keys(rows[0].params) : [];
  L.push(['#', ...keys, 'score', 'sharpe', 'return', 'maxDD', 'trades', 'expR'].map((h) => h.padEnd(8)).join(''));
  rows.forEach((t, i) =>
    L.push(
      [String(i + 1), ...keys.map((k) => String(t.params[k])), num(t.score), num(t.sharpe), pct(t.totalReturn), pct(t.maxDrawdown), String(t.trades) + (t.valid ? '' : '*'), num(t.expectancyR)]
        .map((c) => c.padEnd(8))
        .join(''),
    ),
  );
  if (rows.some((t) => !t.valid)) L.push('  * below the minimum trade count or over the drawdown limit');
  L.push('');
  L.push(`Luck benchmark: the best of ${o.tested} worthless variations would show a Sharpe of about ${num(o.luckSharpe)} by chance.`);
  L.push(`Deflated Sharpe: ${pct(o.deflatedSharpe, 0)}   Plateau: ${o.plateau === null ? '—' : num(o.plateau)}`);
  if (o.runOnlyDeflatedSharpe) L.push(`This-run DSR sensitivity: ${pct(o.runOnlyDeflatedSharpe.value, 0)} over ${o.runOnlyDeflatedSharpe.rawTrials} trials; global ledger remains the headline.`);
  L.push(`Verdict: ${o.verdict}`);
  return L.join('\n');
}

export function formatWalkForward(w: WalkForwardResult): string {
  const L: string[] = [];
  L.push(`Walk-forward: ${w.setup.folds} ${w.setup.window} folds, OOS fraction ${w.setup.oosFraction}, grid ${w.setup.gridSize}, max trials ${w.setup.maxTrials}, objective ${w.objective}.`);
  L.push(`Train/test bars by fold: ${w.setup.windows.map(f => `${f.trainBars}/${f.testBars} (warmup ${f.warmupBars}, min ${f.selectionRule.minTrades})`).join(', ')}.`);
  L.push(w.setup.selectionRule);
  L.push('');
  const prm = (f: (typeof w.folds)[number]) => (f.params ? Object.entries(f.params).map(([k, v]) => `${k}=${v}`).join(' ') : 'no valid set');
  const pw = Math.max(8, ...w.folds.map((f) => prm(f).length)) + 2;
  const widths = [6, 12, 12, pw, 10, 10, 10, 8];
  const row = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i])).join('');
  L.push(row(['fold', 'IS from', 'OOS from', 'chosen params', 'IS score', 'OOS ret', 'OOS DD', 'trades']));
  for (const f of w.folds) L.push(row([String(f.fold), date(f.isFrom), date(f.oosFrom), prm(f), num(f.isScore), pct(f.oos?.totalReturn), pct(f.oos?.maxDrawdown), String(f.oos?.trades ?? 0)]));
  L.push('');
  L.push(`Stitched out-of-sample: return ${pct(w.oosReturn)} (CAGR ${pct(w.oosCagr)}), Sharpe ${num(w.oosSharpe)}, max DD ${pct(w.oosMaxDrawdown)}, ${w.oosTrades} ${w.oosUnit ?? 'trades'}`);
  L.push(`Walk-forward efficiency: ${w.efficiency === null ? '—' : pct(w.efficiency, 0)}   Parameter churn: ${pct(w.paramChurn, 0)}`);
  L.push(`Verdict: ${w.verdict}`);
  return L.join('\n');
}
