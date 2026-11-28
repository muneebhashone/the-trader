import { useEffect, useRef, useState } from 'react';
import { AreaSeries, ColorType, LineStyle, createChart, type IChartApi, type ISeriesApi, type Time, type UTCTimestamp } from 'lightweight-charts';
import { type GroupStat, type PsxTaxReport, type Readiness, type Stats, fmtDuration, fmtPct, zonedParts } from '@trader/shared';
import { get } from '../../lib/api';
import { effectiveAccountId, useStore } from '../../lib/store';
import { AttributionCard, BenchmarkCard, ExecutionCostsCard, TaxLotsCard } from './AnalyticsCards';
import { cssVar, flagChipClass, flagLabel, flagText, fmtR, pnlClass, useAsync, usd } from './util';

type Period = 'run' | 'all' | '7d' | '30d';
type ModeFilter = 'all' | 'live' | 'replay';
type StatsResponse = Stats & { accountId: string; run?: number; readiness?: Readiness; psxTax?: PsxTaxReport | null };

const WEEKDAY_ORDER = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export function StatsTab() {
  const accountId = useStore((s) => effectiveAccountId(s));
  const run = useStore((s) => s.accounts[effectiveAccountId(s)]?.account.run);
  const tradesVersion = useStore((s) => s.tradesVersion);
  const [period, setPeriod] = useState<Period>('run');
  const [mode, setMode] = useState<ModeFilter>('all');

  const q = new URLSearchParams({ accountId });
  if (period !== 'run') q.set('run', 'all');
  if (period === '7d') q.set('days', '7');
  if (period === '30d') q.set('days', '30');
  if (mode !== 'all') q.set('mode', mode);
  const qs = q.toString();

  const st = useAsync(() => get<StatsResponse>(`/stats?${qs}`), [qs, run, tradesVersion], !!accountId);
  const s = st.data;

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b px-2 py-1 bd">
        <div className="flex gap-0.5">
          {(
            [
              ['run', run ? `This run (#${run})` : 'This run'],
              ['all', 'All runs'],
              ['7d', 'Last 7d'],
              ['30d', 'Last 30d'],
            ] as [Period, string][]
          ).map(([k, l]) => (
            <button key={k} className={`tab ${period === k ? 'active' : ''}`} style={{ padding: '2px 8px' }} onClick={() => setPeriod(k)}>
              {l}
            </button>
          ))}
        </div>
        <select value={mode} onChange={(e) => setMode(e.target.value as ModeFilter)} style={{ padding: '1px 4px' }}>
          <option value="all">All modes</option>
          <option value="live">Live</option>
          <option value="replay">Replay</option>
        </select>
        <div className="flex-1" />
        {st.loading && <span className="label">loading…</span>}
        <button className="icon-btn" title="Refresh" onClick={st.reload}>
          ↻
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {st.error && <div className="p-3 down">Could not load stats: {st.error}</div>}
        {!s && !st.error && <div className="p-3 muted">Loading…</div>}
        {s && s.trades === 0 && (
          <div className="p-4 muted">
            No closed trades for this period yet. Place a trade to start building your stats — or use <b>Bar Replay</b> to practice a lot of trades fast.
          </div>
        )}
        {s?.readiness && <ReadinessCard r={s.readiness} />}
        {s?.psxTax && <PsxTaxCard t={s.psxTax} />}
        {s && s.trades > 0 && (<><ExecutionCostsCard accountId={accountId} refresh={tradesVersion} /><BenchmarkCard qs={qs} refresh={tradesVersion} /><AttributionCard qs={qs} /><TaxLotsCard accountId={accountId} refresh={tradesVersion} /></>)}
        {s && s.trades > 0 && <StatsBody s={s} />}
      </div>
    </div>
  );
}

