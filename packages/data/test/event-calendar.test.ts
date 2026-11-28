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
    for (const kind of ['cpi', 'employment', 'pce', 'gdp', 'fomc', 'earnings', 'ex-dividend', 'crypto-expiry']) expect(result.events.some((e) => e.kind === kind)).toBe(true);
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
});
