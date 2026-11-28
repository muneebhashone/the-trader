import type { Instrument, Market } from './types.ts';
import { KSE100 } from './psx-kse100.ts';

const CRYPTO_PRECISION: Record<string, [number, number]> = {
  // base: [pricePrecision, qtyStep decimals]
  BTC: [2, 5],
  ETH: [2, 4],
  SOL: [2, 3],
  BNB: [2, 3],
  XRP: [4, 1],
  DOGE: [5, 0],
  ADA: [4, 1],
  PAXG: [2, 4],
};

export function cryptoInstrument(base: string, quote = 'USDT', name?: string, pricePrecision?: number): Instrument {
  const [pp, qd] = CRYPTO_PRECISION[base] ?? [pricePrecision ?? 4, 2];
  const prec = pricePrecision ?? pp;
  return {
    symbol: `${base}${quote}`,
    display: `${base}/${quote}`,
    name: name ?? base,
    market: 'crypto',
    base,
    quote,
    pricePrecision: prec,
    tickSize: 10 ** -prec,
    qtyStep: 10 ** -qd,
    minQty: 10 ** -qd,
    lotSize: 1,
    maxLeverage: 125,
    defaultSpread: 10 ** -prec,
    makerFee: 0.0002,
    takerFee: 0.0005,
    swapLong: 0,
    swapShort: 0,
    financing: 'none', // live OKX funding applied at runtime for leveraged positions
    session: 'crypto',
    sources: {
      binance: `${base}${quote}`,
      bybit: `${base}${quote}`,
      okx: `${base}-${quote}`,
      tradingview: `BINANCE:${base}${quote}`,
    },
  };
}

const FX_SPREAD: Record<string, number> = {
  EURUSD: 0.0001,
  GBPUSD: 0.00014,
  USDJPY: 0.012,
  AUDUSD: 0.00012,
  USDCAD: 0.00016,
  USDCHF: 0.00015,
  NZDUSD: 0.00018,
  EURGBP: 0.00015,
  EURJPY: 0.018,
  GBPJPY: 0.025,
  XAUUSD: 0.3,
  XAGUSD: 0.03,
};

export const FX_CURRENCIES = ['USD', 'EUR', 'GBP', 'JPY', 'AUD', 'CAD', 'CHF', 'NZD', 'XAU', 'XAG', 'PKR', 'CNH', 'SGD', 'HKD', 'SEK', 'NOK', 'MXN', 'ZAR', 'TRY'];

export function forexInstrument(base: string, quote: string, name?: string): Instrument {
  const symbol = `${base}${quote}`;
  const isMetal = base === 'XAU' || base === 'XAG';
  const jpy = quote === 'JPY';
  const pricePrecision = base === 'XAU' ? 2 : base === 'XAG' ? 3 : jpy ? 3 : 5;
  const pipSize = base === 'XAU' ? 0.1 : base === 'XAG' ? 0.01 : jpy ? 0.01 : 0.0001;
  const lotSize = base === 'XAU' ? 100 : base === 'XAG' ? 5000 : 100000;
  const yahoo = base === 'XAU' ? 'GC=F' : base === 'XAG' ? 'SI=F' : `${symbol}=X`;
  return {
    symbol,
    display: `${base}/${quote}`,
    name: name ?? (isMetal ? (base === 'XAU' ? 'Gold' : 'Silver') : `${base}/${quote}`),
    market: 'forex',
    base,
    quote,
    pricePrecision,
    tickSize: 10 ** -pricePrecision,
    qtyStep: lotSize / 100, // micro lot
    minQty: lotSize / 100,
    lotSize,
    pipSize,
    maxLeverage: isMetal ? 1000 : 2000,
    defaultSpread: FX_SPREAD[symbol] ?? (jpy ? 0.02 : 0.0002),
    makerFee: 0,
    takerFee: 0,
    swapLong: 0,
    swapShort: 0,
    financing: 'none', // live OANDA swap (currencies) / OKX funding (metals) applied at runtime
    session: 'forex',
    // TradingView: OANDA spot metals and FX (FXCM) currencies stream in real time without an account
    sources: { yahoo, oanda: `${base}_${quote}`, tradingview: isMetal ? `OANDA:${symbol}` : `FX:${symbol}`, ...(isMetal ? { okx: `${base}-USDT-SWAP` } : {}) },
  };
}

