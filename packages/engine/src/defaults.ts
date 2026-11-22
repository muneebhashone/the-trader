import type { AccountSettings } from '@trader/shared';

export const DEFAULT_SETTINGS: AccountSettings = {
  slippage: 'realistic',
  stopOutLevel: 0.5,
  marginCallLevel: 1.0,
  defaultLeverage: { crypto: 1, forex: 100, stock: 1 },
  maxLeverage: { crypto: 125, forex: 2000, stock: 4 },
  secFees: true,
  swaps: true,
  showPkr: false,
};
