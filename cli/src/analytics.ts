/**
 * Analytics commands: tca, benchmark, attribution, tax, stress (also `risk --stress`).
 */
import { type Attribution, type BenchmarkStats, type StressReport, type TcaBucket, type TcaReport, dailyLevels, factorAttribution, fmtUsd, resolveInstrument, statsVsHold } from '@trader/shared';
import * as repo from '../../apps/server/src/repo.ts';
import { type CandleFetch, accountBenchmark, accountLevels, accountTax, accountTca, benchmarkFor, loadFactorData, positionsStress } from '../../apps/server/src/analytics.ts';
import { benchmarkStats } from '@trader/shared';
import { backtestFromArgs } from './backtest.ts';
import { parseAdds } from './risk.ts';

type Flags = Record<string, string | boolean>;
interface Deps {
  resolveAccount: () => { id: string; balance: number; run: number; startingBalance: number; name: string };
  fetch: () => CandleFetch;
  out: (obj: unknown, human?: () => void) => void;
}

export const ANALYTICS_HELP = `
  tca [--days N] [--account A]  Transaction-cost analysis of your fills: shortfall vs arrival price split into
                                delay, half-spread, impact and fees (bp and USD), by symbol, size vs ADV, hour,
                                order type; algo shortfalls and shadow sim-vs-broker gaps
  benchmark [--benchmark SYM] [--mode M] [--all-runs] [--account A]
                                Alpha, beta, tracking error, information ratio, up/down capture vs SPY / BTC
                                (blended by what you trade) or the symbol you name
  attribution [--backtest STRATEGY SYMBOL [tf]] [--from DATE] [--set k=v] [--account A]
                                Fama–French 5 factors + momentum (Ken French data library, free): alpha with a
                                Newey–West t-stat, factor loadings, R², where the return came from
  tax [--method fifo|lifo|hifo] [--jurisdiction us|psx] [--non-filer] [--year Y] [--account A]
                                Tax lots: realised gains by lot, short/long-term, US wash sales (disallowed loss
                                carried into the replacement shares); PSX CGT by July–June tax year
  stress [--add SYM:usd,...] [--hypothetical] [--equity N] [--account A]   (same as risk --stress)
                                Today's book replayed through named crises: GFC 2008, China 2015, Covid 2020,
                                2022 rates, LUNA, FTX, SVB — real closes, labelled proxies`;

