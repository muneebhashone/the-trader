import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
vi.mock('@trader/data', async original => ({
  ...(await original<typeof import('@trader/data')>()),
  fetchPublicBook: async () => { throw new Error('depth unavailable in this fixture'); },
  dukascopyFxHistory: vi.fn(async () => { throw new Error('archive unavailable in this fixture'); }),
}));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-full-history-'));
process.env.TRADER_DB = path.join(root, 'test.db');
process.env.TRADER_ROOT = root;
const { BacktestService } = await import('../src/backtest.ts');
const start = Date.UTC(2017, 0, 1) / 1000;
const day = 86400;
const bars = Array.from({ length: 500 }, (_, i) => { const p = 100 + i * 0.1 + Math.sin(i / 7); return { time: start + i * day, open: p, high: p + 1, low: p - 1, close: p, volume: 1000000 }; });
const requests: any[] = [];
const hub = { getCandles: async (_symbol: string, _tf: string, range: any) => { requests.push(range); return { source: 'binance', candles: bars.filter(c => (range.from === undefined || c.time >= range.from) && (range.to === undefined || c.time <= range.to)).slice(0, range.limit ?? 5000) }; } } as any;
describe('daily CPCV history', () => {
  it('loads full 2017 history by default and runs a sourced full-history comparison for an explicit start', async () => {
    const service = new BacktestService(hub);
    const base = { mode: 'cpcv' as const, strategy: 'buy-and-hold', symbol: 'BTCUSDT', tf: '1d', minTrades: 0, maxTrials: 1, config: { financing: false, dividends: false, fast: true } };
    const whole: any = await service.run(base, 'full-default-test');
    expect(whole.history.loadedFrom).toBe(start);
    expect(requests[0].from).toBe(start);
    expect(whole.bars).toBe(500);
    const short: any = await service.run({ ...base, from: start + 200 * day }, 'full-explicit-test');
    expect(short.history.loadedFrom).toBe(start + 200 * day);
    expect(short.bars).toBe(300);
    expect(short.result.turnoverPrecheck.years).toBeCloseTo(299 / 365.25);
    expect(short.result.selectionRule.sampleYears).toBeCloseTo(299 / 365.25);
    expect(short.result.minBtl?.haveYears ?? 299 / 365.25).toBeCloseTo(299 / 365.25);
    expect(short.result.turnoverPrecheck.warning).toContain('0.82 years');
    expect(short.fullHistoryComparison).toMatchObject({ available: true, bars: 500, range: [start, start + 499 * day] });
    expect(typeof short.fullHistoryComparison.paths).toBe('number');
    expect(short.fullHistoryComparison.note).toMatch(/extend.*start/i);
    expect(short.trials.hypothesis.includingThisRun).toBeLessThanOrEqual(short.trials.desk.includingThisRun);
    expect(short.trials.label).toMatch(/global desk ledger by design/);
  }, 120000);
  it('deduplicates identical searches and cost sensitivities, and flags low turnover unless forced', async () => {
    const service = new BacktestService(hub);
    const base = { mode: 'optimize' as const, strategy: 'buy-and-hold', symbol: 'BTCUSDT', tf: '1d', minTrades: 0, maxTrials: 1, config: { financing: false, dividends: false, fast: true } };
    const first: any = await service.run(base, 'identity-first');
    expect(first.result.turnoverPrecheck.warning).toMatch(/untestable at this turnover/i);
    expect(first.trials.thisRun).toBeGreaterThan(0);
    const repeat: any = await service.run(base, 'identity-second');
    expect(repeat.trials).toMatchObject({ rerunOf: 'identity-first', thisRun: 0 });
    expect(repeat.trials.note).toContain('rerun of identity-first, no new trials');
    expect(repeat.trials.desk.includingThisRun).toBe(first.trials.desk.includingThisRun);
    expect(repeat.trialDeflation.myTrials).toBe(first.trialDeflation.myTrials);
    expect(repeat.trialDeflation.headline).toBe(first.trialDeflation.headline);
    const changed: any = await service.run({ ...base, costMultiplier: 2, force: true }, 'identity-cost');
    expect(changed.trials).toMatchObject({ rerunOf: 'identity-first', thisRun: 0 });
    expect(changed.trials.desk.includingThisRun).toBe(first.trials.desk.includingThisRun);
    expect(changed.manifest.dataHash).toBe(first.manifest.dataHash);
    expect(changed.result.turnoverPrecheck.flagged).toBe(false);
    expect(changed.trialDeflation.inheritedTrials).toBeGreaterThan(0);
    expect(changed.trialDeflation.inheritedOnly).not.toBeNull();
  }, 120000);

  it('caps a late-start FX verdict when the archive is down and uses a deeper archive when available', async () => {
    const { dukascopyFxHistory } = await import('@trader/data');
    const shallow = { getCandles: async (_s: string, _t: string, range: any) => ({
      source: 'shallow-fx', candles: bars.slice(300).filter(c => c.time >= range.from && c.time <= range.to),
    }) } as any;
    const service = new BacktestService(shallow);
    const req = { mode: 'cpcv' as const, strategy: 'sma-trend', symbol: 'EURUSD', tf: '1d', from: start, to: bars.at(-1)!.time, minTrades: 0,
      params: { fast: 5, slow: 20 }, preRegistered: undefined, maxTrials: 1, force: true, config: { financing: false, dividends: false } };
    const short: any = await service.run(req, 'fx-short-history');
    expect(short.result.headline).toMatchObject({ verdict: 'inconclusive', coverage: { requested: { from: start }, actual: { from: bars[300].time }, fraction: 0.4, meetsMinimum: false } });
    expect(short.result.headline.reasons.join(' ')).toMatch(/Requested 2017-01-01.*evaluated.*less than 90%/);
    expect(short.warnings.join(' ')).toContain('archive unavailable');
    const optimized: any = await service.run({ ...req, mode: 'optimize' }, 'fx-short-optimize');
    expect(optimized.result.verdict).toMatch(/^INCONCLUSIVE: less than 90%/);
    vi.mocked(dukascopyFxHistory).mockResolvedValueOnce({ candles: bars, source: 'Dukascopy mock', venue: 'dukascopy', transport: 'rest', warnings: [] });
    const extended: any = await service.run(req, 'fx-extended-history');
    expect(extended.result.headline.coverage).toMatchObject({ actual: { from: start }, fraction: 1, meetsMinimum: true });
    expect(extended.candleFeeds[0]).toMatchObject({ venue: 'dukascopy', source: 'Dukascopy mock' });
  }, 120000);

  it('does not add diagnostic full-history searches to the ledger twice', async () => {
    const repo = await import('../src/repo.ts');
    const service = new BacktestService(hub);
    const before = repo.trialsFor().length;
    const result: any = await service.run({ mode: 'cpcv', strategy: 'buy-and-hold', symbol: 'BTCUSDT', tf: '1d', from: start + 100 * day, minTrades: 0, maxTrials: 1, force: true, config: { financing: false, dividends: false } }, 'comparison-dedup');
    expect(result.fullHistoryComparison.available).toBe(true);
    expect(result.trials.thisRun).toBeGreaterThan(0);
    expect(repo.trialsFor().length - before).toBe(1);
    expect(result.fullHistoryComparison.note).toMatch(/counted once/);
  }, 120000);

  it('prefetches indicator history and starts strategy and benchmark at the requested bar', async () => {
    const service = new BacktestService(hub);
    const from = start + 200 * day;
    const result: any = await service.run({ mode: 'backtest', strategy: 'ema-trend', symbol: 'BTCUSDT', tf: '1d', from, params: { fast: 20, slow: 50 }, config: { financing: false, dividends: false } }, 'warmup-test');
    expect(result.warmup.bars).toBeGreaterThanOrEqual(100);
    expect(result.result.equity[0].time).toBe(from);
    expect(result.result.equity[0].hold).toBeCloseTo(result.result.config.balance);
    expect(result.result.trades[0].openedAt).toBeLessThanOrEqual(from + day);
    expect(result.result.trades[0].openedAt).toBeGreaterThanOrEqual(from);
  }, 120000);

  it('audits the frozen inherited rows, with exclusion only as a DSR sensitivity', async () => {
    const repo = await import('../src/repo.ts');
    const { trialAudit } = await import('../src/trials-ledger.ts');
    const tf = '1d';
    const range = { from: start, to: start + 499 * day };
    const legacy = { key: 'ETHUSDT@1d', strategy: 'removed-strategy', kind: 'optimize', ...range, n: 2, sum: 0, sumSq: 0.2, time: 10 };
    repo.addTrials(legacy);
    repo.addUniqueTrials({ ...legacy, strategy: 'ema-trend' }, 'loaded-fixture', 'loaded-fixture-run', [{ fast: 20, slow: 50 }, { fast: 22, slow: 50 }]);
    const service = new BacktestService(hub);
    const base = { mode: 'cpcv' as const, strategy: 'ema-trend', symbol: 'ETHUSDT', tf, minTrades: 0, maxTrials: 1, force: true, config: { financing: false, dividends: false } };
    const baseline: any = await service.run(base, 'audit-baseline');
    const sensitivity: any = await service.run({ ...base, excludeNotLoadedTrials: true }, 'audit-sensitivity');
    expect(sensitivity.trials.rerunOf).toBe('audit-baseline');
    expect(sensitivity.result.headline.deflation.deskLedger).toEqual(baseline.result.headline.deflation.deskLedger);
    expect(sensitivity.result.headline.deflation.loadedStrategiesOnly).toMatchObject({ excludedInheritedTrials: 2, rawTrials: sensitivity.result.cumulativeTrials - 2, value: expect.any(Number) });
    expect(sensitivity.result.headline.verdict).toBe(baseline.result.headline.verdict);
    repo.addTrials({ ...legacy, strategy: 'later-search' });
    const audit = await trialAudit('audit-sensitivity');
    expect(audit).toMatchObject({ available: true, complete: true, inheritedTrials: 4 });
    expect(audit.priorRuns).toEqual([
      expect.objectContaining({ strategy: 'removed-strategy', strategySource: 'not loaded', configurations: null, excludedFromSensitivity: true }),
      expect.objectContaining({ runId: 'loaded-fixture-run', strategy: 'ema-trend', strategySource: 'loaded', configurations: [{ fast: 20, slow: 50 }, { fast: 22, slow: 50 }], excludedFromSensitivity: false }),
    ]);
    const newlyRecorded = repo.trialsFor('ETHUSDT@1d', true).find(r => r.runId === 'audit-baseline')!;
    expect(JSON.parse(newlyRecorded.configurations!)).toHaveLength(newlyRecorded.n);
    const opt: any = await service.run({ ...base, mode: 'optimize', excludeNotLoadedTrials: true }, 'audit-optimize');
    expect(opt.trialDeflation.loadedStrategiesOnly).toMatchObject({ excludedInheritedTrials: 4, rawTrials: opt.result.cumulativeTrials - 4, value: expect.any(Number) });
  }, 120000);

  it('tests one declared config, shows earlier same-strategy trials, and rejects an optimiser', async () => {
    const repo = await import('../src/repo.ts');
    const service = new BacktestService(hub);
    const date = '2024-09-01';
    const priorTime = Date.parse('2023-07-01') / 1000;
    const prior = { strategy: 'ema-trend', kind: 'optimize', from: start, to: start + 499 * day, n: 200, sum: 0, sumSq: 1, time: priorTime };
    repo.addUniqueTrials({ ...prior, key: 'SOLUSDT@1d' }, 'registered-daily', 'registered-daily-run');
    repo.addUniqueTrials({ ...prior, key: 'SOLUSDT@4h', n: 5 }, 'registered-4h', 'registered-4h-run');
    const base = { strategy: 'ema-trend', symbol: 'SOLUSDT', tf: '1d',
      preRegistered: { hypothesis: 'Trend persists', config: { fast: 8, slow: 21 }, declaredAt: date },
      config: { financing: false, dividends: false, fast: true } };
    await expect(service.run({ ...base, optimize: [] })).rejects.toThrow(/preRegistered.*optimize/);
    await expect(service.run({ ...base, mode: 'optimize' })).rejects.toThrow(/preRegistered.*optimize/);
    await expect(service.run({ ...base, preRegistered: { ...base.preRegistered, declaredAt: '2024-02-30' } })).rejects.toThrow(/declaredAt/);
    const result: any = await service.run(base, 'registered-baseline');
    expect(result.result.params).toMatchObject(base.preRegistered.config);
    expect(result.manifest.headline).toMatchObject({ outOfSample: 'no', sharpe: result.result.metrics.sharpe });
    expect(result.result.preRegistered).toMatchObject({
      hypothesis: 'Trend persists', declaredAt: '2024-09-01T00:00:00.000Z', priorTrials: 205,
      priorRuns: [
        { runId: 'registered-daily-run', tf: '1d', trials: 200, ranAt: '2023-07-01T00:00:00.000Z', inDeskDsr: true },
        { runId: 'registered-4h-run', tf: '4h', trials: 5, ranAt: '2023-07-01T00:00:00.000Z', inDeskDsr: false },
      ],
    });
    expect(result.result.headline.deflation).toMatchObject({
      declaredOnly: { rawTrials: 1, effectiveTrials: 1, value: expect.any(Number) },
      deskLedger: { rawTrials: 201, value: expect.any(Number) },
    });
    expect(result.result.headline.dsr).toBe(result.result.headline.deflation.deskLedger.value);
    expect(result.trials.thisRun).toBe(1);
    const clock = Date.now();
    const ahead = new Date(clock + 120_000).toISOString();
    await expect(service.run({ ...base, preRegistered: { ...base.preRegistered, declaredAt: new Date(clock + 11 * 60_000).toISOString() } })).rejects.toThrow(/10 minutes ahead of server time \(\d{4}-/);
    const same: any = await service.run({ ...base, preRegistered: { ...base.preRegistered, hypothesis: 'Same config, new wording', declaredAt: ahead } }, 'registered-repeat');
    expect(same.result.preRegistered.declaredAt).toBe(ahead);
    expect(same.trials.rerunOf).toBe('registered-baseline');
    const cpcv: any = await service.run({ ...base, mode: 'cpcv', minTrades: 0, purge: 200, groups: 3 }, 'registered-thin');
    expect(cpcv.result.pathSharpes.length).toBeLessThan(6);
    expect(cpcv.manifest.headline.outOfSample).toBe('yes');
    expect(cpcv.trials.testedThisRun).toBe(1);
    expect(cpcv.result.trialConfigurations).toHaveLength(1);
    expect(cpcv.result.walkForward.setup.gridSize).toBe(1);
    expect(cpcv.result.walkForwardBootstrap).toMatchObject({ folds: 5, sharpeCI: { low: expect.any(Number), high: expect.any(Number) } });
    expect(cpcv.result.headline.deflation.declaredOnly.rawTrials).toBe(1);
    expect(cpcv.result.headline.verdict).toBe('inconclusive');
  }, 120000);

  it('reports a Holm family when both requested and full windows return fallback alpha tests', async () => {
    const cyclic = bars.map((c, i) => {
      const p = 100 + i * 0.02 + 6 * Math.sin(i / 10);
      return { ...c, open: p, close: p, high: p + 1, low: p - 1 };
    });
    const service = new BacktestService({ getCandles: async (_s: string, _tf: string, range: any) => ({
      source: 'binance', candles: cyclic.filter(c => c.time >= (range.from ?? 0) && c.time <= (range.to ?? Infinity)),
    }) } as any);
    const report: any = await service.run({
      mode: 'cpcv', strategy: 'ema-trend', symbol: 'BTCUSDT', tf: '1d', from: start + 60 * day,
      params: { fast: 2, slow: 5 }, optimize: ['fast'], maxTrials: 1, purge: 200, minTrades: 0,
      config: { financing: false, dividends: false },
    }, 'fallback-alpha-family');
    const family = report.fallbackAlphaFamily;
    expect(family.label).toMatch(/Holm.*verdict/);
    expect(family.tests.map((t: any) => t.test)).toEqual(['requested-window', 'full-history-comparison']);
    for (const t of family.tests) {
      expect(t.rawPValue).toBeGreaterThan(0);
      expect(t.effectiveAdjustedPValue).toBeGreaterThanOrEqual(t.rawPValue);
      expect(t.holmAdjustedPValue).toBeGreaterThanOrEqual(t.effectiveAdjustedPValue);
    }
  }, 120000);

  it('counts a CPCV grid once even with an embedded walk-forward', async () => {
    const service = new BacktestService(hub);
    const r: any = await service.run({ mode: 'cpcv', strategy: 'ema-trend', symbol: 'BTCUSDT', tf: '1d', params: { fast: 10, slow: 50 }, optimize: ['fast'], from: start + 20 * day, minTrades: 0, maxTrials: 3, force: true, config: { financing: false, dividends: false } }, 'config-count-test');
    expect(r.result.walkForward).not.toBeNull();
    expect(r.result.turnoverPrecheck).toMatchObject({
      measured: 'requested configuration', params: { fast: 10, slow: 50 }, trades: r.result.requestedConfig.metrics.trades,
    });
    expect(r.trials.testedThisRun).toBe(4); // three sampled grid points plus the separately requested configuration
    expect(r.trials.label).toMatch(/distinct configurations once/);
  }, 120000);

});
