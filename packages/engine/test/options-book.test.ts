import { describe, expect, it } from 'vitest';
import { Broker, DEFAULT_SETTINGS, OptionsBook, OrderError, type OptionsMarket } from '../src/index.ts';
import { type Account, type OptionQuote, nakedMargin, parseOption, resolveInstrument } from '@trader/shared';

const T0 = Date.UTC(2026, 11, 1, 15) / 1000; // 2026-12-01 15:00 UTC
let n = 0;

function setup(balance = 100_000, opts: { equityFee?: number } = {}) {
  const account: Account = {
    id: 'acc1', name: 'Test', mode: 'replay', startingBalance: balance, balance, createdAt: 0,
    settings: { ...DEFAULT_SETTINGS, slippage: 'off', defaultLeverage: { crypto: 1, forex: 100, stock: 1, commodity: 10 } },
  };
  const broker = new Broker({ account }, { instrument: resolveInstrument, rng: () => 0.5, idGen: (p) => `${p}${++n}` });
  broker.setTime(T0);
  const quotes = new Map<string, OptionQuote>();
  const spot = new Map<string, number>();
  let settle: number | undefined;
  let twap: number | undefined;
  let dividend: { time: number; amount: number } | undefined;
  const market: OptionsMarket = { quote: (s) => quotes.get(s), spot: (u) => spot.get(u), settlement: () => settle, settlementTwap: () => twap, nextExDividend: () => dividend };
  const book = new OptionsBook(broker, market, {}, { equityFeePerContract: opts.equityFee ?? 0.65, idGen: (p) => `${p}${++n}` });
  const set = (symbol: string, bid: number | null, ask: number | null, mark?: number, iv = 0.5) => {
    const c = parseOption(symbol)!;
    quotes.set(symbol, { contract: c, bid, ask, mark: mark ?? (bid !== null && ask !== null ? (bid + ask) / 2 : null), markIv: iv, bidIv: null, askIv: null, underlyingPrice: spot.get(c.underlying) ?? c.strike, indexPrice: spot.get(c.underlying) ?? c.strike, openInterest: 0, volume: 0, source: c.style === 'crypto' ? 'deribit' : 'yahoo', time: T0 });
  };
  return { broker, book, set, spot, settleAt: (x: number) => (settle = x), twapAt: (x: number) => (twap = x), exDiv: (time: number, amount: number) => (dividend = { time, amount }) };
}

const SPY_C600 = 'SPY261218C00600000';
const SPY_C620 = 'SPY261218C00620000';
const SPY_P580 = 'SPY261218P00580000';
const SPY_P560 = 'SPY261218P00560000';
const BTC_C = 'BTC-25DEC26-60000-C';

