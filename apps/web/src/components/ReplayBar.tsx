import { useState } from 'react';
import { formatTime, fmtUsd } from '@trader/shared';
import { effectiveAccountId, useStore } from '../lib/store';
import { replayControl } from '../lib/actions';
import { Icons } from './icons';

export function ReplayBar() {
  const r = useStore((s) => s.replay);
  const tz = useStore((s) => s.tz);
  const acc = useStore((s) => s.accounts[effectiveAccountId(s)]);
  const [jump, setJump] = useState('');
  if (!r) return null;
  const pct = r.total ? ((r.index + 1) / r.total) * 100 : 0;
  return (
    <div className="surface mt-1.5 flex h-10 shrink-0 items-center gap-2 px-3 text-[12px]" style={{ boxShadow: 'var(--shadow), inset 0 0 0 1px var(--warn-soft)' }}>
      <span className="chip chip-warn">REPLAY</span>
      <span className="font-semibold">
        {r.symbol} · {r.tf}
      </span>
      <span className="num muted">{formatTime(r.cursorTime, tz)} <span className="faint">PKT</span></span>
      <div className="h-1 w-32 overflow-hidden rounded-full" style={{ background: 'var(--panel2)' }} title={`${r.index + 1} / ${r.total} bars loaded`}>
        <div className="h-full" style={{ width: `${pct}%`, background: 'var(--warn)' }} />
      </div>
      <button className="icon-btn" title={r.playing ? 'Pause (Space)' : 'Play (Space)'} onClick={() => replayControl(r.playing ? 'pause' : 'play')}>
        {r.playing ? Icons.pause : Icons.play}
      </button>
      <button className="icon-btn" title="Next bar (→)" onClick={() => replayControl('step', 1)}>
        {Icons.step}
      </button>
      <button className="icon-btn" title="Forward 10 bars (Shift+→)" onClick={() => replayControl('step', 10)}>
        {Icons.stepMany}
      </button>
      <select className="py-0 text-[12px]" value={r.speed} onChange={(e) => replayControl('speed', Number(e.target.value))} title="Bars per second">
        {[0.5, 1, 2, 5, 10, 25, 50].map((s) => (
          <option key={s} value={s}>
            {s}×
          </option>
        ))}
      </select>
      <input type="date" className="py-0 text-[12px]" value={jump} onChange={(e) => setJump(e.target.value)} title="Jump forward to a date" />
      <button className="btn py-0 text-[11px]" disabled={!jump} onClick={() => replayControl('jump', jump)}>
        Jump
      </button>
      <span className="muted">{r.barsAdvanced} bars played</span>
      {r.intrabar && r.intrabar.realBars + r.intrabar.syntheticBars > 0 && (
        <span
          className={r.intrabar.syntheticBars ? 'chip chip-down' : 'chip'}
          title="How stops and targets fill inside each bar: real lower-timeframe bars (the actual order of highs and lows) or a generated open→low/high→close path when no finer history exists"
        >
          {r.intrabar.syntheticBars ? `${r.intrabar.syntheticBars} bars generated path` : `fills: real ${r.intrabar.tf} bars`}
        </span>
      )}
      {r.ended && <span className="warn">end of data</span>}
      {acc && (
        <span className="muted ml-auto">
          Replay equity <span className="num" style={{ color: 'var(--text)' }}>{fmtUsd(acc.summary.equity)}</span>
        </span>
      )}
      <button className="btn flex items-center gap-1 py-0.5 text-[11.5px]" onClick={() => confirm('Exit replay? Open replay positions are closed at the current replay price.') && replayControl('stop')}>
        {Icons.stop} Exit
      </button>
    </div>
  );
}
