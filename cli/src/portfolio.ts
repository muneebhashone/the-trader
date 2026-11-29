import { formatCpcv } from './backtest.ts';
/**
 * Portfolio commands: multi-symbol backtests, optimisation and walk-forward on one shared account.
 */
import {
  type CandleFetcher,
  type HistoryFeed,
  type Objective,
  OBJECTIVES,
  type PortfolioResult,
  UNIVERSES,
  conversionSeries,
  tradedInstrument,
  allPortfolioStrategies,
  findPortfolioStrategy,
  formatWalkForward,
  gridFromSpecs,
  loadHistory,
  optimizePortfolio,
  cpcvPortfolio,
  portfolioLookaheadAudit,
  resolveUniverse,
  runPortfolioBacktest,
  runPortfolioBacktestWithSurvivorship,
  spaceSize,
  walkForwardPortfolio,
} from '@trader/backtest';
import { dividendsFor, historicalFinancing } from '@trader/data';
import { type Candle, resolveInstrument } from '@trader/shared';

import { STRATEGY_DIR } from '../../apps/server/src/paths.ts';
import { priorTrials, recordTrials } from '../../apps/server/src/trials-ledger.ts';
import { PIT_UNIVERSES, isPitSpec, resolvePitUniverse } from '../../apps/server/src/pit-universe.ts';
import { membershipCoverage } from '@trader/backtest';
const asTraded = (s: string, flags: Flags) => tradedInstrument(s, { perp: !!flags.perp });

export const PORTFOLIO_HELP = `
Portfolio backtests (many symbols, one shared account and clock; each order fills at its own market's next open)
  portfolio-strategies          Built-in and your own portfolio strategies (kind: 'portfolio' in strategies/*.ts)
  universes                     Ready-made symbol lists: ${Object.keys(UNIVERSES).map((k) => '@' + k).join(' ')}
  portfolio <STRATEGY> <@universe|A,B,C> [tf] [--from DATE] [--to DATE] [--set k=v] [--balance N]
            [--slippage off|realistic|harsh] [--no-financing] [--no-impact] [--perp] [--min-trade 0.005] [--audit]
                                Equity vs an equal-weight buy-and-hold of the same universe, per-symbol
                                contribution, metrics (Sharpe, PSR, drawdown, Monte Carlo). Historical
                                funding/carry is applied where free history exists.
  portfolio-optimize <STRATEGY> <universe> [tf] [--only a,b] [--objective sharpe] [--max-trials 500]
  portfolio-walkforward <STRATEGY> <universe> [tf] [--folds 4] [--oos 0.25] [--anchored]`;

type Flags = Record<string, string | boolean>;

const num = (flags: Flags, k: string) => (flags[k] === undefined || flags[k] === true ? undefined : Number(flags[k]));
const time = (s: string | boolean | undefined) => (!s || s === true ? undefined : /^\d+$/.test(s) ? Number(s) : Math.floor(Date.parse(s) / 1000));
function parseSet(s: string | boolean | undefined): Record<string, number> {
  if (!s || s === true) return {};
  return Object.fromEntries(s.split(',').map((p) => p.split('=')).map(([k, v]) => [k.trim(), Number(v)]));
}

async function pool<T, R>(items: T[], n: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await f(items[k]);
      }
    }),
  );
  return out;
}