describe('options book: accounting and margin', () => {
  it('a long call costs only the fee in cash, ties up its value as margin, and realises on close', () => {
    const { broker, book, set, spot } = setup();
    spot.set('SPY', 600);
    set(SPY_C600, 9.9, 10.1);
    const o = book.placeOrder({ symbol: SPY_C600, side: 'buy', qty: 2 });
    expect(o.status).toBe('filled');
    expect(o.fillPrice).toBe(10.1);
    expect(broker.account.balance).toBeCloseTo(100_000 - 1.3, 9); // 2 × $0.65
    const s = broker.summary();
    expect(s.usedMargin).toBeCloseTo(10 * 200, 9); // mark value of 2 contracts
    expect(s.unrealizedPnl).toBeCloseTo((10 - 10.1) * 200, 9);
    set(SPY_C600, 14.9, 15.1);
    expect(broker.summary().unrealizedPnl).toBeCloseTo((15 - 10.1) * 200, 9);
    book.closePosition(SPY_C600);
    expect(book.positions.size).toBe(0);
    expect(broker.account.balance).toBeCloseTo(100_000 - 2.6 + (14.9 - 10.1) * 200, 9);
    expect(broker.summary().usedMargin).toBe(0);
  });

  it('a naked short put uses the CBOE formula, and is refused when margin runs out', () => {
    const { broker, book, set, spot } = setup(15_000);
    spot.set('SPY', 600);
    set(SPY_P580, 4.9, 5.1);
    book.placeOrder({ symbol: SPY_P580, side: 'sell', qty: 1 });
    expect(broker.summary().usedMargin).toBeCloseTo(nakedMargin({ type: 'put', strike: 580, style: 'equity' }, 600, 5) * 100, 6);
    expect(() => book.placeOrder({ symbol: SPY_P580, side: 'sell', qty: 10 })).toThrow(OrderError);
    expect(book.positions.get(SPY_P580)!.qty).toBe(-1);
  });

  it('a credit spread needs only its width minus the credit, not two naked legs', () => {
    const { broker, book, set, spot } = setup();
    spot.set('SPY', 600);
    set(SPY_P580, 5, 5);
    set(SPY_P560, 2, 2);
    book.placeOrder({ symbol: SPY_P580, side: 'sell', qty: 1 });
    book.placeOrder({ symbol: SPY_P560, side: 'buy', qty: 1 });
    expect(broker.summary().usedMargin).toBeCloseTo((20 - 3) * 100, 6);
  });

  it('long stock covers a short call', () => {
    const { broker, book, set, spot } = setup();
    spot.set('SPY', 600);
    expect(broker.deliver('SPY', 'buy', 100, 600)).toBe(true);
    const stockMargin = broker.summary().usedMargin;
    set(SPY_C620, 3, 3);
    book.placeOrder({ symbol: SPY_C620, side: 'sell', qty: 1 });
    expect(broker.summary().usedMargin).toBeCloseTo(stockMargin, 6);
  });

  it('refuses a market order with no market and rejects expired contracts', () => {
    const { book, set, spot } = setup();
    spot.set('SPY', 600);
    set(SPY_C600, null, null, 10);
    expect(() => book.placeOrder({ symbol: SPY_C600, side: 'buy', qty: 1 })).toThrow(/no offer/);
    expect(() => book.placeOrder({ symbol: 'SPY251219C00600000', side: 'buy', qty: 1 })).toThrow(/expired/);
    expect(() => book.placeOrder({ symbol: 'NOTANOPTION', side: 'buy', qty: 1 })).toThrow(/not an option/);
  });

  it('a resting limit fills at its own price once the offer trades through it', () => {
    const { broker, book, set, spot } = setup();
    spot.set('SPY', 600);
    set(SPY_C600, 9.9, 10.1);
    const o = book.placeOrder({ symbol: SPY_C600, side: 'buy', qty: 1, type: 'limit', limitPrice: 9.5 });
    expect(o.status).toBe('open');
    set(SPY_C600, 9.3, 9.5);
    book.update();
    expect(book.positions.has(SPY_C600)).toBe(false); // touching is not trading through
    set(SPY_C600, 9.2, 9.4);
    book.update();
    expect(book.positions.get(SPY_C600)).toMatchObject({ qty: 1, avgPrice: 9.5 });
    expect(broker.account.balance).toBeCloseTo(100_000 - 0.65, 9);
  });

  it('charges Deribit-style crypto fees: min(0.03% of underlying, 12.5% of premium)', () => {
    const { broker, book, set, spot } = setup();
    spot.set('BTCUSDT', 60000);
    set(BTC_C, 2990, 3010);
    book.placeOrder({ symbol: BTC_C, side: 'buy', qty: 0.5 });
    expect(broker.account.balance).toBeCloseTo(100_000 - Math.min(0.0003 * 60000, 0.125 * 3010) * 0.5, 9);
  });
});

