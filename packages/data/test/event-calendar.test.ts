import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetYahooSession } from '../src/derivatives.ts';
import { _resetEventCaches, _setFredRetryMs, _setFredSleep, parseIsmCalendar, deribitEffectiveSeconds, deribitExpirySeconds, deribitTenor, eventCalendar, parseBeaSchedule, parseBoeCalendar, parseBojCalendar, parseDeribitAnnouncements, parseDeribitInstruments, parseEcbCalendar, parseFomcCalendar, parseFredCalendarPage, parseFredReleaseDates, parseTokenUnlocks, staticMacroInstants } from '../src/event-calendar.ts';

const t = (s: string) => Date.parse(s) / 1000;
const ics = `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART;TZID=America/New_York:20261210T083000\r\nSUMMARY:Consumer Price Index\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nDTSTART:20261204T133000Z\r\nSUMMARY:Employment Situation\r\nEND:VEVENT\r\nEND:VCALENDAR`;
const bea = `<th>Year 2026</th><tr><td><div class="release-date">December 23</div><small class="text-muted">8:30 AM</small></td><td class="release-title views-field">Personal Income and Outlays, November 2026</td></tr><tr><td><div class="release-date">December 23</div><small class="text-muted">8:30 AM</small></td><td class="release-title views-field">GDP (Third Estimate), 3rd Quarter 2026</td></tr>`;
const from = t('2026-12-01T00:00:00Z'), to = t('2026-12-31T23:59:59Z');
const OPEC_WARN = 'OPEC fallback does not cover the entire requested period.';
const ANN_WARN = 'Deribit announcements unavailable: HTTP 404.';
const UNLOCK_WARN = 'Token unlocks unavailable: HTTP 404.';
const OFFLINE_WARNINGS = [OPEC_WARN, 'Treasury auctions not covered: HTTP 404.', ANN_WARN, UNLOCK_WARN, 'JOLTS not covered: HTTP 404.'];
let fredKey: string | undefined;
beforeEach(() => {
  fredKey = process.env.FRED_API_KEY;
  delete process.env.FRED_API_KEY;
  _resetEventCaches();
  _setFredRetryMs(0);
  _setFredSleep(async () => {});
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-29T00:00:00Z'));
});
afterEach(() => {
  if (fredKey === undefined) delete process.env.FRED_API_KEY;
  else process.env.FRED_API_KEY = fredKey;
  _resetEventCaches();
  _setFredRetryMs(400);
  _setFredSleep((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  _resetYahooSession();
  vi.useRealTimers();
});
const fredPage = (rows: string) => `<table><tr><td><a href="/release?rid=50">Employment Situation</a></td></tr>${rows}</table><p>All times are US Central Time.</p>`;
const FED_HTML = `<h4><a id="y2026">2026 FOMC Meetings</a></h4>
  <div class="fomc-meeting__month"><strong>November</strong></div><div class="fomc-meeting__date">1-2</div>
  <div class="fomc-meeting__month"><strong>December</strong></div><div class="fomc-meeting__date">8-9*</div>
  <a href="/x">Statement on Longer-Run Goals and Monetary Policy Strategy</a>
  <h4><a id="y2027">2027 FOMC Meetings</a></h4>
  <div class="fomc-meeting__month"><strong>January</strong></div><div class="fomc-meeting__date">26-27</div>
  <div class="fomc-meeting__month"><strong>August</strong></div><div class="fomc-meeting__date">22 (notation vote)</div>
  <div class="fomc-meeting__month"><strong>October</strong></div><div class="fomc-meeting__date">26-27</div>
  <p>Monetary Policy Strategy Meeting</p>
  <p>Note: A two-day meeting is scheduled for January 25-26, 2028.</p>`;
const ECB_HTML = `<h1>Governing Council</h1><dl>
  <dt>02/11/2026</dt><dd>Governing Council of the ECB: monetary policy meeting in Frankfurt (Day 2), followed by press conference</dd>
  <dt>16/12/2026</dt><dd>Governing Council of the ECB: monetary policy meeting in Frankfurt (Day 1)</dd>
  <dt>17/12/2026</dt><dd>Governing Council of the ECB: monetary policy meeting in Frankfurt (Day 2), followed by press conference</dd>
  <dt>18/12/2026</dt><dd>Governing Council of the ECB: non-monetary policy meeting (virtual)</dd>
  <dt>21/01/2027</dt><dd>Governing Council of the ECB: monetary policy meeting in Frankfurt (Day 2), followed by press conference</dd>
  </dl>`;
const BOJ_HTML = `<p>Date of MPM</p><h2 id="p2026">2026</h2><table>
  <tr><td>Nov. 1 (Sun.), 2 (Mon.)</td><td>Nov. 2 (Mon.)</td></tr>
  <tr><td>Dec. 17 (Thurs.), 18 (Fri.)</td></tr></table>
  <h2 id="p2027">2027</h2><table><tr><td>Jan. 21 (Thurs.), 22 (Fri.)</td></tr></table>`;
const BOE_HTML = `<p>Monetary Policy Committee</p><h2>2026 confirmed dates</h2><table>
  <tr><td>Monday 2 November</td><td>minutes</td></tr>
  <tr><td>Thursday 17 December</td><td>minutes</td></tr></table>
  <h2>2027 confirmed dates</h2><table><tr><td>Thursday&nbsp;4 February</td><td>Monetary Policy Report</td></tr></table>`;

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
    expect(result.events.find((e) => e.kind === 'earnings')).toMatchObject({ symbol: 'AAPL', time: t('2026-12-09T21:00:00Z'), estimated: true, iso: '2026-12-09T21:00:00.000Z', local: '2026-12-09 16:00 America/New_York', inDays: 10.88 });
    expect(result.events.find((e) => e.kind === 'cpi')).toMatchObject({ iso: '2026-12-10T13:30:00.000Z', local: '2026-12-10 08:30 America/New_York', inDays: 11.56 });
    expect(result.events.find((e) => e.kind === 'employment')).toMatchObject({ iso: '2026-12-04T13:30:00.000Z', local: '2026-12-04 08:30 America/New_York', inDays: 5.56 });
    expect(result.events.find((e) => e.kind === 'crypto-expiry')).toMatchObject({ time: t('2026-12-25T08:00:00Z'), iso: '2026-12-25T08:00:00.000Z', local: '2026-12-25 08:00 UTC' });
    expect(result.events.find((e) => e.kind === 'crypto-expiry')?.time).toBe(t('2026-12-25T08:00:00Z'));
    expect(result.events.find((e) => e.kind === 'crypto-expiry')?.estimated).toBe(true);
    expect(result.coverage.find((c) => c.source.includes('get_instruments'))?.status).toBe('fallback');
    expect(result.coverage.find((c) => c.source.includes('bls.ics'))?.status).toBe('answered');
    expect((seen.find((x) => x.url.includes('bls.ics'))?.init?.headers as Record<string, string>)['User-Agent']).toContain('Mozilla/5.0');
    expect(result.warnings).toEqual(OFFLINE_WARNINGS);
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
    expect(bank('boj').map((e) => e.time)).toEqual([t('2026-12-18T03:00:00Z')]);
    expect(bank('boj')[0].title).toContain('decision usually around midday Tokyo, no fixed time');
    expect(bank('boj')[0].estimated).toBe(true);
    expect(bank('ecb').map((e) => e.time)).toEqual([t('2026-12-17T13:15:00Z')]);
    expect(bank('boe').map((e) => e.time)).toEqual([t('2026-12-17T12:00:00Z')]);
    for (const e of [...bank('boj'), ...bank('ecb'), ...bank('boe')]) {
      expect(e.title).toContain('(dated fallback)');
      expect(e.source).toContain('(dated fallback, as of 2026-11-29)');
      expect(e.asOf).toBe('2026-11-29');
      expect(e.importance).toBe('high');
    }
    for (const e of [...bank('ecb'), ...bank('boe')]) expect(e.estimated).toBe(false);
    expect(dec.coverage.find((c) => c.source.includes('boj.or.jp'))).toMatchObject({ status: 'fallback' });
    expect(dec.coverage.find((c) => c.source.includes('ecb.europa.eu'))).toMatchObject({ status: 'fallback' });
    expect(dec.coverage.find((c) => c.source.includes('bankofengland.co.uk'))).toMatchObject({ status: 'fallback' });
    expect(dec.warnings).toEqual(OFFLINE_WARNINGS);

    const july = await eventCalendar({ from: t('2026-07-01T00:00:00Z'), to: t('2026-07-31T23:59:59Z'), symbols: [] }, f);
    expect(july.events.find((e) => e.kind === 'boe')?.time).toBe(t('2026-07-30T11:00:00Z'));
    expect(july.events.find((e) => e.kind === 'boe')?.title).toContain('Monetary Policy Report');
    expect(july.events.find((e) => e.kind === 'ecb')?.time).toBe(t('2026-07-23T12:15:00Z'));
    expect(july.events.find((e) => e.kind === 'boj')?.time).toBe(t('2026-07-31T03:00:00Z'));

    const onTheDay = await eventCalendar({ from: t('2026-12-18T12:00:00Z'), to: t('2026-12-18T23:00:00Z'), symbols: [] }, f);
    expect(onTheDay.events.some((e) => e.kind === 'boj')).toBe(true);
    expect(onTheDay.events.some((e) => e.kind === 'ecb' || e.kind === 'boe')).toBe(false);

    const early = await eventCalendar({ from: t('2025-01-01T00:00:00Z'), to: t('2025-01-31T23:59:59Z'), symbols: [] }, f);
    expect(early.events.some((e) => e.kind === 'boj' || e.kind === 'ecb' || e.kind === 'boe')).toBe(false);
    const warn = early.warnings.join(' ');
    expect(warn).toContain('BoJ fallback does not cover');
    expect(warn).toContain('ECB fallback does not cover');
    expect(warn).toContain('BoE fallback does not cover');

    const june = await eventCalendar({ from: t('2026-06-01T00:00:00Z'), to: t('2026-06-30T23:59:59Z'), symbols: [] }, f);
    const opec = june.events.filter((e) => e.kind === 'opec');
    expect(opec.map((e) => e.time)).toEqual([t('2026-06-07T00:00:00Z')]);
    expect(opec[0].estimated).toBe(false);
    expect(opec[0].title).toContain('41st');
    expect(june.events.some((e) => /JMMC/i.test(e.title))).toBe(false);
    expect(june.coverage.find((c) => c.source.includes('opec.org'))?.detail).toMatch(/every two months/);
  });

  it('uses Deribit public/get_instruments expiries, and the last-Friday estimate only when that call fails', async () => {
    const dec25 = Date.parse('2026-12-25T08:00:00Z');
    const dec4 = Date.parse('2026-12-04T08:00:00Z');
    const nov27 = Date.parse('2026-11-27T08:00:00Z');
    const row = (name: string, kind: string, period: string, ts: number) => ({ instrument_name: name, kind, settlement_period: period, expiration_timestamp: ts });
    const live = async (url: string, init?: RequestInit) => {
      const ua = (init?.headers as Record<string, string> | undefined)?.['User-Agent'] ?? '';
      if (!url.includes('get_instruments')) return new Response('no', { status: 404 });
      expect(ua).toContain('Mozilla/5.0');
      expect(url).not.toMatch(/api_key|apiKey/i);
      const q = new URL(url);
      const currency = q.searchParams.get('currency');
      const kind = q.searchParams.get('kind');
      if (currency === 'BTC' && kind === 'option') return Response.json({ result: [
        row('BTC-25DEC26-100000-C', 'option', 'month', dec25),
        row('BTC-4DEC26-100000-C', 'option', 'week', dec4),
        row('BTC-27NOV26-100000-C', 'option', 'month', nov27 * 1e6),
        row('BTC-PERPETUAL', 'future', 'perpetual', dec25),
      ] });
      if (currency === 'BTC' && kind === 'future') return Response.json({ result: [
        row('BTC-25DEC26', 'future', 'month', dec25),
        row('BTC-PERPETUAL', 'future', 'perpetual', 0),
      ] });
      if (currency === 'ETH' && kind === 'option') return Response.json({ result: [row('ETH-27NOV26-3000-C', 'option', 'month', nov27)] });
      if (currency === 'ETH' && kind === 'future') return Response.json({ result: [] });
      return new Response('no', { status: 404 });
    };
    const span = { from: t('2026-11-01T00:00:00Z'), to: t('2026-12-31T23:59:59Z') };
    const listed = await eventCalendar({ ...span, symbols: ['BTCUSDT', 'ETHUSD'] }, live);
    const expiry = listed.events.filter((e) => e.kind === 'crypto-expiry');
    expect(expiry.map((e) => [e.symbol, e.time, e.title, e.estimated])).toEqual([
      ['BTC', t('2026-11-27T08:00:00Z'), 'Deribit BTC monthly option expiry', false],
      ['ETH', t('2026-11-27T08:00:00Z'), 'Deribit ETH monthly option expiry', false],
      ['BTC', t('2026-12-04T08:00:00Z'), 'Deribit BTC weekly option expiry', false],
      ['BTC', t('2026-12-25T08:00:00Z'), 'Deribit BTC quarterly option and futures expiry', false],
    ]);
    expect(listed.coverage.find((c) => c.source.endsWith('currency=BTC'))).toMatchObject({ status: 'answered' });
    expect(listed.coverage.find((c) => c.source.endsWith('currency=BTC'))?.detail).toContain('public/get_instruments listed 1 quarterly, 1 weekly, 1 monthly');
    expect(listed.coverage.find((c) => c.source.endsWith('currency=ETH'))?.detail).toContain('public/get_instruments listed 1 monthly');

    const partial = await eventCalendar({ ...span, symbols: ['BTCUSDT'] }, async (url: string) => {
      if (!url.includes('get_instruments')) return new Response('no', { status: 404 });
      if (url.includes('kind=future')) return new Response('no', { status: 500 });
      return Response.json({ result: [row('BTC-25DEC26-100000-C', 'option', 'month', dec25)] });
    });
    const one = partial.events.filter((e) => e.kind === 'crypto-expiry');
    expect(one.map((e) => e.title)).toEqual(['Deribit BTC quarterly option expiry']);
    expect(one[0].estimated).toBe(false);
    expect(partial.coverage.find((c) => c.source.includes('get_instruments'))).toMatchObject({ status: 'answered' });
    expect(partial.coverage.find((c) => c.source.includes('get_instruments'))?.detail).toContain('future: HTTP 500');

    const empty = await eventCalendar({ from, to, symbols: ['BTCUSDT'] }, async (url: string) => {
      if (url.includes('get_instruments')) return Response.json({ result: [] });
      return new Response('no', { status: 404 });
    });
    expect(empty.events.some((e) => e.kind === 'crypto-expiry')).toBe(false);
    expect(empty.coverage.find((c) => c.source.includes('get_instruments'))).toMatchObject({ status: 'answered' });
    expect(empty.coverage.find((c) => c.source.includes('get_instruments'))?.detail).toContain('no dated expiries in the window');

    const down = await eventCalendar({ from, to, symbols: ['BTCUSDT'] }, async (url: string) => {
      if (url.includes('get_instruments')) return new Response('no', { status: 503 });
      return new Response('no', { status: 404 });
    });
    const estimated = down.events.filter((e) => e.kind === 'crypto-expiry');
    expect(estimated.map((e) => [e.time, e.estimated])).toEqual([[t('2026-12-25T08:00:00Z'), true]]);
    expect(estimated[0].title).toContain('monthly and quarterly');
    expect(estimated[0].source).toContain('support.deribit.com');
    const fb = down.coverage.find((c) => c.source.includes('get_instruments'));
    expect(fb?.status).toBe('fallback');
    expect(fb?.detail).toContain('last-Friday estimate');
    expect(fb?.detail).toContain('HTTP 503');
  });

  it('tries the FRED API, then the public release calendar, before the dated BLS and BEA snapshot', async () => {
    const KEY = 'fred-key-should-not-leak-zzzz';
    const dates: Record<string, string> = { '10': '2026-12-10', '50': '2026-12-04', '53': '2026-12-23', '54': '2026-12-23', '192': '2026-12-01' };
    const pageFor = (id: string) => fredPage(`<tr><td>Thursday December ${dates[id].slice(8)}, 2026 9:00 am <a href="/release?rid=${id}">Release</a></td></tr>`);
    const macro = (result: Awaited<ReturnType<typeof eventCalendar>>, kind: string) => result.events.find((e) => e.kind === kind && e.title.includes('(FRED)'));

    process.env.FRED_API_KEY = KEY;
    const apiSeen: string[] = [];
    const viaApi = await eventCalendar({ from, to, symbols: [] }, async (url: string) => {
      apiSeen.push(url);
      if (url.includes('api.stlouisfed.org')) {
        const id = new URL(url).searchParams.get('release_id') ?? '';
        return Response.json({ release_dates: [{ release_id: Number(id), date: dates[id] }] });
      }
      return new Response('no', { status: 403 });
    });
    expect(apiSeen.some((u) => u.includes('api.stlouisfed.org') && u.includes(`api_key=${KEY}`))).toBe(true);
    expect(apiSeen.some((u) => u.includes('fred.stlouisfed.org/releases/calendar'))).toBe(false);
    expect(JSON.stringify(viaApi)).not.toContain(KEY);
    expect(viaApi.coverage.find((c) => c.source.includes('api.stlouisfed.org'))?.detail).toBe('FRED API (FRED_API_KEY) answered for Consumer Price Index, Employment Situation, Gross Domestic Product, Personal Income and Outlays, Job Openings and Labor Turnover Survey (JOLTS).');
    expect(macro(viaApi, 'cpi')).toMatchObject({ time: t('2026-12-10T13:30:00Z'), estimated: false, source: expect.stringContaining('8:30 America/New_York') });
    expect(macro(viaApi, 'employment')?.time).toBe(t('2026-12-04T13:30:00Z'));
    expect(viaApi.events.filter((e) => e.kind === 'cpi' || e.kind === 'gdp').every((e) => e.asOf === undefined)).toBe(true);
    expect(viaApi.coverage.find((c) => c.source.includes('bls.ics'))?.status).toBe('unavailable');
    expect(viaApi.warnings.join(' ')).toContain('BLS calendar unavailable');

    delete process.env.FRED_API_KEY;
    const pageSeen: string[] = [];
    const viaPage = await eventCalendar({ from, to, symbols: [] }, async (url: string) => {
      pageSeen.push(url);
      if (url.includes('fred.stlouisfed.org/releases/calendar')) return new Response(pageFor(new URL(url).searchParams.get('rid') ?? ''));
      return new Response('no', { status: 403 });
    });
    expect(pageSeen.some((u) => u.includes('api.stlouisfed.org'))).toBe(false);
    expect(viaPage.coverage.find((c) => c.source.includes('fred.stlouisfed.org/releases/calendar'))?.detail).toBe('FRED public release calendar page answered for Consumer Price Index, Employment Situation, Gross Domestic Product, Personal Income and Outlays, Job Openings and Labor Turnover Survey (JOLTS).');
    expect(macro(viaPage, 'cpi')).toMatchObject({ time: t('2026-12-10T15:00:00Z'), estimated: false, source: expect.stringContaining('US Central Time'), iso: '2026-12-10T15:00:00.000Z', local: '2026-12-10 09:00 America/Chicago' });
    expect(macro(viaPage, 'employment')?.time).toBe(t('2026-12-04T15:00:00Z'));
    expect(viaPage.events.some((e) => e.asOf && (e.kind === 'cpi' || e.kind === 'employment' || e.kind === 'pce' || e.kind === 'gdp'))).toBe(false);

    process.env.FRED_API_KEY = KEY;
    const both: string[] = [];
    const viaPageAfterApi = await eventCalendar({ from, to, symbols: [] }, async (url: string) => {
      both.push(url);
      if (url.includes('api.stlouisfed.org')) return new Response('no', { status: 500 });
      if (url.includes('fred.stlouisfed.org/releases/calendar')) return new Response(pageFor(new URL(url).searchParams.get('rid') ?? ''));
      return new Response('no', { status: 403 });
    });
    expect(both.some((u) => u.includes(`api_key=${KEY}`))).toBe(true);
    expect(both.some((u) => u.includes('fred.stlouisfed.org/releases/calendar'))).toBe(true);
    expect(JSON.stringify(viaPageAfterApi)).not.toContain(KEY);
    expect(viaPageAfterApi.coverage.some((c) => c.detail?.includes('FRED API (FRED_API_KEY) answered'))).toBe(false);
    expect(viaPageAfterApi.coverage.find((c) => c.detail?.includes('FRED public release calendar page answered'))?.status).toBe('answered');
    expect(macro(viaPageAfterApi, 'cpi')?.time).toBe(t('2026-12-10T15:00:00Z'));

    _resetEventCaches();
    const blocked = await eventCalendar({ from, to, symbols: [] }, async (url: string) => {
      if (url.includes('api.stlouisfed.org') || url.includes('fred.stlouisfed.org')) throw new Error(`rejected ${KEY}`);
      return new Response('no', { status: 403 });
    });
    expect(JSON.stringify(blocked)).not.toContain(KEY);
    expect(blocked.coverage.find((c) => c.status === 'unavailable' && c.detail?.includes('FRED did not answer'))?.detail).toContain('FRED_API_KEY');
    expect(blocked.events.some((e) => e.kind === 'cpi' && e.asOf === '2026-11-29' && e.source.includes('fallback'))).toBe(true);
    expect(blocked.events.some((e) => e.kind === 'gdp' && e.asOf === '2026-11-29' && e.source.includes('fallback'))).toBe(true);
    expect(blocked.coverage.find((c) => c.source.includes('bls.ics'))?.status).toBe('fallback');
    expect(blocked.warnings.join(' ')).toContain('BLS calendar unavailable');
    delete process.env.FRED_API_KEY;
  });

  it('puts the FOMC statement at 14:00 New York and the press conference at 14:30, except the strategy meeting', async () => {
    const f = async () => new Response('no', { status: 404 });
    const dec = await eventCalendar({ from, to, symbols: [] }, f);
    const decFomc = dec.events.filter((e) => e.kind === 'fomc');
    expect(decFomc.map((e) => [e.time, e.title, e.estimated])).toEqual([
      [t('2026-12-09T19:00:00Z'), 'FOMC statement (second day, 14:00 America/New_York)', false],
      [t('2026-12-09T19:30:00Z'), 'FOMC press conference (second day, 14:30 America/New_York)', false],
    ]);
    expect(decFomc[0]).toMatchObject({ iso: '2026-12-09T19:00:00.000Z', local: '2026-12-09 14:00 America/New_York', inDays: 10.79 });
    expect(staticMacroInstants().some((e) => e.id === 'fomc' && e.time === t('2026-12-09T19:00:00Z'))).toBe(true);
    expect(decFomc.every((e) => e.asOf === '2026-11-29')).toBe(true);

    const july = await eventCalendar({ from: t('2026-07-01T00:00:00Z'), to: t('2026-07-31T23:59:59Z'), symbols: [] }, f);
    expect(july.events.filter((e) => e.kind === 'fomc').map((e) => e.time)).toEqual([t('2026-07-29T18:00:00Z'), t('2026-07-29T18:30:00Z')]);

    const strategy = await eventCalendar({ from: t('2027-10-01T00:00:00Z'), to: t('2027-10-31T23:59:59Z'), symbols: [] }, f);
    const meeting = strategy.events.filter((e) => e.kind === 'fomc');
    expect(meeting).toHaveLength(1);
    expect(meeting[0].time).toBe(t('2027-10-27T00:00:00Z'));
    expect(meeting[0]).toMatchObject({ iso: '2027-10-27T00:00:00.000Z', local: '2027-10-27 00:00 UTC', estimated: false });
    expect(meeting[0].estimated).toBe(false);
    expect(meeting[0].title).toContain('no policy decision scheduled');
  });

  it('parses Deribit announcements and the NinjaTools unlock table, and lists only verified index closes', async () => {
    const pub = Date.parse('2026-12-02T15:00:00Z');
    const parsed = parseDeribitAnnouncements({
      result: [
        { title: 'New BTC option listings', body: '<p>Weekly options listed</p>', important: true, publication_timestamp: pub },
        { title: 'Scheduled maintenance', body: 'Trading venue maintenance', important: false, publication_timestamp: pub + 86400000 },
        { title: 'Office hours', body: '<p>Support is closed</p>', important: false, publication_timestamp: pub },
      ],
    });
    expect(parsed.map((e) => e.title)).toEqual(['New BTC option listings', 'Scheduled maintenance']);
    expect(parsed[0]).toMatchObject({ kind: 'crypto-announcement', time: pub / 1000, publishedAt: pub / 1000, timeIs: 'publication', importance: 'high', estimated: false });
    expect(parsed[1].importance).toBe('medium');
    expect(() => parseDeribitAnnouncements({ error: 'nope' })).toThrow(/invalid Deribit/);

    const html = `<table><tr><th>Date (UTC)</th><th>Tokens</th><th>Value</th><th>% of circulating</th><th>Category</th><th>Type</th></tr>
      <tr><td>28 Nov 2026 WAL</td><td>1000000</td><td>$1.2M</td><td>2%</td><td>Team</td><td>Cliff</td></tr>
      <tr><td>01 Dec 2026 ARB</td><td>500</td><td>$0.4M</td><td>0.1%</td><td>Investor</td><td>Linear</td></tr>
      <tr><td>15 Jan 2027 OP</td><td>10</td><td>$1</td><td>1%</td><td>Ecosystem</td><td>Cliff</td></tr></table>
      <p>data as of 28 Nov, 12:42 UTC · Source: DefiLlama emissions data</p>`;
    const unlocks = parseTokenUnlocks(html);
    expect(unlocks.map((e) => e.symbol)).toEqual(['WAL', 'ARB', 'OP']);
    expect(unlocks[0]).toMatchObject({ kind: 'token-unlock', time: t('2026-11-28T00:00:00Z'), estimated: false, asOf: '28 Nov, 12:42 UTC' });
    expect(unlocks[0].title).toContain('Cliff');
    expect(() => parseTokenUnlocks('<p>no table</p>')).toThrow(/no table/);

    const f = async (url: string) => {
      if (url.includes('get_announcements')) return Response.json({ result: [{ title: 'ETH settlement change', body: 'settlement currency', important: true, publication_timestamp: pub }] });
      if (url.includes('ninjatools.io')) return new Response(html);
      return new Response('no', { status: 404 });
    };
    const cal = await eventCalendar({ from: t('2026-09-01T00:00:00Z'), to: t('2026-12-31T23:59:59Z'), symbols: [] }, f);
    const ann = cal.events.find((e) => e.kind === 'crypto-announcement');
    expect(ann).toMatchObject({ title: 'ETH settlement change', iso: '2026-12-02T15:00:00.000Z', local: '2026-12-02 15:00 UTC', publishedAt: pub / 1000, timeIs: 'publication', estimated: false, importance: 'high' });
    const listed = cal.events.filter((e) => e.kind === 'token-unlock').map((e) => e.symbol);
    expect(listed).toEqual(['WAL', 'ARB']);
    expect(cal.coverage.find((c) => c.source.includes('ninjatools.io'))?.detail).toMatch(/subset/);
    expect(cal.coverage.find((c) => c.source.includes('ninjatools.io'))?.detail).toMatch(/402/);
    const idx = cal.events.filter((e) => e.kind === 'index-rebalance');
    const by = (needle: string) => idx.find((e) => e.title.startsWith(needle));
    expect(by('MSCI')).toMatchObject({ local: '2026-11-30 16:00 America/New_York', estimated: false, asOf: '2026-11-29', importance: 'high' });
    expect(by('MSCI')?.title).toContain('effective at the open of 2026-12-01');
    expect(by('MSCI')?.title).toContain('announced 2026-11-11');
    expect(by('MSCI')?.title).toContain('cash-close convention');
    const ftse = idx.filter((e) => e.title.startsWith('FTSE'));
    expect(ftse.map((e) => e.local)).toEqual(['2026-09-18 16:00 America/New_York', '2026-12-18 16:00 America/New_York']);
    expect(ftse[1].title).toContain('effective at the open of 2026-12-21');
    const sp = idx.filter((e) => e.title.startsWith('S&P'));
    expect(sp).toHaveLength(1);
    expect(sp[0].local).toBe('2026-09-18 16:00 America/New_York');
    expect(sp[0].title).toContain('effective at the open of 2026-09-21');
    expect(idx.some((e) => /Russell US reconstitution/i.test(e.title))).toBe(false);
    expect(cal.coverage.find((c) => c.source.includes('ir_dates.csv'))).toMatchObject({ status: 'fallback' });
    expect(cal.coverage.find((c) => c.source.includes('ftse-faq-document-geis-2026'))?.detail).toMatch(/No 2027/);
    expect(cal.coverage.find((c) => c.source.includes('press.spglobal.com'))?.detail).toMatch(/not verified and was not added/);
    expect(cal.warnings).not.toContain(ANN_WARN);
    expect(cal.warnings).not.toContain(UNLOCK_WARN);

    const y2027 = await eventCalendar({ from: t('2027-02-20T00:00:00Z'), to: t('2027-03-05T23:59:59Z'), symbols: [] }, async () => new Response('no', { status: 404 }));
    const later = y2027.events.filter((e) => e.kind === 'index-rebalance');
    expect(later.some((e) => e.title.startsWith('FTSE') || e.title.startsWith('S&P'))).toBe(false);
    expect(later.some((e) => e.title.includes('effective at the open of 2027-03-01'))).toBe(true);
  });

  it('uses the effective Deribit time when the title or body names one, and keeps the publication', async () => {
    expect(deribitEffectiveSeconds('Scheduled Maintenance Spot Markets — Saturday, 5 December 2026', 'The maintenance begins at 09:00 AM UTC.')).toBe(t('2026-12-05T09:00:00Z'));
    expect(deribitEffectiveSeconds('Maintenance Saturday, 5 December 2026', 'starts 09:00 UTC')).toBe(t('2026-12-05T09:00:00Z'));
    expect(deribitEffectiveSeconds('Maintenance 5 December 2026 at 9:00 PM GMT', '')).toBe(t('2026-12-05T21:00:00Z'));
    expect(deribitEffectiveSeconds('Maintenance 2026-12-05 21:00 UTC', 'rescheduled to 5 December 2026 at 09:00 AM UTC')).toBe(t('2026-12-05T21:00:00Z'));
    expect(deribitEffectiveSeconds('Delisting on December 5th, 2026', 'no clock')).toBe(t('2026-12-05T00:00:00Z'));
    expect(deribitEffectiveSeconds('Maintenance at 09:00', 'no date in the body')).toBeNull();
    expect(deribitEffectiveSeconds('Listing', 'Weekly options listed')).toBeNull();

    const published = Date.parse('2026-11-25T12:00:00Z');
    const rows = parseDeribitAnnouncements({ result: [
      { title: 'Scheduled Maintenance Spot Markets — Saturday, 5 December 2026', body: 'Begins at 09:00 AM UTC.', important: true, publication_timestamp: published },
      { title: 'New BTC option listings', body: '<p>Weekly options listed</p>', important: false, publication_timestamp: published },
    ] });
    expect(rows[0]).toMatchObject({ time: t('2026-12-05T09:00:00Z'), publishedAt: published / 1000, timeIs: 'effective', tz: 'UTC' });
    expect(rows[1]).toMatchObject({ time: published / 1000, publishedAt: published / 1000, timeIs: 'publication' });

    const f = async (url: string) => {
      if (!url.includes('get_announcements')) return new Response('no', { status: 404 });
      return Response.json({ result: [{ title: 'Scheduled Maintenance Spot Markets — Saturday, 5 December 2026', body: 'Begins at 09:00 AM UTC.', important: true, publication_timestamp: published }] });
    };
    const dec = await eventCalendar({ from, to, symbols: [] }, f);
    expect(dec.events.find((e) => e.kind === 'crypto-announcement')).toMatchObject({ time: t('2026-12-05T09:00:00Z'), publishedAt: published / 1000, timeIs: 'effective', iso: '2026-12-05T09:00:00.000Z', local: '2026-12-05 09:00 UTC' });
    const nov = await eventCalendar({ from: t('2026-11-01T00:00:00Z'), to: t('2026-11-30T23:59:59Z'), symbols: [] }, f);
    expect(nov.events.some((e) => e.kind === 'crypto-announcement')).toBe(false);
  });

  it('reads live central-bank pages, caches them for 24h, and keeps the dated constants when the page is not a calendar', async () => {
    const live = async (url: string) => {
      if (url.includes('federalreserve.gov')) return new Response(FED_HTML);
      if (url.includes('ecb.europa.eu')) return new Response(ECB_HTML);
      if (url.includes('boj.or.jp')) return new Response(BOJ_HTML);
      if (url.includes('bankofengland.co.uk')) return new Response(BOE_HTML);
      return new Response('no', { status: 404 });
    };
    const dec = await eventCalendar({ from, to, symbols: [] }, live);
    expect(dec.events.filter((e) => e.kind === 'fomc').map((e) => e.time)).toEqual([t('2026-12-09T19:00:00Z'), t('2026-12-09T19:30:00Z')]);
    expect(dec.events.find((e) => e.kind === 'fomc')).toMatchObject({ source: 'https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm' });
    expect(dec.events.find((e) => e.kind === 'fomc')?.asOf).toBeUndefined();
    expect(dec.events.find((e) => e.kind === 'boj')).toMatchObject({ time: t('2026-12-18T03:00:00Z'), estimated: true, source: 'https://www.boj.or.jp/en/mopo/mpmsche_minu/index.htm' });
    expect(dec.events.find((e) => e.kind === 'boj')?.asOf).toBeUndefined();
    expect(dec.events.find((e) => e.kind === 'boj')?.title).not.toContain('dated fallback');
    expect(dec.events.find((e) => e.kind === 'ecb')).toMatchObject({ time: t('2026-12-17T13:15:00Z'), source: 'https://www.ecb.europa.eu/press/calendars/mgcgc/html/index.en.html' });
    expect(dec.events.find((e) => e.kind === 'ecb')?.asOf).toBeUndefined();
    expect(dec.events.find((e) => e.kind === 'boe')).toMatchObject({ time: t('2026-12-17T12:00:00Z'), source: 'https://www.bankofengland.co.uk/monetary-policy/upcoming-mpc-dates' });
    expect(dec.events.find((e) => e.kind === 'boe')?.asOf).toBeUndefined();
    expect(dec.events.find((e) => e.kind === 'boe')?.title).not.toContain('Monetary Policy Report');
    for (const host of ['federalreserve.gov', 'ecb.europa.eu', 'boj.or.jp', 'bankofengland.co.uk']) {
      expect(dec.coverage.find((c) => c.source.includes(host))).toMatchObject({ status: 'answered' });
      expect(dec.coverage.find((c) => c.source.includes(host))?.detail).toContain('http');
    }
    expect(dec.warnings.join(' ')).not.toMatch(/FOMC|BoJ|ECB|BoE/);

    vi.setSystemTime(new Date('2026-11-29T02:00:00Z'));
    let bankCalls = 0;
    const cached = await eventCalendar({ from, to, symbols: [] }, async (url: string) => {
      if (/federalreserve\.gov|ecb\.europa\.eu|boj\.or\.jp|bankofengland\.co\.uk/.test(url)) { bankCalls++; throw new Error('cache should have answered'); }
      return new Response('no', { status: 404 });
    });
    expect(bankCalls).toBe(0);
    expect(cached.coverage.find((c) => c.source.includes('federalreserve.gov'))?.detail).toContain('Cached, age 2.0h');
    expect(cached.coverage.find((c) => c.source.includes('ecb.europa.eu'))?.status).toBe('answered');
    expect(cached.events.find((e) => e.kind === 'fomc')?.asOf).toBeUndefined();

    vi.setSystemTime(new Date('2026-11-30T01:00:00Z'));
    const expired = await eventCalendar({ from, to, symbols: [] }, async () => new Response('no', { status: 404 }));
    expect(expired.events.find((e) => e.kind === 'fomc')?.asOf).toBe('2026-11-29');
    expect(expired.coverage.find((c) => c.source.includes('federalreserve.gov'))).toMatchObject({ status: 'fallback' });
    expect(expired.coverage.find((c) => c.source.includes('federalreserve.gov'))?.detail).toContain('The live page was not used: HTTP 404.');
    expect(expired.coverage.find((c) => c.source.includes('boj.or.jp'))?.detail).toContain('The live page was not used: HTTP 404.');

    const garbage = await eventCalendar({ from, to, symbols: [] }, async (url: string) => {
      if (/federalreserve\.gov|ecb\.europa\.eu|boj\.or\.jp|bankofengland\.co\.uk/.test(url)) return new Response('<html>blocked</html>');
      return new Response('no', { status: 404 });
    });
    expect(garbage.coverage.find((c) => c.source.includes('federalreserve.gov'))?.detail).toContain('The live page was not used:');
    expect(garbage.coverage.find((c) => c.source.includes('federalreserve.gov'))?.detail).toContain('no meeting list');
    expect(garbage.coverage.find((c) => c.source.includes('ecb.europa.eu'))?.status).toBe('fallback');
    expect(garbage.events.find((e) => e.kind === 'ecb')?.title).toContain('(dated fallback)');
    expect(garbage.events.find((e) => e.kind === 'ecb')?.asOf).toBe('2026-11-29');
  });

  it('reads announced Treasury auctions, the public FRED JOLTS clock and the official ISM dates', async () => {
    delete process.env.FRED_API_KEY;
    const ism = '<tr><td>December 2026</td><td>1</td><td>3<sup>**</sup></td></tr>';
    const cal = await eventCalendar({ from: t('2026-11-30T00:00:00Z'), to: t('2026-12-05T23:59:59Z'), symbols: [] }, async url => {
      if (url.includes('treasurydirect.gov')) return Response.json([{ competitiveAuctionCloseDate: '2026-11-30T00:00:00', competitiveAuctionCloseTime: '11:30 AM', securityType: 'Bill', securityTerm: '26-Week', cusip: '912797ZZ9' }]);
      if (url.includes('rid=192')) return new Response('All times are US Central Time<table><tr><td>Tuesday December 1, 2026</td></tr><tr><td>9:00 am</td><td><a href="/release?rid=192">JOLTS</a></td></tr></table>');
      if (url.includes('ismworld.org')) return new Response(ism);
      return new Response('not available', { status: 403 });
    });
    expect(cal.events.find(e => e.kind === 'treasury-auction')).toMatchObject({ time: t('2026-11-30T16:30:00Z'), tz: 'America/New_York', source: expect.stringContaining('treasurydirect.gov') });
    expect(cal.events.find(e => e.kind === 'jolts')).toMatchObject({ time: t('2026-12-01T15:00:00Z'), tz: 'America/Chicago' });
    expect(cal.events.find(e => e.kind === 'ism-manufacturing')?.time).toBe(t('2026-12-01T15:00:00Z'));
    expect(cal.events.find(e => e.kind === 'ism-services')?.time).toBe(t('2026-12-03T15:00:00Z'));
    expect(cal.warnings.join(' ')).toMatch(/TreasuryDirect.*not cover/);
    expect(() => parseIsmCalendar('<form>captcha</form>')).toThrow(/no published PMI/);
    _resetEventCaches();
    const backup = await eventCalendar({ from: t('2026-11-30T00:00:00Z'), to: t('2026-12-05T23:59:59Z'), symbols: [] }, async url => {
      if (url.includes('jolts.htm')) return new Response('<tr><td>October 2026</td><td>Dec. 01, 2026</td><td>10:00 AM</td></tr>');
      return new Response('not available', { status: 403 });
    });
    expect(backup.events.find(e => e.kind === 'jolts')).toMatchObject({ time: t('2026-12-01T15:00:00Z'), tz: 'America/New_York', source: expect.stringContaining('jolts.htm') });
    expect(backup.events.find(e => e.kind === 'ism-services')).toMatchObject({ asOf: '2026-11-29', source: expect.stringContaining('dated fallback') });
  });

  it('retries FRED once and serves the last-good release, with its age, before the dated BLS snapshot', async () => {
    const KEY = 'fred-key-should-not-leak-zzzz';
    process.env.FRED_API_KEY = KEY;
    _setFredRetryMs(400);
    const slept: number[] = [];
    _setFredSleep(async (ms) => { slept.push(ms); });
    const dates: Record<string, string> = { '10': '2026-12-10', '50': '2026-12-04', '53': '2026-12-23', '54': '2026-12-23', '192': '2026-12-01' };
    const apiHits = new Map<string, number>();
    const first = await eventCalendar({ from, to, symbols: [] }, async (url: string) => {
      if (!url.includes('api.stlouisfed.org')) return new Response('no', { status: 404 });
      const id = new URL(url).searchParams.get('release_id') ?? '';
      const n = (apiHits.get(id) ?? 0) + 1;
      apiHits.set(id, n);
      if (n === 1) return new Response('busy', { status: 503 });
      return Response.json({ release_dates: [{ release_id: Number(id), date: dates[id] }] });
    });
    expect([...apiHits.values()]).toEqual([2, 2, 2, 2, 2]);
    expect(slept).toEqual([400, 400, 400, 400, 400]);
    expect(first.coverage.find((c) => c.source.includes('api.stlouisfed.org'))?.detail).toBe('FRED API (FRED_API_KEY) answered for Consumer Price Index, Employment Situation, Gross Domestic Product, Personal Income and Outlays, Job Openings and Labor Turnover Survey (JOLTS).');
    expect(first.events.find((e) => e.kind === 'cpi' && e.title.includes('(FRED)'))?.time).toBe(t('2026-12-10T13:30:00Z'));

    vi.setSystemTime(new Date('2026-11-29T02:00:00Z'));
    const stale = await eventCalendar({ from, to, symbols: [] }, async (url: string) => {
      if (url.includes('api.stlouisfed.org') || url.includes('fred.stlouisfed.org')) throw new Error(`rejected ${KEY}`);
      return new Response('no', { status: 503 });
    });
    expect(JSON.stringify(stale)).not.toContain(KEY);
    const cpi = stale.events.find((e) => e.kind === 'cpi' && e.title.includes('(FRED)'));
    expect(cpi?.source).toContain('FRED API last-good');
    expect(cpi?.source).toContain('age 2.0h');
    expect(cpi?.asOf).toBeUndefined();
    expect(stale.coverage.find((c) => c.detail?.startsWith('FRED API last-good'))?.detail).toBe('FRED API last-good for Consumer Price Index (age 2.0h), Employment Situation (age 2.0h), Gross Domestic Product (age 2.0h), Personal Income and Outlays (age 2.0h), Job Openings and Labor Turnover Survey (JOLTS) (age 2.0h). The live fetch failed; this is the cached release, not the dated BLS snapshot.');
    expect(stale.events.some((e) => e.asOf === '2026-11-29' && (e.kind === 'cpi' || e.kind === 'employment'))).toBe(false);
    expect(stale.coverage.find((c) => c.source.includes('bls.ics'))?.status).toBe('unavailable');

    vi.setSystemTime(new Date('2026-11-30T01:00:00Z'));
    const expired = await eventCalendar({ from, to, symbols: [] }, async () => new Response('no', { status: 503 }));
    expect(expired.events.some((e) => e.kind === 'cpi' && e.asOf === '2026-11-29' && e.source.includes('fallback'))).toBe(true);
    expect(expired.coverage.some((c) => c.detail?.includes('FRED API last-good'))).toBe(false);
    delete process.env.FRED_API_KEY;

    _resetEventCaches();
    _setFredRetryMs(0);
    _setFredSleep(async () => {});
    vi.setSystemTime(new Date('2026-11-29T00:00:00Z'));
    const pageFor = (id: string) => fredPage(`<tr><td>Thursday December ${dates[id].slice(8)}, 2026 9:00 am <a href="/release?rid=${id}">Release</a></td></tr>`);
    const pageFirst = await eventCalendar({ from, to, symbols: [] }, async (url: string) => {
      if (url.includes('fred.stlouisfed.org/releases/calendar')) return new Response(pageFor(new URL(url).searchParams.get('rid') ?? ''));
      return new Response('no', { status: 404 });
    });
    expect(pageFirst.coverage.find((c) => c.detail?.includes('FRED public release calendar page answered'))?.status).toBe('answered');
    vi.setSystemTime(new Date('2026-11-29T02:00:00Z'));
    const pageStale = await eventCalendar({ from, to, symbols: [] }, async () => new Response('no', { status: 503 }));
    const pageCpi = pageStale.events.find((e) => e.kind === 'cpi' && e.title.includes('(FRED)'));
    expect(pageCpi?.time).toBe(t('2026-12-10T15:00:00Z'));
    expect(pageCpi?.asOf).toBeUndefined();
    expect(pageCpi?.source).toContain('last-good, age 2.0h');
    expect(pageStale.coverage.find((c) => c.detail?.startsWith('FRED public release calendar last-good'))?.detail).toContain('not the dated BLS snapshot');
    expect(pageStale.events.some((e) => e.kind === 'cpi' && e.asOf === '2026-11-29')).toBe(false);
  });
});

