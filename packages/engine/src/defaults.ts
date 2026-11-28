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

/**
 * Settings for a newly created account: the trading rules are on, and leverage follows the ESMA retail caps
 * (30:1 major FX, 10:1 commodities, 5:1 stocks, 2:1 crypto). A professional can raise them in Settings, and
 * accounts that already exist keep theirs. Backtests use DEFAULT_SETTINGS, so research results don't change.
 */
export const RETAIL_SETTINGS: AccountSettings = {
  ...DEFAULT_SETTINGS,
  defaultLeverage: { crypto: 1, forex: 30, stock: 1, commodity: 10 },
  maxLeverage: { crypto: 2, forex: 30, stock: 5, commodity: 10 },
  rules: { ...DEFAULT_RULES, enabled: true },
};