describe('options book: expiry', () => {
  it('settles crypto at the supplied delivery TWAP', () => {
    const { broker, book, set, spot, twapAt } = setup();
    spot.set('BTCUSDT', 60000);
    set(BTC_C, 3000, 3000);
    book.placeOrder({ symbol: BTC_C, side: 'buy', qty: 1 });
    twapAt(67000);
    broker.setTime(parseOption(BTC_C)!.expiry);
    book.update();
    expect(book.fills.at(-1)).toMatchObject({ kind: 'expiry', price: 7000, settlementMethod: 'twap' });
  });

  it('assigns an ITM short call before ex-dividend, but not an OTM call', () => {
    const { broker, book, set, spot, exDiv } = setup();
    spot.set('SPY', 700);
    set(SPY_C600, 100, 100);
    set('SPY261218C00800000', 1, 1);
    book.placeOrder({ symbol: SPY_C600, side: 'sell', qty: 1 });
    book.placeOrder({ symbol: 'SPY261218C00800000', side: 'sell', qty: 1 });
    exDiv(Date.UTC(2026, 11, 2, 14, 30) / 1000, 20);
    broker.setTime(Date.UTC(2026, 11, 1, 20, 59) / 1000);
    book.update();
    expect(book.positions.has(SPY_C600)).toBe(true);
    broker.setTime(Date.UTC(2026, 11, 1, 21) / 1000);
    book.update();
    expect(book.fills.find((f) => f.reason === 'early: ex-div')).toMatchObject({ kind: 'assignment', symbol: SPY_C600 });
    expect(book.positions.has('SPY261218C00800000')).toBe(true);
    expect(broker.positions.get('SPY')?.qty).toBe(-100);
  });

  it('crypto options cash-settle at the settlement price', () => {
    const { broker, book, set, spot, settleAt } = setup();
    spot.set('BTCUSDT', 60000);
    set(BTC_C, 3000, 3000);
    book.placeOrder({ symbol: BTC_C, side: 'buy', qty: 1 });
    const afterFee = broker.account.balance;
    settleAt(65000);
    broker.setTime(parseOption(BTC_C)!.expiry);
    book.update();
    expect(book.positions.size).toBe(0);
    expect(broker.account.balance).toBeCloseTo(afterFee + (5000 - 3000), 9);
    expect(book.fills.at(-1)).toMatchObject({ kind: 'expiry', price: 5000, settlementMethod: 'spot-fallback' });
  });

  it('an in-the-money equity call is exercised into 100 shares at the strike', () => {
    const { broker, book, set, spot } = setup();
    spot.set('SPY', 600);
    set(SPY_C600, 10, 10);
    book.placeOrder({ symbol: SPY_C600, side: 'buy', qty: 1 });
    const afterFee = broker.account.balance;
    spot.set('SPY', 630);
    broker.setTime(parseOption(SPY_C600)!.expiry);
    book.update();
    expect(book.positions.size).toBe(0);
    const stock = broker.positions.get('SPY')!;
    expect(stock).toMatchObject({ qty: 100, avgPrice: 600 });
    // the premium is spent; the stock carries the intrinsic as unrealised P&L once marked at 630
    expect(broker.account.balance).toBeLessThanOrEqual(afterFee - 1000 + 1e-6);
    expect(book.fills.at(-1)!.kind).toBe('exercise');
  });

  it('a short put in the money is assigned; out of the money it expires worthless and keeps the premium', () => {
    const { broker, book, set, spot } = setup();
    spot.set('SPY', 600);
    set(SPY_P580, 5, 5);
    set(SPY_P560, 2, 2);
    book.placeOrder({ symbol: SPY_P580, side: 'sell', qty: 1 });
    book.placeOrder({ symbol: SPY_P560, side: 'sell', qty: 1 });
    const cash = broker.account.balance;
    spot.set('SPY', 570);
    broker.setTime(parseOption(SPY_P580)!.expiry);
    book.update();
    expect(broker.positions.get('SPY')).toMatchObject({ qty: 100, avgPrice: 580 }); // assigned on the 580
    expect(book.fills.filter((f) => f.kind === 'assignment')).toHaveLength(1);
    expect(book.fills.filter((f) => f.symbol === SPY_P560).at(-1)!.kind).toBe('expiry');
    expect(broker.account.balance).toBeGreaterThanOrEqual(cash + 500 + 200 - 1); // both premiums kept (less stock fees)
  });
});

