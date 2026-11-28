import { describe, expect, it } from 'vitest';
import { EDGE_CATEGORIES } from '@trader/shared';
import { loadEdges } from '../src/content.ts';

const CATEGORIES = EDGE_CATEGORIES.map((c) => c.id);
const DIFFICULTY = ['low', 'medium', 'high', 'extreme'];
const CAPITAL = ['none', 'small', 'medium', 'large', 'institutional'];
const HALF_LIFE = ['permanent', 'years', 'months', 'weeks', 'fragile'];

/** Prose fields must actually say something — a stub entry is worse than no entry. */
const MIN_LEN: Record<string, number> = { gist: 40, who: 20, mechanism: 200, exploit: 200, decay: 60, risk: 60 };

describe('edge library', () => {
  const edges = loadEdges();

  it('loads a substantial library', () => {
    expect(edges.length).toBeGreaterThanOrEqual(40);
  });

  it('has unique ids', () => {
    const ids = edges.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('covers every category, including the grey-market ones', () => {
    const present = new Set(edges.map((e) => e.category));
    for (const c of CATEGORIES) expect(present, `category ${c} has no entries`).toContain(c);
  });

  it('every entry is structurally valid', () => {
    for (const e of edges) {
      const at = `edge ${e.id}`;
      expect(CATEGORIES, `${at}: bad category`).toContain(e.category);
      expect([1, 2, 3, 4, 5], `${at}: bad tier`).toContain(e.tier);
      expect(DIFFICULTY, `${at}: bad difficulty`).toContain(e.difficulty);
      expect(CAPITAL, `${at}: bad capital`).toContain(e.capital);
      expect(HALF_LIFE, `${at}: bad halfLife`).toContain(e.halfLife);
      expect(e.markets.length, `${at}: no markets`).toBeGreaterThan(0);
      expect(e.id).toMatch(/^[a-z0-9-]+$/);
    }
  });

  it('every entry explains mechanism, exploit, decay and risk', () => {
    for (const e of edges) {
      for (const [field, min] of Object.entries(MIN_LEN)) {
        const v = (e as unknown as Record<string, unknown>)[field];
        expect(typeof v, `edge ${e.id}: ${field} must be a string`).toBe('string');
        expect((v as string).length, `edge ${e.id}: ${field} is a stub`).toBeGreaterThanOrEqual(min);
      }
    }
  });

  it('only points at live panels that exist', () => {
    const allowed = ['cot', 'threshold', 'ftd', 'psx'];
    for (const e of edges) {
      for (const k of e.live ?? []) expect(allowed, `edge ${e.id}: unknown live key ${k}`).toContain(k);
    }
  });

  it('has at least one entry wired to each live panel', () => {
    const used = new Set(edges.flatMap((e) => e.live ?? []));
    for (const k of ['cot', 'threshold', 'ftd', 'psx']) expect(used, `no entry links to ${k}`).toContain(k);
  });

  it('sorts by tier so the actionable material comes first', () => {
    const tiers = edges.map((e) => e.tier);
    expect([...tiers].sort((a, b) => a - b)).toEqual(tiers);
  });
});
