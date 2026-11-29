import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-external-'));
const repo = path.join(root, 'repo');
fs.mkdirSync(repo);
execFileSync('git', ['init', '-q', repo]);
execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'initial']);
process.env.TRADER_ROOT = root;
process.env.TRADER_STRATEGIES = path.join(root, 'my-strategies');
fs.mkdirSync(process.env.TRADER_STRATEGIES, { recursive: true });
const file = path.join(process.env.TRADER_STRATEGIES, 'custom.mjs');
fs.writeFileSync(file, `export default {name:'external-slow',description:'test',params:{},onBar(ctx){if(!ctx.state.entered){ctx.buy({notional:0.2});ctx.state.entered=true}}}`);
const csv = path.join(root, 'prices.csv');
fs.writeFileSync(csv, 'time,open,high,low,close,volume\n' + Array.from({length:100}, (_, i) => { const p = 100 + i * 0.1 + Math.sin(i) * 0.2; return `${1600000000+i*86400},${p},${p+1},${p-1},${p},1000000`; }).join('\n'));
vi.doMock('../src/paths.ts', async (original) => ({ ...(await original<typeof import('../src/paths.ts')>()), CODE_ROOT: repo }));
const { BacktestService } = await import('../src/backtest.ts');
const { compareReplay } = await import('../src/manifest.ts');
const { priorTrials } = await import('../src/trials-ledger.ts');

describe('external strategy folder', () => {
  it('loads and runs a strategy while recording its own file hash in a clean repository manifest', async () => {
    const hub = { getCandles: async () => { throw new Error('offline'); } } as any;
    const service = new BacktestService(hub, () => {});
    const listing = await service.strategies();
    expect(listing.strategies.some((s: any) => s.name === 'external-slow')).toBe(true);
    const result: any = await service.run({ mode: 'backtest', costMultiplier: 1.5, strategy: 'external-slow', symbol: 'SPY', data: { path: csv }, config: { financing: false, dividends: false, fast: true } as any });
    expect(result.result.metrics.trades).toBeGreaterThan(0);
    expect(result.result.config.costMultiplier).toBe(1.5);
    expect(result.manifest.code.dirty).toBe(false);
    expect(result.manifest.strategyFile.path).toBe(file);
    expect(result.manifest.strategyFile.hash).toMatch(/^[0-9a-f]{16}$/);
    fs.appendFileSync(file, '\n// edited\n');
    expect(compareReplay(result.manifest, result).code.changed).toBe(true);
  }, 15000);
  it('does not add failed optimizer or CPCV searches to the persisted trials ledger', async () => {
    const service = new BacktestService({ getCandles: async () => { throw new Error('offline'); } } as any, () => {});
    const from = 1600000000, to = from + 99 * 86400;
    const before = priorTrials(['SPY'], '1d', from, to).stats.n;
    let dataHash: string | undefined;
    for (const mode of ['optimize', 'cpcv'] as const) {
      const r: any = await service.run({ mode, strategy: 'external-slow', symbol: 'SPY', data: { path: csv }, minTrades: 1000, maxTrials: 1, config: { financing: false, dividends: false, fast: true } as any });
      expect(r.result.best).toBeNull();
      if (dataHash) expect(r.manifest.dataHash).toBe(dataHash);
      dataHash = r.manifest.dataHash;
      expect(r.result.requestedConfig.metrics).not.toBeNull();
      expect(r.result.requestedConfig.label).toMatch(/ineligible/);
      expect(r.result.trialStats.n).toBe(0);
      expect(priorTrials(['SPY'], '1d', from, to).stats.n).toBe(before);
    }
  }, 15000);

});
