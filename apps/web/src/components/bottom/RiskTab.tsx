import { useEffect, useState } from 'react';
import { type PortfolioRisk, fmtUsd, resolveInstrument } from '@trader/shared';
import { get } from '../../lib/api';
import { effectiveAccountId, useStore } from '../../lib/store';
import { Empty } from './PositionsTab';
import { StressSection } from './AnalyticsCards';

/**
 * Book risk: historical 1-day VaR / expected shortfall from the open positions replayed over the last
 * ~500 real days, plus correlations, each position's share of the tail, the worst days, and a what-if
 * box to test a trade before placing it.
 */
export function RiskTab() {
  const accountId = useStore((s) => effectiveAccountId(s));
  const acc = useStore((s) => s.accounts[accountId]);
  const posKey = acc?.positions.map((p) => `${p.symbol}:${p.qty}`).join(',') ?? '';
  const [add, setAdd] = useState('');
  const [applied, setApplied] = useState('');
  const [r, setR] = useState<PortfolioRisk | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!acc || (!acc.positions.length && !applied)) {
      setR(null);
      return;
    }
    let live = true;
    setBusy(true);
    get<PortfolioRisk>(`/risk?accountId=${accountId}${applied ? `&add=${encodeURIComponent(applied)}` : ''}`)
      .then((x) => live && (setR(x), setErr(null)))
      .catch((e) => live && setErr(e.message))
      .finally(() => live && setBusy(false));
    return () => {
      live = false;
    };
  }, [accountId, posKey, applied]);

  if (!acc) return null;
  const whatIf = (
    <div className="flex items-center gap-2 px-3 py-2 text-[12px] hair-b">
      <span className="muted">What if I add</span>
      <input className="num w-[260px]" placeholder="BTCUSDT:3000, SPY:-2000  (USD, negative = short)" value={add} onChange={(e) => setAdd(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && setApplied(add.replace(/\s+/g, ''))} />
      <button className="btn py-0.5 text-[11px]" onClick={() => setApplied(add.replace(/\s+/g, ''))}>
        Test
      </button>
      {applied && (
        <button className="btn py-0.5 text-[11px]" onClick={() => (setAdd(''), setApplied(''))}>
          Clear
        </button>
      )}
      {busy && <span className="faint">computing from ~500 days of history…</span>}
    </div>
  );
  if (!acc.positions.length && !applied)
    return (
      <>
        {whatIf}
        <Empty title="No open positions" hint="Risk shows your book's 1-day VaR, expected shortfall, correlations and worst historical days. Test a hypothetical book with the box above." />
      </>
    );
  if (err)
    return (
      <>
        {whatIf}
        <div className="p-3 down">Could not compute risk: {err}</div>
      </>
    );
  if (!r) return whatIf;
  const pct = (v: number) => (r.equity > 0 ? `${((v / r.equity) * 100).toFixed(2)}%` : '');
  const tone = (v: number) => (r.equity > 0 && v / r.equity > 0.05 ? 'down' : r.equity > 0 && v / r.equity > 0.02 ? 'warn' : '');
  return (
    <div className="overflow-auto text-[12px]">
      {whatIf}
      <div className="grid grid-cols-2 gap-2 p-3 md:grid-cols-5">
        <Kpi label="VaR 95% (1 day)" v={fmtUsd(r.var95)} sub={pct(r.var95)} cls={tone(r.var95)} hint="A loss this big or worse happened on 1 day in 20 with today's positions." />
        <Kpi label="VaR 99% (1 day)" v={fmtUsd(r.var99)} sub={pct(r.var99)} cls={tone(r.var99)} hint="1 day in 100." />
        <Kpi label="Expected shortfall 97.5%" v={fmtUsd(r.es975)} sub={pct(r.es975)} cls={tone(r.es975)} hint="The average of the worst 2.5% of days — what a bad day actually costs (Basel's measure)." />
        <Kpi label="Volatility (annual)" v={fmtUsd(r.volUsd)} sub={pct(r.volUsd)} hint="One standard deviation of a year's P&L." />
        <Kpi
          label="Diversification"
          v={r.diversification !== null ? `${r.diversification.toFixed(2)}×` : '—'}
          sub={`gross ${fmtUsd(r.grossExposure)} · net ${fmtUsd(r.netExposure)}`}
          hint="Sum of standalone VaRs ÷ book VaR. 1.0 = the positions are one bet; higher = they offset each other."
        />
      </div>
      {r.validation && (
        <div className="mx-3 mb-2 text-[11px]" style={{ color: 'var(--muted)' }} title="The VaR model replayed over this book's last 2 years (rolling 250-day window): Kupiec tests whether it breaks as often as it should, Christoffersen whether breaks cluster; zones follow the Basel traffic light.">
          Model check: {r.validation.summary}
          {r.var99Fhs !== null && <> · FHS VaR 99% {fmtUsd(r.var99Fhs)} ({pct(r.var99Fhs)})</>}
        </div>
      )}
      {r.options && (
        <div className="mx-3 mb-2 text-[11px]" style={{ color: 'var(--muted)' }} title={`Options are repriced on every historical day: ${r.options.method}. Implied vol is held fixed inside VaR, so vega is shown as a separate stress.`}>
          Options: {r.options.legs} leg(s), full revaluation · delta-only VaR 99% would be {fmtUsd(r.options.var99DeltaOnly)} · vega stress{' '}
          {r.options.vegaStress.map((v) => `${v.volPoints > 0 ? '+' : ''}${v.volPoints}pt ${fmtUsd(v.pnl)}`).join(' / ')}
        </div>
      )}
      {r.warnings.length > 0 && (
        <div className="mx-3 mb-2 rounded p-2" style={{ background: 'var(--warn-soft)' }}>
          {r.warnings.map((w) => (
            <div key={w} className="warn">
              ⚠ {w}
            </div>
          ))}
        </div>
      )}
      <div className="grid gap-3 px-3 pb-3 md:grid-cols-2">
        <table className="tbl">
          <thead>
            <tr>
              <th>Position</th>
              <th className="text-right">Exposure</th>
              <th className="text-right">Vol (yr)</th>
              <th className="text-right">Own VaR 95</th>
              <th className="text-right" title="Share of the book's expected shortfall that comes from this position">Share of tail</th>
            </tr>
          </thead>
          <tbody>
            {r.positions.map((p) => (
              <tr key={p.symbol}>
                <td className="font-semibold">{resolveInstrument(p.symbol).display}</td>
                <td className={`num text-right ${p.exposureUsd >= 0 ? 'up' : 'down'}`}>{fmtUsd(p.exposureUsd, true)}</td>
                <td className="num text-right">{(p.volAnn * 100).toFixed(0)}%</td>
                <td className="num text-right">{fmtUsd(p.standaloneVar95)}</td>
                <td className="text-right">
                  <div className="ml-auto flex w-[110px] items-center gap-1.5">
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full" style={{ background: 'var(--panel2)' }}>
                      <div className="h-full" style={{ width: `${Math.max(0, Math.min(100, p.esContribution * 100))}%`, background: p.esContribution > 0.6 ? 'var(--down)' : 'var(--accent)' }} />
                    </div>
                    <span className="num w-[36px] text-right">{(p.esContribution * 100).toFixed(0)}%</span>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div>
          <div className="eyebrow mb-1">Worst real days, replayed on this book</div>
          <table className="tbl">
            <tbody>
              {r.worstDays.map((d) => (
                <tr key={d.time}>
                  <td className="num">{new Date(d.time * 1000).toISOString().slice(0, 10)}</td>
                  <td className="num down text-right">{fmtUsd(d.pnl, true)}</td>
                  <td className="faint">{d.drivers.slice(0, 3).map((x) => `${x.symbol} ${fmtUsd(x.pnl, true)}`).join(' · ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {r.correlations.length > 0 && (
            <>
              <div className="eyebrow mb-1 mt-3">Correlations (daily returns)</div>
              <div className="flex flex-wrap gap-1.5">
                {[...r.correlations]
                  .sort((a, b) => Math.abs(b.rho) - Math.abs(a.rho))
                  .slice(0, 12)
                  .map((c) => (
                    <span key={c.a + c.b} className={`chip ${Math.abs(c.rho) > 0.7 ? 'chip-down' : ''}`}>
                      {c.a}/{c.b} <span className="num">{c.rho.toFixed(2)}</span>
                    </span>
                  ))}
              </div>
            </>
          )}
          <div className="faint mt-2">
            Historical simulation over {r.days} days ({new Date(r.from * 1000).toISOString().slice(0, 10)} → {new Date(r.to * 1000).toISOString().slice(0, 10)}). It assumes tomorrow looks like some day in that window — crises outside it are not covered.
          </div>
        </div>
      </div>
      <StressSection accountId={accountId} add={applied} posKey={posKey} />
    </div>
  );
}

function Kpi({ label, v, sub, cls, hint }: { label: string; v: string; sub?: string; cls?: string; hint?: string }) {
  return (
    <div className="rounded-[10px] p-2.5" style={{ background: 'var(--input)', border: '1px solid var(--border)' }} title={hint}>
      <div className="faint text-[10.5px] uppercase tracking-wider">{label}</div>
      <div className={`num text-[16px] font-semibold ${cls ?? ''}`}>{v}</div>
      {sub && <div className="faint num text-[11px]">{sub}</div>}
    </div>
  );
}