async function loadUniverse(fetch: CandleFetcher, symbols: string[], tf: string, flags: Flags) {
  const from = time(flags.from);
  const to = time(flags.to);
  const data: Record<string, Candle[]> = {};
  const skipped: string[] = [];
  const sources = new Set<string>();
  const candleFeeds: HistoryFeed[] = [];
  const dataWarnings: string[] = [];
  await pool(symbols, 4, async (s) => {
    try {
      const r = await loadHistory(fetch, s, tf, { from, to, limit: from === undefined ? 3000 : undefined });
      if (r.candles.length < 30) throw new Error(`${r.candles.length} bars`);
      data[resolveInstrument(s).symbol] = r.candles;
      r.sources.forEach((x) => sources.add(x));
      candleFeeds.push(...r.feeds);
      dataWarnings.push(...r.warnings);
      if (!flags.json) process.stderr.write(`\r  loaded ${Object.keys(data).length}/${symbols.length}   `);
    } catch (e) {
      skipped.push(`${s} (${(e as Error).message.slice(0, 60)})`);
    }
  });
  if (!flags.json) process.stderr.write('\n');
  if (!Object.keys(data).length) throw new Error(`no data for any symbol: ${skipped.join(', ')}`);
  // conversion series for non-USD quotes (e.g. PSX in PKR)
  // first/last bar per series — never spread every bar into Math.min (a 500-name universe overflows the stack)
  const series = Object.values(data);
  const conv = await conversionSeries(fetch, Object.keys(data), Math.min(...series.map((c) => c[0].time)), Math.max(...series.map((c) => c[c.length - 1].time)));
  const fx = conv.fx;
  for (const q of conv.missing) skipped.push(`${q} conversion (P&L in ${q} converted at the catalog rate)`);
  // historical financing per symbol (funding prints, policy-rate carry, margin rates)
  const financing: NonNullable<Parameters<typeof runPortfolioBacktest>[2]['financing']> = {};
  const notes: string[] = [];
  if (!flags['no-financing']) {
    await pool(Object.keys(data), 4, async (s) => {
      const cs = data[s];
      const h = await historicalFinancing(asTraded(s, flags), cs[0].time, cs[cs.length - 1].time).catch(() => null);
      if (h) {
        financing[s] = h;
        notes.push(`${s}: ${h.source}`);
      }
    });
  }
  // total return: cash dividends per stock/ETF
  const dividends: Record<string, { exTime: number; amount: number }[]> = {};
  if (!flags['no-dividends'])
    await pool(Object.keys(data), 4, async (s) => {
      const cs = data[s];
      const d = await dividendsFor(resolveInstrument(s), cs[0].time, cs[cs.length - 1].time + 86400);
      if (d.length) dividends[s] = d;
    });
  return { data, fx, financing, dividends, skipped, sources: [...sources], candleFeeds, dataWarnings, notes };
}

