import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import {
  CandlestickSeries,
  ColorType,
  LineSeries,
  LineStyle,
  createChart,
  createSeriesMarkers,
  type IChartApi,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import { type Candle, STANDARD_TIMEFRAMES, resolveInstrument } from '@trader/shared';
import { get, post, socket } from '../../lib/api';
import { S, activeChartCfg, useStore } from '../../lib/store';
import { cssVar, usd } from '../bottom/util';

// ---------------------------------------------------------------- API shapes (subset of @trader/backtest)
interface ParamSpec {
  default: number;
  min?: number;
  max?: number;
  step?: number;
  label?: string;
}
interface StrategyInfo {
  name: string;
  description: string;
  builtin: boolean;
  params: Record<string, ParamSpec>;
}
interface Metrics {
  bars: number;
  years: number;
  totalReturn: number;
  cagr: number;
  sharpe: number;
  sortino: number;
  calmar: number | null;
  maxDrawdown: number;
  maxDrawdownBars: number;
  annVol: number;
  exposure: number;
  trades: number;
  winRate: number;
  profitFactor: number | null;
  expectancyUsd: number;
  expectancyR: number | null;
  avgWinR: number | null;
  avgLossR: number | null;
  avgHoldBars: number;
  fees: number;
  financing: number;
  longestLossStreak: number;
  psr: number | null;
  holdReturn: number;
  holdMaxDrawdown: number;
  holdSharpe: number;
  expectancyRCI: { lo: number; hi: number } | null;
  monteCarlo: { sims: number; finalReturn: { p5: number; p50: number; p95: number }; maxDrawdown: { p50: number; p95: number }; probLoss: number; probRuin: number; ruinDrawdown: number } | null;
  rejectedOrders: number;
}
interface BtTrade {
  id: string;
  side: 'long' | 'short';
  openedAt: number;
  closedAt?: number;
  entryPrice: number;
  exitPrice?: number;
  pnl: number;
  rMultiple?: number;
  exitReason?: string;
  tag?: string;
}
interface BtResult {
  strategy: string;
  params: Record<string, number>;
  symbol: string;
  tf: string;
  metrics: Metrics;
  trades: BtTrade[];
  equity: { time: number; equity: number; hold: number }[];
  warnings: string[];
}
interface Trial {
  params: Record<string, number>;
  score: number;
  sharpe: number;
  totalReturn: number;
  maxDrawdown: number;
  trades: number;
  expectancyR: number | null;
  valid: boolean;
}
interface OptResult {
  objective: string;
  trials: Trial[];
  tested: number;
  gridSize: number;
  deflatedSharpe: number | null;
  luckSharpe: number;
  plateau: number | null;
  verdict: string;
  bestResult: BtResult | null;
}
interface Fold {
  fold: number;
  isFrom: number;
  oosFrom: number;
  oosTo: number;
  params: Record<string, number> | null;
  isScore: number | null;
  oos: Metrics | null;
}
interface WfResult {
  folds: Fold[];
  equity: { time: number; equity: number }[];
  oosReturn: number;
  oosCagr: number;
  oosSharpe: number;
  oosMaxDrawdown: number;
  oosTrades: number;
  oosUnit?: string;
  efficiency: number | null;
  paramChurn: number;
  verdict: string;
}
interface PfResult {
  strategy: string;
  params: Record<string, number>;
  symbols: string[];
  metrics: Metrics;
  equity: { time: number; equity: number; hold: number; exposure: number }[];
  bySymbol: { symbol: string; pnl: number; trades: number; avgWeight: number; exposure: number }[];
  weights: { time: number; w: Record<string, number> }[];
  warnings: string[];
}
type Response =
  | { kind: 'backtest'; result: BtResult; verdict: string; audit?: { ok: boolean; checked: number; mismatches: { bar: number; full?: string; truncated?: string }[] }; candles: Candle[]; sources: string[]; bars: number; financingSource?: string }
  | { kind: 'optimize' | 'portfolio-optimize'; result: OptResult; sources: string[]; bars: number; gridSize: number }
  | { kind: 'walkforward' | 'portfolio-walkforward'; result: WfResult; sources: string[]; bars: number; gridSize: number }
  | { kind: 'portfolio'; result: PfResult; audit?: { ok: boolean; checked: number; mismatches: { time: number; full?: string; truncated?: string }[] }; sources: string[]; skipped: string[]; symbols: string[]; financingSources?: Record<string, string> };

type Mode = 'backtest' | 'optimize' | 'walkforward';

const pct = (v: number | null | undefined, d = 1) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(d)}%`);
const n2 = (v: number | null | undefined, d = 2) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(d));
const ymd = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
const tone = (v: number | null | undefined, good = 0) => (v === null || v === undefined ? '' : v > good ? 'up' : v < good ? 'down' : '');

const PREFS_KEY = 'trader:backtest';
function loadPrefs() {
  try {
    return JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}');
  } catch {
    return {};
  }
}

export function BacktestPanel() {
  const chart = activeChartCfg();
  const saved = useMemo(loadPrefs, []);
  const [strategies, setStrategies] = useState<StrategyInfo[]>([]);
  const [loadErrors, setLoadErrors] = useState<{ file: string; error: string }[]>([]);
  const [strategy, setStrategy] = useState<string>(saved.strategy ?? 'donchian-breakout');
  const [symbol, setSymbol] = useState<string>(chart.symbol);
  const [tf, setTf] = useState<string>(STANDARD_TIMEFRAMES.includes(chart.tf as any) ? chart.tf : '1d');
  const [from, setFrom] = useState<string>(saved.from ?? '2020-01-01');
  const [to, setTo] = useState<string>('');
  const [mode, setMode] = useState<Mode>('backtest');
  // single symbol, or a portfolio over a universe on one shared account
  const [scope, setScope] = useState<'single' | 'portfolio'>(saved.scope ?? 'single');
  const [pfStrategies, setPfStrategies] = useState<StrategyInfo[]>([]);
  const [universes, setUniverses] = useState<Record<string, { description: string; symbols: string[] }>>({});
  const [universe, setUniverse] = useState<string>(saved.universe ?? '@crypto');
  const [pfStrategy, setPfStrategy] = useState<string>(saved.pfStrategy ?? 'xs-momentum');
  const [perp, setPerp] = useState(false);
  const [params, setParams] = useState<Record<string, number>>({});
  const [searchKeys, setSearchKeys] = useState<string[]>([]);
  const [risk, setRisk] = useState<number>(saved.risk ?? 1);
  const [slippage, setSlippage] = useState<'off' | 'realistic' | 'harsh'>(saved.slippage ?? 'realistic');
  const [fill, setFill] = useState<'next_open' | 'close'>('next_open');
  const [limitFill, setLimitFill] = useState<'through' | 'touch'>('through');
  const [magnify, setMagnify] = useState<string>('');
  const [audit, setAudit] = useState(true);
  const [objective, setObjective] = useState('sharpe');
  const [minTrades, setMinTrades] = useState(30);
  const [folds, setFolds] = useState(5);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [res, setRes] = useState<Response | null>(null);
  const runId = useRef('');

  const spec = scope === 'portfolio' ? pfStrategies.find((s) => s.name === pfStrategy) : strategies.find((s) => s.name === strategy);

  useEffect(() => {
    get<{ strategies: StrategyInfo[]; errors: { file: string; error: string }[]; portfolioStrategies?: StrategyInfo[]; universes?: Record<string, { description: string; symbols: string[] }> }>('/strategies')
      .then((r) => {
        setStrategies(r.strategies);
        setLoadErrors(r.errors);
        setPfStrategies(r.portfolioStrategies ?? []);
        setUniverses(r.universes ?? {});
      })
      .catch((e) => setErr(e.message));
  }, []);
  useEffect(() => {
    if (!spec) return;
    setParams(Object.fromEntries(Object.entries(spec.params).map(([k, p]) => [k, p.default])));
    setSearchKeys(Object.entries(spec.params).filter(([, p]) => p.min !== undefined && p.max !== undefined).slice(0, 2).map(([k]) => k));
  }, [spec?.name]);
  useEffect(() => {
    const off = socket.on('backtest_progress', (m) => {
      if (m.id === runId.current) setProgress({ done: m.done, total: m.total });
    });
    return () => void off();
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && S().set({ backtestOpen: false });
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const gridSize = useMemo(() => {
    if (!spec) return 0;
    return searchKeys.reduce((a, k) => {
      const p = spec.params[k];
      if (!p || p.min === undefined || p.max === undefined) return a;
      const step = p.step ?? 1;
      return a * (Math.floor((p.max - p.min) / step + 1e-9) + 1);
    }, 1);
  }, [spec, searchKeys]);

  const run = async (m: Mode = mode, overrideParams?: Record<string, number>) => {
    setBusy(true);
    setErr(null);
    setProgress(null);
    runId.current = `bt${Date.now()}`;
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify({ strategy, from, risk, slippage, scope, universe, pfStrategy }));
    } catch {
      /* ignore */
    }
    try {
      const pf = scope === 'portfolio';
      const body = {
        id: runId.current,
        mode: pf ? (m === 'backtest' ? 'portfolio' : `portfolio-${m}`) : m,
        strategy: pf ? pfStrategy : strategy,
        symbol: pf ? undefined : resolveInstrument(symbol).symbol,
        universe: pf ? universe : undefined,
        perp,
        tf,
        from: from ? Math.floor(Date.parse(from) / 1000) : undefined,
        to: to ? Math.floor(Date.parse(to) / 1000) : undefined,
        params: overrideParams ?? params,
        config: { risk: risk / 100, slippage, fill, limitFill },
        magnify: pf ? undefined : magnify || undefined,
        audit: m === 'backtest' && audit,
        optimize: m !== 'backtest' ? searchKeys.filter((k) => spec?.params[k]) : undefined,
        objective,
        minTrades,
        folds,
      };
      setRes(await post<Response>('/backtest', body));
      if (overrideParams) setParams(overrideParams);
      setMode(m);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };

  const close = () => S().set({ backtestOpen: false });

  return (
    <div className="backdrop fixed inset-0 z-[130] flex items-stretch justify-center p-4" onMouseDown={close}>
      <div className="pop flex h-full w-full max-w-[1320px] flex-col overflow-hidden" onMouseDown={(e) => e.stopPropagation()}>
        <div className="flex shrink-0 items-center gap-3 px-4 py-3 hair-b">
          <div className="leading-tight">
            <div className="text-[15px] font-semibold tracking-tight">Strategy Lab</div>
            <div className="faint text-[11px]">Backtest through the real paper broker · optimise with luck deflation · prove it on unseen data</div>
          </div>
          <div className="ml-4 flex rounded-[9px] p-0.5" style={{ background: 'var(--input)', border: '1px solid var(--border)' }}>
            {(['single', 'portfolio'] as const).map((v) => (
              <button key={v} className={`rounded-[7px] px-2.5 py-0.5 text-[11.5px] ${scope === v ? 'btn-primary' : ''}`} style={scope === v ? undefined : { background: 'transparent', border: 'none' }} onClick={() => (setScope(v), setRes(null))}>
                {v === 'single' ? 'One symbol' : 'Portfolio'}
              </button>
            ))}
          </div>
          <div className="ml-2 flex">
            {(['backtest', 'optimize', 'walkforward'] as const).map((v) => (
              <button key={v} className={`tab ${mode === v ? 'active' : ''}`} onClick={() => setMode(v)}>
                {v === 'backtest' ? 'Backtest' : v === 'optimize' ? 'Optimise' : 'Walk-forward'}
              </button>
            ))}
          </div>
          <button className="icon-btn ml-auto" onClick={close} title="Close (Esc)">
            ✕
          </button>
        </div>

        <div className="flex min-h-0 flex-1">
          {/* ------------------------------------------------ setup column */}
          <div className="w-[300px] shrink-0 overflow-y-auto p-3 text-[12px]" style={{ borderRight: '1px solid var(--border)' }}>
            <Field label={scope === 'portfolio' ? 'Portfolio strategy' : 'Strategy'}>
              <select className="w-full" value={scope === 'portfolio' ? pfStrategy : strategy} onChange={(e) => (scope === 'portfolio' ? setPfStrategy(e.target.value) : setStrategy(e.target.value))}>
                {(scope === 'portfolio' ? pfStrategies : strategies).map((s) => (
                  <option key={s.name} value={s.name}>
                    {s.name}
                    {s.builtin ? '' : ' (yours)'}
                  </option>
                ))}
              </select>
              {spec && <div className="faint mt-1 text-[11px] leading-snug">{spec.description}</div>}
              {loadErrors.map((e) => (
                <div key={e.file} className="down mt-1 text-[11px]">
                  {e.file.split(/[\\/]/).pop()}: {e.error}
                </div>
              ))}
            </Field>
            {scope === 'portfolio' && (
              <Field label="Universe">
                <select className="w-full" value={universe.startsWith('@') ? universe : ''} onChange={(e) => e.target.value && setUniverse(e.target.value)}>
                  {Object.entries(universes).map(([k, u]) => (
                    <option key={k} value={`@${k}`}>
                      @{k} — {u.symbols.length ? `${u.symbols.length} symbols` : "point-in-time"}
                    </option>
                  ))}
                  <option value="">custom list…</option>
                </select>
                <input className="mt-1 w-full" value={universe} onChange={(e) => setUniverse(e.target.value)} placeholder="@sectors,SPY or BTCUSDT,ETHUSDT,…" />
                {universes[universe.slice(1)] && <div className="faint mt-1 text-[11px] leading-snug">{universes[universe.slice(1)].description}</div>}
                <label className="mt-1 flex items-center gap-2" title="Model crypto as the USDT perpetual swap: pays/receives the real historical 8-hourly funding (Bybit)">
                  <input type="checkbox" checked={perp} onChange={(e) => setPerp(e.target.checked)} />
                  <span>crypto as perps (historical funding)</span>
                </label>
              </Field>
            )}
            <div className="grid grid-cols-2 gap-2">
              {scope === 'single' && (
                <Field label="Symbol">
                  <input className="w-full" value={symbol} onChange={(e) => setSymbol(e.target.value.toUpperCase())} />
                </Field>
              )}
              <Field label="Timeframe">
                <select className="w-full" value={tf} onChange={(e) => setTf(e.target.value)}>
                  {STANDARD_TIMEFRAMES.map((t) => (
                    <option key={t}>{t}</option>
                  ))}
                </select>
              </Field>
              <Field label="From">
                <input className="w-full" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
              </Field>
              <Field label="To">
                <input className="w-full" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
              </Field>
            </div>

            {spec && Object.keys(spec.params).length > 0 && (
              <Field label={mode === 'backtest' ? 'Parameters' : 'Parameters — tick the ones to search'}>
                {Object.entries(spec.params).map(([k, p]) => (
                  <div key={k} className="mb-1 flex items-center gap-2" title={p.label}>
                    {mode !== 'backtest' && (
                      <input
                        type="checkbox"
                        disabled={p.min === undefined}
                        checked={searchKeys.includes(k)}
                        onChange={(e) => setSearchKeys((s) => (e.target.checked ? [...s, k] : s.filter((x) => x !== k)))}
                      />
                    )}
                    <span className="w-[72px] truncate">{k}</span>
                    {mode !== 'backtest' && searchKeys.includes(k) ? (
                      <span className="faint num text-[11px]">
                        {p.min} … {p.max} step {p.step ?? 1}
                      </span>
                    ) : (
                      <input className="num w-[80px]" type="number" step={p.step ?? 'any'} value={params[k] ?? p.default} onChange={(e) => setParams({ ...params, [k]: Number(e.target.value) })} />
                    )}
                  </div>
                ))}
                {mode !== 'backtest' && <div className="faint text-[11px]">{gridSize} combinations{gridSize > 1000 ? ' — 1 000 will be sampled' : ''}</div>}
              </Field>
            )}

            <Field label="Execution">
              <div className="grid grid-cols-2 gap-2">
                <label className="flex flex-col gap-0.5">
                  <span className="faint text-[10.5px]">Risk / trade %</span>
                  <input className="num" type="number" step="0.25" min="0.1" value={risk} onChange={(e) => setRisk(Number(e.target.value))} />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="faint text-[10.5px]">Slippage</span>
                  <select value={slippage} onChange={(e) => setSlippage(e.target.value as any)}>
                    <option value="off">off</option>
                    <option value="realistic">realistic</option>
                    <option value="harsh">harsh (+1 spread)</option>
                  </select>
                </label>
                <label className="flex flex-col gap-0.5" title="next_open: no lookahead (honest). close: fills on the signal bar's close (optimistic)">
                  <span className="faint text-[10.5px]">Fill</span>
                  <select value={fill} onChange={(e) => setFill(e.target.value as any)}>
                    <option value="next_open">next open</option>
                    <option value="close">signal close</option>
                  </select>
                </label>
                <label className="flex flex-col gap-0.5" title="trade-through: a resting limit (entry or target) needs price to trade beyond it — at exactly your price you'd be queued and often missed">
                  <span className="faint text-[10.5px]">Limit fills</span>
                  <select value={limitFill} onChange={(e) => setLimitFill(e.target.value as any)}>
                    <option value="through">trade-through</option>
                    <option value="touch">on touch</option>
                  </select>
                </label>
                <label className="flex flex-col gap-0.5" title="Walk each bar with real lower-timeframe bars, so stop-vs-target order comes from data">
                  <span className="faint text-[10.5px]">Bar magnifier</span>
                  <select value={magnify} onChange={(e) => setMagnify(e.target.value)}>
                    <option value="">off</option>
                    {STANDARD_TIMEFRAMES.filter((t) => tfSec(t) < tfSec(tf)).map((t) => (
                      <option key={t}>{t}</option>
                    ))}
                  </select>
                </label>
              </div>
              {mode === 'backtest' && (
                <label className="mt-2 flex items-center gap-2">
                  <input type="checkbox" checked={audit} onChange={(e) => setAudit(e.target.checked)} />
                  <span>Lookahead audit</span>
                </label>
              )}
            </Field>

            {mode !== 'backtest' && (
              <Field label="Search">
                <div className="grid grid-cols-2 gap-2">
                  <label className="flex flex-col gap-0.5">
                    <span className="faint text-[10.5px]">Objective</span>
                    <select value={objective} onChange={(e) => setObjective(e.target.value)}>
                      {['sharpe', 'sortino', 'calmar', 'return', 'expectancy', 'profit_factor'].map((o) => (
                        <option key={o}>{o}</option>
                      ))}
                    </select>
                  </label>
                  <label className="flex flex-col gap-0.5">
                    <span className="faint text-[10.5px]">Min trades</span>
                    <input className="num" type="number" value={minTrades} onChange={(e) => setMinTrades(Number(e.target.value))} />
                  </label>
                  {mode === 'walkforward' && (
                    <label className="flex flex-col gap-0.5">
                      <span className="faint text-[10.5px]">Folds</span>
                      <input className="num" type="number" min={2} max={12} value={folds} onChange={(e) => setFolds(Number(e.target.value))} />
                    </label>
                  )}
                </div>
              </Field>
            )}

            <button className="btn btn-primary mt-2 w-full" disabled={busy || !spec} onClick={() => run()}>
              {busy ? (progress ? `Running… ${progress.done}/${progress.total}` : 'Running…') : mode === 'backtest' ? 'Run backtest' : mode === 'optimize' ? 'Optimise' : 'Run walk-forward'}
            </button>
            {err && <div className="down mt-2 text-[11.5px]">{err}</div>}
            <div className="faint mt-3 text-[10.5px] leading-snug">
              Write your own in <span className="num">strategies/*.ts</span> (see example-breakout.ts). Same broker as the paper account: real spread, fees, slippage, financing, stop-outs.
            </div>
          </div>

          {/* ------------------------------------------------ results */}
          <div className="min-w-0 flex-1 overflow-y-auto p-4">
            {!res && !busy && <Empty />}
            {busy && !res && <div className="muted text-[12px]">Fetching history and running…</div>}
            {res?.kind === 'backtest' && <BacktestView r={res} />}
            {(res?.kind === 'optimize' || res?.kind === 'portfolio-optimize') && <OptimizeView r={res} onPick={(p) => run('backtest', p)} />}
            {(res?.kind === 'walkforward' || res?.kind === 'portfolio-walkforward') && <WalkForwardView r={res} />}
            {res?.kind === 'portfolio' && <PortfolioView r={res} />}
          </div>
        </div>
      </div>
    </div>
  );
}

const tfSec = (t: string) => ({ m: 60, h: 3600, d: 86400, w: 604800 })[t.slice(-1) as 'm'] * Number(t.slice(0, -1));

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="mb-3">
      <div className="eyebrow mb-1">{label}</div>
      {children}
    </div>
  );
}

function Empty() {
  return (
    <div className="muted max-w-[620px] text-[12.5px] leading-relaxed">
      <div className="mb-2 text-[14px] font-semibold" style={{ color: 'var(--text)' }}>
        The three questions every strategy has to survive
      </div>
      <ol className="list-decimal space-y-2 pl-5">
        <li>
          <b>Backtest</b> — does it make money after real costs, with fills at the next bar's open, and is the Sharpe distinguishable from luck (PSR)? The lookahead
          audit proves it isn't peeking at the future.
        </li>
        <li>
          <b>Optimise</b> — how good are the best settings, and how much of that is just the best of many random tries (Deflated Sharpe)? Do the neighbouring settings also
          work, or is it a lone spike?
        </li>
        <li>
          <b>Walk-forward</b> — tune on one window, trade the next one it has never seen, repeat. Only the unseen results count. Most strategies die here; the ones that don't
          are worth paper-trading.
        </li>
      </ol>
    </div>
  );
}

function Kpi({ label, value, sub, cls = '' }: { label: string; value: string; sub?: string; cls?: string }) {
  return (
    <div className="card px-3 py-2">
      <div className="faint text-[10.5px]">{label}</div>
      <div className={`num text-[16px] font-semibold ${cls}`}>{value}</div>
      {sub && <div className="faint num text-[10.5px]">{sub}</div>}
    </div>
  );
}

function Verdict({ text, good }: { text: string; good: boolean }) {
  return (
    <div className="card mb-3 px-3 py-2 text-[12.5px]" style={{ borderLeft: `3px solid var(${good ? '--up' : '--warn'})` }}>
      {text}
    </div>
  );
}

function BacktestView({ r }: { r: Extract<Response, { kind: 'backtest' }> }) {
  const m = r.result.metrics;
  const good = /statistically supported/.test(r.verdict);
  return (
    <div>
      <div className="mb-2 text-[12px]">
        <b>{r.result.strategy}</b> on <b>{r.result.symbol}</b> {r.result.tf} · {m.bars} bars, {n2(m.years, 1)} years · data {r.sources.join(', ')} ·{' '}
        {Object.entries(r.result.params)
          .map(([k, v]) => `${k}=${v}`)
          .join(' ')}
      </div>
      <Verdict text={r.verdict} good={good} />
      <div className="mb-3 grid grid-cols-6 gap-2">
        <Kpi label="Return" value={pct(m.totalReturn)} sub={`CAGR ${pct(m.cagr)} · hold ${pct(m.holdReturn)}`} cls={tone(m.totalReturn)} />
        <Kpi label="Sharpe" value={n2(m.sharpe)} sub={`Sortino ${n2(m.sortino)} · hold ${n2(m.holdSharpe)}`} cls={tone(m.sharpe)} />
        <Kpi label="Max drawdown" value={pct(m.maxDrawdown)} sub={`hold ${pct(m.holdMaxDrawdown)} · Calmar ${n2(m.calmar)}`} cls="down" />
        <Kpi label="Trades" value={String(m.trades)} sub={`win ${pct(m.winRate, 0)} · PF ${n2(m.profitFactor)}`} />
        <Kpi
          label="Expectancy"
          value={m.expectancyR !== null ? `${n2(m.expectancyR)}R` : usd(m.expectancyUsd)}
          sub={m.expectancyRCI ? `95% CI ${n2(m.expectancyRCI.lo)}…${n2(m.expectancyRCI.hi)}R` : undefined}
          cls={tone(m.expectancyR ?? m.expectancyUsd)}
        />
        <Kpi label="P(Sharpe > 0)" value={pct(m.psr, 0)} sub="probabilistic Sharpe" cls={m.psr !== null && m.psr >= 0.95 ? 'up' : m.psr !== null && m.psr < 0.5 ? 'down' : ''} />
      </div>
      <PriceChart candles={r.candles} trades={r.result.trades} />
      <div className="eyebrow mb-1 mt-3">Equity — strategy vs buy & hold</div>
      <LinesChart height={200} series={[{ data: r.result.equity.map((e) => ({ time: e.time, value: e.equity })), color: '--accent' }, { data: r.result.equity.map((e) => ({ time: e.time, value: e.hold })), color: '--muted', dashed: true }]} />
      <div className="mt-3 grid grid-cols-2 gap-3 text-[12px]">
        <div className="card p-3">
          <div className="eyebrow mb-1">Details</div>
          <Row k="Avg win / loss" v={`${n2(m.avgWinR)}R / ${n2(m.avgLossR)}R`} />
          <Row k="Avg hold" v={`${n2(m.avgHoldBars, 1)} bars`} />
          <Row k="Exposure" v={pct(m.exposure, 0)} />
          <Row k="Annual volatility" v={pct(m.annVol)} />
          <Row k="Longest underwater" v={`${m.maxDrawdownBars} bars`} />
          <Row k="Worst losing streak" v={String(m.longestLossStreak)} />
          <Row k="Fees / financing" v={`${usd(m.fees)} / ${usd(m.financing)}`} />
          {m.rejectedOrders > 0 && <Row k="Rejected orders" v={String(m.rejectedOrders)} />}
        </div>
        <div className="card p-3">
          <div className="eyebrow mb-1">Monte Carlo — same trades, different order</div>
          {m.monteCarlo ? (
            <>
              <Row k="Return p5 / p50 / p95" v={`${pct(m.monteCarlo.finalReturn.p5)} / ${pct(m.monteCarlo.finalReturn.p50)} / ${pct(m.monteCarlo.finalReturn.p95)}`} />
              <Row k="Closed-trade max DD p50 / p95" v={`${pct(m.monteCarlo.maxDrawdown.p50)} / ${pct(m.monteCarlo.maxDrawdown.p95)}`} />
              <Row k="Chance of ending down" v={pct(m.monteCarlo.probLoss, 0)} />
              <Row k={`Chance of a ${pct(m.monteCarlo.ruinDrawdown, 0)} drawdown`} v={pct(m.monteCarlo.probRuin, 0)} />
            </>
          ) : (
            <div className="faint">Needs at least 2 trades.</div>
          )}
          {r.audit && (
            <div className={`mt-2 ${r.audit.ok ? 'up' : 'down'}`}>
              Lookahead audit: {r.audit.ok ? `pass (${r.audit.checked} checks)` : 'FAIL — the strategy uses future data'}
              {r.audit.mismatches.slice(0, 3).map((x) => (
                <div key={x.bar} className="faint text-[11px]">
                  bar {x.bar}: {x.full ?? '—'} vs {x.truncated ?? '—'}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      {r.result.warnings.length > 0 && (
        <div className="mt-3 text-[11.5px]">
          {r.result.warnings.map((w, i) => (
            <div key={i} className="warn">
              ! {w}
            </div>
          ))}
        </div>
      )}
      <TradesTable trades={r.result.trades} />
    </div>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex justify-between gap-2 py-0.5">
      <span className="muted">{k}</span>
      <span className="num">{v}</span>
    </div>
  );
}

function TradesTable({ trades }: { trades: BtTrade[] }) {
  const [all, setAll] = useState(false);
  const rows = all ? trades : trades.slice(-25);
  return (
    <div className="mt-3">
      <div className="eyebrow mb-1">
        Trades {trades.length > 25 && <button className="ml-2 underline" onClick={() => setAll(!all)}>{all ? 'last 25' : `all ${trades.length}`}</button>}
      </div>
      <table className="tbl w-full text-[11.5px]">
        <thead>
          <tr>
            <th className="text-left">Opened</th>
            <th className="text-left">Side</th>
            <th className="text-right">Entry</th>
            <th className="text-right">Exit</th>
            <th className="text-right">P&L</th>
            <th className="text-right">R</th>
            <th className="text-left">Exit</th>
            <th className="text-left">Setup</th>
          </tr>
        </thead>
        <tbody>
          {[...rows].reverse().map((t) => (
            <tr key={t.id}>
              <td className="num">{new Date(t.openedAt * 1000).toISOString().slice(0, 16).replace('T', ' ')}</td>
              <td className={t.side === 'long' ? 'up' : 'down'}>{t.side}</td>
              <td className="num text-right">{t.entryPrice}</td>
              <td className="num text-right">{t.exitPrice ?? '—'}</td>
              <td className={`num text-right ${tone(t.pnl)}`}>{usd(t.pnl)}</td>
              <td className={`num text-right ${tone(t.rMultiple)}`}>{t.rMultiple !== undefined ? t.rMultiple.toFixed(2) : '—'}</td>
              <td className="muted">{t.exitReason}</td>
              <td className="muted">{t.tag}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function OptimizeView({ r, onPick }: { r: Extract<Response, { kind: 'optimize' | 'portfolio-optimize' }>; onPick: (p: Record<string, number>) => void }) {
  const o = r.result;
  const keys = o.trials.length ? Object.keys(o.trials[0].params) : [];
  const varying = keys.filter((k) => new Set(o.trials.map((t) => t.params[k])).size > 1);
  return (
    <div>
      <div className="mb-2 text-[12px]">
        Tested <b>{o.tested}</b> of {o.gridSize} parameter sets{r.bars ? ` on ${r.bars} bars` : ''}, ranked by <b>{o.objective}</b>.
      </div>
      <Verdict text={o.verdict} good={(o.deflatedSharpe ?? 0) >= 0.95 && (o.plateau ?? 0) >= 0.7} />
      <div className="mb-3 grid grid-cols-4 gap-2">
        <Kpi label="Deflated Sharpe" value={pct(o.deflatedSharpe, 0)} sub="P(winner beats best-of-N luck)" cls={(o.deflatedSharpe ?? 0) >= 0.95 ? 'up' : 'down'} />
        <Kpi label="Luck benchmark" value={n2(o.luckSharpe)} sub={`Sharpe the best of ${o.tested} random tries would show`} />
        <Kpi label="Plateau" value={n2(o.plateau)} sub="neighbours ÷ best (1 = flat, 0 = spike)" cls={(o.plateau ?? 0) >= 0.7 ? 'up' : 'warn'} />
        <Kpi label="Best Sharpe" value={n2(o.trials[0]?.sharpe)} sub={o.trials[0] ? `${o.trials[0].trades} trades` : undefined} />
      </div>
      {varying.length === 2 && <Heatmap trials={o.trials} x={varying[0]} y={varying[1]} />}
      <div className="eyebrow mb-1 mt-3">Top sets — click one to backtest it</div>
      <table className="tbl w-full text-[11.5px]">
        <thead>
          <tr>
            <th>#</th>
            {varying.map((k) => (
              <th key={k} className="text-right">
                {k}
              </th>
            ))}
            <th className="text-right">score</th>
            <th className="text-right">Sharpe</th>
            <th className="text-right">return</th>
            <th className="text-right">max DD</th>
            <th className="text-right">trades</th>
            <th className="text-right">exp R</th>
          </tr>
        </thead>
        <tbody>
          {o.trials.slice(0, 20).map((t, i) => (
            <tr key={i} className="cursor-pointer" onClick={() => onPick(t.params)} style={{ opacity: t.valid ? 1 : 0.5 }}>
              <td>{i + 1}</td>
              {varying.map((k) => (
                <td key={k} className="num text-right">
                  {t.params[k]}
                </td>
              ))}
              <td className="num text-right">{n2(t.score)}</td>
              <td className="num text-right">{n2(t.sharpe)}</td>
              <td className={`num text-right ${tone(t.totalReturn)}`}>{pct(t.totalReturn)}</td>
              <td className="num text-right">{pct(t.maxDrawdown)}</td>
              <td className="num text-right">{t.trades}</td>
              <td className="num text-right">{n2(t.expectancyR)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Two-parameter score surface: a robust edge is a broad warm region, a curve-fit is one hot cell. */
function Heatmap({ trials, x, y }: { trials: Trial[]; x: string; y: string }) {
  const xs = [...new Set(trials.map((t) => t.params[x]))].sort((a, b) => a - b);
  const ys = [...new Set(trials.map((t) => t.params[y]))].sort((a, b) => a - b);
  const cell = new Map(trials.map((t) => [`${t.params[x]}|${t.params[y]}`, t]));
  const scores = trials.filter((t) => t.valid).map((t) => t.score);
  const lo = Math.min(...scores, 0);
  const hi = Math.max(...scores, 0.0001);
  const color = (t?: Trial) => {
    if (!t || !t.valid) return 'var(--panel2, transparent)';
    const v = t.score;
    if (v >= 0) return `color-mix(in srgb, var(--up) ${Math.round((v / hi) * 85) + 10}%, transparent)`;
    return `color-mix(in srgb, var(--down) ${Math.round((v / lo) * 85) + 10}%, transparent)`;
  };
  return (
    <div>
      <div className="eyebrow mb-1">
        Score surface — {y} (rows) × {x} (columns)
      </div>
      <div className="inline-grid gap-[2px] text-[10px]" style={{ gridTemplateColumns: `48px repeat(${xs.length}, minmax(34px, 1fr))` }}>
        <div />
        {xs.map((v) => (
          <div key={v} className="faint num text-center">
            {v}
          </div>
        ))}
        {ys.map((yv) => (
          <Fragment key={yv}>
            <div key={`l${yv}`} className="faint num pr-1 text-right">
              {yv}
            </div>
            {xs.map((xv) => {
              const t = cell.get(`${xv}|${yv}`);
              return (
                <div key={`${xv}|${yv}`} className="num py-1 text-center" style={{ background: color(t), borderRadius: 2 }} title={t ? `${x}=${xv} ${y}=${yv}: score ${n2(t.score)}, ${t.trades} trades` : ''}>
                  {t?.valid ? n2(t.score, 1) : '·'}
                </div>
              );
            })}
          </Fragment>
        ))}
      </div>
    </div>
  );
}

function WalkForwardView({ r }: { r: Extract<Response, { kind: 'walkforward' | 'portfolio-walkforward' }> }) {
  const w = r.result;
  return (
    <div>
      <Verdict text={w.verdict} good={w.oosReturn > 0 && (w.efficiency ?? 0) >= 0.5 && w.oosTrades >= 30} />
      <div className="mb-3 grid grid-cols-5 gap-2">
        <Kpi label="Out-of-sample return" value={pct(w.oosReturn)} sub={`CAGR ${pct(w.oosCagr)}`} cls={tone(w.oosReturn)} />
        <Kpi label="OOS Sharpe" value={n2(w.oosSharpe)} cls={tone(w.oosSharpe)} />
        <Kpi label="OOS max DD" value={pct(w.oosMaxDrawdown)} cls="down" />
        <Kpi label="WF efficiency" value={pct(w.efficiency, 0)} sub="OOS ÷ in-sample annual return" cls={(w.efficiency ?? 0) >= 0.5 ? 'up' : 'warn'} />
        <Kpi label="Parameter churn" value={pct(w.paramChurn, 0)} sub={`${w.oosTrades} OOS ${w.oosUnit ?? 'trades'}`} cls={w.paramChurn > 0.6 ? 'warn' : ''} />
      </div>
      <div className="eyebrow mb-1">Stitched out-of-sample equity (growth of 1)</div>
      <LinesChart height={220} series={[{ data: w.equity.map((e) => ({ time: e.time, value: e.equity })), color: '--accent' }]} />
      <table className="tbl mt-3 w-full text-[11.5px]">
        <thead>
          <tr>
            <th>Fold</th>
            <th className="text-left">Tuned on (from)</th>
            <th className="text-left">Traded unseen</th>
            <th className="text-left">Chosen params</th>
            <th className="text-right">IS score</th>
            <th className="text-right">OOS return</th>
            <th className="text-right">OOS DD</th>
            <th className="text-right">trades</th>
          </tr>
        </thead>
        <tbody>
          {w.folds.map((f) => (
            <tr key={f.fold}>
              <td>{f.fold}</td>
              <td className="num">{ymd(f.isFrom)}</td>
              <td className="num">
                {ymd(f.oosFrom)} → {ymd(f.oosTo)}
              </td>
              <td className="num">{f.params ? Object.entries(f.params).map(([k, v]) => `${k}=${v}`).join(' ') : 'no valid set'}</td>
              <td className="num text-right">{n2(f.isScore)}</td>
              <td className={`num text-right ${tone(f.oos?.totalReturn)}`}>{pct(f.oos?.totalReturn)}</td>
              <td className="num text-right">{pct(f.oos?.maxDrawdown)}</td>
              <td className="num text-right">{f.oos?.trades ?? 0}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------- charts

function useThemedChart(el: React.RefObject<HTMLDivElement | null>, height: number) {
  const theme = useStore((s) => s.theme);
  const [chart, setChart] = useState<IChartApi | null>(null);
  useEffect(() => {
    if (!el.current) return;
    const c = createChart(el.current, { autoSize: true, height, timeScale: { timeVisible: true, secondsVisible: false, minBarSpacing: 0.001 }, rightPriceScale: { scaleMargins: { top: 0.08, bottom: 0.08 } } });
    setChart(c);
    return () => {
      c.remove();
      setChart(null);
    };
  }, []);
  useEffect(() => {
    if (!chart) return;
    chart.applyOptions({
      layout: { background: { type: ColorType.Solid, color: cssVar('--panel') }, textColor: cssVar('--muted'), fontSize: 11 },
      grid: { vertLines: { color: cssVar('--border') }, horzLines: { color: cssVar('--border'), style: LineStyle.Dotted } },
      rightPriceScale: { borderColor: cssVar('--border2') },
      timeScale: { borderColor: cssVar('--border2') },
    });
  }, [chart, theme]);
  return chart;
}

function PriceChart({ candles, trades }: { candles: Candle[]; trades: BtTrade[] }) {
  const el = useRef<HTMLDivElement>(null);
  const chart = useThemedChart(el, 300);
  useEffect(() => {
    if (!chart) return;
    const s = chart.addSeries(CandlestickSeries, {
      upColor: cssVar('--up'),
      downColor: cssVar('--down'),
      wickUpColor: cssVar('--up'),
      wickDownColor: cssVar('--down'),
      borderVisible: false,
      priceLineVisible: false,
    });
    s.setData(candles.map((c) => ({ time: c.time as UTCTimestamp, open: c.open, high: c.high, low: c.low, close: c.close })));
    const marks: SeriesMarker<Time>[] = [];
    const labels = trades.length <= 60;
    for (const t of trades.slice(-400)) {
      marks.push({ time: t.openedAt as UTCTimestamp, position: t.side === 'long' ? 'belowBar' : 'aboveBar', shape: t.side === 'long' ? 'arrowUp' : 'arrowDown', color: cssVar('--accent'), text: '' });
      if (t.closedAt) marks.push({ time: t.closedAt as UTCTimestamp, position: t.side === 'long' ? 'aboveBar' : 'belowBar', shape: 'circle', color: cssVar(t.pnl >= 0 ? '--up' : '--down'), text: labels && t.rMultiple !== undefined ? `${t.rMultiple.toFixed(1)}R` : '' });
    }
    // markers must be time-ordered and snapped to bar times
    const times = candles.map((c) => c.time);
    const snap = (t: number) => {
      let lo = 0;
      let hi = times.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (times[mid] <= t) lo = mid;
        else hi = mid - 1;
      }
      return times[lo];
    };
    const m = createSeriesMarkers(s, marks.map((x) => ({ ...x, time: snap(x.time as number) as UTCTimestamp })).sort((a, b) => (a.time as number) - (b.time as number)));
    chart.timeScale().fitContent();
    return () => {
      m.detach();
      chart.removeSeries(s);
    };
  }, [chart, candles, trades]);
  return <div ref={el} className="w-full" style={{ height: 300 }} />;
}

function LinesChart({ series, height }: { series: { data: { time: number; value: number }[]; color: string; dashed?: boolean }[]; height: number }) {
  const el = useRef<HTMLDivElement>(null);
  const chart = useThemedChart(el, height);
  useEffect(() => {
    if (!chart) return;
    const added = series.map((s) => {
      const ls = chart.addSeries(LineSeries, { color: cssVar(s.color), lineWidth: 2, lineStyle: s.dashed ? LineStyle.Dashed : LineStyle.Solid, priceLineVisible: false, lastValueVisible: true });
      const seen = new Set<number>();
      ls.setData(s.data.filter((p) => !seen.has(p.time) && seen.add(p.time)).map((p) => ({ time: p.time as UTCTimestamp, value: p.value })));
      return ls;
    });
    chart.timeScale().fitContent();
    return () => added.forEach((a) => chart.removeSeries(a));
  }, [chart, series]);
  return <div ref={el} className="w-full" style={{ height }} />;
}

const PALETTE = ['#4f8cff', '#22c55e', '#f59e0b', '#ef4444', '#a855f7', '#14b8a6', '#eab308', '#ec4899', '#64748b', '#84cc16', '#f97316', '#06b6d4'];

/** Multi-symbol result: equity vs equal-weight hold, contribution by symbol, current weights. */
function PortfolioView({ r }: { r: Extract<Response, { kind: 'portfolio' }> }) {
  const p = r.result;
  const m = p.metrics;
  const e = p.equity;
  const holdRet = e.length ? e[e.length - 1].hold / e[0].hold - 1 : 0;
  const last = p.weights[p.weights.length - 1]?.w ?? {};
  const held = Object.entries(last).filter(([, w]) => w !== 0).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
  const rows = [...p.bySymbol].sort((a, b) => b.pnl - a.pnl);
  const maxAbs = Math.max(1, ...rows.map((x) => Math.abs(x.pnl)));
  const good = m.totalReturn > holdRet && (m.psr ?? 0) >= 0.95;
  return (
    <div>
      <div className="mb-2 text-[12px]">
        <b>{p.strategy}</b> on {p.symbols.length} symbols · {ymd(e[0]?.time ?? 0)} → {ymd(e[e.length - 1]?.time ?? 0)} · {m.years.toFixed(1)} years · data {r.sources.join(', ')}
        {r.skipped.length > 0 && <span className="warn"> · skipped {r.skipped.length}: {r.skipped.slice(0, 4).join('; ')}</span>}
      </div>
      <Verdict
        good={good}
        text={
          m.totalReturn <= 0
            ? `Lost ${pct(-m.totalReturn)} while an equal-weight hold of the same universe made ${pct(holdRet)}.`
            : m.totalReturn < holdRet
              ? `Made ${pct(m.totalReturn)}, less than simply holding the universe equally (${pct(holdRet)}). Check whether the drawdown saving (${pct(m.maxDrawdown)} vs the hold) is worth it.`
              : `Beat the equal-weight hold (${pct(m.totalReturn)} vs ${pct(holdRet)}), PSR ${pct(m.psr, 0)}. Confirm with walk-forward before trusting it.`
        }
      />
      <div className="mb-3 grid grid-cols-6 gap-2">
        <Kpi label="Return" value={pct(m.totalReturn)} sub={`CAGR ${pct(m.cagr)}`} cls={tone(m.totalReturn)} />
        <Kpi label="vs hold" value={pct(holdRet)} sub="equal weight, bought once" />
        <Kpi label="Sharpe" value={n2(m.sharpe)} sub={`Sortino ${n2(m.sortino)}`} />
        <Kpi label="Max drawdown" value={pct(m.maxDrawdown)} sub={`vol ${pct(m.annVol)}`} cls="down" />
        <Kpi label="PSR" value={pct(m.psr, 0)} sub="P(true Sharpe > 0)" cls={(m.psr ?? 0) >= 0.95 ? 'up' : 'warn'} />
        <Kpi label="Trades" value={String(m.trades)} sub={`fees ${usd(m.fees)} · fin ${usd(m.financing)}`} />
      </div>
      <div className="eyebrow mb-1 flex items-center gap-3">
        Equity vs equal-weight hold
        <span className="flex items-center gap-1 normal-case tracking-normal">
          <span className="inline-block h-[2px] w-4" style={{ background: cssVar('--accent') || '#4f8cff' }} /> strategy
        </span>
        <span className="flex items-center gap-1 normal-case tracking-normal">
          <span className="inline-block h-0 w-4" style={{ borderTop: '2px dashed #94a3b8' }} /> hold
        </span>
      </div>
      <LinesChart
        height={240}
        series={[
          { data: e.map((x) => ({ time: x.time, value: x.equity })), color: cssVar('--accent') || '#4f8cff' },
          { data: e.map((x) => ({ time: x.time, value: x.hold })), color: '#94a3b8', dashed: true },
        ]}
      />
      <div className="mt-3 grid grid-cols-2 gap-4">
        <div>
          <div className="eyebrow mb-1">Contribution by symbol</div>
          <table className="tbl w-full text-[11.5px]">
            <tbody>
              {rows.map((x) => (
                <tr key={x.symbol}>
                  <td className="font-semibold">{x.symbol}</td>
                  <td className="w-[45%]">
                    <div className="flex h-2 items-center">
                      <div className="h-full w-1/2" style={{ display: 'flex', justifyContent: 'flex-end' }}>
                        {x.pnl < 0 && <div className="h-full rounded-l" style={{ width: `${(Math.abs(x.pnl) / maxAbs) * 100}%`, background: 'var(--down)' }} />}
                      </div>
                      <div className="h-full w-1/2">{x.pnl > 0 && <div className="h-full rounded-r" style={{ width: `${(x.pnl / maxAbs) * 100}%`, background: 'var(--up)' }} />}</div>
                    </div>
                  </td>
                  <td className={`num text-right ${tone(x.pnl)}`}>{usd(x.pnl, true)}</td>
                  <td className="num faint text-right">{pct(x.exposure, 0)} held</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div>
          <div className="eyebrow mb-1">Latest target weights</div>
          {held.length === 0 ? (
            <div className="faint text-[12px]">All cash at the last rebalance.</div>
          ) : (
            <div className="flex flex-col gap-1">
              {held.map(([sym, w], i) => (
                <div key={sym} className="flex items-center gap-2 text-[11.5px]">
                  <span className="w-[80px] font-semibold">{sym}</span>
                  <div className="h-2 flex-1 overflow-hidden rounded-full" style={{ background: 'var(--panel2)' }}>
                    <div className="h-full" style={{ width: `${Math.min(100, Math.abs(w) * 100)}%`, background: PALETTE[i % PALETTE.length] }} />
                  </div>
                  <span className="num w-[48px] text-right">{pct(w, 0)}</span>
                </div>
              ))}
            </div>
          )}
          {r.audit && (
            <div className={`mt-3 text-[12px] ${r.audit.ok ? 'up' : 'down'}`}>
              Lookahead audit: {r.audit.ok ? `PASS (${r.audit.checked} rebalances compared on truncated data)` : `FAIL — ${r.audit.mismatches.length} decisions change when future data is removed`}
            </div>
          )}
          {p.warnings.length > 0 && (
            <div className="mt-3">
              <div className="eyebrow mb-1">Warnings</div>
              {p.warnings.slice(0, 8).map((w) => (
                <div key={w} className="warn text-[11.5px]">
                  · {w}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
