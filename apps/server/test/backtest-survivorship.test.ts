import { Worker } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import type { Candle } from '@trader/shared';
import { formatPortfolio } from '../../../cli/src/portfolio.ts';

const start = Date.UTC(2020, 0, 1) / 1000, day = 86400;
function candles(n: number, drift: number): Candle[] {
  return Array.from({ length: n }, (_, i) => { const p = 100 * Math.exp(drift * i + Math.sin(i * 0.7) * 0.002); return { time: start + day * i, open: p, high: p, low: p, close: p, volume: 1e9 }; });
}

describe('portfolio worker', () => {
  it('returns the three independently rerun PIT sensitivity curves in the result', async () => {
    const job = { mode: 'portfolio', strategy: 'equal-weight', strategyDir: '', symbol: '', tf: '1d', params: {}, config: { slippage: 'off', spread: 0, financing: false, impact: false }, candles: [], universe: { AAA: candles(40, 0.0003), BBB: candles(120, 0.0008) }, membership: { source: 'test', intervals: [['AAA', [[start, start + 90 * day]]], ['BBB', [[start, Infinity]]]] } };
    const result = await new Promise<any>((resolve, reject) => {
      const worker = new Worker(new URL('../src/backtest-worker.ts', import.meta.url), { workerData: job, execArgv: ['--import', 'tsx'] });
      worker.on('message', (m) => { if (m.error) reject(new Error(m.error)); else if (m.done) resolve(m.done); });
      worker.on('error', reject);
      worker.on('exit', (code) => { if (code !== 0) reject(new Error(`worker exited ${code}`)); });
    });
    expect(result.kind).toBe('portfolio');
    const s = result.result.survivorship;
    expect(s.affectedNames).toContain('AAA');
    expect(s.affectedMemberDays).toBeGreaterThan(0);
    expect(s.scenarios).toHaveLength(3);
    expect(s.scenarios[2].equity.at(-1).equity).toBeLessThan(s.scenarios[0].equity.at(-1).equity);
    expect(s.scenarios[2].delistings[0].settlementPrice).toBe(0);
    const printed = formatPortfolio(result.result);
    expect(printed).toContain('Delisting sensitivity');
    expect(printed).toContain('AAA');
    expect(printed).toContain('last price');
    expect(printed).toContain('-30%');
    expect(printed).toContain('-100%');
    expect(printed).toContain('Sharpe');
  }, 15000);
});
