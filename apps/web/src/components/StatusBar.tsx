import { useEffect, useMemo, useState } from 'react';
import { type SessionKind, formatTime, marketPhase } from '@trader/shared';
import { useStore } from '../lib/store';

const MARKETS: { session: SessionKind; label: string; hint: string }[] = [
  { session: 'crypto', label: 'Crypto', hint: 'Bitcoin & co. never close.' },
  { session: 'forex', label: 'Forex', hint: 'Sun 17:00 → Fri 17:00 New York. Gold & silver follow this clock.' },
  { session: 'us_equity', label: 'US stocks', hint: 'Regular session 09:30–16:00 New York. Pre-market from 04:00, after-hours to 20:00.' },
  { session: 'cme', label: 'Energy & metals', hint: 'Oil, gas, copper, platinum, palladium. Nearly 24h with a daily 1h break.' },
  { session: 'cbot_grains', label: 'Grains', hint: 'Corn, wheat, soybeans (Chicago).' },
  { session: 'ice_softs', label: 'Softs', hint: 'Coffee, sugar, cocoa (ICE New York).' },
];

const isOpen = (s: SessionKind, t: number) => marketPhase(s, t) === 'open';

/** Next time the open/closed state flips (5-min scan, then 1-min refine). */
function nextFlip(s: SessionKind, now: number): number | null {
  if (s === 'crypto') return null;
  const cur = isOpen(s, now);
  const step = 300;
  for (let t = now + step; t < now + 8 * 86400; t += step) {
    if (isOpen(s, t) !== cur) {
      for (let u = t - step + 60; u <= t; u += 60) if (isOpen(s, u) !== cur) return u;
      return t;
    }
  }
  return null;
}

function rel(sec: number) {
  const m = Math.max(0, Math.round(sec / 60));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function StatusBar() {
  const tz = useStore((s) => s.tz);
  const connected = useStore((s) => s.connected);
  const feeds = useStore((s) => s.feeds);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const h = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(h);
  }, []);
  const minute = Math.floor(now / 60);
  const rows = useMemo(
    () =>
      MARKETS.map((m) => {
        const phase = marketPhase(m.session, now);
        return { ...m, phase, open: phase === 'open', flip: nextFlip(m.session, now) };
      }),
    // recompute once a minute
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [minute],
  );
  const crypto = feeds?.cryptoStream ?? (feeds ? Object.entries(feeds.providers).find(([k, v]) => ['bybit', 'okx'].includes(k) && v.ok)?.[0] : undefined);
  const clock = formatTime(now, tz).slice(11, 16);

  return (
    <div className="flex h-7 shrink-0 items-center gap-4 px-3 text-[11px]" style={{ color: 'var(--muted)' }}>
      <div className="flex min-w-0 items-center gap-3.5 overflow-hidden">
        {rows.map((r) => {
          const color = r.open ? 'var(--up)' : r.phase === 'pre' || r.phase === 'post' ? 'var(--warn)' : 'var(--faint)';
          const when = r.flip ? `${r.open ? 'closes' : 'opens'} in ${rel(r.flip - now)}` : '24/7';
          const at = r.flip ? `${r.open ? 'Closes' : 'Opens'} ${formatTime(r.flip, tz).slice(5, 16)} PKT` : '';
          return (
            <span key={r.session} className="flex shrink-0 items-center gap-1.5" title={`${r.label}: ${r.phase}${at ? ` · ${at}` : ''}\n${r.hint}`}>
              <span className={`dot ${r.open ? 'live' : ''}`} style={{ background: color, color }} />
              <span style={{ color: r.open ? 'var(--text2)' : undefined }}>{r.label}</span>
              <span className="faint">{r.phase === 'pre' ? 'pre-market' : r.phase === 'post' ? 'after-hours' : when}</span>
            </span>
          );
        })}
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-3.5">
        <span className="flex items-center gap-1.5" title={feeds ? Object.entries(feeds.providers).map(([k, v]) => `${k}: ${v.ok ? 'ok' : v.lastError}`).join('\n') : ''}>
          <span className="dot" style={{ background: connected ? 'var(--up)' : 'var(--down)' }} />
          {connected ? `Live · ${crypto ?? 'connecting'}` : 'Reconnecting…'}
        </span>
        <span className="num" style={{ color: 'var(--text2)' }}>
          {clock} <span className="faint">PKT</span>
        </span>
        <a href="https://www.tradingview.com/" target="_blank" rel="noreferrer" className="faint hover:underline">
          Charts by TradingView
        </a>
      </div>
    </div>
  );
}
