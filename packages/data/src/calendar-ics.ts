/** Parse scheduled BLS releases from an iCalendar feed. Times are Unix seconds. */
export interface IcsRelease { time: number; title: string }

export function calendarDateTime(value: string, tz?: string): number | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(value);
  if (!m) return undefined;
  const parts = m.slice(1, 7).map((x) => Number(x ?? 0));
  const local = Date.UTC(parts[0], parts[1] - 1, parts[2], parts[3], parts[4], parts[5]);
  if (!tz || m[7]) return local / 1000;
  try {
    const fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
    let utc = local;
    for (let i = 0; i < 2; i++) {
      const p = Object.fromEntries(fmt.formatToParts(new Date(utc)).map((x) => [x.type, x.value]));
      const shown = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
      utc += local - shown;
    }
    return utc / 1000;
  } catch { return undefined; }
}

export function parseBlsCalendar(ics: string): IcsRelease[] {
  if (!/BEGIN:VCALENDAR/i.test(ics)) throw new Error('BLS returned an invalid iCalendar');
  const lines = ics.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  const out: IcsRelease[] = [];
  let title: string | undefined, time: number | undefined, cancelled = false;
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') { title = undefined; time = undefined; cancelled = false; }
    else if (line === 'END:VEVENT') {
      if (title && time !== undefined && !cancelled && /consumer price index|employment situation/i.test(title)) out.push({ title, time });
    } else if (line.startsWith('SUMMARY:')) title = line.slice(8).replace(/\\([,;\\])/g, '$1').replace(/\\n/gi, ' ');
    else if (line.startsWith('STATUS:CANCELLED')) cancelled = true;
    else if (line.startsWith('DTSTART')) {
      const colon = line.indexOf(':');
      if (colon >= 0) time = calendarDateTime(line.slice(colon + 1), /TZID=([^;:]+)/.exec(line.slice(0, colon))?.[1] ?? (/Z$/.test(line) ? undefined : 'America/New_York'));
    }
  }
  return out;
}
