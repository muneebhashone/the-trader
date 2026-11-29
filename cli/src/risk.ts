/**
 * `risk`: the book's tail risk from history — VaR, expected shortfall, correlations, contributions,
 * and the worst real days replayed against today's positions.
 */
import { type PortfolioRisk, type RiskPosition, fmtUsd } from '@trader/shared';
export { bookRisk } from '@trader/shared';

export function parseAdds(s: string | boolean | undefined): RiskPosition[] {
  if (!s || s === true) return [];
  return s.split(',').map((part) => {
    const [sym, usd] = part.split(':');
    const v = Number(usd);
    if (!sym || !Number.isFinite(v)) throw new Error(`bad --add "${part}" (use SYMBOL:usd, negative for short)`);
    return { symbol: sym.trim(), exposureUsd: v };
  });
}

export function printRisk(r: PortfolioRisk) {
  const pct = (v: number) => (r.equity > 0 ? ` (${((v / r.equity) * 100).toFixed(2)}% of equity)` : '');
  if (!r.positions.length) return console.log('No open positions. Use --add SYMBOL:usd to test a hypothetical book.');
  console.log(`Book: gross ${fmtUsd(r.grossExposure)}, net ${fmtUsd(r.netExposure, true)} on equity ${fmtUsd(r.equity)} — ${r.days} common days of history\n`);
  console.log(`  1-day VaR 95%   ${fmtUsd(r.var95)}${pct(r.var95)}`);
  console.log(`  1-day VaR 99%   ${fmtUsd(r.var99)}${pct(r.var99)}`);
  console.log(`  ES 97.5%        ${fmtUsd(r.es975)}${pct(r.es975)}   average loss on the worst 2.5% of days`);
  console.log(`  Volatility      ${fmtUsd(r.volUsd)} a year`);
  if (r.var99Fhs !== null) console.log(`  VaR 99% (FHS)   ${fmtUsd(r.var99Fhs)}${pct(r.var99Fhs)}   EWMA-filtered: scaled to today's volatility`);
  if (r.validation) console.log(`  Model backtest  ${r.validation.summary}`);
  if (r.options) {
    const o = r.options;
    console.log(`  Options         ${o.legs} leg(s), full revaluation; delta-only would say VaR 95% ${fmtUsd(o.var95DeltaOnly)} / 99% ${fmtUsd(o.var99DeltaOnly)}`);
    for (const g of o.groups) console.log(`    ${g.underlying.padEnd(10)} value ${fmtUsd(g.value)}  delta ${fmtUsd(g.deltaUsd)}  gamma ${g.gamma.toPrecision(3)}  VaR 95% ${fmtUsd(g.standaloneVar95)} (delta-only ${fmtUsd(g.standaloneVar95DeltaOnly)})  worst day ${fmtUsd(g.worst)}`);
    console.log(`    vega stress (IV is fixed inside VaR): ${o.vegaStress.map((v) => `${v.volPoints > 0 ? '+' : ''}${v.volPoints}pt ${fmtUsd(v.pnl)}`).join('  ')}`);
  }
  if (r.diversification !== null) console.log(`  Diversification ${r.diversification.toFixed(2)}× (sum of standalone VaRs ÷ book VaR; 1.0 = none)`);
  console.log('\n  position      exposure      weight  vol/yr   VaR95 alone   share of tail');
  for (const p of r.positions)
    console.log(
      `  ${p.symbol.padEnd(12)} ${fmtUsd(p.exposureUsd, true).padStart(12)}  ${(p.weight * 100).toFixed(0).padStart(5)}%  ${(p.volAnn * 100).toFixed(0).padStart(5)}%  ${fmtUsd(p.standaloneVar95).padStart(12)}   ${(p.esContribution * 100).toFixed(0).padStart(5)}%`,
    );
  if (r.correlations.length) {
    console.log('\n  correlations (daily returns)');
    for (const c of r.correlations.slice(0, 10)) console.log(`    ${c.a.padEnd(10)} ${c.b.padEnd(10)} ${c.rho >= 0 ? ' ' : ''}${c.rho.toFixed(2)}`);
  }
  console.log('\n  worst days for this book, replayed from history');
  for (const d of r.worstDays)
    console.log(`    ${new Date(d.time * 1000).toISOString().slice(0, 10)}  ${fmtUsd(d.pnl, true).padStart(11)}${pct(-d.pnl).replace('(', '(-')}   ${d.drivers.slice(0, 3).map((x) => `${x.symbol} ${fmtUsd(x.pnl, true)}`).join(', ')}`);
  for (const w of r.warnings) console.log(`  ! ${w}`);
}
