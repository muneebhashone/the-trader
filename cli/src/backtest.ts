/**
 * Backtesting commands: strategies, backtest, optimize, walkforward.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  type BacktestConfig,
  type BacktestResult,
  type CandleFetcher,
  type Objective,
  OBJECTIVES,
  type SearchSpace,
  allStrategies,
  defaultParams,
  findStrategy,
  formatBacktest,
  formatOptimize,
  formatWalkForward,
  gridFromSpecs,
  loadHistory,
  loadCsv,
  loadStrategyAssets,
  lookaheadAudit,
  optimize,
  runBacktest,
  spaceSize,
  walkForward,
  warmupBars,
} from '@trader/backtest';
import { dividendsFor, historicalFinancing } from '@trader/data';
import { type Candle, resolveInstrument, tfSeconds } from '@trader/shared';
import { type CpcvResult, conversionSeries, cpcv, tradedInstrument } from '@trader/backtest';
const asTraded = (s: string, flags: Flags) => tradedInstrument(s, { perp: !!flags.perp });
import { STRATEGY_DIR } from '../../apps/server/src/paths.ts';
import * as repo from '../../apps/server/src/repo.ts';
import { priorTrials, recordTrials } from '../../apps/server/src/trials-ledger.ts';
import { MAX_TICK_DAYS, ticksFor } from '../../apps/server/src/ticks-store.ts';
import type { TickTape } from '@trader/shared';

export { STRATEGY_DIR };

export const BACKTEST_HELP = `
Backtesting (every fill goes through the same broker as the paper account: spread, fees, slippage, swaps, stop-outs)
  strategies                    Built-in and your own strategies (./strategies/*.ts) with their parameters
  backtest <STRATEGY> <SYMBOL> <tf> [--from DATE] [--to DATE] [--limit N] [--set k=v,k=v]
           [--risk 0.01] [--balance 10000] [--leverage L] [--spread X] [--slippage off|realistic|harsh]
           [--fill next_open|close] [--limit-fill through|touch] [--magnify 5m] [--no-financing] [--no-impact] [--no-dividends] [--perp] [--calibrated]
           [--ticks [DAYS]] [--queue F|off] [--trades N] [--audit] [--csv file] [--data file.csv]
  backtest <STRATEGY> <tf> --symbol SYMBOL --data file.csv  (alternative for user data)
                                Full report: return, CAGR, Sharpe/Sortino/Calmar, drawdown, PSR, bootstrap CI of
                                expectancy, Monte Carlo of drawdown and ruin, buy-and-hold benchmark, warnings.
                                --magnify walks each bar with real lower-timeframe bars (resolves stop-vs-target).
                                --ticks walks the last DAYS (default 7, max 90) of bars print by print from the free
                                Binance trade archive (crypto; cached in data/ticks): stop/target order is data, and
                                resting limits use a queue model (--queue F: queue ahead = F × level depth inferred
                                from the previous bar's prints, default 1; off = trade-through rule on prints).
                                --audit re-runs on truncated history to prove the strategy does not see the future.
                                Financing uses real history where it is free: Bybit funding prints (--perp crypto),
                                FRED policy-rate carry (FX), Fed-funds-linked margin rates (stocks).
                                Market impact: √(size ÷ 20-day ADV) × daily vol on stocks/crypto (--no-impact).
  optimize <STRATEGY> <SYMBOL> <tf> [--only a,b] [--grid "fast=5:50:5,slow=50|100|200"] [--objective sharpe]
           [--min-trades N] [--max-dd 0.3] [--max-trials 2000] [--top 10]   (+ backtest flags)
                                Grid search with a Deflated Sharpe (luck-adjusted for the number of tries) and a
                                plateau score (do neighbouring settings also work, or is it a lone spike?).
                                Objectives: ${OBJECTIVES.join(', ')}.
  walkforward <STRATEGY> <SYMBOL> <tf> [--folds 5] [--oos 0.25] [--anchored]   (+ optimize flags)
                                Optimise on each window, trade the next unseen one, stitch only unseen results.
  cpcv <STRATEGY> <SYMBOL> <tf> [--groups 6] [--test 2] [--purge 20] [--embargo 0.01] [--max-trials 200]   (+ optimize flags)
                                The headline edge test. Combinatorial purged cross-validation: every choice of k of N
                                blocks is a test set, the train-best config is scored on it, and the pieces make
                                k/N·C(N,k) full out-of-sample paths. Plus PBO (how often the in-sample winner is below
                                median out of sample), Deflated Sharpe vs the trials ledger, MinBTL and Hansen's SPA,
                                and one verdict: likely-real | inconclusive | likely-overfit | no-edge.`;

type Flags = Record<string, string | boolean>;

function num(flags: Flags, k: string): number | undefined {
  const v = flags[k];
  if (v === undefined || v === true) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`--${k} must be a number`);
  return n;
}

function parseValue(v: string): number | string | boolean {
  const value = v.trim();
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value !== '' && Number.isFinite(Number(value))) return Number(value);
  return value;
}

function parseSet(s: string | boolean | undefined): Record<string, number | string | boolean> {
  if (!s || s === true) return {};
  const out: Record<string, number | string | boolean> = {};
  for (const part of s.split(',')) {
    const [k, v] = part.split('=');
    if (!k || v === undefined || !v.trim()) throw new Error(`bad --set "${part}" (use name=value)`);
    out[k.trim()] = parseValue(v);
  }
  return out;
}

/** "fast=5:50:5,slow=50|100|200" → { fast: [5,10,…,50], slow: [50,100,200] } */
function parseGrid(s: string): SearchSpace {
  const out: SearchSpace = {};
  for (const part of s.split(',')) {
    const [k, spec] = part.split('=');
    if (!k || !spec) throw new Error(`bad --grid "${part}"`);
    if (spec.includes(':')) {
      const [a, b, st] = spec.split(':').map(Number);
      const step = st || 1;
      const vals: number[] = [];
      for (let v = a; v <= b + step / 1e6; v += step) vals.push(Number(v.toFixed(10)));
      out[k.trim()] = vals;
    } else out[k.trim()] = spec.split('|').map(parseValue);
  }
  return out;
}