const pct = (v: number | null | undefined, d = 1) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(d)}%`);
const n2 = (v: number | null | undefined, d = 2) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(d));
const ymd = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);

function bucketRows(title: string, rows: TcaBucket[]) {
  if (!rows.length) return;
  console.log(`\n  ${title}`);
  console.log(`    ${''.padEnd(16)} ${'fills'.padStart(5)} ${'notional'.padStart(12)} ${'delay'.padStart(7)} ${'spread'.padStart(7)} ${'impact'.padStart(7)} ${'fees'.padStart(7)} ${'total bp'.padStart(9)} ${'cost $'.padStart(10)}`);
  for (const b of rows)
    console.log(
      `    ${b.key.slice(0, 16).padEnd(16)} ${String(b.fills).padStart(5)} ${fmtUsd(b.notionalUsd).padStart(12)} ${n2(b.delayBps, 1).padStart(7)} ${n2(b.spreadBps, 1).padStart(7)} ${n2(b.impactBps, 1).padStart(7)} ${n2(b.feesBps, 1).padStart(7)} ${n2(b.shortfallBps, 1).padStart(9)} ${fmtUsd(b.shortfallUsd).padStart(10)}`,
    );
}

export function printTca(r: TcaReport) {
  if (!r.fills) return console.log(`No fills to analyse.${r.notes.length ? ' ' + r.notes.join(' ') : ''}`);
  const t = r.total;
  console.log(`Transaction costs on ${r.fills} fills (${r.exact} with recorded quotes, ${r.estimated} estimated), ${fmtUsd(t.notionalUsd)} traded:`);
  console.log(`  implementation shortfall ${n2(t.shortfallBps, 1)} bp = ${fmtUsd(t.shortfallUsd)}`);
  console.log(`    delay ${n2(t.delayBps, 1)} bp · half-spread ${n2(t.spreadBps, 1)} bp · impact/slippage ${n2(t.impactBps, 1)} bp · fees ${n2(t.feesBps, 1)} bp (${fmtUsd(t.feesUsd)})`);
  bucketRows('by symbol', r.bySymbol.slice(0, 12));
  bucketRows('by size (vs 20-day ADV)', r.bySize);
  bucketRows('by order type', r.byType);
  bucketRows('by liquidity', r.byLiquidity);
  bucketRows('by hour (UTC)', r.byHour);
  if (r.algos.length) {
    console.log('\n  execution algos');
    for (const a of r.algos.slice(0, 10)) console.log(`    ${a.style.toUpperCase().padEnd(4)} ${a.side.padEnd(4)} ${a.symbol.padEnd(10)} ${a.filledQty}/${a.qty}  arrival ${a.arrivalPrice ?? '—'}  avg ${a.avgPrice ?? '—'}  shortfall ${a.shortfallBps !== undefined ? n2(a.shortfallBps, 1) + ' bp' : '—'}`);
  }
  if (r.shadow?.fills) console.log(`\n  shadow fills: ${r.shadow.fills}, sim vs broker ${n2(r.shadow.meanDiffBps, 1)} bp on average (positive = the simulator flattered you)`);
  for (const n of r.notes) console.log(`  ! ${n}`);
}

export function printBenchmark(b: BenchmarkStats | null | undefined, what = 'Account') {
  if (!b) return console.log(`${what}: not enough overlapping days with the benchmark (needs 20+).`);
  console.log(`${what} vs ${b.benchmark} (${b.n} periods, ~${b.periodsPerYear}/yr):`);
  console.log(`  alpha ${pct(b.alphaAnn)}/yr (t ${n2(b.alphaT, 1)}${Math.abs(b.alphaT) < 2 ? ', not significant' : ''})   beta ${n2(b.beta)}   correlation ${n2(b.correlation)}   R² ${n2(b.r2)}`);
  console.log(`  active return ${pct(b.activeReturnAnn)}/yr   tracking error ${pct(b.trackingError)}   information ratio ${n2(b.informationRatio)}`);
  console.log(`  up capture ${n2(b.upCapture)}   down capture ${n2(b.downCapture)}   (1.0 = moves with the benchmark; down < 1 = falls less)`);
}

export function printAttribution(a: Attribution | null, what: string) {
  if (!a) return console.log(`${what}: not enough daily data overlapping the factor library (needs 60+ days).`);
  console.log(`${what}: Fama–French 5 + momentum, ${a.n} days ${ymd(a.from)} → ${ymd(a.to)} (factor data to ${ymd(a.factorDataTo)}, Newey–West lags ${a.lags})`);
  console.log(`  alpha ${pct(a.alphaAnn, 2)}/yr  t ${n2(a.alphaT, 1)}   R² ${n2(a.r2)}   excess return ${pct(a.excessReturnAnn, 2)}/yr`);
  console.log('  factor   loading   t-stat   contributes/yr');
  for (const l of a.loadings) {
    const c = a.contribution.find((x) => x.factor === l.factor)!;
    console.log(`  ${l.factor.padEnd(7)} ${n2(l.beta).padStart(8)} ${n2(l.t, 1).padStart(8)} ${pct(c.annReturn, 2).padStart(12)}`);
  }
  console.log(`  ${'alpha'.padEnd(7)} ${''.padStart(8)} ${n2(a.alphaT, 1).padStart(8)} ${pct(a.alphaAnn, 2).padStart(12)}`);
  console.log(`\n  ${a.verdict}`);
  for (const n of a.notes) console.log(`  ! ${n}`);
}

export function printStress(r: StressReport) {
  console.log(`Crisis replay of today's book (equity ${fmtUsd(r.equity)}):\n`);
  console.log(`  ${'crisis'.padEnd(26)} ${'window'.padEnd(23)} ${'P&L'.padStart(11)} ${'% eq'.padStart(7)} ${'worst DD'.padStart(10)}  notes`);
  for (const x of r.results) {
    const prox = x.positions.filter((p) => p.proxied).map((p) => `${p.symbol}→${p.used}`);
    console.log(
      `  ${x.crisis.name.padEnd(26)} ${`${x.crisis.from} → ${x.crisis.to}`.padEnd(23)} ${fmtUsd(x.pnl, true).padStart(11)} ${pct(x.pnlPct).padStart(7)} ${fmtUsd(-x.worstDrawdown, true).padStart(10)}  ${[prox.length ? 'proxy ' + prox.join(', ') : '', x.missing.length ? 'no data: ' + x.missing.join(', ') : ''].filter(Boolean).join('; ')}`,
    );
  }
  const worst = [...r.results].filter((x) => x.pnl !== null).sort((a, b) => a.pnl! - b.pnl!)[0];
  if (worst) {
    console.log(`\n  Worst: ${worst.crisis.name} — ${worst.crisis.note}`);
    for (const p of worst.positions) console.log(`    ${p.symbol.padEnd(12)} ${fmtUsd(p.exposureUsd, true).padStart(11)}  ${p.ret === null ? 'no data' : pct(p.ret).padStart(7)}  ${fmtUsd(p.pnl, true).padStart(11)}${p.proxied ? `  (via ${p.used})` : ''}`);
  }
  for (const w of r.warnings) console.log(`  ! ${w}`);
}

