import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { coachDeskDir, ensureCoachDesk, resolveDataRoot } from '../src/desk-files.ts';

function withDeskEnv(extra: { TRADER_ROOT?: string; CLAUDE_PLUGIN_DATA?: string }, fn: () => void) {
  const prev = { TRADER_ROOT: process.env.TRADER_ROOT, CLAUDE_PLUGIN_DATA: process.env.CLAUDE_PLUGIN_DATA };
  if (extra.TRADER_ROOT === undefined) delete process.env.TRADER_ROOT;
  else process.env.TRADER_ROOT = extra.TRADER_ROOT;
  if (extra.CLAUDE_PLUGIN_DATA === undefined) delete process.env.CLAUDE_PLUGIN_DATA;
  else process.env.CLAUDE_PLUGIN_DATA = extra.CLAUDE_PLUGIN_DATA;
  try { fn(); }
  finally {
    if (prev.TRADER_ROOT === undefined) delete process.env.TRADER_ROOT;
    else process.env.TRADER_ROOT = prev.TRADER_ROOT;
    if (prev.CLAUDE_PLUGIN_DATA === undefined) delete process.env.CLAUDE_PLUGIN_DATA;
    else process.env.CLAUDE_PLUGIN_DATA = prev.CLAUDE_PLUGIN_DATA;
  }
}

describe('coach desk files', () => {
  it('creates the files a fresh desk is missing and does not overwrite a lesson', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-desk-'));
    ensureCoachDesk(dir);
    for (const name of ['lessons.md', 'macro.md', 'README.md', 'views.json', 'calls.json']) {
      expect(fs.existsSync(path.join(dir, name))).toBe(true);
    }
    expect(fs.readFileSync(path.join(dir, 'views.json'), 'utf8').trim()).toBe('[]');
    expect(fs.existsSync(path.join(dir, 'reports'))).toBe(true);
    fs.writeFileSync(path.join(dir, 'lessons.md'), 'keep this\n');
    ensureCoachDesk(dir);
    expect(fs.readFileSync(path.join(dir, 'lessons.md'), 'utf8')).toBe('keep this\n');
  });

  it('uses the legacy coach desk when it already exists, otherwise bridge/desk', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-root-'));
    expect(coachDeskDir(root)).toBe(path.join(root, 'bridge', 'desk'));
    const legacy = path.join(root, '.claude', 'skills', 'trading-coach', 'desk');
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'calls.json'), '[]\n');
    expect(coachDeskDir(root)).toBe(legacy);
  });

  it('does not throw when the folder cannot be created', () => {
    expect(() => ensureCoachDesk('\0')).not.toThrow();
  });

  it('resolves TRADER_ROOT, then CLAUDE_PLUGIN_DATA, then this repo from the working directory, else ~/.the-trader', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-repo-'));
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'the-trader' }));
    const nested = path.join(repo, 'apps', 'mcp');
    fs.mkdirSync(nested, { recursive: true });
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-else-'));
    const pluginData = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-plugin-'));
    withDeskEnv({}, () => {
      expect(resolveDataRoot(nested)).toEqual({ root: repo, source: 'repo' });
      expect(resolveDataRoot(elsewhere)).toEqual({ root: path.join(os.homedir(), '.the-trader'), source: 'home' });
    });
    withDeskEnv({ CLAUDE_PLUGIN_DATA: pluginData }, () => {
      expect(resolveDataRoot(repo)).toEqual({ root: pluginData, source: 'CLAUDE_PLUGIN_DATA' });
    });
    withDeskEnv({ TRADER_ROOT: pluginData, CLAUDE_PLUGIN_DATA: elsewhere }, () => {
      expect(resolveDataRoot(repo)).toEqual({ root: pluginData, source: 'TRADER_ROOT' });
    });
    withDeskEnv({ TRADER_ROOT: pluginData + path.sep, CLAUDE_PLUGIN_DATA: pluginData + path.sep + '.' }, () => {
      const first = resolveDataRoot(repo);
      const second = resolveDataRoot(repo);
      expect(second).toEqual(first);
      expect(first).toEqual({ root: pluginData, source: 'TRADER_ROOT' });
    });
    withDeskEnv({ TRADER_ROOT: '  ', CLAUDE_PLUGIN_DATA: pluginData }, () => {
      expect(resolveDataRoot(elsewhere)).toEqual({ root: pluginData, source: 'CLAUDE_PLUGIN_DATA' });
    });
    withDeskEnv({ TRADER_ROOT: '', CLAUDE_PLUGIN_DATA: '' }, () => {
      expect(resolveDataRoot(nested)).toEqual({ root: repo, source: 'repo' });
      expect(resolveDataRoot(elsewhere)).toEqual({ root: path.join(os.homedir(), '.the-trader'), source: 'home' });
    });
    if (process.platform === 'win32') {
      withDeskEnv({ TRADER_ROOT: pluginData.toUpperCase(), CLAUDE_PLUGIN_DATA: pluginData.toLowerCase() }, () => {
        expect(resolveDataRoot(repo)).toEqual({ root: path.resolve(pluginData.toUpperCase()), source: 'TRADER_ROOT' });
      });
    }
  });
});