export function stockInstrument(symbol: string, name?: string, spread = 0.01): Instrument {
  return {
    symbol,
    display: symbol,
    name: name ?? symbol,
    market: 'stock',
    base: symbol,
    quote: 'USD',
    pricePrecision: 2,
    tickSize: 0.01,
    qtyStep: 0.001, // fractional shares
    minQty: 0.001,
    lotSize: 1,
    maxLeverage: 4,
    defaultSpread: spread,
    makerFee: 0,
    takerFee: 0,
    commissionPerShare: 0,
    minCommission: 0,
    // Alpaca published fee schedule (docs.alpaca.markets "Margin and Short Selling", checked 2026-11-25):
    // 6.50%/yr on the borrowed portion (non-elite, accrued /360); easy-to-borrow shorts carry no borrow fee.
    swapLong: -0.065,
    swapShort: 0,
    financing: 'margin',
    financingSource: 'Alpaca published schedule (6.50% margin, ETB shorts $0)',
    session: 'us_equity',
    sources: { yahoo: symbol, alpaca: symbol },
  };
}

/**
 * PSX (Pakistan Stock Exchange) cash equities, quoted in PKR. Yahoo carries them with a
 * `.KA` suffix, which is the only free source wired here.
 *
 * maxLeverage is 1 on purpose: PSX retail is a cash market, and its margin trading (MTS) is
 * restricted. Pretending you have 4:1 on a PSX name would flatter every position size you
 * compute. Whole shares only, because PSX does not trade fractions.
 */
/**
 * What a PSX retail trade really costs, per side. Verified sources:
 *  - brokerage floor: Rs 0.03/share or 0.15% of value, whichever is higher (PSX Regulations
 *    Annexure-III §4.28, Sept 2026); most retail brokers charge exactly the floor
 *  - PSX trading fee (laga) Rs 3.50 per Rs 100,000 and SECP levy Rs 0.65 per Rs 100,000
 *    (PSX Schedule of Charges, 18 Dec 2024); CVT and advance tax are 0%
 *  - CDC transaction fee 0.0036% of value, min Rs 5, max Rs 25,000 per transaction (CDC Fees and
 *    Deposits Schedule, Mar 2025), passed through by the broker
 *  - NCCPL ready-market retail charges Rs 3.22 per Rs 100,000 (trade 1.70 + commission 0.30 + RMS 1.00
 *    + SGF 0.22; NCCPL schedule amendment of 29 Oct 2026)
 *  - Sindh sales tax 15% on brokerage and on the exchange, CDC and NCCPL fees
 * Not per trade (and so not charged here): CDC custody 0.005625%/yr, NCCPL UIN Rs 300/yr, the NCCPL
 * annual CGT fee, and capital gains tax itself (15% for filers; see psxCapitalGainsTax).
 * The intraday rule (a same-day round trip pays the minimum brokerage on one side only) is not
 * modelled, so day trades are charged slightly more than a broker would.
 */
export const PSX_FEES = {
  commissionRate: 0.0015,
  commissionPerSharePkr: 0.03,
  laga: 0.000035,
  secp: 0.0000065,
  cdc: 0.000036,
  cdcMinPkr: 5,
  cdcMaxPkr: 25000,
  nccpl: 0.0000322,
  salesTax: 0.15,
  /** capital gains tax on listed securities for filers (Finance Act 2024, holdings acquired after 1 Jul 2024) */
  cgtFiler: 0.15,
  /** non-filers pay double */
  cgtNonFiler: 0.3,
  /** daily price limit: ±10% of the previous close or Re 1, whichever is wider (Regulations 19.3) */
  priceBand: 0.1,
  priceBandMinPkr: 1,
} as const;

/** PSX fee for one side in PKR. */
export function psxFeePkr(qty: number, price: number): number {
  const value = Math.abs(qty) * price;
  const brokerage = Math.max(value * PSX_FEES.commissionRate, Math.abs(qty) * PSX_FEES.commissionPerSharePkr);
  const levies = value * (PSX_FEES.laga + PSX_FEES.secp + PSX_FEES.nccpl);
  const cdc = value > 0 ? Math.min(PSX_FEES.cdcMaxPkr, Math.max(PSX_FEES.cdcMinPkr, value * PSX_FEES.cdc)) : 0;
  return (brokerage + levies + cdc) * (1 + PSX_FEES.salesTax);
}

/** The PSX price band around the previous close. */
export function psxPriceBand(prevClose: number): { lo: number; hi: number } {
  const w = Math.max(prevClose * PSX_FEES.priceBand, PSX_FEES.priceBandMinPkr);
  return { lo: Math.round((prevClose - w) * 100) / 100, hi: Math.round((prevClose + w) * 100) / 100 };
}