describe('options book: risk', () => {
  it('stops out option positions worst-first when the account margin level breaks', () => {
    const { broker, book, set, spot } = setup(12_000); // naked 620 call at S=600 needs ~$10.3k
    spot.set('SPY', 600);
    set(SPY_C620, 2.9, 3.1);
    book.placeOrder({ symbol: SPY_C620, side: 'sell', qty: 1 });
    // a rally makes the short call deep in the money
    spot.set('SPY', 700);
    set(SPY_C620, 79, 81);
    book.update();
    expect(book.positions.size).toBe(0);
    expect(book.fills.at(-1)!.kind).toBe('liquidation');
  });

  it('an account reset clears the options book too', () => {
    const { broker, book, set, spot } = setup();
    spot.set('SPY', 600);
    set(SPY_C600, 10, 10);
    book.placeOrder({ symbol: SPY_C600, side: 'buy', qty: 1 });
    broker.reset();
    expect(book.positions.size).toBe(0);
    expect(broker.summary()).toMatchObject({ usedMargin: 0, balance: 100_000 });
  });

  it('serialises and restores, re-attaching to the broker', () => {
    const { broker, book, set, spot } = setup();
    spot.set('SPY', 600);
    set(SPY_C600, 10, 10);
    book.placeOrder({ symbol: SPY_C600, side: 'buy', qty: 3 });
    book.placeOrder({ symbol: SPY_C620, side: 'buy', qty: 1, type: 'limit', limitPrice: 1 });
    const state = JSON.parse(JSON.stringify(book.serialize()));
    book.detach();
    expect(broker.summary().usedMargin).toBe(0);
    const again = new OptionsBook(broker, { quote: () => undefined, spot: () => 600 }, state);
    expect(again.positions.get(SPY_C600)!.qty).toBe(3);
    expect(again.orders.size).toBe(1);
    expect(broker.summary().usedMargin).toBeGreaterThan(0); // marked by the model without quotes
    expect(again.greeks()[0]).toMatchObject({ underlying: 'SPY' });
    expect(again.greeks()[0].delta).toBeGreaterThan(100); // 3 contracts ≈ 0.5 delta × 300
  });
});

describe('options book: risk legs', () => {
  it('can require observed option IV instead of using the fallback', () => {
    const { book, set, spot } = setup();
    spot.set('SPY', 600);
    set(SPY_C600, 10, 10);
    book.placeOrder({ symbol: SPY_C600, side: 'buy', qty: 1 });
    const q = (book as any).market.quote(SPY_C600) as OptionQuote;
    expect(book.riskLegs(true)).toHaveLength(1);
    q.markIv = null;
    expect(book.riskLegs()).toHaveLength(1);
    expect(book.riskLegs(true)).toHaveLength(0);
  });
  it('equity legs start from spot (not the forward) and carry the quote dividend schedule', () => {
    const { book, set, spot } = setup();
    spot.set('SPY', 600);
    set(SPY_P580, 4.9, 5.1);
    book.placeOrder({ symbol: SPY_P580, side: 'buy', qty: 1 });
    // a chain quote: underlyingPrice is the forward, two dividends inside the life
    const q = (book as any).market.quote(SPY_P580) as OptionQuote;
    q.underlyingPrice = 598.2;
    q.indexPrice = 600;
    q.dividends = [{ time: T0 + 5 * 86400, amount: 1.9 }, { time: T0 + 12 * 86400, amount: 1.9 }];
    const [leg] = book.riskLegs();
    expect(leg.S).toBe(600);
    expect(leg.dividends).toHaveLength(2);
  });
});

