import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-defaults-'));
process.env.TRADER_DB = path.join(dir, 'test.db');

const { BrokerManager } = await import('../src/brokers.ts');
const { Bus } = await import('../src/bus.ts');
const { DEFAULT_SETTINGS } = await import('@trader/engine');

const fakeHub: any = { latestBook: () => undefined, wantedSymbols: () => [], subscribeBook: () => () => {}, getCandles: async () => ({ candles: [], source: 'test' }) };

describe('new-account defaults', () => {
  it('a new account starts with the trading rules on and retail leverage caps', () => {
    const brokers = new BrokerManager(fakeHub, new Bus());
    const acc = brokers.create('Fresh', 'live', 10000);
    expect(acc.settings.rules?.enabled).toBe(true);
    expect(acc.settings.rules?.requireStop).toBe(true);
    expect(acc.settings.maxLeverage.forex).toBe(30);
    expect(acc.settings.maxLeverage.crypto).toBe(2);
  });
  it('backtests keep the research defaults (no rules, unchanged leverage)', () => {
    expect(DEFAULT_SETTINGS.rules).toBeUndefined();
    expect(DEFAULT_SETTINGS.defaultLeverage.forex).toBe(100);
  });
});
