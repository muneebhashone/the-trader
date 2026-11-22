import { useState } from 'react';
import { type ChartType, STANDARD_TIMEFRAMES, fmtUsd, isValidTf, resolveInstrument } from '@trader/shared';
import { S, activeChartCfg, effectiveAccountId, savePrefsSoon, toast, undoDrawing, updateChart, useStore } from '../lib/store';
import { post } from '../lib/api';
import { refreshAccounts, startReplay } from '../lib/actions';
import { Icons } from './icons';
import { SymbolSearch } from './SymbolSearch';
import { IndicatorMenu } from './IndicatorMenu';
import { Modal } from './Modal';
import { chartRegistry } from '../chart/ChartPane';

const CHART_TYPES: { v: ChartType; label: string }[] = [
  { v: 'candles', label: 'Candles' },
  { v: 'heikin', label: 'Heikin Ashi' },
  { v: 'bars', label: 'Bars' },
  { v: 'line', label: 'Line' },
  { v: 'area', label: 'Area' },
];

export function TopBar({ onSearch }: { onSearch: (initial?: string) => void }) {
  const cfg = useStore((s) => s.charts[s.activeChart]);
  const idx = useStore((s) => s.activeChart);
  const layout = useStore((s) => s.layout);
  const theme = useStore((s) => s.theme);
  const connected = useStore((s) => s.connected);
  const feeds = useStore((s) => s.feeds);
  const replay = useStore((s) => s.replay);
  const replayChartId = useStore((s) => s.replayChartId);
  const accounts = useStore((s) => s.accounts);
  const activeId = useStore((s) => s.activeAccountId);
  const eff = useStore((s) => s.accounts[effectiveAccountId(s)]);
  const usdpkr = useStore((s) => s.quotes['USDPKR']);
  const magnet = useStore((s) => s.magnet);
  const showSessions = useStore((s) => s.showSessions);
  const [showInd, setShowInd] = useState(false);
  const [showReplay, setShowReplay] = useState(false);
  const [customTf, setCustomTf] = useState('');
  const locked = !!replay && replayChartId === cfg.id;

  const setTf = (tf: string) => {
    if (locked) return toast('Timeframe is fixed during replay — stop replay to change it.', 'warn');
    updateChart(idx, { tf });
  };

  const snapshot = async () => {
    const h = chartRegistry.get(activeChartCfg().id);
    if (!h) return;
    const png = await h.capture();
    const r = await post<{ file: string }>('/snapshots', { kind: 'manual', symbol: h.symbol, png });
    toast(`Snapshot saved: ${r.file.split(/[\\/]/).pop()}`, 'success');
  };

  const liveAccounts = Object.values(accounts).filter((a) => a.account.mode === 'live');
  const cryptoFeed = feeds ? (feeds.cryptoStream ? `${feeds.cryptoStream} stream` : Object.entries(feeds.providers).find(([k, v]) => ['bybit', 'okx'].includes(k) && v.ok)?.[0] ?? 'offline') : '…';

  return (
    <div className="panel bd flex h-10 shrink-0 items-center gap-1 border-b px-2">
      <div className="mr-2 flex items-center gap-1.5 font-semibold">
        <svg width="20" height="20" viewBox="0 0 32 32">
          <path d="M5 23l7-8 5 4 10-12" stroke="#26a69a" strokeWidth="3" fill="none" strokeLinecap="round" />
        </svg>
        The Trader
      </div>
      <button className="btn flex items-center gap-1 font-semibold" onClick={() => onSearch()} title="Symbol search (or just start typing)">
        {Icons.search}
        {resolveInstrument(cfg.symbol).display}
      </button>
      <div className="mx-1 flex items-center">
        {STANDARD_TIMEFRAMES.map((tf) => (
          <button key={tf} className={`icon-btn text-[12px] ${cfg.tf === tf ? 'active' : ''}`} onClick={() => setTf(tf)}>
            {tf.replace('d', 'D').replace('w', 'W')}
          </button>
        ))}
        <input
          className="ml-1 w-12 py-0.5 text-[12px]"
          placeholder="2h"
          title="Custom timeframe, e.g. 2h, 3m, 12h, 3d"
          value={customTf}
          onChange={(e) => setCustomTf(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              const v = customTf.trim().toLowerCase();
              if (isValidTf(v)) setTf(v);
              else toast('Use formats like 2m, 2h, 6h, 3d, 2w', 'warn');
            }
          }}
        />
      </div>
      <select className="py-0.5 text-[12px]" value={cfg.chartType} onChange={(e) => updateChart(idx, { chartType: e.target.value as ChartType })}>
        {CHART_TYPES.map((c) => (
          <option key={c.v} value={c.v}>
            {c.label}
          </option>
        ))}
      </select>
      <button className="icon-btn flex items-center gap-1" onClick={() => setShowInd(true)} title="Indicators">
        {Icons.indicators}
        <span className="text-[12px]">Indicators</span>
      </button>
      <button className={`icon-btn flex items-center gap-1 ${replay ? 'active' : ''}`} onClick={() => setShowReplay(true)} title="Bar Replay — practice on history with the future hidden">
        {Icons.replay}
        <span className="text-[12px]">Replay</span>
      </button>
      <div className="mx-1 flex">
        {([1, 2, 4] as const).map((n) => (
          <button
            key={n}
            className={`icon-btn ${layout === n ? 'active' : ''}`}
            title={`${n} chart${n > 1 ? 's' : ''}`}
            onClick={() => {
              S().set({ layout: n, activeChart: Math.min(S().activeChart, n - 1) });
              savePrefsSoon();
            }}
          >
            {n === 1 ? Icons.layout1 : n === 2 ? Icons.layout2 : Icons.layout4}
          </button>
        ))}
      </div>
      <button className={`icon-btn ${magnet ? 'active' : ''}`} title="Magnet: snap drawings to candle OHLC" onClick={() => (S().set({ magnet: !magnet }), savePrefsSoon())}>
        {Icons.magnet}
      </button>
      <button className={`icon-btn ${showSessions ? 'active' : ''}`} title="Show forex sessions (Sydney, Tokyo, London, New York)" onClick={() => (S().set({ showSessions: !showSessions }), savePrefsSoon())}>
        {Icons.sessions}
      </button>
      <button className="icon-btn" title="Undo drawing (Ctrl+Z)" onClick={undoDrawing}>
        {Icons.undo}
      </button>
      <button className="icon-btn" title="Save chart snapshot" onClick={() => snapshot().catch((e) => toast(e.message, 'error'))}>
        {Icons.camera}
      </button>

      <div className="ml-auto flex items-center gap-3">
        {eff && (
          <div className="flex items-center gap-3 text-[12px]">
            {replay && <span className="chip chip-warn">REPLAY ACCOUNT</span>}
            <span className="muted">
              Balance <span className="num" style={{ color: 'var(--text)' }}>{fmtUsd(eff.summary.balance)}</span>
            </span>
            <span className="muted">
              Equity <span className="num" style={{ color: 'var(--text)' }}>{fmtUsd(eff.summary.equity)}</span>
              {eff.account.settings.showPkr && usdpkr && <span className="muted"> ≈ ₨{Math.round(eff.summary.equity * usdpkr.last).toLocaleString()}</span>}
            </span>
            <span className={`num ${eff.summary.unrealizedPnl >= 0 ? 'up' : 'down'}`}>{fmtUsd(eff.summary.unrealizedPnl, true)}</span>
          </div>
        )}
        {!replay && liveAccounts.length > 1 && (
          <select
            className="py-0.5 text-[12px]"
            value={activeId}
            onChange={async (e) => {
              await post(`/accounts/${e.target.value}/activate`);
              await refreshAccounts();
            }}
          >
            {liveAccounts.map((a) => (
              <option key={a.accountId} value={a.accountId}>
                {a.account.name}
              </option>
            ))}
          </select>
        )}
        <span className="flex items-center gap-1 text-[11px]" title={feeds ? Object.entries(feeds.providers).map(([k, v]) => `${k}: ${v.ok ? 'ok' : v.lastError}`).join('\n') : ''}>
          <span style={{ width: 8, height: 8, borderRadius: 4, background: connected ? 'var(--up)' : 'var(--down)', display: 'inline-block' }} />
          <span className="muted">{connected ? `crypto: ${cryptoFeed}` : 'disconnected'}</span>
        </span>
        <button
          className="icon-btn"
          title="Toggle theme"
          onClick={() => {
            const t = theme === 'dark' ? 'light' : 'dark';
            document.documentElement.dataset.theme = t;
            S().set({ theme: t });
            savePrefsSoon();
          }}
        >
          {theme === 'dark' ? Icons.sun : Icons.moon}
        </button>
      </div>
      {showInd && <IndicatorMenu onClose={() => setShowInd(false)} />}
      {showReplay && <ReplayDialog onClose={() => setShowReplay(false)} />}
    </div>
  );
}