export async function analyticsCommand(cmd: string, pos: string[], flags: Flags, d: Deps): Promise<boolean> {
  const trades = () => {
    const a = d.resolveAccount();
    return { a, trades: repo.queryTrades({ accountId: a.id, run: flags['all-runs'] ? undefined : a.run, mode: flags.mode as any }) };
  };
  switch (cmd) {
    case 'tca': {
      const a = d.resolveAccount();
      const r = await accountTca(a.id, d.fetch(), { days: flags.days ? Number(flags.days) : undefined });
      d.out(r, () => printTca(r));
      return true;
    }
    case 'benchmark': {
      const { a, trades: ts } = trades();
      const b = await accountBenchmark(ts, a.startingBalance, d.fetch(), flags.benchmark ? resolveInstrument(String(flags.benchmark)).symbol : undefined);
      d.out({ benchmark: b }, () => printBenchmark(b, `${a.name} (realised equity)`));
      return true;
    }
    case 'attribution': {
      const data = await loadFactorData();
      if (flags.backtest) {
        const args = [String(flags.backtest), ...pos];
        const r = await backtestFromArgs(args, flags, d.fetch() as any);
        const lv = dailyLevels(r.equity.map((e) => ({ time: e.time, value: e.equity })));
        const hold = dailyLevels(r.equity.map((e) => ({ time: e.time, value: e.hold })));
        const priceOnly = resolveInstrument(args[1]).market === 'stock';
        const at = factorAttribution(lv, data, undefined, { priceOnly });
        const holdAt = factorAttribution(hold, data, undefined, { priceOnly });
        const vs = r.metrics.vsHold ?? statsVsHold(r.equity, 'buy & hold');
        let spy: BenchmarkStats | null = null;
        try {
          const b = await benchmarkFor([], d.fetch(), 'SPY', r.equity[0]?.time);
          if (b) spy = benchmarkStats(lv, b.levels, 'SPY');
        } catch {
          /* offline */
        }
        d.out({ attribution: at, holdAttribution: holdAt, vsHold: vs, vsSpy: spy }, () => {
          printAttribution(at, `Backtest ${args.slice(0, 2).join(' ')}`);
          console.log('');
          printAttribution(holdAt, `Buy & hold ${args[1]}`);
          console.log('');
          printBenchmark(vs, 'Backtest');
          if (spy) printBenchmark(spy, 'Backtest');
        });
        return true;
      }
      const { a, trades: ts } = trades();
      const at = factorAttribution(accountLevels(ts, a.startingBalance), data, undefined, { priceOnly: ts.some((t) => t.market === 'stock') });
      d.out({ attribution: at }, () => printAttribution(at, `${a.name} (realised equity)`));
      return true;
    }
    case 'tax': {
      const a = d.resolveAccount();
      const ts = repo.queryTrades({ accountId: a.id });
      const jur = flags.jurisdiction === 'psx' ? 'psx' : 'us';
      const method = (flags.method as any) ?? 'fifo';
      if (!['fifo', 'lifo', 'hifo'].includes(method)) throw new Error('--method must be fifo, lifo or hifo');
      const r = accountTax(a.id, ts, { method, jurisdiction: jur, filer: !flags['non-filer'] });
      d.out(r, () => {
        if (r.jurisdiction === 'psx') {
          const p = r.psx;
          if (!p) return console.log('No closed PSX trades.');
          console.log(`PSX capital-gains tax (${p.filer ? 'filer' : 'non-filer'}, ${pct(p.rate, 0)}): P&L ${fmtUsd(p.pnl, true)} → tax ${fmtUsd(p.tax)} → after tax ${fmtUsd(p.afterTax, true)}`);
          console.log('  tax year   net gain    loss used   taxable        tax   carried forward');
          for (const y of p.years) console.log(`  ${y.year.padEnd(8)} ${fmtUsd(y.net, true).padStart(11)} ${fmtUsd(y.lossUsed).padStart(11)} ${fmtUsd(y.taxable).padStart(10)} ${fmtUsd(y.tax).padStart(10)} ${fmtUsd(y.carryForward).padStart(14)}`);
          return console.log(`  ${p.note}`);
        }
        const L = r.lots;
        const year = flags.year ? Number(flags.year) : undefined;
        console.log(`US tax lots (${L.method.toUpperCase()}): ${L.disposals.length} disposals, ${L.open.length} open lots`);
        console.log('  year   short-term     long-term   wash disallowed');
        for (const y of L.years.filter((y) => !year || y.year === year)) console.log(`  ${y.year}  ${fmtUsd(y.shortTerm, true).padStart(12)} ${fmtUsd(y.longTerm, true).padStart(13)} ${fmtUsd(y.washDisallowed).padStart(17)}`);
        const ds = L.disposals.filter((x) => !year || new Date(x.sold * 1000).getUTCFullYear() === year).slice(-num(flags.last, 15));
        if (ds.length) console.log('\n  symbol      qty        acquired    sold        proceeds        basis         gain  term   wash');
        for (const x of ds)
          console.log(
            `  ${x.symbol.padEnd(10)} ${n2(x.qty, 4).padStart(9)}  ${ymd(x.acquired)}  ${ymd(x.sold)} ${fmtUsd(x.proceeds).padStart(11)} ${fmtUsd(x.basis).padStart(12)} ${fmtUsd(x.gain, true).padStart(12)}  ${x.term.padEnd(5)}  ${x.washDisallowed ? fmtUsd(x.washDisallowed) : ''}`,
          );
        for (const n of L.notes) console.log(`  ! ${n}`);
      });
      return true;
    }
    case 'stress': {
      // a hypothetical book with --equity needs no account at all
      const a = flags.hypothetical && flags.equity ? { id: '', balance: Number(flags.equity) } : d.resolveAccount();
      const positions = flags.hypothetical ? [] : repo.loadPositions(a.id).map((p) => ({ symbol: p.symbol, qty: p.qty }));
      const extra = parseAdds(flags.add);
      if (!positions.length && !extra.length) {
        d.out({ results: [] }, () => console.log('No open positions. Use --add SYMBOL:usd to stress a hypothetical book.'));
        return true;
      }
      const r = await positionsStress(positions, extra, flags.equity ? Number(flags.equity) : a.balance, d.fetch());
      d.out(r, () => printStress(r));
      return true;
    }
  }
  return false;
}

const num = (v: unknown, def: number) => (v === undefined || v === true ? def : Number(v));