describe('options book: preview', () => {
  it('previews without trading: touch price, real fee, margin, and max loss of the resulting structure', () => {
    const { broker, book, set, spot } = setup();
    spot.set('BTCUSDT', 60000);
    set('BTC-25DEC26-54000-P', 900, 950);
    set('BTC-25DEC26-50000-P', 600, 650);
    book.placeOrder({ symbol: 'BTC-25DEC26-54000-P', side: 'sell', qty: 1 });
    const cash = broker.account.balance;
    const naked = book.previewOrder({ symbol: 'BTC-25DEC26-54000-P', side: 'sell', qty: 1 });
    expect(naked.ok).toBe(true);
    expect(naked.after!.definedRisk).toBe(true); // a short put's loss is bounded (at S = 0)
    expect(naked.after!.maxLossUsd).toBeCloseTo(-(2 * 54000 - 2 * 900), 6);
    const p = book.previewOrder({ symbol: 'BTC-25DEC26-50000-P', side: 'buy', qty: 1 });
    expect(p.fillPrice).toBe(650);
    expect(p.feeUsd).toBeCloseTo(book.fee(parseOption('BTC-25DEC26-50000-P')!, 1, 650), 9);
    // a put spread: the loss is capped at the strike gap minus the net credit
    expect(p.after!.maxLossUsd).toBeCloseTo(-(4000 - (900 - 650)), 6);
    expect(p.marketHours).toMatch(/24\/7/);
    expect(broker.account.balance).toBe(cash); // nothing happened
    expect(book.positions.get('BTC-25DEC26-50000-P')).toBeUndefined();
  });
  it('a net short call is undefined risk, and too little margin is refused in the preview', () => {
    const { book, set, spot } = setup(2_000);
    spot.set('BTCUSDT', 60000);
    set('BTC-25DEC26-80000-C', 300, 320);
    const p = book.previewOrder({ symbol: 'BTC-25DEC26-80000-C', side: 'sell', qty: 1 });
    expect(p.after?.definedRisk ?? false).toBe(false);
    expect(p.ok).toBe(false);
    expect(p.error).toMatch(/Insufficient margin/);
  });
});

describe('options book: proposed legs for what-ifs', () => {
  it('builds a proposed leg exactly like a held one, and reports what it cannot price', () => {
    const { book, set, spot } = setup();
    spot.set('BTCUSDT', 60000);
    set('BTC-25DEC26-50000-P', 600, 650);
    book.placeOrder({ symbol: 'BTC-25DEC26-50000-P', side: 'buy', qty: 1 });
    const held = book.riskLegs()[0];
    book.closePosition('BTC-25DEC26-50000-P');
    const { legs, unpriced } = book.proposedLegs([{ symbol: 'BTC-25DEC26-50000-P', qty: 1 }, { symbol: 'NOT-AN-OPTION', qty: 1 }, { symbol: 'BTC-25DEC26-50000-P', qty: 0 }]);
    expect(legs).toHaveLength(1);
    expect({ ...legs[0], symbol: held.symbol }).toEqual(held);
    expect(legs[0].symbol).toMatch(/proposed/);
    expect(unpriced).toEqual(['NOT-AN-OPTION', 'BTC-25DEC26-50000-P']);
    expect(book.positions.size).toBe(0);
  });
});