function parseTime(s: string | boolean | undefined): number | undefined {
  if (!s || s === true) return undefined;
  if (/^\d+$/.test(s)) return Number(s);
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw new Error(`bad date: ${s}`);
  return Math.floor(t / 1000);
}

function strategyArgs(pos: string[], flags: Flags): [string | undefined, string | undefined, string] {
  const [name, second, third] = pos;
  if (flags.symbol === true) throw new Error('--symbol requires a catalog symbol');
  if (typeof flags.symbol === 'string') return [name, flags.symbol, third ?? second ?? '1d'];
  return [name, second, third ?? '1d'];
}

function queueOf(flags: Flags): number | false | undefined {
  if (flags.queue === undefined || flags.queue === true) return undefined;
  if (flags.queue === 'off') return false;
  const f = Number(flags.queue);
  if (!(f >= 0)) throw new Error('--queue takes a factor ≥ 0 or off');
  return f;
}

function configFrom(flags: Flags): BacktestConfig {
  const fill = flags.fill as BacktestConfig['fill'] | undefined;
  if (fill && fill !== 'next_open' && fill !== 'close') throw new Error('--fill must be next_open or close');
  const slip = flags.slippage as BacktestConfig['slippage'] | undefined;
  if (slip && !['off', 'realistic', 'harsh'].includes(slip)) throw new Error('--slippage must be off, realistic or harsh');
  return {
    balance: num(flags, 'balance'),
    risk: num(flags, 'risk'),
    leverage: num(flags, 'leverage'),
    spread: num(flags, 'spread'),
    slippage: slip,
    limitFill: flags['limit-fill'] === 'touch' ? 'touch' : flags['limit-fill'] === 'through' || flags['limit-fill'] === undefined ? undefined : (() => { throw new Error('--limit-fill must be touch or through'); })(),
    fill,
    financing: !flags['no-financing'],
    impact: !flags['no-impact'],
    // costs fitted from real broker fills (`trader calibrate --apply`)
    calibration: flags.calibrated ? repo.kvGet<Record<string, number>>('calibration', {}) : undefined,
    calibrationEvidence: flags.calibrated ? repo.kvGet('calibration:evidence', {}) : undefined,
  };
}

