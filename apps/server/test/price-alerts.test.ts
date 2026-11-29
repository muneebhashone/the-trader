import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
process.env.TRADER_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'price-alert-')), 'alerts.db');
const { PriceAlerts } = await import('../src/price-alerts.ts');
const repo = await import('../src/repo.ts');

describe('price alerts', () => {
  it('fires once on each directional crossing and survives a restart', () => {
    repo.kvSet('price-alerts', []);
    const fired: string[] = [];
    let service = new PriceAlerts(a => fired.push(a.id));
    const up = service.set('AAPL', 100, 'up', 99);
    const down = service.set('AAPL', 90, 'down', 99);
    service.quote('AAPL', 100, 1);
    service = new PriceAlerts(a => fired.push(a.id));
    service.quote('AAPL', 101, 2);
    service.quote('AAPL', 89, 3);
    service.quote('AAPL', 101, 4);
    expect(fired).toEqual([up.id, down.id]);
    expect(service.list().map(a => a.firedAt)).toEqual([1, 3]);
    expect(service.delete(up.id)).toBe(true);
    expect(service.list()).toHaveLength(1);
  });
});
