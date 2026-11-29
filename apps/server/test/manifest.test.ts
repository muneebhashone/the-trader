import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-manifest-'));
process.env.TRADER_DB = path.join(dir, 'test.db');

const { canonical, codeFingerprint, compareReplay, recordRun, loadRun, listRuns, resultHash, RUNS_DIR } = await import('../src/manifest.ts');
const { runBacktest, BUILTIN_STRATEGIES } = await import('@trader/backtest');

function series(n: number, seed = 7) {
  let s = seed;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  let p = 100;
  return Array.from({ length: n }, (_, i) => {
    const o = p;
    p *= 1 + (rnd() - 0.5) * 0.04;
    return { time: 1_600_000_000 + i * 86400, open: o, high: Math.max(o, p) * 1.01, low: Math.min(o, p) * 0.99, close: p, volume: 1e6 };
  });
}

describe('run manifests', () => {
  it('canonical JSON ignores key order, float noise below 12 digits, and volatile keys', () => {
    expect(canonical({ b: 1, a: 0.1 + 0.2, id: 'x', elapsedMs: 5 })).toBe(canonical({ a: 0.3, b: 1, id: 'y' }));
    expect(canonical({ a: 1 })).not.toBe(canonical({ a: 1.0000001 }));
  });

  it('a backtest is deterministic: same data, same code → same result hash', () => {
    const c = series(400);
    const s = BUILTIN_STRATEGIES.find((x: any) => x.name === 'sma-cross')!;
    const a = runBacktest(c, s, { symbol: 'BTCUSDT', tf: '1d', params: { fast: 10, slow: 30 } });
    const b = runBacktest(c, s, { symbol: 'BTCUSDT', tf: '1d', params: { fast: 10, slow: 30 } });
    expect(resultHash({ result: a })).toBe(resultHash({ result: b }));
    const other = runBacktest(c, s, { symbol: 'BTCUSDT', tf: '1d', params: { fast: 11, slow: 30 } });
    expect(resultHash({ result: other })).not.toBe(resultHash({ result: a }));
  });

  it('records, lists, loads, and judges a replay', () => {
    const job = { mode: 'backtest', strategy: 'sma-cross', symbol: 'BTCUSDT', tf: '1d', candles: series(60) };
    const out = { kind: 'backtest', result: { metrics: { trades: 3, sharpe: 1.2, totalReturn: 0.1, maxDrawdown: 0.05 } } };
    const id = `t${Date.now()}`;
    const m = recordRun(id, { strategy: 'sma-cross' }, job, out);
    expect(m.code.hash).toBe(codeFingerprint().hash);
    expect(m.headline.sharpe).toBe(1.2);
    expect(fs.existsSync(path.join(RUNS_DIR, `${id}.job.json.gz`))).toBe(true);
    expect(listRuns(5).some((r: any) => r.id === id)).toBe(true);
    const back = loadRun(id);
    expect(back.job.candles).toHaveLength(60);
    expect(compareReplay(back.manifest, out).match).toBe(true);
    const drift = compareReplay(back.manifest, { kind: 'backtest', result: { metrics: { trades: 4, sharpe: 0.9 } } });
    expect(drift.match).toBe(false);
    expect(drift.verdict).toMatch(/not deterministic/); // same code, different answer
    expect(drift.diffs.map((d: any) => d.key)).toContain('sharpe');
    for (const f of [`${id}.json`, `${id}.job.json.gz`]) fs.rmSync(path.join(RUNS_DIR, f));
  });

  it('hashes the same sourced price dataset identically across financing and ordering changes', () => {
    const candles = series(20);
    const job = { mode: 'backtest', strategy: 'x', symbol: 'BTCUSDT', tf: '1d', candles, financing: { source: 'one', data: { kind: 'funding', points: [{ time: 1, rate: 0.1 }] } } };
    const a = recordRun('same-data-a', {}, job, {}, { sources: ['b', 'a'] });
    const b = recordRun('same-data-b', {}, { ...job, candles: [...candles].reverse(), financing: { source: 'other', data: { kind: 'funding', points: [{ time: 1, rate: 0.2 }] } } }, {}, { sources: ['a', 'b'] });
    expect(a.dataHash).toBe(b.dataHash); expect(a.replayInputHash).not.toBe(b.replayInputHash);
    const changed = candles.map((c, i) => i === 5 ? { ...c, close: c.close + 1 } : c);
    const c = recordRun('same-data-c', {}, { ...job, candles: changed }, {}, { sources: ['a', 'b'] });
    expect(c.dataHash).not.toBe(a.dataHash);
    const d = recordRun('same-data-d', {}, job, {}, { sources: ['different'] });
    expect(d.dataHash).not.toBe(a.dataHash);
    const feed = { source: 'tradingview', venue: 'binance', transport: 'websocket' as const, symbol: 'BTCUSDT', from: candles[0].time, to: candles.at(-1)!.time };
    const e = recordRun('same-bars-binance', {}, job, {}, { sources: ['tradingview'], candleFeeds: [feed] });
    const f = recordRun('same-bars-bybit', {}, job, {}, { sources: ['tradingview'], candleFeeds: [{ ...feed, venue: 'bybit' }] });
    const g = recordRun('same-bars-transport', {}, job, {}, { sources: ['tradingview'], candleFeeds: [{ ...feed, transport: 'rest', failover: 'failover from bybit to binance' }] });
    expect(e.dataHash).not.toBe(f.dataHash);
    expect(e.dataHash).toBe(g.dataHash);

  });

  it('refuses path tricks in run ids', () => {
    expect(() => loadRun('../../etc/passwd')).toThrow(/bad run id/);
  });
});