describe('calendar payload parsers', () => {
  it('reads Deribit instruments and skips perpetuals', () => {
    const sec = Date.parse('2026-12-25T08:00:00Z') / 1000;
    expect(deribitExpirySeconds(sec * 1000)).toBe(sec);
    expect(deribitExpirySeconds(sec * 1e9)).toBe(sec);
    expect(deribitExpirySeconds(0)).toBeNull();
    expect(deribitTenor(sec, 'perpetual')).toBeNull();
    expect(deribitTenor(sec, 'week')).toBe('weekly');
    expect(deribitTenor(sec, 'month')).toBe('quarterly');
    expect(deribitTenor(Date.parse('2026-11-27T08:00:00Z') / 1000, 'month')).toBe('monthly');
    expect(deribitTenor(sec, 'day')).toBe('daily');
    const listed = parseDeribitInstruments({ result: [
      { instrument_name: 'BTC-PERPETUAL', settlement_period: 'perpetual', expiration_timestamp: sec * 1000, kind: 'future' },
      { instrument_name: 'BTC-25DEC26', settlement_period: 'month', expiration_timestamp: sec * 1000, kind: 'future' },
    ] });
    expect(listed.map((x) => x.tenor)).toEqual(['quarterly']);
    expect(() => parseDeribitInstruments({ error: 1 })).toThrow(/invalid Deribit/);
  });

  it('reads FRED release dates and the Central Time calendar page', () => {
    expect(parseFredReleaseDates({ release_dates: [{ release_id: 10, date: '2026-12-10' }, { release_id: 'no', date: 'x' }] })).toEqual([{ releaseId: 10, date: '2026-12-10' }]);
    expect(() => parseFredReleaseDates({ error_code: 400, error_message: 'bad api_key' })).toThrow(/bad api_key/);
    expect(parseFredCalendarPage(fredPage('<tr><td>Thursday December 10, 2026</td><td>9:00 am</td><td><a href="/release?rid=10">CPI</a></td></tr>'))).toEqual([{ releaseId: 10, date: '2026-12-10', hhmm: '0900' }]);
    expect(() => parseFredCalendarPage('<p>no clock note</p>')).toThrow(/Central Time/);
    expect(() => parseFredCalendarPage('<p>All times are US Central Time.</p>')).toThrow(/no table/);
    expect(() => parseFredCalendarPage('<table><tr><td><a href="/release?rid=10">CPI</a></td></tr></table><p>All times are US Central Time.</p>')).toThrow(/no parseable/);
  });

  it('reads the official central-bank pages and skips notation votes, day-1 meetings and non-monetary dates', () => {
    const fed = parseFomcCalendar(`<h4><a id="y2024">2024 FOMC Meetings</a></h4>
      <div class="fomc-meeting__month"><strong>Apr/May</strong></div><div class="fomc-meeting__date">30-1</div>` + FED_HTML);
    expect(fed.find((m) => m.date === '2024-05-01')?.strategy).toBe(false);
    expect(fed.find((m) => m.date === '2026-12-09')?.strategy).toBe(false);
    expect(fed.find((m) => m.date === '2027-10-27')?.strategy).toBe(true);
    expect(fed.find((m) => m.date === '2028-01-26')?.strategy).toBe(false);
    expect(fed.some((m) => m.date === '2027-08-22')).toBe(false);
    expect(parseEcbCalendar(ECB_HTML)).toEqual(['2026-11-02', '2026-12-17', '2027-01-21']);
    expect(parseBojCalendar(BOJ_HTML)).toEqual(['2026-11-02', '2026-12-18', '2027-01-22']);
    const boe = parseBoeCalendar(BOE_HTML);
    expect(boe).toEqual([
      { date: '2026-11-02', mpr: false },
      { date: '2026-12-17', mpr: false },
      { date: '2027-02-04', mpr: true },
    ]);
    expect(() => parseFomcCalendar('<html>blocked</html>')).toThrow(/no meeting list/);
    expect(() => parseEcbCalendar('<html>blocked</html>')).toThrow(/no Governing Council/);
    expect(() => parseBojCalendar('<html>blocked</html>')).toThrow(/no schedule/);
    expect(() => parseBoeCalendar('<html>blocked</html>')).toThrow(/no schedule/);
  });
});
