import { useEffect, useState, type ReactNode } from 'react';
import { fmtUsd } from '@trader/shared';
import { get, post } from '../../lib/api';
import { refreshAccounts } from '../../lib/actions';
import { S, effectiveAccountId, savePrefsSoon, toast, useStore } from '../../lib/store';

/**
 * The desk: what a PM needs before touching a chart, on one screen. Every panel reads an endpoint the MCP tools
 * already use, so the numbers here are the numbers Claude quotes (same model, same provenance).
 */
export function DeskView() {
  const accountId = useStore((s) => effectiveAccountId(s));
  const acc = useStore((s) => s.accounts[accountId]);
  const posKey = acc?.positions.map((p) => `${p.symbol}:${p.qty}`).join(',') ?? '';
  const [tick, setTick] = useState(0);
  const refresh = () => setTick((t) => t + 1);
  const book = useLoad<any>(`/options/book?accountId=${accountId}`, [accountId, posKey, tick]);
  const hasOptions = !!book.data?.positions?.length;
  const hasBook = hasOptions || !!acc?.positions.length;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
      <div className="grid gap-1.5" style={{ gridTemplateColumns: 'minmax(0, 1.35fr) minmax(0, 1fr)' }}>
        <BookPanel accountId={accountId} book={book} onChange={refresh} />
        <RiskPanel accountId={accountId} hasBook={hasBook} deps={[accountId, posKey, tick]} />
        <TodayPanel />
        <DeskPanel />
        <ResearchPanel />
        <ExecutionPanel accountId={accountId} deps={[accountId, tick]} />
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ shared bits

type Load<T> = { data: T | null; err: string | null; busy: boolean };
function useLoad<T>(path: string | null, deps: unknown[]): Load<T> {
  const [st, setSt] = useState<Load<T>>({ data: null, err: null, busy: !!path });
  useEffect(() => {
    if (!path) return setSt({ data: null, err: null, busy: false });
    let live = true;
    setSt((s) => ({ ...s, busy: true }));
    get<T>(path)
      .then((data) => live && setSt({ data, err: null, busy: false }))
      .catch((e) => live && setSt((s) => ({ data: s.data, err: (e as Error).message, busy: false })));
    return () => {
      live = false;
    };
  }, deps);
  return st;
}

function Panel({ title, sub, right, children, span }: { title: string; sub?: ReactNode; right?: ReactNode; children: ReactNode; span?: boolean }) {
  return (
    <section className="surface flex min-w-0 flex-col" style={span ? { gridColumn: '1 / -1' } : undefined}>
      <header className="flex items-baseline gap-2 px-3 py-2 hair-b">
        <h2 className="text-[12.5px] font-semibold tracking-tight">{title}</h2>
        {sub && <span className="faint truncate text-[11px]">{sub}</span>}
        <div className="ml-auto flex items-center gap-1.5">{right}</div>
      </header>
      <div className="min-w-0 px-3 py-2 text-[12px]">{children}</div>
    </section>
  );
}

const Note = ({ children }: { children: ReactNode }) => <div className="faint mt-1.5 text-[10.5px] leading-snug">{children}</div>;
const Busy = ({ what }: { what: string }) => <div className="faint py-3 text-[11.5px]">{what}…</div>;
const Err = ({ e }: { e: string }) => <div className="down py-2 text-[11.5px]">Unavailable: {e}</div>;
const pct = (v: number | null | undefined, d = 1) => (v == null || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(d)}%`);
const num = (v: number | null | undefined, d = 2) => (v == null || !Number.isFinite(v) ? '—' : v.toFixed(d));
const pnlCls = (v: number | null | undefined) => (v == null ? 'faint' : v >= 0 ? 'up' : 'down');
const ago = (sec: number) => {
  const d = Date.now() / 1000 - sec;
  return d < 90 ? `${Math.round(d)}s ago` : d < 5400 ? `${Math.round(d / 60)}m ago` : d < 172800 ? `${Math.round(d / 3600)}h ago` : `${Math.round(d / 86400)}d ago`;
};

function Kpi({ label, value, cls, title }: { label: string; value: ReactNode; cls?: string; title?: string }) {
  return (
    <div className="min-w-0" title={title}>
      <div className="eyebrow">{label}</div>
      <div className={`num text-[14px] font-semibold tracking-tight ${cls ?? ''}`}>{value}</div>
    </div>
  );
}

// ------------------------------------------------------------------ book

function BookPanel({ accountId, book, onChange }: { accountId: string; book: Load<any>; onChange: () => void }) {
  const acc = useStore((s) => s.accounts[accountId]);
  const quotes = useStore((s) => s.quotes);
  const opts = book.data;
  const hasOptions = !!opts?.positions?.length;
  const hedge = useLoad<any>(hasOptions ? `/options/hedge?accountId=${accountId}&top=3` : null, [accountId, opts?.positions?.map((p: any) => `${p.symbol}:${p.qty}`).join(',')]);
  if (!acc) return <Panel title="Book">{<Busy what="Loading account" />}</Panel>;
  const a = acc.account as any;
  const linear = acc.positions;
  const breaches = (hedge.data?.results ?? []).filter((r: any) => r.status && r.status.within === false);

  return (
    <Panel
      title="Book"
      sub={`${a.name} · paper account on live market data, not a live broker`}
      right={
        <button className="btn py-0.5 text-[11px]" onClick={() => (S().set({ view: 'chart', bottomTab: 'positions' }), savePrefsSoon())}>
          Open chart
        </button>
      }
    >
      <div className="grid grid-cols-4 gap-3 pb-2">
        <Kpi label="Equity" value={fmtUsd(a.equity ?? a.balance)} />
        <Kpi label="Unrealised" value={fmtUsd(opts?.account?.unrealizedPnl ?? a.unrealizedPnl, true)} cls={pnlCls(opts?.account?.unrealizedPnl ?? a.unrealizedPnl)} />
        <Kpi label="Margin used" value={fmtUsd(opts?.account?.usedMargin ?? a.usedMargin)} />
        <Kpi label="Free margin" value={fmtUsd(opts?.account?.freeMargin ?? a.freeMargin)} />
      </div>

      {breaches.map((r: any) => (
        <BreachCard key={r.underlying} r={r} accountId={accountId} onPlaced={onChange} />
      ))}

      {!linear.length && !hasOptions && !book.busy && <div className="faint py-3">Flat: no linear or option positions on this account.</div>}

      {linear.length > 0 && (
        <table className="tbl mt-1 w-full">
          <thead>
            <tr>
              <th className="text-left">Linear</th>
              <th className="text-right">Qty</th>
              <th className="text-right">Entry</th>
              <th className="text-right">Mark</th>
              <th className="text-right">Stop</th>
              <th className="text-right">P&L</th>
            </tr>
          </thead>
          <tbody>
            {linear.map((p: any) => {
              const mark = quotes[p.symbol]?.last;
              return (
                <tr key={p.symbol + p.side}>
                  <td>{p.symbol} <span className={p.side === 'long' || p.qty > 0 ? 'up' : 'down'}>{p.side ?? (p.qty > 0 ? 'long' : 'short')}</span></td>
                  <td className="num text-right">{num(Math.abs(p.qty), 4)}</td>
                  <td className="num text-right">{num(p.avgPrice ?? p.entryPrice, 4)}</td>
                  <td className="num text-right">{num(mark, 4)}</td>
                  <td className={`num text-right ${p.stopLoss ? '' : 'down'}`}>{p.stopLoss ? num(p.stopLoss, 4) : 'none'}</td>
                  <td className={`num text-right ${pnlCls(p.unrealizedPnl ?? p.pnl)}`}>{fmtUsd(p.unrealizedPnl ?? p.pnl, true)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}

      {hasOptions && (
        <>
          <table className="tbl mt-1 w-full">
            <thead>
              <tr>
                <th className="text-left">Options</th>
                <th className="text-right">Qty</th>
                <th className="text-right">Avg</th>
                <th className="text-right">Mark</th>
                <th className="text-right">IV</th>
                <th className="text-right">P&L</th>
              </tr>
            </thead>
            <tbody>
              {opts.positions.map((p: any) => (
                <tr key={p.symbol}>
                  <td>{p.symbol}</td>
                  <td className={`num text-right ${p.qty > 0 ? 'up' : 'down'}`}>{p.qty > 0 ? `+${p.qty}` : p.qty}</td>
                  <td className="num text-right">{num(p.avgPrice, 2)}</td>
                  <td className="num text-right">{num(p.mark, 2)}</td>
                  <td className="num text-right">{p.quote?.markIv != null ? pct(p.quote.markIv) : '—'}</td>
                  <td className={`num text-right ${pnlCls(p.unrealized)}`}>{fmtUsd(p.unrealized, true)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11.5px]">
            {(opts.greeks ?? []).map((g: any) => (
              <span key={g.underlying} className="num">
                <b>{g.underlying}</b> Δ {num(g.delta, 3)} · Γ {g.gamma?.toExponential(2)} · vega {fmtUsd(g.vega, true)}/pt · theta {fmtUsd(g.theta, true)}/day
              </span>
            ))}
          </div>
          {!breaches.length && hedge.data && <Note>Every options structure is within the per-trade max-loss rule.</Note>}
          {hedge.busy && <Note>Checking the per-trade rule on each structure…</Note>}
        </>
      )}
      {book.err && <Err e={book.err} />}
    </Panel>
  );
}

/** A held structure over the rule: the cheapest fixes from risk_hedge, previewed and placed as one package. */
function BreachCard({ r, accountId, onPlaced }: { r: any; accountId: string; onPlaced: () => void }) {
  const [pick, setPick] = useState<number | null>(null);
  const [prev, setPrev] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const fixes: any[] = r.fixes ?? [];
  const st = r.status;
  const preview = async (i: number) => {
    setPick(i);
    setPrev(null);
    setBusy(true);
    try {
      setPrev(await post('/options/combo/preview', { accountId, legs: fixes[i].legs.map((l: any) => ({ symbol: l.symbol, side: l.side, qty: l.qty })) }));
    } catch (e) {
      setPrev({ ok: false, error: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  const place = async () => {
    if (pick === null) return;
    setBusy(true);
    try {
      await post('/options/combo', { accountId, legs: fixes[pick].legs.map((l: any) => ({ symbol: l.symbol, side: l.side, qty: l.qty })) });
      toast('Fix placed as one package (paper).', 'success');
      setPick(null);
      setPrev(null);
      await refreshAccounts().catch(() => {});
      onPlaced();
    } catch (e) {
      toast((e as Error).message, 'error', 'Package refused');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="card mb-2" style={{ borderColor: 'var(--down)', padding: 10 }}>
      <div className="flex items-baseline gap-2">
        <span className="chip chip-down">Rule breach</span>
        <b>{r.underlying} options</b>
        <span className="num">
          max loss {fmtUsd(Math.abs(st.maxLossUsd))} = {pct(st.pctEquity)} of equity vs the {pct(st.limitPct)} limit
        </span>
      </div>
      <Note>Rules block new risk only; this structure was held before the rule applied. Cheapest fixes that bring it inside the limit, priced at the touch with fees:</Note>
      <table className="tbl mt-1.5 w-full">
        <thead>
          <tr>
            <th className="text-left">Fix</th>
            <th className="text-right">Cash</th>
            <th className="text-right">Max loss after</th>
            <th className="text-right">Δ before → after</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {fixes.map((f, i) => (
            <tr key={i} style={pick === i ? { background: 'var(--hover)' } : undefined}>
              <td className="text-[11px]" style={{ whiteSpace: 'normal' }}>
                {f.legs.map((l: any) => (
                  <div key={l.symbol + l.side}>
                    <span className={l.side === 'buy' ? 'up' : 'down'}>{l.side}</span> {l.qty} {l.symbol}
                  </div>
                ))}
              </td>
              <td className={`num text-right ${f.cashOutUsd > 0 ? 'down' : 'up'}`}>{f.cashOutUsd > 0 ? `pay ${fmtUsd(f.cashOutUsd)}` : `get ${fmtUsd(-f.cashOutUsd)}`}</td>
              <td className="num text-right">
                {fmtUsd(Math.abs(f.allInMaxLossUsd ?? f.maxLossAfterUsd))} <span className="faint">({pct(f.allInPctEquity ?? f.pctEquityAfter, 2)})</span>
              </td>
              <td className="num text-right">
                {num(f.deltaBefore, 2)} → {num(f.deltaAfter, 2)}
                {f.viewChange && <span className="warn"> view change</span>}
              </td>
              <td className="text-right">
                <button className="btn py-0.5 text-[11px]" disabled={busy} onClick={() => preview(i)}>
                  Preview
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!fixes.length && <Note>No fix found inside the limit on the held expiry; closing the structure is the fallback.</Note>}
      {pick !== null && busy && !prev && <Busy what="Pricing the package" />}
      {prev && (
        <div className="mt-2 rounded-[8px] px-2.5 py-2" style={{ background: 'var(--elev)' }}>
          {prev.ok ? (
            <>
              <div className="num">
                Package: {fmtUsd(prev.premiumUsd, true)} premium, {fmtUsd(prev.feesUsd)} fees, {fmtUsd(prev.spreadVsMidUsd)} spread vs mid · margin needed {fmtUsd(prev.marginNeededUsd)}
              </div>
              {(prev.structures ?? []).map((s: any) => (
                <div key={s.underlying} className="num mt-0.5">
                  Book after: {s.definedRisk ? 'defined risk' : 'undefined risk'}, max loss {s.maxLossUsd == null ? 'unlimited' : fmtUsd(Math.abs(s.maxLossUsd))} ·{' '}
                  <span className={s.rule?.within ? 'up' : 'down'}>{s.rule?.within ? 'inside the rule' : 'still over the rule'}</span>
                </div>
              ))}
              <div className="mt-2 flex items-center gap-2">
                <button className="btn btn-primary py-1 text-[11.5px]" disabled={busy} onClick={place}>
                  Place package (paper)
                </button>
                <span className="faint text-[10.5px]">Your click is the confirmation. Paper fills at the touch; nothing reaches a real broker.</span>
              </div>
            </>
          ) : (
            <div className="down">Refused: {prev.error}</div>
          )}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ risk

function RiskPanel({ accountId, hasBook, deps }: { accountId: string; hasBook: boolean; deps: unknown[] }) {
  const risk = useLoad<any>(hasBook ? `/risk?accountId=${accountId}` : null, deps);
  const stress = useLoad<any>(hasBook ? `/stress?accountId=${accountId}` : null, deps);
  const r = risk.data;
  const head = r?.headline as 'var95' | 'var99' | null | undefined;
  const q = r?.quoted;
  return (
    <Panel title="Risk" sub={r ? `1-day, ${r.days} days of history, ${r.options ? 'options fully revalued' : 'linear'}` : undefined}>
      {!hasBook && <div className="faint py-3">No positions: nothing at risk.</div>}
      {risk.busy && <Busy what="Revaluing the book over ~500 days and backtesting the VaR" />}
      {risk.err && <Err e={risk.err} />}
      {r && (
        <>
          <div className="grid grid-cols-3 gap-3">
            <Kpi
              label={head ? `${head === 'var99' ? 'VaR 99' : 'VaR 95'} · ${q?.model ?? r.varModel}` : 'VaR'}
              value={head ? fmtUsd(q?.[head] ?? r[head]) : 'no validated VaR'}
              cls={head ? '' : 'warn'}
              title={q?.why}
            />
            <Kpi label="ES 97.5" value={fmtUsd(q?.es975 ?? r.es975)} title={r.es975Model} />
            <Kpi label="Gross / net" value={`${fmtUsd(r.grossExposure)} / ${fmtUsd(r.netExposure)}`} />
          </div>
          <Note>
            {r.headlineNote} Backtest: {['95', '99'].map((l) => {
              const v = r.validation?.[`${(q?.model ?? r.varModel ?? 'hs').toLowerCase()}${l}`];
              return v ? `${l}% ${v.kupiec.exceptions}/${v.kupiec.n} breaks (exp ${v.kupiec.expected.toFixed(1)}), Basel ${v.zone}, ${v.pass ? 'passes' : 'fails'}` : null;
            }).filter(Boolean).join(' · ')}
          </Note>
          {r.options && (
            <Note>
              Options: full-revaluation VaR99 {fmtUsd(q?.var99 ?? r.var99)} vs delta-only {fmtUsd(r.options.var99DeltaOnly)}
              {(q?.var99 ?? r.var99) > r.options.var99DeltaOnly * 1.15 ? ' (the gap is the short gamma)' : ''}.
            </Note>
          )}
          {(r.optionGapRisk ?? []).map((g: any) => (
            <div key={g.underlying} className="mt-2">
              <div className="eyebrow">Gap risk · {g.underlying} · ATR {num(g.atr, 0)}</div>
              <div className="mt-1 flex flex-wrap gap-1.5">
                {g.scenarios.map((s: any) => (
                  <span key={s.atrMultiple} className="chip num" title={`spot ${pct(s.spotReturn)} with IV ×${num(s.ivMultiplier, 2)}`}>
                    {s.atrMultiple > 0 ? '+' : ''}
                    {s.atrMultiple} ATR <span className={pnlCls(s.pnl)}>{fmtUsd(s.pnl, true)}</span>
                  </span>
                ))}
              </div>
            </div>
          ))}
          {(r.warnings ?? []).slice(0, 2).map((w: string) => (
            <div key={w} className="warn mt-1.5 text-[11px]">
              {w}
            </div>
          ))}
        </>
      )}
      {stress.data && (
        <div className="mt-2.5">
          <div className="eyebrow">Crisis replays · held{stress.data.rolled ? ' vs constant tenor' : ''}</div>
          <table className="tbl mt-1 w-full">
            <tbody>
              {stress.data.results.map((x: any, i: number) => {
                const rolled = stress.data.rolled?.results?.[i];
                return (
                  <tr key={x.crisis.id}>
                    <td>{x.crisis.name}</td>
                    {x.pnl == null ? (
                      <td colSpan={2} className="faint text-right text-[11px]">
                        not run: no data or proxy for this window
                      </td>
                    ) : (
                      <>
                        <td className={`num text-right ${pnlCls(x.pnl)}`}>
                          {fmtUsd(x.pnl, true)} <span className="faint">({pct(x.pnlPct)})</span>
                        </td>
                        <td className={`num text-right ${pnlCls(rolled?.pnl)}`}>{rolled?.pnl != null ? fmtUsd(rolled.pnl, true) : ''}</td>
                      </>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {stress.busy && <Busy what="Replaying crises" />}
    </Panel>
  );
}

// ------------------------------------------------------------------ today

function TodayPanel() {
  const ev = useLoad<any>('/events', []);
  const btc = useLoad<any>('/crypto/derivs?root=BTC', []);
  const eth = useLoad<any>('/crypto/derivs?root=ETH', []);
  const upcoming = (ev.data?.events ?? []).filter((e: any) => !e.past && e.inDays <= 14 && (e.importance === 'high' || e.kind !== 'crypto-expiry')).slice(0, 12);
  return (
    <Panel title="Today" sub="events in the next 14 days, crypto derivatives">
      {ev.busy && <Busy what="Loading the calendar" />}
      {ev.err && <Err e={ev.err} />}
      {upcoming.length > 0 && (
        <table className="tbl w-full">
          <tbody>
            {upcoming.map((e: any, i: number) => (
              <tr key={i}>
                <td className="num whitespace-nowrap text-[11px]">{e.today ? 'today' : e.inDays < 1 ? `in ${Math.round(e.inDays * 24)}h` : `in ${e.inDays.toFixed(1)}d`}</td>
                <td style={{ whiteSpace: 'normal' }}>
                  {e.importance === 'high' && <span className="dot mr-1.5" style={{ background: 'var(--down)' }} />}
                  {e.title}
                  {e.estimated && <span className="faint"> (estimated)</span>}
                </td>
                <td className="faint whitespace-nowrap text-right text-[10.5px]">{e.local}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {(ev.data?.warnings ?? []).length > 0 && <Note>Coverage: {ev.data.warnings.join(' ')}</Note>}
      <div className="mt-2.5 grid grid-cols-2 gap-3">
        {[btc, eth].map((d, i) => (
          <Derivs key={i} d={d} />
        ))}
      </div>
    </Panel>
  );
}

function Derivs({ d }: { d: Load<any> }) {
  if (d.busy) return <Busy what="Funding, DVOL, OI" />;
  if (d.err || !d.data) return <Err e={d.err ?? 'no data'} />;
  const x = d.data;
  return (
    <div className="card" style={{ padding: 8 }}>
      <div className="eyebrow">{x.root} derivatives</div>
      {x.funding.map((f: any) => (
        <div key={f.venue} className="num">
          funding {f.venue} {num(f.rateBp, 2)}bp/{f.intervalHours}h <span className="faint">({pct(f.annualized)} ann.)</span>
        </div>
      ))}
      {x.funding30d && (
        <div className="num faint">
          30d mean {pct(x.funding30d.meanAnnualized)} ann. · latest at p{Math.round((x.funding30d.percentileOfLatest ?? 0) * 100)}
        </div>
      )}
      {x.dvol && (
        <div className="num">
          DVOL {num(x.dvol.level, 1)} · 1y p{Math.round((x.dvol.percentile1y ?? 0) * 100)} · 7d {x.dvol.change7d != null ? `${x.dvol.change7d > 0 ? '+' : ''}${x.dvol.change7d.toFixed(1)}` : '—'}
        </div>
      )}
      {x.perpOpenInterest && (
        <div className="num">
          perp OI {x.perpOpenInterest.usd ? `$${(x.perpOpenInterest.usd / 1e9).toFixed(2)}bn` : `${Math.round(x.perpOpenInterest.coins)} coins`} · 7d {pct(x.perpOpenInterest.change7dPct)}
        </div>
      )}
      {x.options && <div className="num">put/call OI {num(x.options.putCallOiRatio, 2)}</div>}
      {x.unavailable.length > 0 && <div className="warn text-[10.5px]">missing: {x.unavailable.map((u: any) => u.piece).join(', ')}</div>}
    </div>
  );
}

// ------------------------------------------------------------------ desk calls

function DeskPanel() {
  const d = useLoad<any>('/desk', []);
  const x = d.data;
  const sc = x?.scorecard;
  const open = (x?.calls ?? []).filter((c: any) => c.status === 'open').slice(-8).reverse();
  return (
    <Panel title="Desk calls" sub={sc && sc.resolved ? `${sc.hits}/${sc.resolved} hits · Brier ${num(sc.brier, 3)} · expected ${num(sc.expectedHits, 1)} from the stated odds` : undefined}>
      {d.busy && <Busy what="Scoring calls" />}
      {d.err && <Err e={d.err} />}
      {sc && sc.resolved === 0 && <Note>No calls resolved yet, so there is no track record to read.</Note>}
      {sc && sc.resolved > 0 && sc.resolved < 30 && <Note>Only {sc.resolved} resolved: too few to call it skill or its absence.</Note>}
      {(x?.contradictions ?? []).map((c: any, i: number) => (
        <div key={i} className="warn mt-1 text-[11px]">
          Contradiction: “{c.claim}” ({c.view}) vs the board {c.board}
        </div>
      ))}
      {open.length > 0 && (
        <table className="tbl mt-1.5 w-full">
          <thead>
            <tr>
              <th className="text-left">Open call</th>
              <th className="text-right">p</th>
              <th className="text-right">Target / inval.</th>
              <th className="text-right">By</th>
            </tr>
          </thead>
          <tbody>
            {open.map((c: any) => (
              <tr key={c.id} title={c.reasoning}>
                <td style={{ whiteSpace: 'normal' }}>
                  <b>{c.symbol}</b> {c.claim}
                </td>
                <td className="num text-right">{num(c.prob, 2)}</td>
                <td className="num text-right">
                  {c.target ?? '—'} / {c.invalidation ?? '—'}
                </td>
                <td className="num text-right">{c.deadline}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {x && !open.length && <div className="faint py-2">No open calls. /premarket makes them, /post-mortem scores them.</div>}
      {x?.memoryScope && <Note>{x.memoryScope}</Note>}
    </Panel>
  );
}

// ------------------------------------------------------------------ research

function ResearchPanel() {
  const d = useLoad<any>('/lab-runs?limit=8', []);
  const runs: any[] = d.data?.runs ?? [];
  return (
    <Panel title="Research" sub="latest Strategy Lab runs; each one replays bit for bit from its hashes" right={<button className="btn py-0.5 text-[11px]" onClick={() => S().set({ backtestOpen: true })}>Open Lab</button>}>
      {d.busy && <Busy what="Loading runs" />}
      {d.err && <Err e={d.err} />}
      {!d.busy && !runs.length && <div className="faint py-2">No runs yet. Ask Claude: /research-desk “test a 20-day breakout on BTC”.</div>}
      {runs.length > 0 && (
        <table className="tbl w-full">
          <thead>
            <tr>
              <th className="text-left">Run</th>
              <th className="text-right">Trades</th>
              <th className="text-right">Sharpe</th>
              <th className="text-right">DSR</th>
              <th className="text-right">OOS</th>
              <th className="text-right">Replay</th>
            </tr>
          </thead>
          <tbody>
            {runs.map((r) => {
              const h = r.headline ?? {};
              return (
                <tr key={r.id} title={h.sampleBasis}>
                  <td style={{ whiteSpace: 'normal' }}>
                    <span className="chip">{r.mode}</span> {r.strategy} · {r.symbols.join(', ')} {r.tf}
                    <div className="faint text-[10.5px]">{ago(Date.parse(r.createdAt) / 1000)}</div>
                  </td>
                  <td className="num text-right">{h.trades ?? '—'}</td>
                  <td className={`num text-right ${pnlCls(h.sharpe)}`}>{num(h.sharpe, 2)}</td>
                  <td className="num text-right">{num(h.deflatedSharpe, 2)}</td>
                  <td className="text-right">{h.outOfSample ?? '—'}</td>
                  <td className="num faint text-right text-[10.5px]">{r.resultHash?.slice(0, 8)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <Note>DSR = deflated Sharpe: the chance the Sharpe is real after every configuration ever tried on that market. OOS “in-sample” means the number is not evidence.</Note>
    </Panel>
  );
}

// ------------------------------------------------------------------ execution

function ExecutionPanel({ accountId, deps }: { accountId: string; deps: unknown[] }) {
  const route = useLoad<any>('/route/status', deps);
  const tca = useLoad<any>(`/tca?accountId=${accountId}`, deps);
  const feeds = useLoad<any>('/feeds', deps);
  const r = route.data;
  const t = tca.data;
  const prov = feeds.data?.providers ?? {};
  return (
    <Panel title="Execution" span>
      <div className="grid grid-cols-3 gap-4">
        <div>
          <div className="eyebrow">Broker bridge</div>
          {r ? (
            <>
              <div className={r.killed ? 'down' : 'up'}>{r.killed ? `Kill switch engaged (${r.killed.reason}, ${ago(r.killed.at)})` : 'Kill switch armed'}</div>
              <div className="faint text-[11px]">Real-money routing: {r.liveAllowed ? 'allowed' : 'blocked'}. Re-arming is a human action (Account tab).</div>
              {(r.venues ?? []).map((v: any) => (
                <div key={v.venue} className="num text-[11.5px]">
                  <span className="dot mr-1.5" style={{ background: v.ok ? 'var(--up)' : 'var(--down)' }} />
                  {v.venue} {v.env} {v.account ? `· equity ${fmtUsd(v.account.equity)}` : ''}
                </div>
              ))}
            </>
          ) : (
            <Busy what="Bridge status" />
          )}
        </div>
        <div>
          <div className="eyebrow">Fill quality (TCA)</div>
          {t ? (
            <>
              <div className="num">
                {t.fills} linear fill(s){t.fills ? ` · shortfall ${num(t.total?.shortfallBps, 1)}bp (${fmtUsd(t.total?.shortfallUsd)}) · fees ${num(t.total?.feesBps, 1)}bp` : ''}
              </div>
              {t.options && (
                <div className="num">
                  {t.options.fills} option fill(s) · fees {fmtUsd(t.options.feesUsd)}
                  {t.options.totalCostUsd != null ? ` · all-in ${fmtUsd(t.options.totalCostUsd)}` : ''}
                </div>
              )}
              {t.options?.withoutMid > 0 && <Note>{t.options.withoutMid} option fill(s) predate stored mids: spread cost unknown for those.</Note>}
            </>
          ) : (
            <Busy what="TCA" />
          )}
        </div>
        <div>
          <div className="eyebrow">Data feeds</div>
          <div className="flex flex-wrap gap-1.5">
            {Object.entries(prov).map(([k, v]: [string, any]) => (
              <span key={k} className={`chip ${v.ok ? '' : 'chip-down'}`} title={v.lastError ?? (v.active ? 'in use' : 'standby')}>
                <span className="dot mr-1" style={{ background: v.ok ? (v.active ? 'var(--up)' : 'var(--text3)') : 'var(--down)' }} />
                {k}
              </span>
            ))}
          </div>
          {feeds.data?.tradingview && <Note>TradingView last data {feeds.data.tradingview.lastDataAgoSec}s ago. Every number Claude quotes names the venue it came from.</Note>}
        </div>
      </div>
    </Panel>
  );
}
