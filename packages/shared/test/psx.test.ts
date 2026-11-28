import { describe, expect, it } from 'vitest';
import { CATALOG, psxFeePkr, psxPriceBand, resolveInstrument } from '../src/instruments.ts';
import { dayOrderExpiry, isMarketOpen, marketPhase } from '../src/time.ts';

/** PKT is a fixed UTC+5 with no daylight saving, so these are exact. */
const pkt = (y: number, mo: number, d: number, h: number, mi = 0) => Math.floor(Date.UTC(y, mo - 1, d, h - 5, mi) / 1000);

// 2026-11-26 is a Thursday, 2026-11-27 a Friday, 2026-11-28 a Saturday.
const THU = [2026, 11, 26] as const;
const FRI = [2026, 11, 27] as const;
const SAT = [2026, 11, 28] as const;

describe('PSX session', () => {
  it('is open during the Mon–Thu regular session', () => {
    expect(marketPhase('psx', pkt(THU[0], THU[1], THU[2], 10, 0))).toBe('open');
    expect(marketPhase('psx', pkt(THU[0], THU[1], THU[2], 9, 32))).toBe('open');
  });

  it('is pre-open before 09:32 and closed after 15:30 Mon–Thu', () => {
    expect(marketPhase('psx', pkt(THU[0], THU[1], THU[2], 9, 20))).toBe('pre');
    expect(marketPhase('psx', pkt(THU[0], THU[1], THU[2], 9, 0))).toBe('closed');
    expect(marketPhase('psx', pkt(THU[0], THU[1], THU[2], 15, 30))).toBe('closed');
    expect(marketPhase('psx', pkt(THU[0], THU[1], THU[2], 16, 0))).toBe('closed');
  });

  it('splits Friday around the Juma break', () => {
    expect(marketPhase('psx', pkt(FRI[0], FRI[1], FRI[2], 9, 17))).toBe('open');
    expect(marketPhase('psx', pkt(FRI[0], FRI[1], FRI[2], 11, 59))).toBe('open');
    expect(marketPhase('psx', pkt(FRI[0], FRI[1], FRI[2], 13, 0))).toBe('closed');
    expect(marketPhase('psx', pkt(FRI[0], FRI[1], FRI[2], 14, 20))).toBe('pre');
    expect(marketPhase('psx', pkt(FRI[0], FRI[1], FRI[2], 16, 0))).toBe('open');
    expect(marketPhase('psx', pkt(FRI[0], FRI[1], FRI[2], 16, 30))).toBe('closed');
  });

  it('is closed on PSX holidays', () => {
    expect(marketPhase('psx', pkt(2026, 11, 9, 11, 0))).toBe('closed'); // Iqbal Day (Mon)
    expect(marketPhase('psx', pkt(2026, 8, 14, 11, 0))).toBe('closed'); // Independence Day
    expect(marketPhase('psx', pkt(2026, 11, 10, 11, 0))).toBe('open');
  });

  it('is closed at the weekend', () => {
    expect(marketPhase('psx', pkt(SAT[0], SAT[1], SAT[2], 10, 0))).toBe('closed');
    expect(isMarketOpen('psx', pkt(SAT[0], SAT[1], SAT[2], 11, 0))).toBe(false);
  });

  it('does not borrow the US equity session', () => {
    // 22:00 PKT is 17:00 New York — US equities are open in winter, PSX is not.
    expect(marketPhase('psx', pkt(THU[0], THU[1], THU[2], 22, 0))).toBe('closed');
  });

  it('expires a DAY order at the same-day PSX close (16:30 on Friday)', () => {
    expect(dayOrderExpiry('psx', pkt(THU[0], THU[1], THU[2], 10, 0))).toBe(pkt(THU[0], THU[1], THU[2], 15, 30));
    expect(dayOrderExpiry('psx', pkt(FRI[0], FRI[1], FRI[2], 10, 0))).toBe(pkt(FRI[0], FRI[1], FRI[2], 16, 30));
  });

  it('rolls a DAY order past the weekend and holidays', () => {
    expect(dayOrderExpiry('psx', pkt(FRI[0], FRI[1], FRI[2], 17, 0))).toBe(pkt(2026, 11, 30, 15, 30)); // Mon
    expect(dayOrderExpiry('psx', pkt(2026, 11, 6, 17, 0))).toBe(pkt(2026, 11, 10, 15, 30)); // Fri → skips Iqbal Day Mon
  });
});

describe('PSX costs and band', () => {
  it('charges the brokerage floor plus levies plus 15% sales tax', () => {
    // 1 000 shares at Rs 200 = Rs 200 000: brokerage max(300, 30) = 300; levies 8.3; ×1.15
    expect(psxFeePkr(1000, 200)).toBeCloseTo((300 + 200000 * 0.0000415) * 1.15, 6);
    // a penny stock: the per-share floor wins — 10 000 shares at Rs 5 = Rs 50 000 → max(75, 300) = 300
    expect(psxFeePkr(10000, 5)).toBeCloseTo((300 + 50000 * 0.0000415) * 1.15, 6);
  });
  it('bands prices at ±10% of the previous close, or Re 1 for cheap names', () => {
    expect(psxPriceBand(250)).toEqual({ lo: 225, hi: 275 });
    expect(psxPriceBand(4)).toEqual({ lo: 3, hi: 5 });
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
