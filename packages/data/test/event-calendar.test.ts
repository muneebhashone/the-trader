import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetYahooSession } from '../src/derivatives.ts';
import { eventCalendar, parseBeaSchedule } from '../src/event-calendar.ts';

const t = (s: string) => Date.parse(s) / 1000;
const ics = `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART;TZID=America/New_York:20261210T083000\r\nSUMMARY:Consumer Price Index\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nDTSTART:20261204T133000Z\r\nSUMMARY:Employment Situation\r\nEND:VEVENT\r\nEND:VCALENDAR`;
const bea = `<th>Year 2026</th><tr><td><div class="release-date">December 23</div><small class="text-muted">8:30 AM</small></td><td class="release-title views-field">Personal Income and Outlays, November 2026</td></tr><tr><td><div class="release-date">December 23</div><small class="text-muted">8:30 AM</small></td><td class="release-title views-field">GDP (Third Estimate), 3rd Quarter 2026</td></tr>`;
const from = t('2026-12-01T00:00:00Z'), to = t('2026-12-31T23:59:59Z');
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-29T00:00:00Z')); });
afterEach(() => { _resetYahooSession(); vi.useRealTimers(); });

describe('eventCalendar', () => {
  it('parses BEA table release dates in Eastern time', () => {
    expect(parseBeaSchedule(bea, 'BEA').map((x) => [x.kind, x.time])).toEqual([['pce', t('2026-12-23T13:30:00Z')], ['gdp', t('2026-12-23T13:30:00Z')]]);
  });
  it('combines BLS, BEA, Yahoo earnings and dividends, FOMC and Deribit with coverage', async () => {
    const seen: { url: string; init?: RequestInit }[] = [];
    const f = async (url: string, init?: RequestInit) => {
      seen.push({ url, init });
      if (url.includes('bls.ics')) return new Response(ics);
      if (url.includes('bea.gov')) return new Response(bea);
      if (url.includes('fc.yahoo')) return new Response('', { headers: { 'set-cookie': 'A=test; Path=/' } });
      if (url.includes('getcrumb')) return new Response('crumb');
      if (url.includes('quoteSummary')) return Response.json({ quoteSummary: { result: [{ calendarEvents: { earnings: { earningsDate: [{ raw: t('2026-12-09T21:00:00Z') }] } } }], error: null } });
      if (url.includes('/chart/')) return Response.json({ chart: { result: [{ events: { dividends: { a: { date: t('2026-03-15T00:00:00Z'), amount: 1 }, b: { date: t('2026-06-15T00:00:00Z'), amount: 1 }, c: { date: t('2026-09-15T00:00:00Z'), amount: 1 } } } }], error: null } });
      return new Response('not found', { status: 404 });
    };
    const result = await eventCalendar({ from, to, symbols: ['AAPL', 'BTCUSDT'] }, f);
    for (const kind of ['cpi', 'employment', 'pce', 'gdp', 'fomc', 'boj', 'ecb', 'boe', 'earnings', 'ex-dividend', 'crypto-expiry']) expect(result.events.some((e) => e.kind === kind)).toBe(true);
    expect(result.events.find((e) => e.kind === 'earnings')).toMatchObject({ symbol: 'AAPL', time: t('2026-12-09T21:00:00Z'), estimated: true });
    expect(result.events.find((e) => e.kind === 'crypto-expiry')?.time).toBe(t('2026-12-25T08:00:00Z'));
    expect(result.coverage.find((c) => c.source.includes('bls.ics'))?.status).toBe('answered');
    expect((seen.find((x) => x.url.includes('bls.ics'))?.init?.headers as Record<string, string>)['User-Agent']).toContain('Mozilla/5.0');
    expect(result.warnings).toEqual([]);
  });
  it('reports outages and uses only labelled dated fallbacks', async () => {
    const f = async () => new Response('denied', { status: 403 });
    const result = await eventCalendar({ from, to, symbols: ['MSFT'] }, f);
    expect(result.events.some((e) => e.kind === 'cpi' && e.asOf && e.source.includes('fallback'))).toBe(true);
    expect(result.events.some((e) => e.kind === 'gdp' && e.asOf && e.source.includes('fallback'))).toBe(true);
    expect(result.events.some((e) => e.kind === 'earnings')).toBe(false);
    expect(result.warnings.join(' ')).toContain('BLS calendar unavailable');
    expect(result.warnings.join(' ')).toContain('Yahoo earnings MSFT unavailable');
    expect(result.warnings.join(' ')).toContain('Yahoo dividends MSFT unavailable');
    expect(result.coverage.some((c) => c.status === 'unavailable')).toBe(true);
  });
  it('adds BoJ, ECB and BoE decision days as dated fallbacks, on the published clocks', async () => {
    const f = async (url: string) => {
      if (url.includes('bls.ics')) return new Response(ics);
      if (url.includes('bea.gov')) return new Response(bea);
      return new Response('no', { status: 404 });
    };
    const dec = await eventCalendar({ from, to, symbols: [] }, f);
    const bank = (kind: string) => dec.events.filter((e) => e.kind === kind);
    expect(bank('boj').map((e) => e.time)).toEqual([t('2026-12-18T00:00:00Z')]);
    expect(bank('ecb').map((e) => e.time)).toEqual([t('2026-12-17T13:15:00Z')]);
    expect(bank('boe').map((e) => e.time)).toEqual([t('2026-12-17T12:00:00Z')]);
    for (const e of [...bank('boj'), ...bank('ecb'), ...bank('boe')]) {
      expect(e.title).toContain('(dated fallback)');
      expect(e.source).toContain('(dated fallback, as of 2026-11-29)');
      expect(e.asOf).toBe('2026-11-29');
      expect(e.estimated).toBe(false);
      expect(e.importance).toBe('high');
    }
    expect(dec.coverage.find((c) => c.source.includes('boj.or.jp'))).toMatchObject({ status: 'fallback' });
    expect(dec.coverage.find((c) => c.source.includes('ecb.europa.eu'))).toMatchObject({ status: 'fallback' });
    expect(dec.coverage.find((c) => c.source.includes('bankofengland.co.uk'))).toMatchObject({ status: 'fallback' });
    expect(dec.warnings).toEqual([]);

    const july = await eventCalendar({ from: t('2026-07-01T00:00:00Z'), to: t('2026-07-31T23:59:59Z'), symbols: [] }, f);
    expect(july.events.find((e) => e.kind === 'boe')?.time).toBe(t('2026-07-30T11:00:00Z'));
    expect(july.events.find((e) => e.kind === 'boe')?.title).toContain('Monetary Policy Report');
    expect(july.events.find((e) => e.kind === 'ecb')?.time).toBe(t('2026-07-23T12:15:00Z'));
    expect(july.events.find((e) => e.kind === 'boj')?.time).toBe(t('2026-07-31T00:00:00Z'));

    const onTheDay = await eventCalendar({ from: t('2026-12-18T12:00:00Z'), to: t('2026-12-18T23:00:00Z'), symbols: [] }, f);
    expect(onTheDay.events.some((e) => e.kind === 'boj')).toBe(true);
    expect(onTheDay.events.some((e) => e.kind === 'ecb' || e.kind === 'boe')).toBe(false);

    const early = await eventCalendar({ from: t('2025-01-01T00:00:00Z'), to: t('2025-01-31T23:59:59Z'), symbols: [] }, f);
    expect(early.events.some((e) => e.kind === 'boj' || e.kind === 'ecb' || e.kind === 'boe')).toBe(false);
    const warn = early.warnings.join(' ');
    expect(warn).toContain('BoJ fallback does not cover');
    expect(warn).toContain('ECB fallback does not cover');
    expect(warn).toContain('BoE fallback does not cover');
  });
});
