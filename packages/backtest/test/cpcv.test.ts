import { describe, expect, it } from 'vitest';
import { financingFrom } from '@trader/data';
import { BUILTIN_STRATEGIES, cpcv, cpcvPortfolio, runBacktest, runPortfolioBacktest, tradedInstrument, equalWeight, optimize, lookaheadAudit } from '../src/index.ts';

function walk(n: number, seed: number, drift = 0) {
  let s = seed;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  let p = 100;
  return Array.from({ length: n }, (_, i) => {
    const o = p;
    p *= 1 + (rnd() - 0.5) * 0.04 + drift;
    return { time: 1_500_000_000 + i * 86400, open: o, high: Math.max(o, p) * 1.005, low: Math.min(o, p) * 0.995, close: p, volume: 1e6 };
  });
}

describe('cpcv', () => {
  const donchian = BUILTIN_STRATEGIES.find((s: any) => s.name === 'donchian-breakout')!;

  it('a breakout strategy on a random walk is not called real', () => {
    const r = cpcv(walk(1500, 99), donchian, { symbol: 'BTCUSDT', tf: '1d', maxTrials: 40 });
    expect(r.configs).toBeGreaterThan(5);
    if (r.pathSharpes.length < 6) expect(r.headline.reasons.join(' ')).toMatch(/Fewer than 6 OOS paths/);
    else expect(r.groupsTried.at(-1)!.paths).toBe(r.pathSharpes.length);
    expect(r.headline.verdict).not.toBe('likely-real');
    expect(r.headline.reasons.length).toBeGreaterThan(2);
    expect(r.pbo).not.toBeNull();
  }, 120_000);

  it('corrects fallback alpha by the correlated-grid DSR effective trial count', () => {
    const r = cpcv(walk(900, 11, 0.001), donchian, {
      symbol: 'BTCUSDT', tf: '1d', minTrades: 0, space: { entry: [20, 21, 22] }, purge: 10000,
      priorTrials: { n: 3902, sum: 0, sumSq: 2 },
    });
    const alpha = r.fallbackAlpha!;
    expect(alpha.rawLedgerTrials).toBeGreaterThan(3902);
    expect(alpha.selectionTrials).toBe(r.headline.deflation.deskLedger.effectiveTrials);
    expect(alpha.selectionTrials).toBeLessThan(alpha.rawLedgerTrials);
    expect(alpha.pValue).toBeGreaterThan(0);
    expect(alpha.effectiveAdjustedPValue).toBeCloseTo(Math.min(1, alpha.pValue! * alpha.selectionTrials!));
    expect(r.headline.verdict).toBe('inconclusive');
  });

  it('recovers alpha and beta from paired daily benchmark returns', async () => {
    const { betaMatchedAlphaBootstrap } = await import('@trader/shared');
    const hold = walk(500, 5).slice(1).map(c => c.close / c.open - 1);
    const strategy = hold.map(r => 0.0005 + 0.25 * r);
    const test = betaMatchedAlphaBootstrap(strategy, hold, 15)!;
    expect(test.beta).toBeCloseTo(0.25, 10);
    expect(test.dailyAlpha).toBeCloseTo(0.0005, 10);
    expect(test.pValue).toBeLessThan(0.01);
    expect(betaMatchedAlphaBootstrap(strategy, hold, 400)).toBeNull();
  });

  it('does not warn about missing financing on spot crypto', () => {
    const r = runBacktest(walk(100, 5), donchian, { symbol: 'BTCUSDT', tf: '1d', config: { financing: true } });
    expect(r.warnings.join(' ')).not.toMatch(/No historical financing/i);
  });

  it('names current effective configurations and ledger-effective trials accurately in warnings', () => {
    const r = cpcv(walk(500, 5), donchian, { symbol: 'BTCUSDT', tf: '1d', space: {}, minTrades: 0, purge: 10000, priorTrials: { n: 500, sum: 0, sumSq: 1 } });
    const warning = r.warnings.find(x => x.includes('OOS band is not a distribution'))!;
    expect(warning).toContain(`configEffectiveN ${r.configEffectiveN.toFixed(2)}`);
    expect(warning).toContain(`ledgerEffectiveTrials ${r.ledgerEffectiveTrials}`);
    expect(warning).not.toMatch(/effective configurations \(\d/);
    expect(r.runOnlyDeflatedSharpe?.rawTrials).toBeLessThan(r.cumulativeTrials);
    expect(r.runOnlyDeflatedSharpe?.label).toMatch(/global ledger by design/);
  });

  it('keeps inherited trials out of OOS support and displays both DSR bases', () => {
    const r = cpcv(walk(900, 11, 0.001), donchian, {
      symbol: 'BTCUSDT', tf: '1d', space: { entry: [20, 21] }, minTrades: 0, purge: 0,
      priorTrials: { n: 500, sum: 0, sumSq: 2 },
    });
    expect(r.pathSharpes.length).toBeGreaterThanOrEqual(6);
    expect(r.configEffectiveN).toBeLessThan(3);
    expect(r.oosBandIsDistribution).toBe(false);
    expect(r.headline.deflation).toMatchObject({
      deskLedger: { value: r.deflatedSharpe, rawTrials: r.cumulativeTrials, effectiveTrials: r.ledgerEffectiveTrials },
      runOnly: { value: r.runOnlyDeflatedSharpe?.value, rawTrials: r.trialStats.n },
      inheritedTrials: 500,
    });
    expect(r.headline.pbo).not.toBeNull();
    expect(r.headline.pboAssessment).toMatchObject({
      status: 'diagnostic',
      reasons: expect.arrayContaining([expect.stringMatching(/effective current-run/)]),
      method: expect.stringMatching(/CSCV.*independent/),
    });
    expect(r.headline.reasons.join(' ')).toMatch(/Desk-ledger DSR.*500 inherited.*run-only DSR/i);
    expect(r.headline.verdict).not.toBe('likely-real');
  });

  it('on a strongly rising market, beating cash is not enough: it must beat buy & hold', () => {
    const r = cpcv(walk(1200, 3, 0.002), donchian, { symbol: 'BTCUSDT', tf: '1d', maxTrials: 30 });
    expect(r.vsHold).not.toBeNull();
    expect(r.vsHold!.holdSharpe).toBeGreaterThan(1);
    if (!r.vsHold!.beats) expect(r.headline.verdict).not.toBe('likely-real');
    expect(r.headline.reasons.join(' ')).toMatch(/buy & hold Sharpe/);
  }, 120_000);

  it('when holds outrun the purge cap, trades straddle train and test, so no verdict is given', () => {
    // even on a strong trend: a purge longer than a quarter block is capped, and the verdict must say inconclusive
    const r = cpcv(walk(1200, 3, 0.002), donchian, { symbol: 'BTCUSDT', tf: '1d', maxTrials: 12, groups: 8, testGroups: 2, purge: 5000 });
    expect(r.purge).toBe(Math.floor(r.bars / (4 * r.groups)));
    expect(r.groupsTried.every(x => x.capped)).toBe(true);
    expect(r.headline.verdict).toBe('inconclusive');
    expect(r.headline.reasons.join(' ')).toMatch(/purge capped/);
    expect(r.purgeCapped).toBe(true);
    expect(r.fallbackBootstrap?.label).toMatch(/does not correct for selection/);
    expect(r.purgeSensitivity?.rows).toHaveLength(3);
    expect(new Set(r.purgeSensitivity!.rows.map(row => row.pbo)).size).toBe(1);
    expect(r.fallbackBootstrap!.blockLengthDays).toBeGreaterThanOrEqual(r.fallbackBootstrap!.medianHoldingDays);
    expect(r.fallbackBootstrap!.sharpeCI.low).toBeLessThanOrEqual(r.fallbackBootstrap!.sharpeCI.high);
    expect(r.fallbackBootstrap!.probabilitySharpePositive).toBeGreaterThanOrEqual(0);
    expect(r.fallbackBootstrap!.probabilitySharpePositive).toBeLessThanOrEqual(1);
  });

  it('widens CPCV groups when this avoids capping the requested purge', () => {
    const r = cpcv(walk(1200, 3, 0.002), donchian, { symbol: 'BTCUSDT', tf: '1d', maxTrials: 2, minTrades: 0, groups: 8, testGroups: 2, purge: 50 });
    expect(r.groupsTried.map(x => x.groups)).toEqual([8, 6, 6]);
    expect(r.groupsTried[0].capped).toBe(true);
    expect(r.groupsTried[1].capped).toBe(false);
    expect(r.groups).toBe(6); expect(r.testGroups).toBe(3); expect(r.pathSharpes.length).toBeGreaterThanOrEqual(6); expect(r.purge).toBe(50);
    expect(r.purgeCapped).toBe(false); expect(r.fallbackBootstrap).toBeNull();
    expect(r.headline.reasons.join(' ')).toMatch(/layouts tried/);
    const summary = r.headline.reasons.find(x => x.startsWith('Purge layouts tried:'))!;
    expect(summary).toContain(`Purge layouts tried: ${r.groupsTried.length}`);
    expect(summary).not.toContain(r.groupsTried[0].reason);
  });
  it('reports a mean of two paths when no uncapped six-path layout can fit', () => {
    const r = cpcv(walk(1200, 8), donchian, { symbol: 'BTCUSDT', tf: '1d', maxTrials: 1, minTrades: 0, groups: 3, testGroups: 2, purge: 100 });
    expect(r.purgeCapped).toBe(false);
    expect(r.pathSharpes).toHaveLength(2);
    expect(r.headline.oosSharpeMedian).toBeNull();
    expect(r.headline.oosSharpeStatistic?.label).toBe('mean of 2 paths');
    expect(r.headline.oosSharpeStatistic!.value).toBeCloseTo((r.pathSharpes[0] + r.pathSharpes[1]) / 2);
    expect(r.headline.reasons.join(' ')).toMatch(/every 2–10 group layout.*caps/);
    expect(r.headline.verdict).toBe('inconclusive');
    expect(r.fallbackBootstrap?.label).toMatch(/does not correct for selection/);
    const alpha = r.fallbackAlpha!;
    expect(alpha).toMatchObject({ label: expect.stringMatching(/Fallback alpha.*Bonferroni/), beta: expect.any(Number), annualizedAlpha: expect.any(Number), selectionTrials: r.ledgerEffectiveTrials });
    expect(alpha.pValue).toBeGreaterThan(0);
    expect(alpha.adjustedPValue).toBeCloseTo(Math.min(1, alpha.pValue! * alpha.selectionTrials!));
    expect(alpha.blockLengthDays).toBeGreaterThanOrEqual(r.fallbackBootstrap!.medianHoldingDays);
    expect(r.fallbackBootstrap!.blockLengthDays).toBeGreaterThanOrEqual(r.fallbackBootstrap!.medianHoldingDays);
    expect(r.purgeSensitivity?.label).toMatch(/PBO.*does not change with purge/);
    expect(r.purgeSensitivity!.rows.map(row => row.multiple)).toEqual([0.5, 1, 1.5]);
    for (const row of r.purgeSensitivity!.rows) {
      expect(row.requestedPurge).toBe(Math.ceil(r.purgeSensitivity!.measuredHoldingBars * row.multiple));
      expect(row.paths).not.toBeNull();
      expect(row).toHaveProperty('medianOosSharpe');
      expect(row).toHaveProperty('pbo');
    }
  });
  it('admits exactly 20 trades against the default minimum of 21 only for the requested configuration', () => {
    const strategy: import('../src/types.ts').Strategy<{ period: number }> = {
      name: 'slow-edge', description: '', params: { period: { type: 'number', default: 125 } }, warmup: () => 1,
      onBar(ctx) { if (ctx.i % ctx.params.period === 2) ctx.buy({ notional: 0.2 }); else if (ctx.i % ctx.params.period === 10 && ctx.position) ctx.exit(); },
    };
    const data = walk(2500, 11);
    const opts = { symbol: 'BTCUSDT', tf: '1d', params: { period: 125 }, space: { period: [100, 130] }, config: { fast: true, financing: false } };
    const opt = optimize(data, strategy, opts), cp = cpcv(data, strategy, opts);
    for (const r of [opt, cp]) {
      expect(r.selectionRule.minTrades).toBe(21);
      expect(r.requestedConfig.activity).toBe(20);
      expect(r.requestedConfig.eligible).toBe(true);
      expect(r.requestedConfig.borderlineActivity).toBe(true);
      expect(r.requestedConfig.label).toMatch(/borderline activity/);
    }
    expect(opt.trials.find(t => t.params.period === 125)).toMatchObject({ valid: true, borderlineActivity: true });
    expect(opt.trials.find(t => t.params.period === 130)).toMatchObject({ valid: false, borderlineActivity: false });
    expect(cp.configs).toBe(2);
    expect(cp.trainingActivity.length).toBe(cp.splits);
    expect(cp.headline.reasons.join(' ')).toMatch(/borderline activity/);
  });
  it('does not select a full-sample trade that crosses a purged training boundary', () => {
    const strategy = BUILTIN_STRATEGIES.find(s => s.name === 'buy-and-hold')!;
    const r = cpcv(walk(300, 9), strategy, { symbol: 'BTCUSDT', tf: '1d', minTrades: 1, groups: 6, testGroups: 2, purge: 0, space: {} });
    expect(r.requestedConfig.activity).toBe(1);
    expect(r.unmatchedTrainSplits).toBe(r.splits);
    expect(r.trainingActivity.every(x => x.requestedActivity === 0 && !x.selected)).toBe(true);
    expect(r.headline.verdict).toBe('inconclusive');
    expect(r.warnings.join(' ')).toMatch(/training-window activity rule/);
  });
  it('runs the exact requested parameters even outside the grid and below the eligibility minimum', () => {
    const data = walk(350, 12);
    const opts = { symbol: 'BTCUSDT', tf: '1d', params: { entry: 17, exit: 7, atrStop: 2, shorts: 0 }, minTrades: 10000, space: { entry: [20], exit: [10], atrStop: [2], shorts: [0] }, config: { fast: true } };
    for (const r of [optimize(data, donchian, opts), cpcv(data, donchian, opts)]) {
      expect(r.best).toBeNull();
      expect(r.requestedConfig.params).toMatchObject(opts.params);
      expect(r.requestedConfig.label).toMatch(/requested config \(ineligible/);
      expect(r.requestedConfig.reason).toMatch(/10000 required/);
      expect(r.requestedConfig.metrics).toHaveProperty('sharpe');
      expect(r.requestedConfig.metrics).toHaveProperty('maxDrawdown');
    }
  });
  it('reports an ineligible requested idea next to a different eligible grid winner', () => {
    const strategy: import('../src/types.ts').Strategy<{ period: number }> = {
      name: 'periodic', description: '', params: { period: { type: 'number', default: 20 } }, warmup: () => 1,
      onBar(ctx) { if (ctx.i % ctx.params.period === 2) ctx.buy({ notional: 0.2 }); else if (ctx.i % ctx.params.period === 10 && ctx.position) ctx.exit(); },
    };
    const opts = { symbol: 'BTCUSDT', tf: '1d', params: { period: 150 }, minTrades: 8, space: { period: [20] }, config: { fast: true } };
    for (const r of [optimize(walk(400, 9), strategy, opts), cpcv(walk(400, 9), strategy, opts)]) {
      expect(r.best).not.toBeNull(); expect(r.best!.params.period).toBe(20);
      expect(r.requestedConfig.params.period).toBe(150);
      expect(r.requestedConfig.eligible).toBe(false);
      expect(r.requestedConfig.metrics!.trades).toBeLessThan(8);
      expect(r.requestedConfig.metrics!.trades).toBeGreaterThan(0);
      expect(r.cumulativeTrials).toBeGreaterThanOrEqual(2);
    }
  });
  it('uses the adverse of zero and the first observed funding rate before history begins', () => {
    const data = walk(90, 12);
    const inst = tradedInstrument('BTCUSDT', { perp: true });
    const first = data[40].time;
    const funding = financingFrom({ kind: 'funding', points: [{ time: first, rate: 0.01 }] }, 'test');
    expect(funding.at(first - 1)).toMatchObject({ fundingRate: 0.01, fundingBeforeFirst: true });
    expect(funding.at(first)).toMatchObject({ fundingRate: 0.01, fundingBeforeFirst: false });
    const make = (side: 'long' | 'short') => ({ name: side, description: '', params: {}, warmup: () => 1, onBar(ctx: any) { if (!ctx.position) side === 'long' ? ctx.buy({ notional: 0.3 }) : ctx.sell({ notional: 0.3 }); } });
    const sample = data.slice(0, 35);
    const opts = { symbol: 'BTCUSDT', tf: '1d', inst, financing: funding, config: { fast: true } };
    const long = runBacktest(sample, make('long'), opts);
    const short = runBacktest(sample, make('short'), opts);
    expect(long.trades[0].swap).toBeLessThan(0);
    expect(short.trades[0].swap).toBeCloseTo(0);
    const negative = financingFrom({ kind: 'funding', points: [{ time: first, rate: -0.01 }] }, 'test');
    expect(runBacktest(sample, make('short'), { ...opts, financing: negative }).trades[0].swap).toBeLessThan(0);
    expect(runBacktest(sample, make('long'), { ...opts, financing: negative }).trades[0].swap).toBeCloseTo(0);
  });

  it('reports the observed leverage drift of a fixed-quantity funded perpetual', () => {
    const data = walk(160, 22, 0.0005);
    const inst = tradedInstrument('BTCUSDT', { perp: true });
    const strategy = BUILTIN_STRATEGIES.find(s => s.name === 'buy-and-hold')!;
    const r = runBacktest(data, strategy, { symbol: 'BTCUSDT', tf: '1d', inst, config: { leverage: 1, fast: true }, financing: { source: 'test', at: () => ({ fundingRate: 0.0008 }) } });
    expect(r.metrics.maxExposure).toBeCloseTo(Math.max(...r.equity.map(e => Math.abs(e.exposure))));
    expect(r.metrics.maxExposure).toBeGreaterThan(1);
    expect(r.warnings.join(' ')).toMatch(/fixed quantity.*not a continuously rebalanced exposure target/i);
  });
  it('resizes funded perps daily or weekly with broker fills, preserving the entry target', () => {
    const inst = tradedInstrument('BTCUSDT', { perp: true });
    const data = walk(160, 22).map(c => ({ ...c, open: 100, close: 100, high: 100, low: 100 }));
    const strategy = BUILTIN_STRATEGIES.find(s => s.name === 'buy-and-hold')!;
    const base = { symbol: 'BTCUSDT', tf: '1d', inst, financing: { source: 'test', at: () => ({ fundingRate: 0.001 }) } };
    const run = (rebalance: 'none' | 'daily' | 'weekly') => runBacktest(data, strategy, {
      ...base, config: { closeAtEnd: false, rebalance, leverage: 1, fast: true, costMultiplier: 0, spread: 0 },
    });
    const fixed = run('none'), daily = run('daily'), weekly = run('weekly');
    expect(fixed.metrics.perpExposure?.rebalanceOrders).toBe(0);
    expect(fixed.warnings.join(' ')).toMatch(/drift exceeded 1.2x/);
    expect(daily.metrics.perpExposure!.maxExposureToTarget).toBeLessThan(1.01);
    expect(weekly.metrics.perpExposure!.maxExposureToTarget).toBeLessThan(1.04);
    expect(daily.metrics.perpExposure!.rebalanceOrders).toBeGreaterThan(weekly.metrics.perpExposure!.rebalanceOrders);
    expect(weekly.metrics.perpExposure!.rebalanceOrders).toBeGreaterThan(0);
    expect(daily.metrics.financing).toBeGreaterThan(weekly.metrics.financing);
    expect(weekly.metrics.financing).toBeGreaterThan(fixed.metrics.financing);
    expect(daily.metrics.financing).toBeCloseTo(daily.metrics.endEquity - 10000, 8);
    expect(daily.final!.position!.qty).toBeLessThan(fixed.final!.position!.qty);
  });

  it('warns if cumulative perp funding becomes larger than the initial balance', () => {
    const inst = tradedInstrument('BTCUSDT', { perp: true });
    const data = walk(120, 22).map(c => ({ ...c, open: 100, close: 100, high: 100, low: 100 }));
    const strategy = BUILTIN_STRATEGIES.find(s => s.name === 'buy-and-hold')!;
    const out = runBacktest(data, strategy, { symbol: 'BTCUSDT', tf: '1d', inst,
      config: { fast: true, rebalance: 'daily', closeAtEnd: false, costMultiplier: 0 },
      financing: { source: 'test', at: () => ({ fundingRate: -0.004 }) },
    });
    expect(out.metrics.perpExposure!.peakAbsoluteCumulativeFundingUsd).toBeGreaterThan(10000);
    expect(out.warnings.join(' ')).toMatch(/funding exceeded starting balance/);
  });
  it('uses the same activity filter as optimize and reports it', () => {
    const data = walk(200, 12);
    const opts = { symbol: 'BTCUSDT', tf: '1d', minTrades: 10000, space: {}, config: { fast: true } };
    const o = optimize(data, donchian, opts);
    const c = cpcv(data, donchian, opts);
    expect(o.best).toBeNull(); expect(c.best).toBeNull();
    expect(c.headline.verdict).toBe('inconclusive');
    expect(c.selectionRule).toEqual(o.selectionRule);
    expect(c.headline.reasons.join(' ')).toMatch(/10000/);
  });
  it('keeps a heavily funded perpetual hold nonnegative and reports a wipeout', () => {
    const data = walk(100, 22);
    const inst = tradedInstrument('BTCUSDT', { perp: true });
    const opts = { symbol: 'BTCUSDT', tf: '1d', inst, config: { fast: true }, financing: { source: 'test', at: () => ({ fundingRate: 2 }) } };
    const funded = runBacktest(data, donchian, opts);
    const plain = runBacktest(data, donchian, { ...opts, config: { ...opts.config, financing: false } });
    expect(Math.min(...funded.equity.map(x => x.hold))).toBeGreaterThanOrEqual(0);
    expect(funded.equity.at(-1)!.hold).toBeLessThan(plain.equity.at(-1)!.hold);
    expect(funded.warnings.join(' ')).toMatch(/hit zero/);
  });
  it('ships state trend strategies which pass the lookahead audit', () => {
    for (const name of ['ema-trend', 'sma-trend']) {
      const strategy = BUILTIN_STRATEGIES.find(s => s.name === name)!;
      expect(strategy).toBeDefined();
      const data = walk(400, 11, 0.001);
      expect(runBacktest(data, strategy, { symbol: 'BTCUSDT', tf: '1d' }).trades.length).toBeGreaterThan(0);
      expect(lookaheadAudit(data, strategy, { symbol: 'BTCUSDT', tf: '1d' }).ok).toBe(true);
    }
  });
  it('increased execution costs reduce a traded strategy result', () => {
    const data = walk(400, 11);
    const base = { symbol: 'BTCUSDT', tf: '1d', config: { fast: true } };
    const a = runBacktest(data, donchian, base);
    const b = runBacktest(data, donchian, { ...base, config: { ...base.config, costMultiplier: 2 } });
    expect(b.metrics.fees).toBeGreaterThan(a.metrics.fees);
    expect(b.config.costMultiplier).toBe(2);
    const hold = BUILTIN_STRATEGIES.find(s => s.name === 'buy-and-hold')!;
    const x = runBacktest(data, hold, base), y = runBacktest(data, hold, { ...base, config: { ...base.config, costMultiplier: 2 } });
    expect(y.trades[0].entryPrice).toBeGreaterThanOrEqual(x.trades[0].entryPrice);
  });
  it('charges positive perpetual funding to the benchmark used by CPCV', () => {
    const data = walk(250, 22, 0.0005);
    const inst = tradedInstrument('BTCUSDT', { perp: true });
    const funding = { source: 'test', at: () => ({ fundingRate: 0.001 }) };
    const opts = { symbol: 'BTCUSDT', tf: '1d', inst, config: { fast: true, financing: true }, financing: funding };
    const withFunding = runBacktest(data, donchian, opts);
    const noFunding = runBacktest(data, donchian, { ...opts, config: { ...opts.config, financing: false } });
    expect(withFunding.equity.at(-1)!.hold).toBeLessThan(noFunding.equity.at(-1)!.hold);
    const base = { ...opts, minTrades: 0, space: {}, groups: 4, testGroups: 1 };
    const a = cpcv(data, donchian, base);
    const b = cpcv(data, donchian, { ...base, config: { ...base.config, financing: false } });
    expect(a.vsHold!.holdSharpe).toBeLessThan(b.vsHold!.holdSharpe);
    const missing = cpcv(data, donchian, { ...base, financing: undefined });
    expect(missing.warnings.join(' ')).toMatch(/funding history unavailable/i);
  });
  it('charges perpetual funding to portfolio hold benchmarks too', () => {
    const data = { BTCUSDT: walk(160, 4), ETHUSDT: walk(160, 5) };
    const funding = { source: 'test', at: () => ({ fundingRate: 0.001 }) };
    const opts = { tf: '1d', config: { financing: true, fast: true }, instruments: { BTCUSDT: tradedInstrument('BTCUSDT', { perp: true }), ETHUSDT: tradedInstrument('ETHUSDT', { perp: true }) }, financing: { BTCUSDT: funding, ETHUSDT: funding } };
    const funded = runPortfolioBacktest(data, equalWeight, opts);
    const unfunded = runPortfolioBacktest(data, equalWeight, { ...opts, config: { ...opts.config, financing: false } });
    expect(funded.equity.at(-1)!.hold).toBeLessThan(unfunded.equity.at(-1)!.hold);
    const wiped = runPortfolioBacktest(data, equalWeight, { ...opts, financing: { BTCUSDT: { source: 'test', at: () => ({ fundingRate: 2 }) }, ETHUSDT: { source: 'test', at: () => ({ fundingRate: 2 }) } } });
    expect(Math.min(...wiped.equity.map(e => e.hold))).toBeGreaterThanOrEqual(0);
    expect(wiped.equity.at(-1)!.hold).toBeLessThan(unfunded.equity.at(-1)!.hold);
    expect(wiped.warnings.join(' ')).toMatch(/hit zero/);
    const a = cpcvPortfolio(data, equalWeight, { ...opts, space: {}, minTrades: 0, groups: 4, testGroups: 1 });
    const b = cpcvPortfolio(data, equalWeight, { ...opts, config: { ...opts.config, financing: false }, space: {}, minTrades: 0, groups: 4, testGroups: 1 });
    expect(a.vsHold!.holdSharpe).toBeLessThan(b.vsHold!.holdSharpe);
  });

  it('is deterministic and counts its trials for the ledger', () => {
    const c = walk(800, 5);
    const a = cpcv(c, donchian, { symbol: 'BTCUSDT', tf: '1d', maxTrials: 12, groups: 4, testGroups: 1, minTrades: 10 });
    const b = cpcv(c, donchian, { symbol: 'BTCUSDT', tf: '1d', maxTrials: 12, groups: 4, testGroups: 1, minTrades: 10 });
    expect(a.pathSharpes).toEqual(b.pathSharpes);
    expect(a.splits).toBe(a.groups);
    expect(a.pathSharpes).toHaveLength(1);
    expect(a.cumulativeTrials).toBeGreaterThanOrEqual(12);
    expect(a.trialStats.n).toBeGreaterThanOrEqual(a.configs);
    expect(a.warnings.join(' ')).toMatch(/not a distribution/);
  }, 120_000);
  it('scores portfolio paths on union bars and does not call random walks real', () => {
    const data = { BTCUSDT: walk(500, 99), ETHUSDT: walk(500, 77) };
    const strategy = {
      name: 'random-pair', kind: 'portfolio' as const, description: '',
      params: { period: { type: 'number' as const, default: 5 } },
      warmup: () => 2,
      onRebalance(ctx: import('../src/portfolio.ts').PortfolioContext<{ period: number }>) {
        const [a, b] = ctx.all();
        if (!a.ready || !b.ready) return;
        const side = Math.floor(a.bars / ctx.params.period) % 2 ? 1 : -1;
        ctx.target({ [a.symbol]: side * 0.4, [b.symbol]: -side * 0.4 });
      },
    };
    const r = cpcvPortfolio(data, strategy, { tf: '1d', space: { period: [5, 10] }, minTrades: 0, groups: 4, testGroups: 2 });
    expect(r.bars).toBe(500);
    expect(r.splits).toBeGreaterThanOrEqual(6);
    expect(r.pathSharpes.length).toBeGreaterThanOrEqual(6);
    expect(r.headline.verdict).not.toBe('likely-real');
  });

  it('starts every portfolio test block flat after warm-up', () => {
    const candles = walk(200, 12);
    const observations: number[] = [];
    const strategy = {
      name: 'flat-boundary', kind: 'portfolio' as const, description: '', params: {}, warmup: () => 2,
      onRebalance(ctx: import('../src/portfolio.ts').PortfolioContext) {
        const v = ctx.all()[0];
        if (v.bars === 4) observations.push(v.qty);
        ctx.target({ [v.symbol]: 0.5 });
      },
    };
    cpcvPortfolio({ BTCUSDT: candles }, strategy, { tf: '1d', space: {}, minTrades: 0, groups: 4, testGroups: 1, purge: 0 });
    // The full run and first block start at bar zero; later blocks must be flat on their first test bar.
    expect(observations.length).toBeGreaterThanOrEqual(4);
    expect(observations.slice(2).every(qty => qty === 0)).toBe(true);
  });

});
