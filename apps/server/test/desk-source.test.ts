import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-desk-source-'));
process.env.TRADER_ROOT = root;
process.env.TRADER_DB = path.join(root, 'test.db');
const { createServer } = await import('../src/index.ts');

describe('GET /api/desk source label', () => {
  it('reports the source on this request when the scored folder is already cached', async () => {
    const dir = path.join(root, 'PluginDesk');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'calls.json'), '[]\n');
    fs.writeFileSync(path.join(dir, 'views.json'), '[]\n');
    const server = await createServer({ port: 0, noStreams: true });
    try {
      const ask = (source: string, folder = dir) => server.app.inject({
        method: 'GET',
        url: `/api/desk?deskDir=${encodeURIComponent(folder)}&deskSource=${source}`,
      });
      const first = await ask('CLAUDE_PLUGIN_DATA');
      const second = await ask('TRADER_ROOT');
      expect(first.statusCode).toBe(200);
      expect(first.json().deskSource).toBe('CLAUDE_PLUGIN_DATA');
      expect(first.json().deskNote).toContain('CLAUDE_PLUGIN_DATA');
      expect(second.json().deskSource).toBe('TRADER_ROOT');
      expect(second.json().deskNote).toMatch(/^Scored the coach desk under TRADER_ROOT. The plugin sets TRADER_ROOT/);
      expect(second.json().deskDir).toBe(path.resolve(dir));
      expect(second.json().calls).toEqual([]);
      if (process.platform === 'win32') {
        const cased = await ask('TRADER_ROOT', dir.toLowerCase());
        expect(cased.json().deskSource).toBe('TRADER_ROOT');
        expect(cased.json().deskDir).toBe(path.resolve(dir.toLowerCase()));
      }
    } finally { await server.close(); }
  });
});