/** Live-money readiness: the bars the journal has to clear before real money is a reasonable idea. */
function ReadinessCard({ r }: { r: Readiness }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="card m-2" style={{ padding: '6px 8px', borderLeft: `3px solid var(${r.ready ? '--up' : '--warn'})` }}>
      <div className="flex cursor-pointer items-center gap-2" onClick={() => setOpen(!open)} title="Show every check">
        <span style={{ fontWeight: 600 }}>Live-money readiness</span>
        <span className={`num ${r.ready ? 'up' : 'warn'}`}>
          {r.passed}/{r.total}
        </span>
        <div className="flex gap-[3px]">
          {r.checks.map((c) => (
            <span key={c.id} title={`${c.label}: ${c.value}`} style={{ width: 14, height: 5, borderRadius: 2, background: c.pass ? 'var(--up)' : `color-mix(in srgb, var(--warn) ${Math.round(30 + c.progress * 50)}%, var(--border))` }} />
          ))}
        </div>
        <span className="muted min-w-0 flex-1 truncate text-[11.5px]">{r.next}</span>
        <span className="label">{open ? '▾' : '▸'}</span>
      </div>
      {open && (
        <table className="tbl mt-1 w-full">
          <tbody>
            {r.checks.map((c) => (
              <tr key={c.id} title={c.why}>
                <td className={c.pass ? 'up' : 'warn'} style={{ width: 34 }}>
                  {c.pass ? 'PASS' : 'fail'}
                </td>
                <td>{c.label}</td>
                <td className="num">{c.value}</td>
                <td className="label">target {c.target}</td>
                <td className="label">{c.why}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function Tile({ label, value, sub, cls = '', title }: { label: string; value: string; sub?: string; cls?: string; title?: string }) {
  return (
    <div className="card" style={{ padding: '6px 8px' }} title={title}>
      <div className="label">{label}</div>
      <div className={`num ${cls}`} style={{ fontSize: 15, fontWeight: 600 }}>
        {value}
      </div>
      {sub && <div className="label num">{sub}</div>}
    </div>
  );
}

function StatsBody({ s }: { s: StatsResponse }) {
  const pf = s.profitFactor;
  const weekday = [...s.byWeekday].sort((a, b) => WEEKDAY_ORDER.indexOf(a.key) - WEEKDAY_ORDER.indexOf(b.key));
  const hour = [...s.byHour].sort((a, b) => a.key.localeCompare(b.key));
  const flags = Object.entries(s.flagCounts).sort((a, b) => b[1] - a[1]);

  return (
    <div className="flex flex-col gap-2 p-2">
      <div className="grid gap-1.5" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(118px, 1fr))' }}>
        <Tile label="Net P&L" value={usd(s.netPnl, true)} cls={pnlClass(s.netPnl)} sub={`fees ${usd(s.fees)} · swap ${usd(s.swap, true)}`} />
        <Tile label="Win rate" value={fmtPct(s.winRate, 1)} sub={`${s.wins}W / ${s.losses}L${s.breakeven ? ` / ${s.breakeven}BE` : ''}`} />
        <Tile
          label="Profit factor"
          value={pf === null ? (s.grossProfit > 0 ? '∞' : '—') : pf.toFixed(2)}
          cls={pf === null ? '' : pf >= 1 ? 'up' : 'down'}
          title="Gross profit ÷ gross loss. Above 1 means you make more than you lose."
        />
        <Tile
          label="Expectancy"
          value={usd(s.expectancy, true)}
          cls={pnlClass(s.expectancy)}
          sub={s.expectancyR !== null ? `${fmtR(s.expectancyR)} / trade` : 'no R (no stops)'}
          title="Average result per trade"
        />
        <Tile label="Avg win" value={usd(s.avgWin)} cls="up" sub={`best ${usd(s.largestWin)}`} />
        <Tile label="Avg loss" value={usd(s.avgLoss)} cls="down" sub={`worst ${usd(s.largestLoss)}`} />
        <Tile label="Max drawdown" value={usd(-s.maxDrawdown)} cls={s.maxDrawdown > 0 ? 'down' : ''} sub={fmtPct(-s.maxDrawdownPct, 1)} />
        <Tile
          label="Stop usage"
          value={fmtPct(s.stopUsageRate, 0)}
          cls={s.stopUsageRate >= 0.95 ? 'up' : s.stopUsageRate < 0.7 ? 'down' : 'warn'}
          sub={`${s.tradesWithR}/${s.trades} with R`}
          title="Share of trades that had a stop loss at entry"
        />
        <Tile label="Trades" value={String(s.trades)} sub={s.avgR !== null ? `avg ${fmtR(s.avgR)}` : undefined} />
        <Tile label="Avg hold" value={fmtDuration(s.avgHoldSec)} />
        <Tile label="Streaks" value={`${s.longestWinStreak}W · ${s.longestLossStreak}L`} sub="longest win / loss" />
      </div>

      <div className="card" style={{ padding: 0 }}>
        <div className="label px-2 pt-1">Equity curve</div>
        <EquityChart curve={s.equityCurve} up={s.netPnl >= 0} />
      </div>

      {flags.length > 0 && (
        <div className="card" style={{ padding: 8 }}>
          <div className="label mb-1">Flags (habits to fix)</div>
          {flags.map(([f, n]) => (
            <div key={f} className="flex items-start gap-2 py-0.5">
              <span className={flagChipClass(f)} style={{ flexShrink: 0 }}>
                {flagLabel(f)} ×{n}
              </span>
              <span className="muted">{flagText(f)}</span>
            </div>
          ))}
        </div>
      )}

      <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))' }}>
        <GroupTable title="By symbol" rows={[...s.bySymbol].sort((a, b) => b.netPnl - a.netPnl)} />
        <GroupTable title="By setup" rows={[...s.bySetup].sort((a, b) => b.trades - a.trades)} />
        <GroupTable title="By side" rows={s.bySide} />
        <GroupTable title="By weekday (PKT)" rows={weekday} />
        <GroupTable title="By hour opened (PKT)" rows={hour} />
      </div>
    </div>
  );
}

function GroupTable({ title, rows }: { title: string; rows: GroupStat[] }) {
  return (
    <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
      <table className="tbl">
        <thead>
          <tr>
            <th>{title}</th>
            <th style={{ textAlign: 'right' }}>Trades</th>
            <th style={{ textAlign: 'right' }}>Win %</th>
            <th style={{ textAlign: 'right' }}>Net P&amp;L</th>
            <th style={{ textAlign: 'right' }}>Avg R</th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && (
            <tr>
              <td colSpan={5} className="muted">
                —
              </td>
            </tr>
          )}
          {rows.map((r) => (
            <tr key={r.key}>
              <td>{r.key}</td>
              <td className="num" style={{ textAlign: 'right' }}>{r.trades}</td>
              <td className="num" style={{ textAlign: 'right' }}>{fmtPct(r.winRate, 0)}</td>
              <td className={`num ${pnlClass(r.netPnl)}`} style={{ textAlign: 'right' }}>{usd(r.netPnl, true)}</td>
              <td className={`num ${pnlClass(r.avgR)}`} style={{ textAlign: 'right' }}>{fmtR(r.avgR)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** '#rrggbb' -> rgba() with alpha; passes other formats through. */
function withAlpha(color: string, a: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(color);
  if (!m) return color;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

function EquityChart({ curve, up }: { curve: { time: number; equity: number }[]; up: boolean }) {
  const el = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<'Area'> | null>(null);
  const theme = useStore((s) => s.theme);
  const tz = useStore((s) => s.tz);

  useEffect(() => {
    if (!el.current) return;
    const chart = createChart(el.current, {
      autoSize: true,
      handleScroll: false,
      handleScale: false,
      timeScale: { timeVisible: true, secondsVisible: false, fixLeftEdge: true, fixRightEdge: true },
      rightPriceScale: { scaleMargins: { top: 0.1, bottom: 0.1 } },
    });
    chartRef.current = chart;
    seriesRef.current = chart.addSeries(AreaSeries, { lineWidth: 2, priceLineVisible: false, lastValueVisible: true });
    return () => {
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
    };
  }, []);

  // theme + tz
  useEffect(() => {
    const chart = chartRef.current;
    const series = seriesRef.current;
    if (!chart || !series) return;
    const bg = cssVar('--panel');
    const text = cssVar('--muted');
    const grid = cssVar('--border');
    const border = cssVar('--border2');
    const line = cssVar(up ? '--up' : '--down');
    const ymd = (t: number) => {
      const p = zonedParts(t, tz);
      return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
    };
    chart.applyOptions({
      layout: { background: { type: ColorType.Solid, color: bg }, textColor: text, fontSize: 11 },
      grid: { vertLines: { color: grid }, horzLines: { color: grid, style: LineStyle.Dotted } },
      rightPriceScale: { borderColor: border },
      timeScale: {
        borderColor: border,
        tickMarkFormatter: (t: Time) => {
          const p = zonedParts(t as number, tz);
          return `${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
        },
      },
      localization: {
        timeFormatter: (t: Time) => {
          const p = zonedParts(t as number, tz);
          return `${ymd(t as number)} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')} PKT`;
        },
        priceFormatter: (p: number) => usd(p),
      },
    });
    series.applyOptions({ lineColor: line, topColor: withAlpha(line, 0.35), bottomColor: withAlpha(line, 0.02) });
  }, [theme, tz, up]);

  // data: times must be strictly increasing
  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;
    const data: { time: UTCTimestamp; value: number }[] = [];
    let prev = -Infinity;
    for (const p of curve) {
      let t = Math.floor(p.time);
      if (!Number.isFinite(t) || t <= 0) continue;
      if (t <= prev) t = prev + 1;
      prev = t;
      data.push({ time: t as UTCTimestamp, value: p.equity });
    }
    series.setData(data);
    chartRef.current?.timeScale().fitContent();
  }, [curve]);

  return <div ref={el} style={{ height: 180, width: '100%' }} />;
}

/** PSX P&L after the capital gains tax NCCPL would deduct (the sim's balance does not deduct it). */
function PsxTaxCard({ t }: { t: PsxTaxReport }) {
  return (
    <div className="m-3 rounded border p-3" style={{ borderColor: 'var(--border)' }}>
      <div className="flex items-baseline gap-3">
        <span style={{ fontWeight: 600 }}>PSX after capital gains tax</span>
        <span className="muted text-xs">{(t.rate * 100).toFixed(0)}% · {t.filer ? 'filer' : 'non-filer'}</span>
      </div>
      <div className="mt-1 text-sm">
        P&amp;L <span className={pnlClass(t.pnl)}>{usd(t.pnl, true)}</span> − CGT <span className="down">{usd(t.tax)}</span> ={' '}
        <b className={pnlClass(t.afterTax)}>{usd(t.afterTax, true)}</b>
      </div>
      <table className="mt-2 w-full text-xs">
        <thead className="muted">
          <tr>
            <th className="text-left">Tax year</th>
            <th className="text-right">Net</th>
            <th className="text-right">Loss b/f used</th>
            <th className="text-right">Tax</th>
            <th className="text-right">Loss c/f</th>
          </tr>
        </thead>
        <tbody>
          {t.years.map((y) => (
            <tr key={y.year}>
              <td>{y.year}</td>
              <td className={`text-right ${pnlClass(y.net)}`}>{usd(y.net, true)}</td>
              <td className="text-right">{usd(y.lossUsed)}</td>
              <td className="text-right">{usd(y.tax)}</td>
              <td className="text-right">{usd(y.carryForward)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="muted mt-2 text-xs">{t.note}</div>
    </div>
  );
}
