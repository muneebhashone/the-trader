import { useState } from 'react';
import { type ChartType, fmtPct, fmtUsd, isValidTf, resolveInstrument } from '@trader/shared';
import { S, effectiveAccountId, savePrefsSoon, toast, updateChart, useStore } from '../lib/store';
import { post } from '../lib/api';
import { refreshAccounts, startReplay } from '../lib/actions';
import { riskHud } from '../lib/risk';
import { Icons } from './icons';
import { SymbolSearch } from './SymbolSearch';
import { IndicatorMenu } from './IndicatorMenu';
import { Modal } from './Modal';

const TFS = ['1m', '5m', '15m', '1h', '4h', '1d', '1w'];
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
  const focus = useStore((s) => s.focus);
  const view = useStore((s) => s.view);
  const replay = useStore((s) => s.replay);
  const replayChartId = useStore((s) => s.replayChartId);
  const [showInd, setShowInd] = useState(false);
  const [showReplay, setShowReplay] = useState(false);
  const [customTf, setCustomTf] = useState('');
  const locked = !!replay && replayChartId === cfg.id;
  const inst = resolveInstrument(cfg.symbol);
  const q = useStore((s) => s.quotes[cfg.symbol]);

  const setTf = (tf: string) => {
    if (locked) return toast('Timeframe is fixed during replay — exit replay to change it.', 'warn');
    updateChart(idx, { tf });
  };
  const isCustom = !TFS.includes(cfg.tf);

  return (
    <div className="flex h-[52px] shrink-0 items-center gap-2 px-3">
      {/* brand */}
      <div className="mr-1 flex items-center gap-2 pr-1">
        <div className="grid h-7 w-7 place-items-center rounded-[8px]" style={{ background: 'linear-gradient(145deg, var(--elev), var(--panel))', boxShadow: 'var(--shadow)' }}>
          <svg width="16" height="16" viewBox="0 0 32 32">
            <path d="M5 23l7-8 5 4 10-12" stroke="var(--up)" strokeWidth="3.2" fill="none" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </div>
      </div>

      <div className="seg" title="Desk: book, risk, today and research on one screen. Chart: the trading screen.">
        {(['desk', 'chart'] as const).map((v) => (
          <button key={v} className={view === v ? 'active' : ''} onClick={() => (S().set({ view: v }), savePrefsSoon())}>
            {v === 'desk' ? 'Desk' : 'Chart'}
          </button>
        ))}
      </div>

      {view === 'chart' && (<>
      {/* symbol */}
      <button
        className="flex items-center gap-3 rounded-[10px] px-2.5 py-1 text-left transition-colors hover:bg-[var(--hover)]"
        onClick={() => onSearch()}
        title="Search symbols (or just start typing)"
      >
        <div className="leading-tight">
          <div className="flex items-center gap-1.5 text-[13.5px] font-semibold tracking-tight">
            {inst.display}
            <svg width="10" height="10" viewBox="0 0 10 6" className="faint">
              <path d="M1 1l4 4 4-4" stroke="currentColor" strokeWidth="1.5" fill="none" strokeLinecap="round" />
            </svg>
          </div>
          <div className="faint text-[10.5px]">{inst.name}</div>
        </div>
        {q && !locked && (
          <div className="num text-right leading-tight">
            <div className="text-[13px] font-semibold">{q.last.toFixed(inst.pricePrecision)}</div>
            {q.changePct !== undefined && <div className={`text-[10.5px] ${q.changePct >= 0 ? 'up' : 'down'}`}>{fmtPct(q.changePct, 2, true)}</div>}
          </div>
        )}
      </button>

      <div className="mx-1 h-6 w-px" style={{ background: 'var(--border)' }} />

      {/* timeframe */}
      <div className="seg num" title={locked ? 'Fixed during replay' : 'Timeframe'}>
        {TFS.map((tf) => (
          <button key={tf} className={cfg.tf === tf ? 'active' : ''} onClick={() => setTf(tf)}>
            {tf.replace('d', 'D').replace('w', 'W')}
          </button>
        ))}
        <input
          className={`w-11 border-none py-0 text-center text-[12px] ${isCustom ? 'font-semibold' : ''}`}
          style={{ background: isCustom ? 'var(--elev)' : 'transparent', boxShadow: 'none', borderRadius: 7 }}
          placeholder={isCustom ? cfg.tf : '2h'}
          title="Custom timeframe, e.g. 2h, 3m, 12h, 3d — press Enter"
          value={customTf}
          onChange={(e) => setCustomTf(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              const v = customTf.trim().toLowerCase();
              if (isValidTf(v)) (setTf(v), setCustomTf(''));
              else toast('Use formats like 2m, 2h, 6h, 3d, 2w', 'warn');
            }
          }}
        />
      </div>

      <select className="py-[5px] text-[12px]" value={cfg.chartType} onChange={(e) => updateChart(idx, { chartType: e.target.value as ChartType })} title="Chart type">
        {CHART_TYPES.map((c) => (
          <option key={c.v} value={c.v}>
            {c.label}
          </option>
        ))}
      </select>
      <button className="icon-btn" onClick={() => setShowInd(true)} title="Indicators">
        {Icons.indicators}
        <span className="hidden text-[12px] 2xl:inline">Indicators</span>
      </button>
      <button className={`icon-btn ${replay ? 'active' : ''}`} onClick={() => setShowReplay(true)} title="Bar Replay — practise on history with the future hidden">
        {Icons.replay}
        <span className="text-[12px]">Replay</span>
      </button>
      <button
        className="icon-btn"
        onClick={() => S().set({ edgeOpen: true })}
        title="The Edge Library — the structural advantages, the grey markets, the illegal ones, and how each decays"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M13 2 4 14h6l-1 8 9-12h-6l1-8z" />
        </svg>
        <span className="hidden text-[12px] 2xl:inline">Edge</span>
      </button>
      <button className="icon-btn" onClick={() => S().set({ backtestOpen: true })} title="Strategy Lab — backtest, optimise and walk-forward a strategy through the real paper broker">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M9 3h6M10 3v6L4.5 18.5A2 2 0 0 0 6.2 21h11.6a2 2 0 0 0 1.7-2.5L14 9V3" />
          <path d="M7 15h10" />
        </svg>
        <span className="hidden text-[12px] 2xl:inline">Lab</span>
      </button>
      <button className="icon-btn" onClick={() => S().set({ optionsOpen: true })} title="Options & futures — chains, IV smile and surface, futures curves, payoff builder, paper options">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3 20c4 0 6-14 9-14s5 14 9 14" />
          <path d="M3 12h18" strokeDasharray="2 3" />
        </svg>
        <span className="hidden text-[12px] 2xl:inline">Options</span>
      </button>
      <div className="seg ml-1" title="Chart layout">
        {([1, 2, 4] as const).map((n) => (
          <button
            key={n}
            className={`!px-1.5 ${layout === n ? 'active' : ''}`}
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
      </>)}

      <div className="ml-auto flex items-center gap-2">
        <Hud />
        <button className="icon-btn gap-2 !pl-2.5" onClick={() => S().set({ palette: true })} title="Command palette">
          {Icons.search}
          <span className="kbd hidden xl:inline-flex">Ctrl K</span>
        </button>
        {view === 'chart' && <button className={`icon-btn ${focus ? 'active' : ''}`} title="Focus mode — chart only (Shift+F)" onClick={() => S().set({ focus: !focus })}>
          {Icons.maximize}
        </button>}
        <button
          className="icon-btn"
          title="Toggle light/dark"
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

/** Account & risk heads-up display: the numbers that keep you alive, always in view. */
function Hud() {
  const acc = useStore((s) => s.accounts[effectiveAccountId(s)]);
  const quotes = useStore((s) => s.quotes);
  const accounts = useStore((s) => s.accounts);
  const activeId = useStore((s) => s.activeAccountId);
  const replay = useStore((s) => s.replay);
  const usdpkr = useStore((s) => s.quotes['USDPKR']);
  const h = riskHud(acc, quotes);
  if (!h || !acc) return null;
  const liveAccounts = Object.values(accounts).filter((a) => a.account.mode === 'live');
  const riskColor = h.unprotected ? 'var(--down)' : h.openRiskPct > 5 ? 'var(--down)' : h.openRiskPct > 2 ? 'var(--warn)' : 'var(--up)';
  const riskFill = Math.min(100, (h.openRiskPct / 6) * 100);
  const goTo = (tab: 'positions' | 'account') => S().set({ bottomTab: tab, focus: false, bottomHeight: Math.max(S().bottomHeight, 230) });

  return (
    <div className="mr-1 flex items-center gap-1 rounded-[12px] px-1 py-1" style={{ background: 'var(--panel)', boxShadow: 'var(--shadow)' }}>
      <button className="flex flex-col rounded-[9px] px-2.5 py-0.5 text-left hover:bg-[var(--hover)]" onClick={() => goTo('account')} title="Account details">
        <span className="eyebrow flex items-center gap-1.5">
          {replay ? <span className="warn">Replay account</span> : acc.account.name}
        </span>
        <span className="num flex items-baseline gap-1.5">
          <span className="text-[13.5px] font-semibold tracking-tight">{fmtUsd(h.equity)}</span>
          <span className={`text-[10.5px] ${h.runPct >= 0 ? 'up' : 'down'}`}>{fmtPct(h.runPct / 100, 2, true)}</span>
          {acc.account.settings.showPkr && usdpkr && <span className="faint text-[10.5px]">₨{Math.round(h.equity * usdpkr.last).toLocaleString()}</span>}
        </span>
      </button>
      <Divider />
      <button className="flex flex-col rounded-[9px] px-2.5 py-0.5 text-left hover:bg-[var(--hover)]" onClick={() => goTo('positions')} title="Open P&L across positions">
        <span className="eyebrow">Open P&L</span>
        <span className={`num text-[13px] font-semibold ${h.positions || h.unrealized ? (h.unrealized >= 0 ? 'up' : 'down') : 'faint'}`}>{h.positions || h.unrealized ? fmtUsd(h.unrealized, true) : '—'}</span>
      </button>
      <Divider />
      <button
        className="flex flex-col rounded-[9px] px-2.5 py-0.5 text-left hover:bg-[var(--hover)]"
        onClick={() => goTo('positions')}
        title={
          h.unprotected
            ? `${h.unprotected} position(s) have NO stop loss — the risk is unlimited. Add a stop.`
            : `If every stop is hit from here you lose ${fmtUsd(h.openRisk)} (${h.openRiskPct.toFixed(2)}% of equity).\nKeep total open risk under ~5%.`
        }
      >
        <span className="eyebrow">Open risk</span>
        <span className="flex items-center gap-2">
          {h.unprotected ? (
            <span className="chip chip-down !px-1.5 !py-0 font-semibold">{h.unprotected} no stop</span>
          ) : (
            <span className="num text-[13px] font-semibold" style={{ color: h.positions ? riskColor : 'var(--faint)' }}>
              {h.positions ? `${h.openRiskPct.toFixed(1)}%` : '0%'}
            </span>
          )}
          <span className="h-1 w-12 overflow-hidden rounded-full" style={{ background: 'var(--panel2)' }}>
            <span className="block h-full rounded-full transition-all" style={{ width: `${h.unprotected ? 100 : riskFill}%`, background: riskColor }} />
          </span>
        </span>
      </button>
      <Divider className="hidden xl:block" />
      <div className="hidden flex-col px-2.5 py-0.5 xl:flex" title="Share of equity locked as margin. Near 100% → margin call, then forced liquidation.">
        <span className="eyebrow">Margin</span>
        <span className={`num text-[13px] font-semibold ${h.marginUsedPct > 50 ? 'warn' : h.positions ? '' : 'faint'}`}>{h.marginUsedPct.toFixed(0)}%</span>
      </div>
      {!replay && liveAccounts.length > 1 && (
        <select
          className="ml-1 py-1 text-[12px]"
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
    </div>
  );
}

const Divider = ({ className = '' }: { className?: string }) => <div className={`h-7 w-px ${className}`} style={{ background: 'var(--border)' }} />;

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
      toast('Step with → (Shift+→ = 10 bars), Space to play/pause. Trades go to the Replay account.', 'success', 'Replay ready');
      onClose();
    } catch (e) {
      toast((e as Error).message, 'error', 'Replay');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title="Bar Replay" onClose={onClose} width={460}>
      <p className="muted mb-4 text-[12.5px] leading-relaxed">
        Load history, hide the future, and trade candle by candle. A week of practice in minutes. Replay trades use the separate <b style={{ color: 'var(--text)' }}>Replay</b> account and are tagged in your journal.
      </p>
      {replay && <div className="chip chip-warn mb-3">A replay is running ({replay.symbol} {replay.tf}). Starting a new one closes its positions.</div>}
      <div className="grid grid-cols-[96px_1fr] items-center gap-x-3 gap-y-2.5">
        <span className="label">Symbol</span>
        <input value={symbol} onChange={(e) => setSymbol(e.target.value.toUpperCase())} />
        <span className="label">Timeframe</span>
        <div className="seg w-fit">
          {['5m', '15m', '1h', '4h', '1d', '1w'].map((t) => (
            <button key={t} className={tf === t ? 'active' : ''} onClick={() => setTf(t)}>
              {t.replace('d', 'D').replace('w', 'W')}
            </button>
          ))}
        </div>
        <span className="label">Start date</span>
        <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        <span className="label">Speed</span>
        <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))}>
          {[0.5, 1, 2, 5, 10, 25, 50].map((s) => (
            <option key={s} value={s}>
              {s} bars / sec
            </option>
          ))}
        </select>
      </div>
      <p className="faint mt-3 text-[11px] leading-relaxed">
        Forex, commodity & stock intraday history reaches ~2 years back (1h/4h) or ~60 days (≤30m). Daily goes back decades. Crypto works on any timeframe since 2018.
      </p>
      <div className="mt-4 flex justify-end gap-2">
        <button className="btn btn-primary" disabled={busy} onClick={go}>
          {busy ? 'Loading…' : 'Start replay'}
        </button>
      </div>
    </Modal>
  );
}

export { SymbolSearch };
