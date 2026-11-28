import type { AccountSettings, TradingRules } from '@trader/shared';

export const DEFAULT_RULES: TradingRules = {
  enabled: false,
  requireStop: true,
  maxRiskPct: 0.01,
  maxDailyLossPct: 0.03,
  maxTradesPerDay: 5,
  cooldownAfterLosses: 3,
  cooldownMinutes: 60,
};

export const DEFAULT_SETTINGS: AccountSettings = {
  slippage: 'realistic',
  stopOutLevel: 0.5,
  marginCallLevel: 1.0,
  defaultLeverage: { crypto: 1, forex: 100, stock: 1, commodity: 10 },
  maxLeverage: { crypto: 125, forex: 2000, stock: 4, commodity: 100 },
  secFees: true,
  swaps: true,
  showPkr: false,
  impact: { enabled: true, y: 1, maxParticipation: 0.1 },
};
