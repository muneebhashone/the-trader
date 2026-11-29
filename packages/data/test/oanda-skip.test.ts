import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveInstrument } from '@trader/shared';
import { MarketHub, OandaProvider } from '@trader/data';

afterEach(() => vi.unstubAllGlobals());

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('OANDA skips instruments the venue does not offer', () => {
  it('prices the pairs it lists and reports the rest once, without marking the feed down', async () => {
    const calls: string[] = [];
    const logs: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      const u = String(url);
      calls.push(u);
      if (u.endsWith('/v3/accounts')) return json({ accounts: [{ id: '001' }] });
      if (u.includes('/instruments')) return json({ instruments: [{ name: 'EUR_USD', financing: { longRate: '0.01', shortRate: '-0.02', financingDaysOfWeek: [{ dayOfWeek: 'WEDNESDAY', daysCharged: 1 }] } }] });
      if (u.includes('/pricing')) return json({ prices: [{ instrument: 'EUR_USD', bids: [{ price: '1.1' }], asks: [{ price: '1.1002' }], time: '1700000000' }] });
      return new Response('no', { status: 404 });
    });
    const hub = new MarketHub({ oandaToken: 'tok', noStreams: true, noTradingView: true, log: (m) => logs.push(m) });
    const oanda = hub.providers.forex.find((p) => p.id === 'oanda') as OandaProvider;
    const eur = resolveInstrument('EURUSD');
    const pkr = resolveInstrument('USDPKR');
    const nzd = resolveInstrument('NZDCHF');
    expect(oanda.canServe(eur)).toBe(true);
    expect(oanda.canServe(pkr)).toBe(false);
    expect(oanda.canServe(nzd)).toBe(true);

    const quotes = await oanda.fetchQuotes([eur, pkr]);
    expect(quotes.map((q) => q.symbol)).toEqual(['EURUSD']);
    expect(quotes[0]?.bid).toBeCloseTo(1.1);
    expect(calls.some((u) => u.includes('USD_PKR'))).toBe(false);
    expect(calls.some((u) => u.includes('/pricing') && u.includes('EUR_USD'))).toBe(true);
    expect(oanda.canServe(eur)).toBe(true);
    expect(oanda.canServe(nzd)).toBe(false);
    expect(oanda.unavailableReason(pkr)?.detail).toBe('USDPKR (USD_PKR is not offered)');

    expect(hub.status().unavailable).toBeUndefined();
    hub.setWanted(['USDPKR', 'EURUSD']);
    const status = hub.status();
    expect(status.unavailable).toEqual([{ source: 'oanda', status: 'unavailable', detail: 'USDPKR (USD_PKR is not offered)' }]);
    expect(status.providers.oanda?.ok).toBe(true);
    hub.status();
    expect(logs.filter((l) => l.includes('USDPKR'))).toEqual(['[data] oanda unavailable: USDPKR (USD_PKR is not offered)']);

    const rates = await oanda.financingRates();
    expect(rates.get('EUR_USD')?.long).toBeCloseTo(0.01);
    expect(calls.filter((u) => u.includes('/instruments'))).toHaveLength(1);
  });

  it('still skips USD_PKR when the catalog request fails, and retries that catalog later', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      const u = String(url);
      calls.push(u);
      if (u.endsWith('/v3/accounts')) return json({ accounts: [{ id: '001' }] });
      if (u.includes('/instruments')) return new Response('down', { status: 500 });
      if (u.includes('/pricing')) return json({ prices: [{ instrument: 'EUR_USD', bids: [{ price: '1.1' }], asks: [{ price: '1.2' }], time: '1' }] });
      return new Response('no', { status: 404 });
    });
    const oanda = new OandaProvider('tok');
    const quotes = await oanda.fetchQuotes([resolveInstrument('EURUSD'), resolveInstrument('USDPKR')]);
    expect(quotes).toHaveLength(1);
    expect(calls.some((u) => u.includes('USD_PKR'))).toBe(false);
    expect(oanda.canServe(resolveInstrument('NZDCHF'))).toBe(true);
    await oanda.fetchQuotes([resolveInstrument('EURUSD')]);
    expect(calls.filter((u) => u.includes('/instruments'))).toHaveLength(2);
  });
});