describe('options book: TCA and greeks attribution', () => {
  it('records the mid, spot and IV at each fill; TCA charges the half-spread paid plus fees', () => {
    const { book, set, spot } = setup();
    spot.set('BTCUSDT', 60000);
    set(BTC_C, 2900, 3000, undefined, 0.5);
    book.placeOrder({ symbol: BTC_C, side: 'buy', qty: 1 });
    const f = book.fills.at(-1)!;
    expect(f).toMatchObject({ mid: 2950, spot: 60000, iv: 0.5 });
    const t = book.tca();
    expect(t.fills).toBe(1);
    expect(t.spreadPaidUsd).toBeCloseTo(50, 9); // bought at 3000 vs 2950 mid
    expect(t.totalCostUsd).toBeCloseTo(50 + f.fee, 9);
    expect(t.costPctOfPremium).toBeCloseTo((50 + f.fee) / 3000, 9);
  });
  it('splits an open leg’s P&L into delta, gamma, vega, theta and a residual that adds back up', () => {
    const { book, set, spot } = setup();
    spot.set('BTCUSDT', 60000);
    set(BTC_C, 2900, 3000, undefined, 0.5);
    book.placeOrder({ symbol: BTC_C, side: 'buy', qty: 1 });
    spot.set('BTCUSDT', 62000);
    set(BTC_C, 4000, 4100, undefined, 0.55);
    const a = book.attribution();
    expect(a.missing).toEqual([]);
    const leg = a.legs[0];
    expect(leg.delta).toBeGreaterThan(0); // long call, spot up
    expect(leg.vega).toBeGreaterThan(0); // long vol, IV up
    expect(leg.gamma).toBeGreaterThan(0);
    expect(leg.delta + leg.gamma + leg.vega + leg.theta + leg.residual).toBeCloseTo(leg.pnl, 6);
    expect(leg.pnl).toBeCloseTo(4050 - 3000, 6);
  });
});

