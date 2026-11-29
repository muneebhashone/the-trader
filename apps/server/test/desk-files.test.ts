import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DESK_DIR, ensureCoachDesk, resolveDeskDir, resolveRequestedDesk } from '../src/paths.ts';

describe('server coach desk', () => {
  it('creates missing files and leaves an existing lesson alone', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-server-desk-'));
    ensureCoachDesk(dir);
    expect(fs.readFileSync(path.join(dir, 'calls.json'), 'utf8').trim()).toBe('[]');
    expect(fs.readFileSync(path.join(dir, 'macro.md'), 'utf8')).toMatch(/Regime/);
    fs.writeFileSync(path.join(dir, 'lessons.md'), 'kept\n');
    ensureCoachDesk(dir);
    expect(fs.readFileSync(path.join(dir, 'lessons.md'), 'utf8')).toBe('kept\n');
  });

  it('prefers a legacy desk that already has calls, else bridge/desk', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-server-root-'));
    expect(resolveDeskDir(root)).toBe(path.join(root, 'bridge', 'desk'));
    const legacy = path.join(root, '.claude', 'skills', 'trading-coach', 'desk');
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'lessons.md'), '# Lessons\n');
    expect(resolveDeskDir(root)).toBe(legacy);
  });

  it('scores the server desk unless the caller names a deskDir or a root', () => {
    expect(resolveRequestedDesk({})).toEqual({ dir: DESK_DIR, source: 'server' });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'trader-asked-'));
    const asked = path.join(root, 'custom');
    expect(resolveRequestedDesk({ deskDir: asked, deskSource: 'home' })).toEqual({ dir: path.resolve(asked), source: 'home' });
    expect(resolveRequestedDesk({ root }).dir).toBe(path.join(root, 'bridge', 'desk'));
    const legacy = path.join(root, '.claude', 'skills', 'trading-coach', 'desk');
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, 'calls.json'), '[]\n');
    expect(resolveRequestedDesk({ root, deskSource: 'repo' })).toEqual({ dir: legacy, source: 'repo' });
  });
});
