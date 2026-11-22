import type { Instrument, Market } from './types.ts';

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
    fundingRate: 0.0001,
    session: 'crypto',
    sources: {
      binance: `${base}${quote}`,
      bybit: `${base}${quote}`,
      okx: `${base}-${quote}`,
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

// approximate annual financing (long, short) — mirrors typical retail broker swaps
const FX_SWAP: Record<string, [number, number]> = {
  EURUSD: [-0.035, 0.008],
  GBPUSD: [-0.025, 0.002],
  USDJPY: [0.03, -0.06],
  AUDUSD: [-0.02, -0.005],
  USDCAD: [-0.005, -0.02],
  USDCHF: [0.02, -0.05],
  NZDUSD: [-0.018, -0.006],
  XAUUSD: [-0.055, 0.015],
  XAGUSD: [-0.05, 0.01],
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
  const swap = FX_SWAP[symbol] ?? [-0.02, -0.005];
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
    swapLong: swap[0],
    swapShort: swap[1],
    session: 'forex',
    sources: { yahoo, oanda: `${base}_${quote}` },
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
    swapLong: -0.08, // margin interest on borrowed portion
    swapShort: -0.003, // borrow fee
    session: 'us_equity',
    sources: { yahoo: symbol, alpaca: symbol },
  };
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
];

export const DEFAULT_WATCHLIST = [
  'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'BNBUSDT',
  'EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'XAUUSD',
  'SPY', 'QQQ', 'AAPL', 'NVDA', 'TSLA', 'MSFT',
];

const bySymbol = new Map(CATALOG.map((i) => [i.symbol, i]));

/** Resolve any symbol: catalog first, then infer market from shape. */
export function resolveInstrument(raw: string): Instrument {
  const symbol = raw.toUpperCase().replace(/[^A-Z0-9.]/g, '');
  const known = bySymbol.get(symbol);
  if (known) return known;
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
  if (market === 'forex') return 'lots';
  if (market === 'stock') return 'shares';
  return inst.base;
}

/** forex quantities are entered as lots; others as units */
export function toUnits(inst: Instrument, displayQty: number): number {
  return inst.market === 'forex' ? displayQty * inst.lotSize : displayQty;
}
export function fromUnits(inst: Instrument, units: number): number {
  return inst.market === 'forex' ? units / inst.lotSize : units;
}

export function roundStep(value: number, step: number): number {
  const decimals = Math.max(0, Math.round(-Math.log10(step)));
  const r = Math.floor(value / step + 1e-9) * step;
  return Number(r.toFixed(Math.min(decimals + 2, 12)));
}

export function roundPrice(inst: Instrument, price: number): number {
  return Number(price.toFixed(inst.pricePrecision));
}
