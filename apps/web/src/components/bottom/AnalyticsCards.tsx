/**
 * Pro analytics cards: execution costs (TCA), benchmark-relative performance, factor attribution,
 * US tax lots (Stats tab) and the named-crisis stress replay (Risk tab).
 */
import { useState } from 'react';
import type { Attribution, BenchmarkStats, StressReport, TaxLotReport, TcaBucket, TcaReport } from '@trader/shared';
import { get } from '../../lib/api';
import { pnlClass, useAsync, usd } from './util';

const bp = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : `${v.toFixed(1)} bp`);
const pct = (v: number | null | undefined, d = 1) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(d)}%`);
const n2 = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(2));

function Card({ title, sub, children, right }: { title: string; sub?: string; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="m-3 rounded border p-3" style={{ borderColor: 'var(--border)' }}>
      <div className="flex items-baseline gap-3">
        <span style={{ fontWeight: 600 }}>{title}</span>
        {sub && <span className="muted text-xs">{sub}</span>}
        <div className="flex-1" />
        {right}
      </div>
      {children}
    </div>
  );
}

function BucketTable({ rows, label }: { rows: TcaBucket[]; label: string }) {
  if (!rows.length) return null;
  return (
    <table className="mt-2 w-full text-xs">
      <thead className="muted">
        <tr>
          <th className="text-left">{label}</th>
          <th className="text-right">fills</th>
          <th className="text-right">notional</th>
          <th className="text-right" title="market move between placing the order and the fill">delay</th>
          <th className="text-right" title="half the quoted spread, on taker fills">spread</th>
          <th className="text-right" title="slippage and market impact beyond the spread">impact</th>
          <th className="text-right">fees</th>
          <th className="text-right">total</th>
          <th className="text-right">cost</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((b) => (
          <tr key={b.key}>
            <td>{b.key}</td>
            <td className="text-right num">{b.fills}</td>
            <td className="text-right num">{usd(b.notionalUsd)}</td>
            <td className="text-right num">{bp(b.delayBps)}</td>
            <td className="text-right num">{bp(b.spreadBps)}</td>
            <td className="text-right num">{bp(b.impactBps)}</td>
            <td className="text-right num">{bp(b.feesBps)}</td>
            <td className="text-right num" style={{ fontWeight: 600 }}>
              {bp(b.shortfallBps)}
            </td>
            <td className="text-right num down">{usd(b.shortfallUsd)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function ExecutionCostsCard({ accountId, refresh }: { accountId: string; refresh: unknown }) {
  const [dim, setDim] = useState<'bySymbol' | 'bySize' | 'byType' | 'byHour' | 'byLiquidity'>('bySymbol');
  const r = useAsync(() => get<TcaReport>(`/tca?accountId=${accountId}`), [accountId, refresh], !!accountId);
  const t = r.data;
  if (!t || !t.fills) return null;
  return (
    <Card
      title="Execution costs (TCA)"
      sub={`${t.fills} fills · ${t.exact} with recorded quotes${t.estimated ? ` · ${t.estimated} estimated` : ''}`}
      right={
        <select value={dim} onChange={(e) => setDim(e.target.value as any)} style={{ padding: '1px 4px' }}>
          <option value="bySymbol">by symbol</option>
          <option value="bySize">by size vs ADV</option>
          <option value="byType">by order type</option>
          <option value="byLiquidity">maker / taker</option>
          <option value="byHour">by hour (UTC)</option>
        </select>
      }
    >
      <div className="mt-1 text-sm">
        Implementation shortfall <b>{bp(t.total.shortfallBps)}</b> = <span className="down">{usd(t.total.shortfallUsd)}</span> on {usd(t.total.notionalUsd)} traded
        <span className="muted"> · delay {bp(t.total.delayBps)} · spread {bp(t.total.spreadBps)} · impact {bp(t.total.impactBps)} · fees {bp(t.total.feesBps)}</span>
      </div>
      <BucketTable rows={t[dim].slice(0, 12)} label={dim === 'bySymbol' ? 'symbol' : dim === 'bySize' ? 'size' : dim === 'byType' ? 'order type' : dim === 'byHour' ? 'hour' : 'liquidity'} />
      {t.shadow?.fills ? (
        <div className="mt-2 text-xs">
          Shadow: {t.shadow.fills} fills mirrored to a real broker, sim vs broker <b>{bp(t.shadow.meanDiffBps)}</b> on average (positive = the simulator flattered you).
        </div>
      ) : null}
      {t.algos.length > 0 && <div className="mt-1 text-xs muted">Algos: {t.algos.slice(0, 5).map((a) => `${a.style.toUpperCase()} ${a.symbol} ${bp(a.shortfallBps)}`).join(' · ')}</div>}
      {t.notes.map((n) => (
        <div key={n} className="warn mt-1 text-xs">
          {n}
        </div>
      ))}
    </Card>
  );
}

export function BenchmarkCard({ qs, refresh }: { qs: string; refresh: unknown }) {
  const [name, setName] = useState('');
  const [applied, setApplied] = useState('');
  const r = useAsync(() => get<{ benchmark: BenchmarkStats | null }>(`/benchmark?${qs}${applied ? `&benchmark=${encodeURIComponent(applied)}` : ''}`), [qs, applied, refresh]);
  const b = r.data?.benchmark;
  return (
    <Card
      title="Versus the market"
      sub={b ? `${b.benchmark} · ${b.n} periods · realised equity` : r.loading ? 'loading…' : 'needs 20+ days that overlap the benchmark'}
      right={
        <span className="flex items-center gap-1 text-xs">
          <input className="num w-[90px]" placeholder="auto (SPY/BTC)" value={name} onChange={(e) => setName(e.target.value.toUpperCase())} onKeyDown={(e) => e.key === 'Enter' && setApplied(name)} />
          <button className="btn py-0.5 text-[11px]" onClick={() => setApplied(name)}>
            Set
          </button>
        </span>
      }
    >
      {b && (
        <div className="mt-2 grid grid-cols-3 gap-2 text-xs md:grid-cols-6">
          <Stat label="Alpha / yr" value={pct(b.alphaAnn)} sub={`t ${n2(b.alphaT)}${Math.abs(b.alphaT) < 2 ? ' · not significant' : ''}`} cls={Math.abs(b.alphaT) >= 2 ? pnlClass(b.alphaAnn) : 'muted'} />
          <Stat label="Beta" value={n2(b.beta)} sub={`corr ${n2(b.correlation)}`} />
          <Stat label="Tracking error" value={pct(b.trackingError)} sub="annualised" />
          <Stat label="Information ratio" value={n2(b.informationRatio)} sub={`active ${pct(b.activeReturnAnn)}/yr`} cls={pnlClass(b.informationRatio ?? 0)} />
          <Stat label="Up capture" value={n2(b.upCapture)} sub="1 = moves with it" />
          <Stat label="Down capture" value={n2(b.downCapture)} sub="< 1 = falls less" cls={(b.downCapture ?? 1) < 1 ? 'up' : 'down'} />
        </div>
      )}
    </Card>
  );
}

export function AttributionCard({ qs }: { qs: string }) {
  const [go, setGo] = useState(false);
  const r = useAsync(() => get<{ attribution: Attribution | null; factorDataTo: number }>(`/attribution?${qs}`), [qs, go], go);
  const a = r.data?.attribution;
  return (
    <Card
      title="Where the return came from"
      sub="Fama–French 5 factors + momentum (Ken French data library)"
      right={
        !go && (
          <button className="btn py-0.5 text-[11px]" onClick={() => setGo(true)}>
            Run attribution
          </button>
        )
      }
    >
      {r.loading && <div className="muted mt-1 text-xs">Downloading the factor library (cached for a week)…</div>}
      {r.error && <div className="down mt-1 text-xs">{r.error}</div>}
      {go && r.data && !a && <div className="muted mt-1 text-xs">Not enough data: needs 60+ days with closed trades that overlap the factor library.</div>}
      {a && (
        <>
          <div className="mt-1 text-sm">{a.verdict}</div>
          <table className="mt-2 w-full text-xs">
            <thead className="muted">
              <tr>
                <th className="text-left">factor</th>
                <th className="text-right">loading</th>
                <th className="text-right">t-stat</th>
                <th className="text-right">contributes / yr</th>
              </tr>
            </thead>
            <tbody>
              {a.loadings.map((l) => (
                <tr key={l.factor} style={{ opacity: Math.abs(l.t) >= 2 ? 1 : 0.55 }}>
                  <td>{l.factor}</td>
                  <td className="text-right num">{n2(l.beta)}</td>
                  <td className="text-right num">{l.t.toFixed(1)}</td>
                  <td className="text-right num">{pct(a.contribution.find((c) => c.factor === l.factor)?.annReturn, 2)}</td>
                </tr>
              ))}
              <tr style={{ fontWeight: 600 }}>
                <td>alpha</td>
                <td />
                <td className="text-right num">{a.alphaT.toFixed(1)}</td>
                <td className={`text-right num ${pnlClass(a.alphaAnn)}`}>{pct(a.alphaAnn, 2)}</td>
              </tr>
            </tbody>
          </table>
          <div className="muted mt-1 text-xs">
            R² {n2(a.r2)} · {a.n} days · Newey–West t-stats · factor data to {new Date(a.factorDataTo * 1000).toISOString().slice(0, 10)}
          </div>
          {a.notes.map((n) => (
            <div key={n} className="warn mt-1 text-xs">
              {n}
            </div>
          ))}
        </>
      )}
    </Card>
  );
}

export function TaxLotsCard({ accountId, refresh }: { accountId: string; refresh: unknown }) {
  const [method, setMethod] = useState<'fifo' | 'lifo' | 'hifo'>('fifo');
  const r = useAsync(() => get<{ jurisdiction: 'us'; lots: TaxLotReport }>(`/tax?accountId=${accountId}&method=${method}`), [accountId, method, refresh], !!accountId);
  const L = r.data?.lots;
  if (!L || !L.disposals.length) return null;
  return (
    <Card
      title="US tax lots"
      sub={`${L.disposals.length} disposals · ${L.open.length} open lots · wash sales on stocks`}
      right={
        <select value={method} onChange={(e) => setMethod(e.target.value as any)} style={{ padding: '1px 4px' }} title="Which lot a sale closes. HIFO usually minimises tax.">
          <option value="fifo">FIFO</option>
          <option value="lifo">LIFO</option>
          <option value="hifo">HIFO</option>
        </select>
      }
    >
      <table className="mt-2 w-full text-xs">
        <thead className="muted">
          <tr>
            <th className="text-left">Year</th>
            <th className="text-right">Short-term</th>
            <th className="text-right">Long-term</th>
            <th className="text-right" title="Loss disallowed by the wash-sale rule and added to the replacement shares' basis">Wash disallowed</th>
          </tr>
        </thead>
        <tbody>
          {L.years.map((y) => (
            <tr key={y.year}>
              <td>{y.year}</td>
              <td className={`text-right num ${pnlClass(y.shortTerm)}`}>{usd(y.shortTerm, true)}</td>
              <td className={`text-right num ${pnlClass(y.longTerm)}`}>{usd(y.longTerm, true)}</td>
              <td className="text-right num warn">{y.washDisallowed ? usd(y.washDisallowed) : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="muted mt-1 text-xs">{L.notes[L.notes.length - 1]}</div>
    </Card>
  );
}

function Stat({ label, value, sub, cls = '' }: { label: string; value: string; sub?: string; cls?: string }) {
  return (
    <div className="rounded p-2" style={{ background: 'var(--input)', border: '1px solid var(--border)' }}>
      <div className="faint text-[10.5px] uppercase tracking-wider">{label}</div>
      <div className={`num text-[14px] font-semibold ${cls}`}>{value}</div>
      {sub && <div className="faint text-[10.5px]">{sub}</div>}
    </div>
  );
}

/** Named crises replayed on the book (Risk tab). */
export function StressSection({ accountId, add, posKey }: { accountId: string; add: string; posKey: string }) {
  const [go, setGo] = useState(false);
  const r = useAsync(() => get<StressReport>(`/stress?accountId=${accountId}${add ? `&add=${encodeURIComponent(add)}` : ''}`), [accountId, add, posKey, go], go);
  const s = r.data;
  return (
    <div className="mx-3 mb-3">
      <div className="flex items-center gap-2">
        <div className="eyebrow">Named crises, replayed on this book</div>
        {!go && (
          <button className="btn py-0.5 text-[11px]" onClick={() => setGo(true)}>
            Run stress test
          </button>
        )}
        {r.loading && <span className="faint text-[11px]">fetching history back to 2008…</span>}
      </div>
      {r.error && <div className="down text-[11.5px]">{r.error}</div>}
      {s && (
        <>
          <table className="tbl mt-1 w-full">
            <thead>
              <tr>
                <th>Crisis</th>
                <th>Window</th>
                <th className="text-right">Book P&amp;L</th>
                <th className="text-right">% equity</th>
                <th className="text-right" title="worst peak-to-trough inside the window">Worst drawdown</th>
                <th>Notes</th>
              </tr>
            </thead>
            <tbody>
              {s.results.map((x) => (
                <tr key={x.crisis.id} title={x.crisis.note}>
                  <td className="font-semibold">{x.crisis.name}</td>
                  <td className="num faint">
                    {x.crisis.from} → {x.crisis.to}
                  </td>
                  <td className={`num text-right ${pnlClass(x.pnl)}`}>{usd(x.pnl, true)}</td>
                  <td className={`num text-right ${pnlClass(x.pnl)}`}>{pct(x.pnlPct)}</td>
                  <td className="num text-right down">{usd(-x.worstDrawdown, true)}</td>
                  <td className="faint text-[11px]">
                    {[x.positions.filter((p) => p.proxied).map((p) => `${p.symbol} via ${p.used}`).join(', '), x.missing.length ? `no data: ${x.missing.join(', ')}` : ''].filter(Boolean).join(' · ')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {s.warnings.map((w) => (
            <div key={w} className="faint mt-1 text-[11px]">
              {w}
            </div>
          ))}
        </>
      )}
    </div>
  );
}