export function psxStockInstrument(symbol: string, name: string): Instrument {
  return {
    symbol,
    display: symbol,
    name,
    market: 'stock',
    base: symbol,
    quote: 'PKR',
    pricePrecision: 2,
    tickSize: 0.01,
    qtyStep: 1,
    minQty: 1,
    lotSize: 1,
    maxLeverage: 1,
    // PSX names are thin; the tick is 0.01 but a realistic fill concedes more than that.
    defaultSpread: 0.05,
    makerFee: 0,
    takerFee: 0,
    commissionPerShare: 0,
    minCommission: 0,
    swapLong: 0,
    swapShort: 0,
    financing: 'none',
    financingSource: 'PSX cash market — no overnight financing',
    session: 'psx',
    sources: { yahoo: `${symbol}.KA` },
  };
}

/**
 * Commodity CFDs. Live prices come from real-time TradingView spot CFDs; Yahoo front-month futures are the fallback.
 * 1 lot = one standard exchange contract; min 0.01 lot.
 * quote 'USX' = US cents (grains, coffee, sugar are quoted in cents per unit).
 */
interface CommoditySpec {
  symbol: string;
  name: string;
  yahoo: string;
  /** OKX USDT perp for real-time quotes (same units as the futures) */
  okx?: string;
  /**
   * TradingView spot CFD that streams in real time without an account (the exchange futures are 10 min
   * delayed there). Prices quoted in USD are rescaled to the instrument's quote (US cents) by the provider.
   */
  tv: string;
  unit: string; // what one unit of quantity is (barrel, oz, bushel...)
  lot: number; // units per lot
  quote: 'USD' | 'USX';
  precision: number;
  tick: number; // "pip" used for distance labels
  spread: number;
  session: 'cme' | 'cbot_grains' | 'ice_softs';
  maxLeverage: number;
}

export const COMMODITY_SPECS: CommoditySpec[] = [
  { symbol: 'USOIL', tv: 'TVC:USOIL', okx: 'CL-USDT-SWAP', name: 'Crude Oil WTI', yahoo: 'CL=F', unit: 'barrel', lot: 1000, quote: 'USD', precision: 2, tick: 0.01, spread: 0.03, session: 'cme', maxLeverage: 100 },
  { symbol: 'UKOIL', tv: 'TVC:UKOIL', okx: 'BZ-USDT-SWAP', name: 'Crude Oil Brent', yahoo: 'BZ=F', unit: 'barrel', lot: 1000, quote: 'USD', precision: 2, tick: 0.01, spread: 0.04, session: 'cme', maxLeverage: 100 },
  { symbol: 'NATGAS', tv: 'OANDA:NATGASUSD', okx: 'NG-USDT-SWAP', name: 'Natural Gas', yahoo: 'NG=F', unit: 'MMBtu', lot: 10000, quote: 'USD', precision: 3, tick: 0.001, spread: 0.005, session: 'cme', maxLeverage: 50 },
  { symbol: 'COPPER', tv: 'OANDA:XCUUSD', okx: 'XCU-USDT-SWAP', name: 'Copper', yahoo: 'HG=F', unit: 'lb', lot: 25000, quote: 'USD', precision: 4, tick: 0.0005, spread: 0.002, session: 'cme', maxLeverage: 50 },
  { symbol: 'XPTUSD', tv: 'OANDA:XPTUSD', okx: 'XPT-USDT-SWAP', name: 'Platinum', yahoo: 'PL=F', unit: 'oz', lot: 50, quote: 'USD', precision: 2, tick: 0.1, spread: 1.5, session: 'cme', maxLeverage: 100 },
  { symbol: 'XPDUSD', tv: 'OANDA:XPDUSD', okx: 'XPD-USDT-SWAP', name: 'Palladium', yahoo: 'PA=F', unit: 'oz', lot: 100, quote: 'USD', precision: 2, tick: 0.1, spread: 3, session: 'cme', maxLeverage: 50 },
  { symbol: 'CORN', tv: 'OANDA:CORNUSD', name: 'Corn', yahoo: 'ZC=F', unit: 'bushel', lot: 5000, quote: 'USX', precision: 2, tick: 0.25, spread: 0.5, session: 'cbot_grains', maxLeverage: 20 },
  { symbol: 'WHEAT', tv: 'OANDA:WHEATUSD', name: 'Wheat', yahoo: 'ZW=F', unit: 'bushel', lot: 5000, quote: 'USX', precision: 2, tick: 0.25, spread: 0.75, session: 'cbot_grains', maxLeverage: 20 },
  { symbol: 'SOYBEAN', tv: 'OANDA:SOYBNUSD', name: 'Soybeans', yahoo: 'ZS=F', unit: 'bushel', lot: 5000, quote: 'USX', precision: 2, tick: 0.25, spread: 0.75, session: 'cbot_grains', maxLeverage: 20 },
  { symbol: 'COFFEE', tv: 'CAPITALCOM:COFFEE', name: 'Coffee (Arabica)', yahoo: 'KC=F', unit: 'lb', lot: 37500, quote: 'USX', precision: 2, tick: 0.05, spread: 0.3, session: 'ice_softs', maxLeverage: 20 },
  { symbol: 'SUGAR', tv: 'OANDA:SUGARUSD', name: 'Sugar #11', yahoo: 'SB=F', unit: 'lb', lot: 112000, quote: 'USX', precision: 2, tick: 0.01, spread: 0.03, session: 'ice_softs', maxLeverage: 20 },
  { symbol: 'COCOA', tv: 'CAPITALCOM:COCOA', name: 'Cocoa', yahoo: 'CC=F', unit: 'tonne', lot: 10, quote: 'USD', precision: 0, tick: 1, spread: 10, session: 'ice_softs', maxLeverage: 20 },
];