async function financingFor(fetch: CandleFetcher, symbol: string, candles: Candle[], flags: Flags) {
  const from = candles[0].time;
  const to = candles[candles.length - 1].time;
  const { fx, missing } = await conversionSeries(fetch, [resolveInstrument(symbol).symbol], from, to);
  if (missing.length) process.stderr.write(`note: no ${missing.join(', ')}→USD history; P&L converts at the catalog rate
`);
  const inst = flags['no-financing'] ? undefined : asTraded(symbol, flags);
  const h = inst ? await historicalFinancing(inst, from, to).catch(() => null) : null;
  // total return: cash dividends on the ex-date (stocks / ETFs; Yahoo, free)
  const dividends = flags['no-dividends'] ? [] : await dividendsFor(resolveInstrument(symbol), from, to + 86400);
  return { inst, financing: h ?? undefined, fx, dividends };
}

async function data(fetch: CandleFetcher, symbol: string, tf: string, flags: Flags) {
  const from = parseTime(flags.from);
  const to = parseTime(flags.to);
  const limit = num(flags, 'limit') ?? (from === undefined ? 5000 : undefined);
  if (flags.data === true) throw new Error('--data requires a CSV file path');
  const own = typeof flags.data === 'string' ? loadCsv(flags.data, tf) : undefined;
  const loaded = own ? { candles: own.candles.filter(c => (from === undefined || c.time >= from) && (to === undefined || c.time <= to)), sources: [own.source], feeds: [], warnings: own.warnings } : await loadHistory(fetch, symbol, tf, { from, to, limit });
  const { candles, sources, feeds: candleFeeds, warnings } = loaded;
  if (candles.length < (own ? 2 : 50)) throw new Error(`only ${candles.length} ${tf} bars of ${symbol} available — try a longer range or a higher timeframe`);
  let magnifier: Candle[] | undefined;
  if (flags.magnify && flags.magnify !== true) {
    const mtf = String(flags.magnify);
    if (!(tfSeconds(mtf) < tfSeconds(tf))) throw new Error('--magnify must be a lower timeframe than the test timeframe');
    const m = await loadHistory(fetch, symbol, mtf, { from: candles[0].time, to: candles[candles.length - 1].time + tfSeconds(tf) });
    magnifier = m.candles;
    const covered = magnifier.length ? (magnifier[magnifier.length - 1].time - Math.max(magnifier[0].time, candles[0].time)) / (candles[candles.length - 1].time - candles[0].time) : 0;
    if (covered < 0.9) process.stderr.write(`note: ${mtf} history covers ~${Math.round(covered * 100)}% of the range; uncovered bars use the default intrabar path\n`);
  }
  let ticks: TickTape | undefined;
  if (flags.ticks) {
    const days = flags.ticks === true ? 7 : Number(flags.ticks);
    if (!(days >= 1 && days <= MAX_TICK_DAYS)) throw new Error(`--ticks takes 1–${MAX_TICK_DAYS} days`);
    const end = candles[candles.length - 1].time + tfSeconds(tf);
    const start = Math.max(candles[0].time, end - days * 86400);
    const r = await ticksFor(symbol, start, end, (d, i, n, cached) => !flags.json && process.stderr.write(`\r  ticks ${d} (${i}/${n}${cached ? ', cached' : ''})   `));
    if (!flags.json) process.stderr.write('\n');
    if (r.missing.length) process.stderr.write(`note: no archive yet for ${r.missing.join(', ')} (published the morning after, UTC) — those bars use the bar path\n`);
    process.stderr.write(`tick replay: ${r.tape.length.toLocaleString()} print steps over ${r.days.length} day(s)\n`);
    ticks = r.tape;
  }
  return { candles, sources, candleFeeds, magnifier, ticks, warnings };
}

