/**
 * Point-in-time universes for the CLI and the server: `@sp500-pit` (every name that was an S&P 500 member in the
 * test window) and `@sp500-pit:N` (a seeded sample of N of those — unbiased, and far cheaper to load).
 */
import path from 'node:path';
import { type Membership, isMemberAt, membersBetween, parseMembershipCsv, pitInstrument, sampleMembers } from '@trader/backtest';
import { sp500MembershipCsv } from '@trader/data';
import { DATA_DIR } from './paths.ts';

export const PIT_UNIVERSES = {
  'sp500-pit': {
    description:
      'S&P 500 as it was on each date (fja05680/sp500, MIT): only names in the index then can be held; leavers are sold. Members with no free price history (delisted/renamed) are reported, not dropped. Add :N for a seeded sample of N names, e.g. @sp500-pit:60.',
  },
};

export const isPitSpec = (spec: string) => /^@sp500-pit(:\d+)?$/i.test(spec.trim());

let cache: { mem: Membership; at: number } | undefined;

export async function sp500Membership(): Promise<Membership> {
  if (cache && Date.now() - cache.at < 3600_000) return cache.mem;
  const f = await sp500MembershipCsv(path.join(DATA_DIR, 'universes'));
  const mem = parseMembershipCsv(f.csv, f.source);
  cache = { mem, at: Date.now() };
  return mem;
}

export async function resolvePitUniverse(spec: string, from: number, to: number) {
  const m = /^@sp500-pit(?::(\d+))?$/i.exec(spec.trim());
  if (!m) throw new Error(`not a point-in-time universe: ${spec}`);
  const mem = await sp500Membership();
  const ever = membersBetween(mem, from, to);
  const symbols = m[1] ? sampleMembers(ever, Number(m[1])) : ever;
  for (const s of symbols) pitInstrument(s);
  return {
    mem,
    symbols,
    everMembers: ever.length,
    membership: { isMember: (s: string, t: number) => isMemberAt(mem, s, t), source: mem.source },
  };
}