export function commodityInstrument(spec: CommoditySpec): Instrument {
  return {
    symbol: spec.symbol,
    display: spec.symbol,
    name: spec.name,
    market: 'commodity',
    base: spec.unit,
    quote: spec.quote,
    pricePrecision: spec.precision,
    tickSize: 10 ** -spec.precision,
    qtyStep: spec.lot / 100,
    minQty: spec.lot / 100,
    lotSize: spec.lot,
    pipSize: spec.tick,
    maxLeverage: spec.maxLeverage,
    defaultSpread: spec.spread,
    makerFee: 0,
    takerFee: 0,
    swapLong: 0,
    swapShort: 0,
    financing: 'none', // live OKX funding applied at runtime where a perp exists
    session: spec.session,
    sources: { yahoo: spec.yahoo, tradingview: spec.tv, ...(spec.okx ? { okx: spec.okx } : {}) },
  };
}

/** USD value of one unit of a fixed (non-FX) quote currency, e.g. US cents. */
export function fixedQuoteUsd(quote: string): number | undefined {
  return quote === 'USX' ? 0.01 : undefined;
}

/** Instruments traded in lots (forex, metals, commodities) vs raw units (crypto, shares). */
export function isLotBased(inst: Instrument): boolean {
  return inst.market === 'forex' || inst.market === 'commodity';
}

export const CATALOG: Instrument[] = [
  cryptoInstrument('BTC', 'USDT', 'Bitcoin'),
  cryptoInstrument('ETH', 'USDT', 'Ethereum'),
  cryptoInstrument('SOL', 'USDT', 'Solana'),
  cryptoInstrument('XRP', 'USDT', 'XRP'),
  cryptoInstrument('BNB', 'USDT', 'BNB'),
  cryptoInstrument('DOGE', 'USDT', 'Dogecoin'),
  cryptoInstrument('ADA', 'USDT', 'Cardano'),
  forexInstrument('EUR', 'USD', 'Euro / US Dollar'),
  forexInstrument('GBP', 'USD', 'British Pound / US Dollar'),
  forexInstrument('USD', 'JPY', 'US Dollar / Japanese Yen'),
  forexInstrument('AUD', 'USD', 'Australian Dollar / US Dollar'),
  forexInstrument('USD', 'CAD', 'US Dollar / Canadian Dollar'),
  forexInstrument('USD', 'CHF', 'US Dollar / Swiss Franc'),
  forexInstrument('NZD', 'USD', 'New Zealand Dollar / US Dollar'),
  forexInstrument('EUR', 'GBP', 'Euro / British Pound'),
  forexInstrument('EUR', 'JPY', 'Euro / Japanese Yen'),
  forexInstrument('GBP', 'JPY', 'British Pound / Japanese Yen'),
  forexInstrument('XAU', 'USD', 'Gold'),
  forexInstrument('XAG', 'USD', 'Silver'),
  ...COMMODITY_SPECS.map(commodityInstrument),
  stockInstrument('SPY', 'S&P 500 ETF'),
  stockInstrument('QQQ', 'Nasdaq 100 ETF'),
  stockInstrument('AAPL', 'Apple'),
  stockInstrument('NVDA', 'Nvidia'),
  stockInstrument('TSLA', 'Tesla', 0.02),
  stockInstrument('MSFT', 'Microsoft'),
  stockInstrument('AMZN', 'Amazon'),
  stockInstrument('META', 'Meta Platforms'),
  stockInstrument('GOOGL', 'Alphabet'),
  stockInstrument('GME', 'GameStop'),
  // PSX (Pakistan) — PKR, cash only. Liquid names only: thin PSX books make paper fills
  // look far better than a real one would.
  psxStockInstrument('OGDC', 'Oil & Gas Development Co'),
  psxStockInstrument('PPL', 'Pakistan Petroleum'),
  psxStockInstrument('PSO', 'Pakistan State Oil'),
  psxStockInstrument('LUCK', 'Lucky Cement'),
  psxStockInstrument('HBL', 'Habib Bank'),
  psxStockInstrument('MEBL', 'Meezan Bank'),
  psxStockInstrument('ENGRO', 'Engro Corp'),
  psxStockInstrument('SYS', 'Systems Ltd'),
  // the rest of the KSE-100 (names and sectors from the PSX data portal)
  ...KSE100.filter((k) => !['OGDC', 'PPL', 'PSO', 'LUCK', 'HBL', 'MEBL', 'ENGRO', 'SYS'].includes(k.symbol)).map((k) => ({ ...psxStockInstrument(k.symbol, k.name), sector: k.sector })),
];

