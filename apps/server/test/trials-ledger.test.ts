import { describe, expect, it, vi } from 'vitest';
vi.mock('../src/repo.ts', () => ({ trialsFor: () => [
  { key: 'BTC@1d', strategy: 'removed-custom', n: 13, from: 1, to: 20, time: 10, sum: 1, sumSq: 1 },
  { key: 'BTC@1d', strategy: 'buy-and-hold', n: 4, from: 1, to: 20, time: 11, sum: 1, sumSq: 1 },
] }));
import { priorTrials, trialsSummary } from '../src/trials-ledger.ts';
describe('trials ledger strategy labels', () => {
  it('labels missing strategies and retains their trials in deflation', async () => {
    const row = (await trialsSummary())[0];
    expect(row.strategySources['removed-custom']).toBe('not loaded');
    expect(row.strategySources['buy-and-hold']).toBe('loaded');
    expect(row.trials).toBe(17);
    expect(priorTrials(['BTC'], '1d', 1, 20).stats.n).toBe(17);
    expect(priorTrials(['BTC'], '1d', 1, 20, 'buy-and-hold').hypothesisStats.n).toBe(4);
    expect(row.deskN).toBe(17);
    const [explained] = await trialsSummary(true);
    expect(explained.priorRuns).toEqual(expect.arrayContaining([
      expect.objectContaining({ strategy: 'removed-custom', strategySource: 'not loaded', trials: 13, configurations: null }),
    ]));
    expect(row.hypotheses).toContainEqual({ strategy: 'buy-and-hold', dataset: 'BTC@1d', trials: 4 });
  });
});
