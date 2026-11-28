import { describe, expect, it } from 'vitest';
import { CATALOG, resolveInstrument } from '../src/instruments.ts';
import { dayOrderExpiry, isMarketOpen, marketPhase } from '../src/time.ts';

/** PKT is a fixed UTC+5 with no daylight saving, so these are exact. */
const pkt = (y: number, mo: number, d: number, h: number, mi = 0) => Math.floor(Date.UTC(y, mo - 1, d, h - 5, mi) / 1000);

// 2026-11-27 is a Friday; 2026-11-28 is a Saturday.
const FRI = [2026, 11, 27] as const;
const SAT = [2026, 11, 28] as const;

describe('PSX session', () => {
  it('is open during the regular session', () => {
    expect(marketPhase('psx', pkt(FRI[0], FRI[1], FRI[2], 10, 0))).toBe('open');
    expect(marketPhase('psx', pkt(FRI[0], FRI[1], FRI[2], 9, 32))).toBe('open');
  });

  it('is closed before the open and after the close', () => {
    expect(marketPhase('psx', pkt(FRI[0], FRI[1], FRI[2], 9, 31))).toBe('closed');
    expect(marketPhase('psx', pkt(FRI[0], FRI[1], FRI[2], 15, 30))).toBe('closed');
    expect(marketPhase('psx', pkt(FRI[0], FRI[1], FRI[2], 16, 0))).toBe('closed');
  });

  it('is closed at the weekend', () => {
    expect(marketPhase('psx', pkt(SAT[0], SAT[1], SAT[2], 10, 0))).toBe('closed');
    expect(isMarketOpen('psx', pkt(SAT[0], SAT[1], SAT[2], 11, 0))).toBe(false);
  });

  it('does not borrow the US equity session', () => {
    // 22:00 PKT is 17:00 New York — US equities are open in winter, PSX is not.
    expect(marketPhase('psx', pkt(FRI[0], FRI[1], FRI[2], 22, 0))).toBe('closed');
  });

  it('expires a DAY order at the same-day PSX close', () => {
    const at = pkt(FRI[0], FRI[1], FRI[2], 10, 0);
    expect(dayOrderExpiry('psx', at)).toBe(pkt(FRI[0], FRI[1], FRI[2], 15, 30));
  });

  it('rolls a DAY order to the next session after the close', () => {
    const after = pkt(FRI[0], FRI[1], FRI[2], 16, 0);
    const next = dayOrderExpiry('psx', after);
    expect(next).toBeGreaterThan(after);
    expect(marketPhase('psx', next)).not.toBe('open'); // expiry is the close itself, not an open moment
  });
});

describe('PSX instruments', () => {
  const ogdc = resolveInstrument('OGDC');

  it('is resolvable from the catalog', () => {
    expect(ogdc.name).toMatch(/Oil & Gas/);
    expect(ogdc.market).toBe('stock');
  });

  it('is quoted in PKR and uses the PSX session', () => {
    expect(ogdc.quote).toBe('PKR');
    expect(ogdc.session).toBe('psx');
  });

  it('maps to the Yahoo .KA listing', () => {
    expect(ogdc.sources.yahoo).toBe('OGDC.KA');
  });

  it('is cash-only, whole shares', () => {
    expect(ogdc.maxLeverage).toBe(1);
    expect(ogdc.qtyStep).toBe(1);
    expect(ogdc.minQty).toBe(1);
  });

  it('can reach a PSX name that is not in the catalog', () => {
    const ffc = resolveInstrument('FFC.KA');
    expect(ffc.session).toBe('psx');
    expect(ffc.quote).toBe('PKR');
    expect(ffc.sources.yahoo).toBe('FFC.KA');
    expect(ffc.symbol).toBe('FFC');
  });

  it('never collides with a US ticker', () => {
    const symbols = CATALOG.map((i) => i.symbol);
    expect(new Set(symbols).size).toBe(symbols.length);
    expect(CATALOG.filter((i) => i.session === 'psx').every((i) => i.quote === 'PKR')).toBe(true);
  });
});