function ReplayDialog({ onClose }: { onClose: () => void }) {
  const cfg = useStore((s) => s.charts[s.activeChart]);
  const replay = useStore((s) => s.replay);
  const inst = resolveInstrument(cfg.symbol);
  const defaultDate = new Date(Date.now() - (inst.market === 'crypto' ? 90 : 60) * 86400000).toISOString().slice(0, 10);
  const [symbol, setSymbol] = useState(cfg.symbol);
  const [tf, setTf] = useState(cfg.tf === '1m' ? '15m' : cfg.tf);
  const [date, setDate] = useState(defaultDate);
  const [speed, setSpeed] = useState(2);
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    try {
      await startReplay(symbol, tf, date, speed);
      toast('Replay ready. Step with → (Shift+→ = 10 bars), Space to play/pause. Trades go to the Replay account.', 'success', 'Bar Replay');
      onClose();
    } catch (e) {
      toast((e as Error).message, 'error', 'Replay');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title="Bar Replay" onClose={onClose} width={440}>
      <p className="muted mb-3 text-[12px]">
        Load history, hide the future, and trade candle by candle. A week of practice in minutes. Replay trades use the separate <b>Replay</b> account and are tagged “replay” in your journal.
      </p>
      {replay && <div className="chip chip-warn mb-2">A replay is running ({replay.symbol} {replay.tf}). Starting a new one closes its positions.</div>}
      <div className="grid grid-cols-[90px_1fr] items-center gap-2">
        <span className="label">Symbol</span>
        <input value={symbol} onChange={(e) => setSymbol(e.target.value.toUpperCase())} />
        <span className="label">Timeframe</span>
        <select value={tf} onChange={(e) => setTf(e.target.value)}>
          {['5m', '15m', '30m', '1h', '4h', '1d', '1w'].map((t) => (
            <option key={t}>{t}</option>
          ))}
        </select>
        <span className="label">Start date</span>
        <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        <span className="label">Speed</span>
        <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>
          {[0.5, 1, 2, 5, 10, 25, 50].map((s) => (
            <option key={s} value={s}>
              {s} bars/sec
            </option>
          ))}
        </select>
      </div>
      <p className="muted mt-2 text-[11px]">Forex & stock intraday history from the free feed reaches ~2 years back (1h/4h) or ~60 days (≤30m). Daily works for decades. Crypto works on any timeframe since 2018.</p>
      <div className="mt-3 flex justify-end gap-2">
        <button className="btn" onClick={() => (S().set({ rightTab: 'learn' }), onClose())}>
          Famous scenarios…
        </button>
        <button className="btn btn-primary" disabled={busy} onClick={go}>
          {busy ? 'Loading…' : 'Start replay'}
        </button>
      </div>
    </Modal>
  );
}

export { SymbolSearch };