function writeCsv(file: string, r: BacktestResult) {
  const rows = ['entry_time,exit_time,side,qty,entry,exit,pnl,r,fees,swap,exit_reason,tag'];
  for (const t of r.trades)
    rows.push(
      [new Date(t.openedAt * 1000).toISOString(), t.closedAt ? new Date(t.closedAt * 1000).toISOString() : '', t.side, t.qty, t.entryPrice, t.exitPrice ?? '', t.pnl.toFixed(2), t.rMultiple?.toFixed(3) ?? '', t.fees.toFixed(2), t.swap.toFixed(2), t.exitReason ?? '', JSON.stringify(t.tag ?? '')].join(','),
    );
  fs.writeFileSync(file, rows.join('\n') + '\n');
}

export async function backtestCommand(cmd: string, pos: string[], flags: Flags, fetch: () => CandleFetcher, out: (obj: unknown, human?: () => void) => void): Promise<boolean> {
  switch (cmd) {
    case 'strategies': {
      const { strategies, errors } = await allStrategies(STRATEGY_DIR);
      return (
        out({ strategies: strategies.map((s) => ({ name: s.name, builtin: !!(s as any).builtin, description: s.description, params: s.params })), errors, dir: STRATEGY_DIR }, () => {
          for (const s of strategies) {
            console.log(`${s.name}${(s as any).builtin ? '' : '  (yours)'}\n  ${s.description}`);
            for (const [k, p] of Object.entries(s.params)) console.log(`    ${k.padEnd(10)} ${String(p.default).padEnd(6)} ${p.min !== undefined ? `[${p.min}…${p.max} step ${p.step ?? 1}]` : ''} ${p.label ?? ''}`);
          }
          console.log(`\nYour strategies live in ${STRATEGY_DIR} (copy strategies/example-breakout.ts to start).`);
          for (const e of errors) console.log(`  ! ${path.basename(e.file)}: ${e.error}`);
        }),
        true
      );
    }

    case 'backtest': {
      const [name, symbol, tf] = strategyArgs(pos, flags);
      if (!name || !symbol) throw new Error('usage: backtest <STRATEGY> <SYMBOL> <tf>  (see `strategies`)');
      const strategy = await findStrategy(name, STRATEGY_DIR);
      const { candles, sources, candleFeeds, magnifier, ticks, warnings } = await data(fetch(), symbol, tf, flags);
      const inst = resolveInstrument(symbol);
      const params = parseSet(flags.set);
      const unknown = Object.keys(params).filter((k) => !(k in strategy.params));
      if (unknown.length) throw new Error(`unknown parameter(s) ${unknown.join(', ')} for ${strategy.name}`);
      const fin = await financingFor(fetch(), symbol, candles, flags);
      const assets = await loadStrategyAssets(fetch(), strategy, tf, candles);
      const opts = { symbol: inst.symbol, tf, params, inst: fin.inst, financing: fin.financing, fx: fin.fx, assets, dividends: fin.dividends, config: { ...configFrom(flags), magnifier, ticks, queueFactor: queueOf(flags) } };
      const r = runBacktest(candles, strategy, opts);
      r.warnings.push(...warnings);
      const audit = flags.audit ? lookaheadAudit(candles, strategy, opts) : undefined;
      if (flags.csv && flags.csv !== true) writeCsv(String(flags.csv), r);
      const showTrades = num(flags, 'trades') ?? 0;
      return (
        out({ ...r, source: sources.length === 1 ? sources[0] : undefined, sources, candleFeeds, audit, equity: flags.full ? r.equity : undefined, signals: undefined }, () => {
          console.log(formatBacktest(r));
          console.log(`  data: ${sources.join(', ')}${fin.financing ? ` · financing: ${fin.financing.source}` : ''}${Object.keys(fin.fx).length ? ` · fx ${Object.keys(fin.fx).join(', ')}` : ''}`);
          if (audit) {
            console.log(audit.ok ? `\nLookahead audit: PASS (${audit.checked} checks on truncated histories).` : `\nLookahead audit: FAIL — the strategy uses future data:`);
            for (const m of audit.mismatches) console.log(`  bar ${m.bar}: full run ${m.full ?? '(nothing)'} · truncated ${m.truncated ?? '(nothing)'}`);
          }
          if (showTrades) {
            console.log('');
            for (const t of r.trades.slice(-showTrades))
              console.log(
                `  ${new Date(t.openedAt * 1000).toISOString().slice(0, 16)}  ${t.side.padEnd(5)} ${String(t.entryPrice).padEnd(12)} → ${String(t.exitPrice ?? '').padEnd(12)} ${(t.pnl >= 0 ? '+' : '') + t.pnl.toFixed(2)}`.padEnd(70) +
                  ` ${t.rMultiple !== undefined ? t.rMultiple.toFixed(2) + 'R' : ''} ${t.exitReason ?? ''} ${t.tag ?? ''}`,
              );
          }
          if (flags.csv && flags.csv !== true) console.log(`\ntrades written to ${flags.csv}`);
        }),
        true
      );
    }

    case 'optimize':
    case 'walkforward':
    case 'cpcv': {
      const [name, symbol, tf] = strategyArgs(pos, flags);
      if (!name || !symbol) throw new Error(`usage: ${cmd} <STRATEGY> <SYMBOL> <tf>`);
      if (cmd === 'cpcv' && (symbol.startsWith('@') || symbol.includes(','))) {
        const { portfolioCommand } = await import('./portfolio.ts');
        return portfolioCommand('portfolio-cpcv', pos, flags, fetch, out);
      }
      const strategy = await findStrategy(name, STRATEGY_DIR);
      const { candles, sources, candleFeeds, magnifier, ticks, warnings } = await data(fetch(), symbol, tf, flags);
      for (const warning of warnings) process.stderr.write(`${warning}\n`);
      const inst = resolveInstrument(symbol);
      const fixed = parseSet(flags.set);
      let space: SearchSpace = gridFromSpecs(strategy, flags.only && flags.only !== true ? String(flags.only).split(',') : undefined, fixed);
      if (flags.grid && flags.grid !== true) space = { ...space, ...parseGrid(String(flags.grid)) };
      const objective = (flags.objective as Objective | undefined) ?? 'sharpe';
      if (!OBJECTIVES.includes(objective)) throw new Error(`--objective must be one of ${OBJECTIVES.join(', ')}`);
      const size = spaceSize(space);
      const maxTrials = num(flags, 'max-trials') ?? (cmd === 'cpcv' ? 200 : 2000);
      const fin = await financingFor(fetch(), symbol, candles, flags);
      const assets = await loadStrategyAssets(fetch(), strategy, tf, candles);
      const opts = {
        symbol: inst.symbol,
        tf,
        inst: fin.inst,
        financing: fin.financing,
        fx: fin.fx,
        assets,
        dividends: fin.dividends,
        params: { ...defaultParams(strategy), ...fixed },
        config: { ...configFrom(flags), magnifier, ticks, queueFactor: queueOf(flags) },
        space,
        objective,
        minTrades: num(flags, 'min-trades'),
        maxDrawdown: num(flags, 'max-dd'),
        maxTrials,
        onProgress: (d: number, t: number) => {
          if (!flags.json && (d % 25 === 0 || d === t)) process.stderr.write(`\r  ${cmd === 'optimize' ? 'tested' : 'fold'} ${d}/${t}   `);
        },
      };
      process.stderr.write(`${candles.length} bars from ${sources.join(', ')}; ${size} parameter sets${size > maxTrials ? ` (sampling ${maxTrials})` : ''}; warm-up ${warmupBars(strategy, opts.params)} bars\n`);
      const range: [number, number] = [candles[0].time, candles[candles.length - 1].time];
      const prior = priorTrials([inst.symbol], tf, ...range);
      if (prior.runs) process.stderr.write(`ledger: ${prior.stats.n} trials in ${prior.runs} earlier run(s) on this data (${prior.strategies.join(', ')}) — the deflation counts them (see \`trader trials\`)\n`);
      if (cmd === 'cpcv') {
        const r = cpcv(candles, strategy, { ...opts, minTrades: num(flags, 'min-trades'), priorTrials: prior.stats, groups: num(flags, 'groups'), testGroups: num(flags, 'test'), purge: num(flags, 'purge'), embargo: num(flags, 'embargo') });
        recordTrials([inst.symbol], tf, strategy.name, 'cpcv', ...range, r.trialStats);
        process.stderr.write('\n');
        return (out({ ...r, source: sources.length === 1 ? sources[0] : undefined, sources, candleFeeds, warnings: [...r.warnings, ...warnings] }, () => console.log(formatCpcv(r))), true);
      }
      if (cmd === 'optimize') {
        const o = optimize(candles, strategy, { ...opts, priorTrials: prior.stats });
        recordTrials([inst.symbol], tf, strategy.name, 'optimize', ...range, o.trialStats);
        process.stderr.write('\n');
        return (
          out({ ...o, source: sources.length === 1 ? sources[0] : undefined, sources, candleFeeds, warnings, bestResult: o.bestResult ? { ...o.bestResult, equity: undefined, signals: undefined } : null, trials: o.trials.slice(0, num(flags, 'top') ?? 50) }, () => {
            console.log(formatOptimize(o, num(flags, 'top') ?? 10));
            if (o.bestResult) console.log('\nBest set, full report:\n' + formatBacktest(o.bestResult));
          }),
          true
        );
      }
      const w = walkForward(candles, strategy, { ...opts, folds: num(flags, 'folds') ?? 5, oosFraction: num(flags, 'oos') ?? 0.25, anchored: !!flags.anchored });
      recordTrials([inst.symbol], tf, strategy.name, 'walkforward', ...range, w.trialStats);
      process.stderr.write('\n');
      return (out({ ...w, source: sources.length === 1 ? sources[0] : undefined, sources, candleFeeds, warnings }, () => console.log(formatWalkForward(w))), true);
    }
  }
  return false;
}

