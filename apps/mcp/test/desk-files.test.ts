import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { coachDeskDir, ensureCoachDesk } from '../src/desk-files.ts';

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
});
