/**
 * Alerts to free channels. Configure any of (env or Infisical):
 *   TRADER_ALERT_WEBHOOK            any URL; receives POST {level, title, message, time} as JSON (Slack/Discord-compatible text too)
 *   TRADER_NTFY_TOPIC               ntfy.sh topic (push to phone, free); TRADER_NTFY_SERVER to self-host
 *   TRADER_TELEGRAM_TOKEN + TRADER_TELEGRAM_CHAT   a Telegram bot (free)
 * Nothing is sent when none is set. Identical alerts are collapsed for 60 s.
 */
export type AlertLevel = 'info' | 'warn' | 'critical';

export interface AlertRecord {
  time: number;
  level: AlertLevel;
  title: string;
  message: string;
  channels: string[];
  errors?: string[];
}

export class Alerts {
  private recent = new Map<string, number>();
  log: AlertRecord[] = [];
  constructor(private fetcher: typeof fetch = (...a) => fetch(...a)) {}

  channels(): string[] {
    const c: string[] = [];
    if (process.env.TRADER_ALERT_WEBHOOK) c.push('webhook');
    if (process.env.TRADER_NTFY_TOPIC) c.push('ntfy');
    if (process.env.TRADER_TELEGRAM_TOKEN && process.env.TRADER_TELEGRAM_CHAT) c.push('telegram');
    return c;
  }

  async send(level: AlertLevel, title: string, message: string): Promise<AlertRecord | null> {
    const key = `${level}|${title}|${message}`;
    const now = Date.now();
    if (now - (this.recent.get(key) ?? 0) < 60000) return null;
    this.recent.set(key, now);
    const rec: AlertRecord = { time: now / 1000, level, title, message, channels: this.channels() };
    const errors: string[] = [];
    const text = `${level === 'critical' ? '🛑' : level === 'warn' ? '⚠️' : 'ℹ️'} ${title}\n${message}`;
    const jobs: Promise<unknown>[] = [];
    const go = (name: string, p: Promise<Response>) =>
      jobs.push(
        p.then((r) => (!r.ok ? errors.push(`${name} ${r.status}`) : 0)).catch((e) => errors.push(`${name}: ${(e as Error).message}`)),
      );
    const timeout = () => AbortSignal.timeout(8000);
    if (process.env.TRADER_ALERT_WEBHOOK)
      go('webhook', this.fetcher(process.env.TRADER_ALERT_WEBHOOK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ level, title, message, time: rec.time, text, content: text }), signal: timeout() }));
    if (process.env.TRADER_NTFY_TOPIC) {
      const server = process.env.TRADER_NTFY_SERVER || 'https://ntfy.sh';
      go('ntfy', this.fetcher(`${server}/${encodeURIComponent(process.env.TRADER_NTFY_TOPIC)}`, { method: 'POST', headers: { Title: title, Priority: level === 'critical' ? '5' : level === 'warn' ? '4' : '3' }, body: message, signal: timeout() }));
    }
    if (process.env.TRADER_TELEGRAM_TOKEN && process.env.TRADER_TELEGRAM_CHAT)
      go('telegram', this.fetcher(`https://api.telegram.org/bot${process.env.TRADER_TELEGRAM_TOKEN}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: process.env.TRADER_TELEGRAM_CHAT, text }), signal: timeout() }));
    await Promise.all(jobs);
    if (errors.length) rec.errors = errors;
    this.log.push(rec);
    if (this.log.length > 500) this.log.shift();
    return rec;
  }
}
