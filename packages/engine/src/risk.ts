import type { Instrument } from '@trader/shared';

/**
 * Position size (in units) so that hitting the stop loses `riskUsd`.
 * usdPerQuote: USD value of 1 unit of the quote currency.
 */
export function sizeForRisk(inst: Instrument, entry: number, stop: number, riskUsd: number, usdPerQuote = 1): number {
  const perUnit = Math.abs(entry - stop) * usdPerQuote;
  if (!(perUnit > 0) || !(riskUsd > 0)) return 0;
  const raw = riskUsd / perUnit;
  const steps = Math.floor(raw / inst.qtyStep + 1e-9);
  const decimals = Math.max(0, Math.ceil(-Math.log10(inst.qtyStep) - 1e-9));
  return Number((steps * inst.qtyStep).toFixed(decimals));
}

export function riskReward(side: 'buy' | 'sell', entry: number, stop?: number, target?: number): number | null {
  if (stop === undefined || target === undefined) return null;
  const risk = side === 'buy' ? entry - stop : stop - entry;
  const reward = side === 'buy' ? target - entry : entry - target;
  if (risk <= 0) return null;
  return reward / risk;
}

/** Pip value in USD for `units` of a forex instrument. */
export function pipValueUsd(inst: Instrument, units: number, usdPerQuote: number): number {
  return (inst.pipSize ?? inst.tickSize) * units * usdPerQuote;
}

/** Approximate liquidation price for an isolated position at a given stop-out margin level. */
export function liquidationPrice(side: 'long' | 'short', entry: number, leverage: number, stopOut = 0.5): number {
  const move = (1 - stopOut) / leverage;
  return side === 'long' ? entry * (1 - move) : entry * (1 + move);
}