function pct(v: number | null | undefined, d = 1) {
  return v === null || v === undefined || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(d)}%`;
}

export function formatPortfolio(r: PortfolioResult): string {
  const m = r.metrics;
  const hold = r.equity.length ? r.equity[r.equity.length - 1].hold / r.equity[0].hold - 1 : 0;
  const lines = [
    `${r.strategy} on ${r.symbols.length} symbols, ${r.tf}, ${new Date(r.from * 1000).toISOString().slice(0, 10)} → ${new Date(r.to * 1000).toISOString().slice(0, 10)} (${m.years.toFixed(1)} years)`,
    `  params ${JSON.stringify(r.params)}`,
    '',
    `  Return ${pct(m.totalReturn)}  CAGR ${pct(m.cagr)}  vs equal-weight hold ${pct(hold)}`,
    `  Sharpe ${m.sharpe.toFixed(2)}  Sortino ${m.sortino.toFixed(2)}  Calmar ${m.calmar?.toFixed(2) ?? '—'}  vol ${pct(m.annVol)}  PSR(SR>0) ${pct(m.psr, 0)}`,
    `  Max drawdown ${pct(m.maxDrawdown)}  longest underwater ${m.maxDrawdownBars} bars  avg gross exposure ${pct(r.equity.reduce((a, e) => a + e.exposure, 0) / Math.max(1, r.equity.length), 0)}`,
    `  Trades ${m.trades}  win ${pct(m.winRate, 0)}  fees ${m.fees.toFixed(2)}  financing ${m.financing.toFixed(2)}`,
  ];
  if (m.monteCarlo?.reliable) lines.push(`  Monte Carlo (trade blocks): CAGR p5 / p50 / p95 ${pct(m.monteCarlo.cagr.p5)} / ${pct(m.monteCarlo.cagr.p50)} / ${pct(m.monteCarlo.cagr.p95)}; closed-trade max DD p5 / p50 / p95 ${pct(m.monteCarlo.maxDrawdown.p5)} / ${pct(m.monteCarlo.maxDrawdown.p50)} / ${pct(m.monteCarlo.maxDrawdown.p95)}`);
  else if (m.monteCarlo) lines.push(`  ${m.monteCarlo.note}`);
  if (r.survivorship) {
    lines.push('', `  Delisting sensitivity (retrospective; ${r.survivorship.affectedMemberDays} affected member-days):`, `    Names: ${r.survivorship.affectedNames.join(', ') || '(none)'}`, '    Assumption     CAGR       Sharpe    max DD');
    for (const s of r.survivorship.scenarios) lines.push(`    ${(s.assumption === 'last' ? 'last price' : s.assumption === 'haircut30' ? '-30%' : '-100%').padEnd(14)} ${pct(s.cagr).padStart(8)}  ${s.sharpe.toFixed(2).padStart(8)}  ${pct(s.maxDrawdown).padStart(8)}  (${s.affectedMemberDays} member-days; ${s.affectedNames.join(', ') || 'none'})`);
    lines.push(...r.survivorship.warnings.map((w) => `    - ${w}`));
  }
  lines.push('', '  Contribution by symbol:');
  const rows = [...r.bySymbol].sort((a, b) => b.pnl - a.pnl);
  for (const b of rows) lines.push(`    ${b.symbol.padEnd(10)} ${(b.pnl >= 0 ? '+' : '') + b.pnl.toFixed(2).padStart(11)}  trades ${String(b.trades).padStart(4)}  held ${pct(b.exposure, 0).padStart(4)} of the time at ~${pct(b.avgWeight, 0)}`);
  if (r.warnings.length) lines.push('', '  Warnings:', ...r.warnings.slice(0, 12).map((w) => `    - ${w}`));
  return lines.join('\n');
}

export async function portfolioCommand(cmd: string, pos: string[], flags: Flags, fetch: () => CandleFetcher, out: (obj: unknown, human?: () => void) => void): Promise<boolean> {
  switch (cmd) {
    case 'universes':
      return (
        out({ ...UNIVERSES, ...PIT_UNIVERSES }, () => {
          Object.entries(UNIVERSES).forEach(([k, u]) => console.log(`@${k.padEnd(11)} ${u.description}\n             ${u.symbols.slice(0, 16).join(' ')}${u.symbols.length > 16 ? ` … (${u.symbols.length})` : ''}`));
          Object.entries(PIT_UNIVERSES).forEach(([k, u]) => console.log(`@${k.padEnd(11)} ${u.description}`));
        }),
        true
      );
    case 'portfolio-strategies': {
      const { strategies, errors } = await allPortfolioStrategies(STRATEGY_DIR);
      return (
        out({ strategies: strategies.map((s) => ({ name: s.name, description: s.description, params: s.params, builtin: !!(s as any).builtin })), errors }, () => {
          for (const s of strategies) {
            console.log(`${s.name}${(s as any).builtin ? '' : '  (yours)'}\n  ${s.description}`);
            for (const [k, p] of Object.entries(s.params)) console.log(`    ${k.padEnd(10)} ${String(p.default).padEnd(6)} ${p.min !== undefined ? `[${p.min}…${p.max} step ${p.step ?? 1}]` : ''} ${p.label ?? ''}`);
          }
        }),
        true
      );
    }
    case 'portfolio-cpcv':
    case 'portfolio':
    case 'portfolio-optimize':
    case 'portfolio-walkforward': {
      const [name, uni, tf = '1d'] = pos;
      if (!name || !uni) throw new Error(`usage: ${cmd} <STRATEGY> <@universe|A,B,C> [tf]  (see portfolio-strategies, universes)`);
      const strategy = await findPortfolioStrategy(name, STRATEGY_DIR);
      const pitSpec = isPitSpec(uni);
      const window: [number, number] = [time(flags.from) ?? Date.UTC(2008, 0, 1) / 1000, time(flags.to) ?? Math.floor(Date.now() / 1000)];
      if (pitSpec && flags.from === undefined) flags.from = new Date(window[0] * 1000).toISOString().slice(0, 10);
      const pit = pitSpec ? await resolvePitUniverse(uni, ...window) : undefined;
      if (pit) process.stderr.write(`${pit.everMembers} tickers were S&P 500 members between ${flags.from} and ${new Date(window[1] * 1000).toISOString().slice(0, 10)}; loading ${pit.symbols.length}\n`);
      const symbols = pit ? pit.symbols : resolveUniverse(uni);
      const { data, fx, financing, dividends, skipped, sources, candleFeeds, dataWarnings, notes } = await loadUniverse(fetch(), symbols, tf, flags);
      const coverage = pit ? membershipCoverage(pit.mem, pit.symbols, data, ...window) : undefined;
      const slip = flags.slippage as 'off' | 'realistic' | 'harsh' | undefined;
      const base = {
        tf,
        instruments: Object.fromEntries(Object.keys(data).map((s) => [s, asTraded(s, flags)])),
        params: parseSet(flags.set),
        fx,
        financing,
        dividends,
        config: { balance: num(flags, 'balance'), slippage: slip, financing: !flags['no-financing'], impact: !flags['no-impact'], minTrade: num(flags, 'min-trade') },
        membership: pit?.membership,
      };
      const header = () => {
        console.log(`data: ${sources.join(', ')}${Object.keys(fx).length ? ` · fx ${Object.keys(fx).join(', ')}` : ''}`);
        for (const warning of dataWarnings) console.log(warning);
        if (skipped.length) console.log(`skipped: ${skipped.join('; ')}`);
        if (coverage) {
          console.log(`point-in-time: ${pit!.mem.source}`);
          console.log(`  membership coverage ${pct(coverage.fraction)} of ${coverage.memberDays} member-days are tradable with free data; ${coverage.missing.length} of ${pit!.symbols.length} members have no price history (delisted/renamed): ${coverage.missing.slice(0, 25).join(' ')}${coverage.missing.length > 25 ? ' …' : ''}`);
          if (coverage.partial.length) console.log(`  partial history: ${coverage.partial.slice(0, 12).map((p) => `${p.ticker} ${pct(p.fraction, 0)}`).join(', ')}${coverage.partial.length > 12 ? ' …' : ''}`);
          console.log('  missing members mix failures (which a real holder would have ridden down) with take-overs; the bias is usually upward, so read the result with that in mind.');
        }
        if (notes.length && flags.verbose) console.log(`financing: ${notes.join('; ')}`);
        else if (notes.length) console.log(`historical financing for ${notes.length} symbol(s) (--verbose lists sources)`);
      };
      if (cmd === 'portfolio') {
        const r = pit ? runPortfolioBacktestWithSurvivorship(data, strategy, base) : runPortfolioBacktest(data, strategy, base);
        const audit = flags.audit ? portfolioLookaheadAudit(data, strategy, base) : undefined;
        return (
          out({ ...r, equity: flags.full ? r.equity : undefined, weights: flags.full ? r.weights : r.weights.slice(-1), audit, skipped, coverage, sources, candleFeeds, dataWarnings }, () => {
            header();
            console.log(formatPortfolio(r));
            if (audit) {
              console.log(audit.ok ? `\nLookahead audit: PASS (${audit.checked} rebalances compared on truncated histories).` : '\nLookahead audit: FAIL — decisions change when future data is removed:');
              for (const m of audit.mismatches) console.log(`  ${new Date(m.time * 1000).toISOString().slice(0, 10)}  full: ${m.full ?? '(none)'}  truncated: ${m.truncated ?? '(none)'}`);
            }
          }),
          true
        );
      }
      let space = gridFromSpecs(strategy, flags.only && flags.only !== true ? String(flags.only).split(',') : undefined, base.params);
      const objective = (flags.objective as Objective | undefined) ?? 'sharpe';
      if (!OBJECTIVES.includes(objective)) throw new Error(`--objective must be one of ${OBJECTIVES.join(', ')}`);
      const sopts = {
        ...base,
        space,
        objective,
        minTrades: num(flags, 'min-trades'),
        maxTrials: num(flags, 'max-trials') ?? 300,
        maxDrawdown: num(flags, 'max-dd'),
        onProgress: (d: number, t: number) => !flags.json && process.stderr.write(`\r  ${cmd === 'portfolio-optimize' ? 'tested' : 'fold'} ${d}/${t}   `),
      };
      process.stderr.write(`${Object.keys(data).length} symbols; ${spaceSize(space)} parameter sets\n`);
      const syms = Object.keys(data);
      const series = Object.values(data).filter((cs) => cs.length);
      const range: [number, number] = [Math.min(...series.map((cs) => cs[0].time)), Math.max(...series.map((cs) => cs[cs.length - 1].time))];
      const prior = priorTrials(syms, tf, ...range);
      if (prior.runs) process.stderr.write(`ledger: ${prior.stats.n} trials in ${prior.runs} earlier run(s) on this universe (${prior.strategies.join(', ')}) — the deflation counts them\n`);
      if (cmd === 'portfolio-cpcv') {
        const r = cpcvPortfolio(data, strategy, { ...sopts, priorTrials: prior.stats, groups: num(flags, 'groups'), testGroups: num(flags, 'test'), purge: num(flags, 'purge'), embargo: num(flags, 'embargo') });
        recordTrials(syms, tf, strategy.name, 'cpcv', ...range, r.trialStats);
        return (out({ ...r, sources, candleFeeds, dataWarnings }, () => (header(), console.log(formatCpcv(r)))), true);
      }
      if (cmd === 'portfolio-optimize') {
        const o = optimizePortfolio(data, strategy, { ...sopts, priorTrials: prior.stats });
        recordTrials(syms, tf, strategy.name, 'portfolio-optimize', ...range, o.trialStats);
        process.stderr.write('\n');
        return (
          out({ ...o, sources, candleFeeds, dataWarnings, bestResult: o.bestResult ? { ...o.bestResult, equity: undefined, weights: undefined } : null, trials: o.trials.slice(0, 30) }, () => {
            header();
            console.log(`Tested ${o.tested} of ${o.gridSize} sets by ${objective}. Luck Sharpe for this many tries: ${o.luckSharpe.toFixed(2)}.`);
            for (const t of o.trials.slice(0, num(flags, 'top') ?? 10)) console.log(`  ${JSON.stringify(t.params).padEnd(50)} sharpe ${t.sharpe.toFixed(2).padStart(6)}  ret ${pct(t.totalReturn).padStart(8)}  dd ${pct(t.maxDrawdown).padStart(6)}  trades ${t.trades}${t.valid ? '' : '  (filtered)'}`);
            console.log(`\n${o.verdict}  Deflated Sharpe ${pct(o.deflatedSharpe, 0)}, plateau ${o.plateau?.toFixed(2) ?? '—'}.`);
            if (o.bestResult) console.log('\nBest set:\n' + formatPortfolio(o.bestResult));
          }),
          true
        );
      }
      space = sopts.space;
      const w = walkForwardPortfolio(data, strategy, { ...sopts, folds: num(flags, 'folds') ?? 4, oosFraction: num(flags, 'oos') ?? 0.25, anchored: !!flags.anchored });
      recordTrials(syms, tf, strategy.name, 'portfolio-walkforward', ...range, w.trialStats);
      process.stderr.write('\n');
      return (out({ ...w, sources, candleFeeds, dataWarnings }, () => (header(), console.log(formatWalkForward(w)))), true);
    }
  }
  return false;
}