/** Run one backtest from CLI-style arguments (used by `attribution --backtest`). */
export async function backtestFromArgs(pos: string[], flags: Flags, fetch: CandleFetcher): Promise<BacktestResult> {
  const [name, symbol, tf] = strategyArgs(pos, flags);
  if (!name || !symbol) throw new Error('usage: --backtest <STRATEGY> <SYMBOL> [tf]');
  const strategy = await findStrategy(name, STRATEGY_DIR);
  const { candles, warnings } = await data(fetch, symbol, tf, flags);
  const inst = resolveInstrument(symbol);
  const fin = await financingFor(fetch, symbol, candles, flags);
  const assets = await loadStrategyAssets(fetch, strategy, tf, candles);
  const result = runBacktest(candles, strategy, { symbol: inst.symbol, tf, params: parseSet(flags.set), inst: fin.inst, financing: fin.financing, fx: fin.fx, assets, dividends: fin.dividends, config: configFrom(flags) });
  result.warnings.push(...warnings);
  return result;
}

export function formatCpcv(r: CpcvResult): string {
  const h = r.headline;
  const pct = (x: number | null | undefined) => (x === null || x === undefined ? 'n/a' : `${(x * 100).toFixed(0)}%`);
  const lines = [
    `CPCV  ${r.configs} configs traded (of ${r.gridSize} in the grid) · ${r.bars} bars · N=${r.groups}, k=${r.testGroups}: ${r.splits} splits, ${r.pathSharpes.length} OOS paths · purge/embargo ${r.purge} bars`,
    `  OOS Sharpe (ann.)  ${h.oosSharpeStatistic?.label ?? 'path Sharpe'} ${h.oosSharpeStatistic?.value.toFixed(2) ?? 'n/a'}   walk-forward ${h.walkForwardOosSharpe?.toFixed(2) ?? 'unavailable; run walkforward separately'}${r.oosBandIsDistribution ? `   5% ${r.oosSharpe.p5.toFixed(2)}   95% ${r.oosSharpe.p95.toFixed(2)}` : ''}`,
    `  Selection          ${r.selectionRule.explanation}`,
    `  ${r.requestedConfig.label}: ${JSON.stringify(r.requestedConfig.params)} · Sharpe ${r.requestedConfig.metrics?.sharpe.toFixed(2) ?? 'n/a'} · trades ${r.requestedConfig.activity ?? 'n/a'}`,
    `  Effective counts   configEffectiveN ${r.configEffectiveN.toFixed(2)} (this run); ledgerEffectiveTrials ${r.ledgerEffectiveTrials ?? 'n/a'} (DSR/MinBTL across runs)`,
    `  PBO                ${pct(r.pbo?.pbo)} [${h.pboAssessment.status}]${r.pbo ? `   degradation slope ${r.pbo.degradationSlope.toFixed(2)}   P(OOS loss) ${pct(r.pbo.probLoss)}   (${r.pbo.combinations} CSCV splits)` : ''}`,
    `  Desk-ledger DSR    ${pct(h.deflation.deskLedger.value)} (${h.deflation.deskLedger.rawTrials} raw, ${h.deflation.deskLedger.effectiveTrials ?? 'n/a'} effective, ${h.deflation.inheritedTrials} inherited)`,
    `  Run-only DSR       ${pct(h.deflation.runOnly.value)} (${h.deflation.runOnly.rawTrials} raw, ${h.deflation.runOnly.effectiveTrials ?? 'n/a'} effective), sensitivity only`,
    r.minBtl ? `  MinBTL             ${r.minBtl.years.toFixed(1)} years needed for ${r.minBtl.effectiveTrials} effective trials (${r.effectiveConfigs.toFixed(1)} independent of ${r.configs} configs), ${r.minBtl.haveYears.toFixed(1)} available ${r.minBtl.ok ? '✓' : '✗'}` : '  MinBTL             n/a (best Sharpe ≤ 0)',
    r.spa ? `  Hansen SPA         p = ${r.spa.pValue.toFixed(3)} (bounds ${r.spa.pLower.toFixed(3)}…${r.spa.pUpper.toFixed(3)}) for "some config beats cash"` : '',
    r.vsHold ? `  vs buy & hold      hold Sharpe ${r.vsHold.holdSharpe.toFixed(2)}   best β ${r.vsHold.beta.toFixed(2)}${r.vsHold.adjustedPValue !== null ? `   search-adjusted alpha SPA p = ${r.vsHold.adjustedPValue.toFixed(3)}` : ''}   ${r.vsHold.beats ? 'OOS and alpha hurdles cleared' : 'OOS and alpha hurdles not both cleared'}` : '',
    `  Most chosen        ${r.chosen.slice(0, 3).map((c) => `${JSON.stringify(c.params)} ×${c.times}`).join('  ')}`,
    '',
    `VERDICT: ${h.verdict.toUpperCase()}`,
    ...h.reasons.map((x) => `  - ${x}`),
    ...(r.purgeSensitivity ? ['', `  Purge sensitivity (95th-percentile hold ${r.purgeSensitivity.measuredHoldingBars} bars; exploratory, no selection correction):`, ...r.purgeSensitivity.rows.map(row => `    ${row.multiple}x: requested ${row.requestedPurge}, applied ${row.effectivePurge ?? 'n/a'}${row.purgeCapped ? ' capped' : ''}; paths ${row.paths ?? 'n/a'}; ${row.oosStatistic?.label ?? 'Sharpe'} ${row.oosStatistic?.value.toFixed(2) ?? 'n/a'}; PBO ${pct(row.pbo)}${row.error ? `; ${row.error}` : ''}`), '    CSCV PBO uses the full return matrix and does not vary with purge.'] : []),
    ...(!r.oosBandIsDistribution && r.details.oosSharpeBand ? [`  Details: thin OOS band (not a distribution), 5% ${r.details.oosSharpeBand.p5.toFixed(2)}, 95% ${r.details.oosSharpeBand.p95.toFixed(2)}.`] : []),
  ];
  const i = lines.findIndex((l) => l.startsWith('VERDICT'));
  return [...lines.slice(0, i).filter((l) => l !== ''), '', ...lines.slice(i)].join('\n');
}