describe('options book: account rules', () => {
  const ruled = (maxRiskPct: number, requireStop = true) => {
    const s = setup(100_000);
    s.broker.account.settings = { ...s.broker.account.settings, rules: { enabled: true, requireStop, maxRiskPct, maxDailyLossPct: 0, maxTradesPerDay: 0, cooldownAfterLosses: 0, cooldownMinutes: 0 } };
    s.spot.set('BTCUSDT', 60000);
    s.set('BTC-25DEC26-54000-P', 900, 950);
    s.set('BTC-25DEC26-50000-P', 600, 650);
    s.set('BTC-25DEC26-80000-C', 300, 320);
    return s;
  };
  it('a naked short put whose max loss is above the per-trade limit is refused, in preview and on placement', () => {
    const { book } = ruled(0.05);
    const p = book.previewOrder({ symbol: 'BTC-25DEC26-54000-P', side: 'sell', qty: 1 });
    expect(p.ok).toBe(false);
    expect(p.error).toMatch(/per-trade limit/);
    expect(() => book.placeOrder({ symbol: 'BTC-25DEC26-54000-P', side: 'sell', qty: 1 })).toThrow(/per-trade limit/);
  });
  it('a short call (unlimited loss) is refused when stops are required; a defined-risk spread within the limit passes', () => {
    const { book } = ruled(0.05);
    expect(book.previewOrder({ symbol: 'BTC-25DEC26-80000-C', side: 'sell', qty: 1 }).error).toMatch(/unlimited loss/);
    // put spread: buy the wing first (risk falls), then sell the 54k: max loss 4000 - 250 credit = 3750 (3.75%)
    book.placeOrder({ symbol: 'BTC-25DEC26-50000-P', side: 'buy', qty: 1 });
    expect(book.previewOrder({ symbol: 'BTC-25DEC26-54000-P', side: 'sell', qty: 1 }).ok).toBe(true);
  });
  it('hedgeToRule finds the cheapest leg that brings a breached book inside the limit, and preview says where the rules leave it', () => {
    const { book, broker, set } = ruled(1);
    set('BTC-25DEC26-52000-P', 750, 800);
    book.placeOrder({ symbol: 'BTC-25DEC26-54000-P', side: 'sell', qty: 1 });
    broker.account.settings.rules!.maxRiskPct = 0.05;
    const contracts = ['BTC-25DEC26-54000-P', 'BTC-25DEC26-52000-P', 'BTC-25DEC26-50000-P', 'BTC-25DEC26-80000-C'].map((s) => parseOption(s)!);
    const h = book.hedgeToRule('BTCUSDT', contracts);
    expect(h.status!.within).toBe(false);
    expect(h.fixes.length).toBeGreaterThan(0);
    for (const f of h.fixes) expect(f.pctEquityAfter!).toBeLessThanOrEqual(0.05 + 1e-9);
    // ranked by cash out
    for (let i = 1; i < h.fixes.length; i++) expect(h.fixes[i].cashOutUsd).toBeGreaterThanOrEqual(h.fixes[i - 1].cashOutUsd);
    const p = book.previewOrder({ symbol: 'BTC-25DEC26-50000-P', side: 'buy', qty: 0.1 });
    expect(p.ruleAfter).toMatch(/STILL IN BREACH/);
    const q = book.previewOrder({ symbol: 'BTC-25DEC26-50000-P', side: 'buy', qty: 1 });
    expect(q.ruleAfter).toMatch(/within the rules/);
  });
  it('a package is judged on the final structure: a put spread typed short-leg-first passes, the naked short alone does not', () => {
    const { book } = ruled(0.05);
    // leg by leg the short is refused first
    expect(book.previewOrder({ symbol: 'BTC-25DEC26-54000-P', side: 'sell', qty: 1 }).ok).toBe(false);
    const legs = [
      { symbol: 'BTC-25DEC26-54000-P', side: 'sell' as const, qty: 1 },
      { symbol: 'BTC-25DEC26-50000-P', side: 'buy' as const, qty: 1 },
    ];
    const p = book.previewCombo(legs);
    expect(p.ok).toBe(true);
    expect(p.netPerPackageUsd).toBeCloseTo(650 - 900, 6);
    expect(p.structures![0].maxLossUsd).toBeCloseTo(-(4000 - 250), 6);
    expect(book.previewCombo([legs[0]]).error).toMatch(/per-trade limit/);
    // a net limit worse than the touch refuses (packages do not rest)
    expect(book.previewCombo(legs, -300).error).toMatch(/worse than your limit/);
    const r = book.placeCombo(legs);
    expect(r.orders.map((o) => o.side)).toEqual(['buy', 'sell']);
    expect(book.positions.size).toBe(2);
  });
  it('risk_hedge, the package preview and the rule use one max-loss basis (entry), and each also reports from marks', () => {
    const { book, broker, set } = ruled(1);
    set('BTC-25DEC26-52000-P', 750, 800);
    book.placeOrder({ symbol: 'BTC-25DEC26-54000-P', side: 'sell', qty: 1 });
    broker.account.settings.rules!.maxRiskPct = 0.03;
    const contracts = ['BTC-25DEC26-52000-P', 'BTC-25DEC26-50000-P'].map((x) => parseOption(x)!);
    const h = book.hedgeToRule('BTCUSDT', contracts, 10);
    const fix = [...h.fixes, ...((h as any).wings ?? [])].find((f: any) => f.legs.length === 1 && f.legs[0].symbol === 'BTC-25DEC26-52000-P' && f.legs[0].qty === 1);
    expect(fix).toBeTruthy();
    const p = book.previewCombo([{ symbol: 'BTC-25DEC26-52000-P', side: 'buy', qty: 1 }]);
    expect(p.structures![0].maxLossUsd).toBeCloseTo(fix.maxLossAfterUsd, 6);
    expect(p.structures![0].maxLossFromMarkUsd).not.toBeUndefined();
  });
  it('hedgeToRule finds rolls of a short leg (buy back, sell another strike) and labels fixes that flip the view', () => {
    const { book, broker, set } = ruled(1);
    set('BTC-25DEC26-60000-C', 3000, 3100);
    set('BTC-25DEC26-62000-C', 2300, 2400);
    set('BTC-25DEC26-68000-C', 900, 950);
    book.placeOrder({ symbol: 'BTC-25DEC26-60000-C', side: 'buy', qty: 1 });
    book.placeOrder({ symbol: 'BTC-25DEC26-68000-C', side: 'sell', qty: 1 });
    book.placeOrder({ symbol: 'BTC-25DEC26-54000-P', side: 'sell', qty: 1 });
    broker.account.settings.rules!.maxRiskPct = 0.02;
    const contracts = ['BTC-25DEC26-60000-C', 'BTC-25DEC26-62000-C', 'BTC-25DEC26-68000-C', 'BTC-25DEC26-54000-P', 'BTC-25DEC26-50000-P'].map((x) => parseOption(x)!);
    const h = book.hedgeToRule('BTCUSDT', contracts, 20);
    const roll = h.fixes.find((f: any) => f.legs.some((l: any) => l.symbol === 'BTC-25DEC26-62000-C' && l.side === 'sell') && f.legs.some((l: any) => l.symbol === 'BTC-25DEC26-68000-C' && l.side === 'buy'));
    expect(roll).toBeTruthy();
    for (const f of h.fixes as any[]) expect(typeof f.deltaAfter).toBe('number');
    // view-keeping fixes rank before view-flipping ones
    const firstFlip = (h.fixes as any[]).findIndex((f) => f.viewChange);
    if (firstFlip >= 0) expect((h.fixes as any[]).slice(firstFlip).every((f) => f.viewChange)).toBe(true);
    const b = book.hedgeToRule('BTCUSDT', contracts, 20, { minDelta: 0.3 });
    for (const k of ['fixes', 'closest', 'wings'] as const) for (const f of ((b as any)[k] ?? []) as any[]) expect(f.deltaAfter).toBeGreaterThanOrEqual(0.3 - 1e-9);
  });
  it('a held structure that breaches the current rules is reported (not closed)', () => {
    const { book, broker } = ruled(1);
    book.placeOrder({ symbol: 'BTC-25DEC26-54000-P', side: 'sell', qty: 1 });
    expect(book.ruleBreaches()).toEqual([]);
    broker.account.settings.rules!.maxRiskPct = 0.01;
    const b = book.ruleBreaches();
    expect(b).toHaveLength(1);
    expect(b[0].pctEquity).toBeGreaterThan(0.4);
    expect(book.positions.size).toBe(1);
  });
  it('closing a leg is always allowed, even a hedge', () => {
    const { book, broker } = ruled(0.05);
    book.placeOrder({ symbol: 'BTC-25DEC26-50000-P', side: 'buy', qty: 1 });
    book.placeOrder({ symbol: 'BTC-25DEC26-54000-P', side: 'sell', qty: 1 });
    broker.account.settings.rules!.maxRiskPct = 0.01; // tightened after the spread was on
    expect(() => book.closePosition('BTC-25DEC26-50000-P')).not.toThrow();
  });
});

describe('netOptionLegs', () => {
  it('nets a proposed buy-back against the held short so the leg drops out', async () => {
    const { netOptionLegs } = await import('../src/options-book.ts');
    const leg = (symbol: string, units: number) => ({ symbol, underlying: 'BTCUSDT', type: 'put', strike: 54000, T: 0.1, units, S: 60000, sigma: 0.5, r: 0, style: 'crypto' }) as any;
    const n = netOptionLegs([leg('BTC-25DEC26-54000-P', -1), leg('BTC-25DEC26-60000-C', 1)], [leg('BTC-25DEC26-54000-P (proposed)', 1), leg('BTC-25DEC26-64000-C (proposed)', -1)]);
    expect(n.legs.map((l) => l.symbol).sort()).toEqual(['BTC-25DEC26-60000-C', 'BTC-25DEC26-64000-C']);
    expect(n.changes.find((c) => c.symbol === 'BTC-25DEC26-54000-P')).toMatchObject({ held: -1, proposed: 1, after: 0, closed: true });
  });
});
