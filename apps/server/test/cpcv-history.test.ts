import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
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
  it('deduplicates identical searches, counts changed costs, and flags low turnover unless forced', async () => {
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
    expect(changed.trials.thisRun).toBeGreaterThan(0);
    expect(changed.result.turnoverPrecheck.flagged).toBe(false);
    expect(changed.trialDeflation.inheritedTrials).toBeGreaterThan(0);
    expect(changed.trialDeflation.inheritedOnly).not.toBeNull();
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

  it('counts a CPCV grid once even with an embedded walk-forward', async () => {
    const service = new BacktestService(hub);
    const r: any = await service.run({ mode: 'cpcv', strategy: 'ema-trend', symbol: 'BTCUSDT', tf: '1d', params: { fast: 10, slow: 50 }, optimize: ['fast'], from: start + 20 * day, minTrades: 0, maxTrials: 3, force: true, config: { financing: false, dividends: false } }, 'config-count-test');
    expect(r.result.walkForward).not.toBeNull();
    expect(r.trials.testedThisRun).toBe(4); // three sampled grid points plus the separately requested configuration
    expect(r.trials.label).toMatch(/distinct configurations once/);
  }, 120000);

});
