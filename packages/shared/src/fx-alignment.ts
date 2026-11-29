import { resolveInstrument } from './instruments.ts';
import type { Candle } from './types.ts';

export const NY_FX_BASIS = 'Synchronized 16:00 New York FX closes and regular US equity session closes; potential shortened US sessions excluded.';
export const MAX_ALIGNED_GAP_DAYS = 4;

export function isFxPair(symbol: string): boolean {
  const inst = resolveInstrument(symbol);
  return inst.market === 'forex' && !['XAU', 'XAG', 'XPT', 'XPD'].includes(inst.base);
}

export function fxAlignedSeries(symbol: string, raw: Record<string, Candle[]>, ny: Record<string, Candle[]>) {
  if (isFxPair(symbol)) return ny[symbol];
  return resolveInstrument(symbol).session === 'us_equity' && !['DXY', 'DX-Y.NYB'].includes(symbol) ? raw[symbol] : undefined;
}

export function fxDollarWarning(pair: string, dollar: string, beta: number, r2: number): string | undefined {
  const factor = dollar.toUpperCase();
  if (!['UUP', 'DXY', 'DX-Y.NYB'].includes(factor)) return;
  const { base, quote } = resolveInstrument(pair);
  const sign = base === 'USD' ? 1 : quote === 'USD' ? -1 : 0;
  if (!sign) return;
  const weakEurMagnitude = (base === 'EUR' || quote === 'EUR') && (Math.abs(beta) < 0.65 || Math.abs(beta) > 1.5);
  if (beta * sign <= 0 || r2 < 0.5 || weakEurMagnitude) return `Implausible or weak FX dollar fit (β ${beta.toFixed(2)}, R² ${r2.toFixed(2)}); ${factor} is a basket proxy and the estimate needs review.`;
}