export const DEFAULT_WATCHLIST = [
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'BNBUSDT',
  'EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD',
  'XAUUSD', 'XAGUSD', 'USOIL', 'NATGAS', 'COPPER', 'WHEAT',
  'SPY', 'QQQ', 'AAPL', 'NVDA', 'TSLA', 'MSFT',
  'OGDC',
];

const bySymbol = new Map(CATALOG.map((i) => [i.symbol, i]));

/** Resolve any symbol: catalog first, then infer market from shape. */
export function resolveInstrument(raw: string): Instrument {
  const symbol = raw.toUpperCase().replace(/[^A-Z0-9.]/g, '');
  const known = bySymbol.get(symbol);
  if (known) return known;
  // Yahoo futures tickers (CL=F, GC=F, ...) map onto the catalog
  const fut = raw.toUpperCase().trim();
  if (fut.endsWith('=F')) {
    const hit = CATALOG.find((i) => i.sources.yahoo === fut);
    if (hit) return hit;
  }
  // Any PSX name can be reached by its Yahoo form (e.g. FFC.KA); the catalog only carries
  // a few liquid examples.
  if (symbol.endsWith('.KA') && symbol.length > 3) {
    const base = symbol.slice(0, -3);
    const inst = psxStockInstrument(base, base);
    // register under both forms so later lookups by either do not create a second instrument
    bySymbol.set(symbol, inst);
    bySymbol.set(base, inst);
    return inst;
  }
  for (const q of ['USDT', 'USDC', 'FDUSD']) {
    if (symbol.endsWith(q) && symbol.length > q.length + 1) {
      const inst = cryptoInstrument(symbol.slice(0, -q.length), q);
      bySymbol.set(symbol, inst);
      return inst;
    }
  }
  if (symbol.length === 6 && FX_CURRENCIES.includes(symbol.slice(0, 3)) && FX_CURRENCIES.includes(symbol.slice(3))) {
    const inst = forexInstrument(symbol.slice(0, 3), symbol.slice(3));
    bySymbol.set(symbol, inst);
    return inst;
  }
  const inst = stockInstrument(symbol);
  bySymbol.set(symbol, inst);
  return inst;
}

export function registerInstrument(inst: Instrument) {
  bySymbol.set(inst.symbol, inst);
}

export function unitLabel(market: Market, inst: Instrument): string {
  if (market === 'forex' || market === 'commodity') return 'lots';
  if (market === 'stock') return 'shares';
  return inst.base;
}

/** forex quantities are entered as lots; others as units */
export function toUnits(inst: Instrument, displayQty: number): number {
  return isLotBased(inst) ? displayQty * inst.lotSize : displayQty;
}
export function fromUnits(inst: Instrument, units: number): number {
  return isLotBased(inst) ? units / inst.lotSize : units;
}

export function roundStep(value: number, step: number): number {
  const decimals = Math.max(0, Math.round(-Math.log10(step)));
  const r = Math.floor(value / step + 1e-9) * step;
  return Number(r.toFixed(Math.min(decimals + 2, 12)));
}

export function roundPrice(inst: Instrument, price: number): number {
  return Number(price.toFixed(inst.pricePrecision));
}
