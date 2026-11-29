import { describe, expect, it } from 'vitest';
import { parseBlsCalendar } from '../src/calendar-ics.ts';

describe('BLS calendar', () => {
  it('parses folded summaries and New York daylight saving time', () => {
    const ics = ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'DTSTART;TZID=America/New_York:20260714T083000', 'SUMMARY:Consumer Price', '  Index', 'END:VEVENT', 'BEGIN:VEVENT', 'DTSTART:20261204T133000Z', 'SUMMARY:Employment Situation', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
    expect(parseBlsCalendar(ics)).toEqual([
      { time: Date.parse('2026-07-14T12:30:00Z') / 1000, title: 'Consumer Price Index' },
      { time: Date.parse('2026-12-04T13:30:00Z') / 1000, title: 'Employment Situation' },
    ]);
  });
  it('rejects an error page rather than reporting empty coverage', () => {
    expect(() => parseBlsCalendar('<html>Access denied</html>')).toThrow();
  });
});
