import fs from 'node:fs';
import path from 'node:path';
import type { EdgeEntry, GlossaryEntry, Lesson, Scenario } from '@trader/shared';
import { CONTENT_DIR } from './paths.ts';

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(path.join(dir, d.name)) : d.name.endsWith('.json') ? [path.join(dir, d.name)] : []));
}

export function loadLessons(): Lesson[] {
  const out: Lesson[] = [];
  for (const f of walk(path.join(CONTENT_DIR, 'lessons'))) {
    const l = readJson<Lesson | null>(f, null);
    if (l && l.id && l.title) out.push({ ...l, source: 'builtin' });
  }
  return out.sort((a, b) => a.track.localeCompare(b.track) || a.order - b.order);
}

export function loadGlossary(): GlossaryEntry[] {
  return readJson<GlossaryEntry[]>(path.join(CONTENT_DIR, 'glossary.json'), []);
}

export function loadScenarios(): Scenario[] {
  return readJson<Scenario[]>(path.join(CONTENT_DIR, 'scenarios.json'), []);
}

/** The unfair-advantage library: one array per category file under content/edges. */
export function loadEdges(): EdgeEntry[] {
  const out: EdgeEntry[] = [];
  const seen = new Set<string>();
  for (const f of walk(path.join(CONTENT_DIR, 'edges'))) {
    const rows = readJson<EdgeEntry[]>(f, []);
    if (!Array.isArray(rows)) continue;
    for (const e of rows) {
      if (!e?.id || !e.title || seen.has(e.id)) continue;
      seen.add(e.id);
      out.push(e);
    }
  }
  // tier first (what you can act on today), then category, then title
  return out.sort((a, b) => a.tier - b.tier || a.category.localeCompare(b.category) || a.title.localeCompare(b.title));
}
