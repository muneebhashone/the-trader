import { useEffect, useMemo, useRef, useState } from 'react';
import { ColorType, LineSeries, LineStyle, createChart, type IChartApi, type Time, type UTCTimestamp } from 'lightweight-charts';
import type { FuturesQuote, OptionQuote, Smile } from '@trader/shared';
import { del, get, post } from '../../lib/api';
import { S, effectiveAccountId, toast, useStore } from '../../lib/store';
import { cssVar } from '../bottom/util';

/**
 * Options & futures: chain with greeks, IV smile and term structure, the futures curve, a multi-leg payoff
 * builder, and paper option trading on the live account.
 */

interface ChainResponse {
  root: string;
  source: 'deribit' | 'yahoo';
  spot: number;
  rate: number;
  dividendYield: number;
  expiry: number;
  expiries: number[];
  term: Omit<Smile, 'points'>[];
  smile: Smile | null;
  quotes: OptionQuote[];
}
interface PayoffResponse {
  spot: number;
  points: { price: number; atExpiry: number; atDate: number }[];
  greeks: { delta: number; gamma: number; vega: number; theta: number; value: number };
  breakevens: number[];
  maxProfit: number | null;
  maxLoss: number | null;
  netPremium: number;
}
interface BookResponse {
  positions: { symbol: string; qty: number; avgPrice: number; mark: number; unrealized: number; contract: { multiplier: number } }[];
  orders: { id: string; symbol: string; side: string; qty: number; limitPrice?: number }[];
  fills: { id: string; time: number; kind: string; side: string; qty: number; symbol: string; price: number; realized: number; note?: string }[];
  greeks: { underlying: string; delta: number; gamma: number; vega: number; theta: number }[];
  margin: number;
  unrealized: number;
  account: { equity: number; freeMargin: number };
}

const ROOTS = ['BTC', 'ETH', 'SOL', 'XRP', 'SPY', 'QQQ', 'AAPL', 'NVDA', 'TSLA', 'IWM'];
const CURVES = ['BTC', 'ETH', 'CL', 'BZ', 'NG', 'GC', 'SI', 'HG', 'ZC', 'ZW', 'ZS', 'ES', 'NQ', 'ZN', '6E'];
const ymd = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
const pct = (x: number | null | undefined, d = 1) => (x === null || x === undefined || !Number.isFinite(x) ? '—' : `${(x * 100).toFixed(d)}%`);
const num = (x: number | null | undefined, d = 2) => (x === null || x === undefined || !Number.isFinite(x) ? '—' : x.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }));
const money = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? '—' : `${x < 0 ? '−' : ''}$${Math.abs(x).toLocaleString('en-US', { maximumFractionDigits: Math.abs(x) < 100 ? 2 : 0 })}`);

type Tab = 'chain' | 'curve' | 'payoff' | 'book';

export function OptionsPanel() {
  const [tab, setTab] = useState<Tab>('chain');
  const [root, setRoot] = useState('BTC');
  const [legs, setLegs] = useState('');
  const close = () => S().set({ optionsOpen: false });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const addLeg = (leg: string) => {
    setLegs((l) => (l.trim() ? `${l.trim()}, ${leg}` : leg));
    setTab('payoff');
  };
  return (
    <div className="backdrop fixed inset-0 z-[130] flex items-stretch justify-center p-4" onMouseDown={close}>
      <div className="pop flex h-full w-full max-w-[1320px] flex-col overflow-hidden" onMouseDown={(e) => e.stopPropagation()}>
        <div className="flex shrink-0 items-center gap-3 px-4 py-3 hair-b">
          <div className="leading-tight">
            <div className="text-[15px] font-semibold tracking-tight">Options & Futures</div>
            <div className="faint text-[11px]">Deribit (crypto) and Yahoo (US equities, exchange futures) · free data · paper trading on your account</div>
          </div>
          <div className="ml-4 flex">
            {(['chain', 'curve', 'payoff', 'book'] as const).map((v) => (
              <button key={v} className={`tab ${tab === v ? 'active' : ''}`} onClick={() => setTab(v)}>
                {v === 'chain' ? 'Chain & smile' : v === 'curve' ? 'Futures curve' : v === 'payoff' ? 'Payoff builder' : 'Paper book'}
              </button>
            ))}
          </div>
          <button className="icon-btn ml-auto" onClick={close} title="Close (Esc)">
            ✕
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-4 text-[12px]">
          {tab === 'chain' && <ChainTab root={root} setRoot={setRoot} onLeg={addLeg} />}
          {tab === 'curve' && <CurveTab />}
          {tab === 'payoff' && <PayoffTab legs={legs} setLegs={setLegs} />}
          {tab === 'book' && <BookTab />}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- charts on a numeric x axis

/** lightweight-charts plots on time; encode x (strike / price / days) as scaled integers and format it back. */
function XYChart({ series, height, xLabel = (x) => num(x, 0), marker }: { series: { points: { x: number; y: number }[]; color: string; dashed?: boolean; title?: string }[]; height: number; xLabel?: (x: number) => string; marker?: number }) {
  const el = useRef<HTMLDivElement>(null);
  const theme = useStore((s) => s.theme);
  const [chart, setChart] = useState<IChartApi | null>(null);
  const SCALE = 1000;
  useEffect(() => {
    if (!el.current) return;
    const c = createChart(el.current, {
      autoSize: true,
      height,
      localization: { timeFormatter: (t: Time) => xLabel(Number(t) / SCALE) },
      timeScale: { tickMarkFormatter: (t: Time) => xLabel(Number(t) / SCALE), minBarSpacing: 0.0001 },
      handleScroll: false,
      handleScale: false,
    });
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
  useEffect(() => {
    if (!chart) return;
    const added = series.map((s) => {
      const ls = chart.addSeries(LineSeries, { color: s.color, lineWidth: 2, lineStyle: s.dashed ? LineStyle.Dashed : LineStyle.Solid, priceLineVisible: false, lastValueVisible: false, title: s.title });
      const seen = new Set<number>();
      const data = s.points
        .map((p) => ({ time: Math.round(p.x * SCALE) as UTCTimestamp, value: p.y }))
        .filter((p) => Number.isFinite(p.value) && !seen.has(p.time) && seen.add(p.time))
        .sort((a, b) => a.time - b.time);
      ls.setData(data);
      return ls;
    });
    if (marker !== undefined && added[0]) added[0].createPriceLine({ price: 0, color: cssVar('--muted'), lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: false });
    chart.timeScale().fitContent();
    return () =>
      added.forEach((a) => {
        // on unmount the chart itself is removed first (effects clean up in declaration order)
        try {
          chart.removeSeries(a);
        } catch {
          /* chart already gone */
        }
      });
  }, [chart, series]);
  return <div ref={el} className="w-full" style={{ height }} />;
}

// ---------------------------------------------------------------- chain & smile

function ChainTab({ root, setRoot, onLeg }: { root: string; setRoot: (r: string) => void; onLeg: (leg: string) => void }) {
  const [expiry, setExpiry] = useState<string>('');
  const [data, setData] = useState<ChainResponse | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [custom, setCustom] = useState('');
  const load = (r = root, e = expiry) => {
    setBusy(true);
    setErr(null);
    get<ChainResponse>(`/options/chain?root=${encodeURIComponent(r)}${e ? `&expiry=${e}` : ''}`)
      .then((x) => {
        setData(x);
        setExpiry(ymd(x.expiry));
      })
      .catch((x) => setErr(x.message))
      .finally(() => setBusy(false));
  };
  useEffect(() => load(root, ''), [root]);

  const rows = useMemo(() => {
    if (!data) return [];
    const strikes = [...new Set(data.quotes.map((q) => q.contract.strike))].sort((a, b) => a - b);
    const F = data.smile?.forward ?? data.spot;
    const atm = strikes.reduce((best, k, i) => (Math.abs(k - F) < Math.abs(strikes[best] - F) ? i : best), 0);
    return strikes.slice(Math.max(0, atm - 12), atm + 13).map((k) => ({
      strike: k,
      atm: k === strikes[atm],
      call: data.quotes.find((q) => q.contract.strike === k && q.contract.type === 'call'),
      put: data.quotes.find((q) => q.contract.strike === k && q.contract.type === 'put'),
    }));
  }, [data]);
  const perUnit = data?.source === 'deribit' ? 'per coin' : 'per share (×100 / contract)';

  const side = (q: OptionQuote | undefined, align: 'left' | 'right') => {
    const cells = [
      <td key="b" className="num text-right">{num(q?.bid)}</td>,
      <td key="a" className="num text-right">{num(q?.ask)}</td>,
      <td key="iv" className="num text-right faint">{pct(q?.markIv, 0)}</td>,
      <td key="oi" className="num text-right faint">{q ? num(q.openInterest, 0) : ''}</td>,
    ];
    const act = q && (
      <td key="act" className="whitespace-nowrap">
        <button className="btn py-0 text-[10.5px]" title="Add a long leg to the payoff builder" onClick={() => onLeg(`long 1 ${q.contract.symbol}`)}>
          +
        </button>{' '}
        <button className="btn py-0 text-[10.5px]" title="Add a short leg" onClick={() => onLeg(`short 1 ${q.contract.symbol}`)}>
          −
        </button>
      </td>
    );
    return align === 'left' ? [act ?? <td key="act" />, ...cells] : [...cells.reverse(), act ?? <td key="act" />];
  };

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        {ROOTS.map((r) => (
          <button key={r} className={`btn py-0.5 text-[11.5px] ${root === r ? 'btn-primary' : ''}`} onClick={() => setRoot(r)}>
            {r}
          </button>
        ))}
        <input className="w-[90px]" placeholder="any ticker" value={custom} onChange={(e) => setCustom(e.target.value.toUpperCase())} onKeyDown={(e) => e.key === 'Enter' && custom && setRoot(custom)} />
        {data && (
          <select value={expiry} onChange={(e) => (setExpiry(e.target.value), load(root, e.target.value))}>
            {data.expiries.map((e) => (
              <option key={e} value={ymd(e)}>
                {ymd(e)} ({Math.max(0, (e - Date.now() / 1000) / 86400).toFixed(0)}d)
              </option>
            ))}
          </select>
        )}
        <button className="btn py-0.5 text-[11.5px]" onClick={() => load()} disabled={busy}>
          {busy ? 'Loading…' : 'Refresh'}
        </button>
        {data && (
          <span className="faint">
            {data.source} · spot {num(data.spot)} {data.source === 'yahoo' ? `· IV at r ${pct(data.rate, 2)}, div ${pct(data.dividendYield, 2)}` : '· USD = coin premium × forward'}
          </span>
        )}
      </div>
      {err && <div className="down mb-2">{err}</div>}
      {data && (
        <>
          <div className="mb-3 grid grid-cols-5 gap-2">
            <Kpi label="Forward" v={num(data.smile?.forward)} sub={`${data.smile?.days.toFixed(1) ?? '—'} days`} />
            <Kpi label="ATM IV" v={pct(data.smile?.atmIv)} sub="interpolated at the forward" />
            <Kpi label="25Δ risk reversal" v={pct(data.smile?.rr25)} sub={data.smile?.rr25 === null || data.smile?.rr25 === undefined ? '' : data.smile.rr25 < 0 ? 'puts richer — downside fear' : 'calls richer — upside chase'} cls={(data.smile?.rr25 ?? 0) < 0 ? 'down' : 'up'} />
            <Kpi label="25Δ butterfly" v={pct(data.smile?.bf25)} sub="smile curvature (tail premium)" />
            <Kpi label="Expected move" v={data.smile?.atmIv ? `±${pct(data.smile.atmIv * Math.sqrt(data.smile.days / 365))}` : '—'} sub="1σ to expiry from ATM IV" />
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div>
              <div className="eyebrow mb-1">Smile {ymd(data.expiry)} — OTM implied vol by strike</div>
              {data.smile && (
                <XYChart
                  height={220}
                  series={[
                    { points: data.smile.points.map((p) => ({ x: p.strike, y: p.iv * 100 })), color: cssVar('--accent') || '#4f8cff', title: 'mark IV' },
                    { points: data.smile.points.filter((p) => p.bidIv).map((p) => ({ x: p.strike, y: p.bidIv! * 100 })), color: '#94a3b8', dashed: true, title: 'bid' },
                    { points: data.smile.points.filter((p) => p.askIv).map((p) => ({ x: p.strike, y: p.askIv! * 100 })), color: '#94a3b8', dashed: true, title: 'ask' },
                  ]}
                />
              )}
            </div>
            <div>
              <div className="eyebrow mb-1">Term structure — ATM IV and 25Δ skew by days to expiry</div>
              <XYChart
                height={220}
                xLabel={(x) => `${x.toFixed(0)}d`}
                series={[
                  { points: data.term.filter((t) => t.atmIv).map((t) => ({ x: t.days, y: t.atmIv! * 100 })), color: cssVar('--accent') || '#4f8cff', title: 'ATM' },
                  { points: data.term.filter((t) => t.rr25 !== null).map((t) => ({ x: t.days, y: t.rr25! * 100 })), color: '#ef4444', title: 'RR25' },
                ]}
              />
            </div>
          </div>
          <div className="eyebrow mb-1 mt-3">
            Chain {ymd(data.expiry)} · USD {perUnit} · + / − adds a leg to the payoff builder
          </div>
          <table className="tbl w-full text-[11.5px]">
            <thead>
              <tr>
                <th />
                <th className="text-right">call bid</th>
                <th className="text-right">ask</th>
                <th className="text-right">IV</th>
                <th className="text-right">OI</th>
                <th className="text-center">strike</th>
                <th className="text-right">OI</th>
                <th className="text-right">IV</th>
                <th className="text-right">put ask</th>
                <th className="text-right">bid</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.strike} style={r.atm ? { background: 'var(--accent-soft, rgba(79,140,255,0.08))' } : undefined}>
                  {side(r.call, 'left')}
                  <td className="num text-center font-semibold">{num(r.strike, r.strike < 10 ? 2 : 0)}</td>
                  {side(r.put, 'right')}
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- futures curve

function CurveTab() {
  const [root, setRoot] = useState('BTC');
  const [rows, setRows] = useState<FuturesQuote[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    setRows(null);
    setErr(null);
    get<{ curve: FuturesQuote[] }>(`/futures/curve?root=${root}`)
      .then((r) => setRows(r.curve))
      .catch((e) => setErr(e.message));
  }, [root]);
  const dated = rows?.filter((r) => r.days !== null) ?? [];
  const far = dated.filter((r) => r.annualized !== null && !r.suspect).at(-1);
  return (
    <div>
      <div className="mb-3 flex flex-wrap gap-2">
        {CURVES.map((r) => (
          <button key={r} className={`btn py-0.5 text-[11.5px] ${root === r ? 'btn-primary' : ''}`} onClick={() => setRoot(r)}>
            {r}
          </button>
        ))}
      </div>
      {err && <div className="down">{err}</div>}
      {rows && rows.length > 0 && (
        <>
          <div className="mb-2">
            {rows[0].source === 'deribit' ? `Basis vs the index ${num(rows[0].index)}` : `Carry vs the front month ${num(rows[0].index)}`}
            {far && (
              <b className={far.annualized! > 0 ? 'warn' : 'up'}>
                {' '}
                · {far.annualized! > 0 ? 'contango' : 'backwardation'} {pct(far.annualized)} a year to {ymd(far.expiry!)}
              </b>
            )}
          </div>
          <XYChart height={220} xLabel={(x) => `${x.toFixed(0)}d`} series={[{ points: dated.filter((r) => !r.suspect).map((r) => ({ x: r.days!, y: r.mark })), color: cssVar('--accent') || '#4f8cff', title: 'price' }]} />
          <table className="tbl mt-3 w-full text-[11.5px]">
            <thead>
              <tr>
                <th>contract</th>
                <th>expiry</th>
                <th className="text-right">days</th>
                <th className="text-right">price</th>
                <th className="text-right">basis</th>
                <th className="text-right">annualised</th>
                <th className="text-right">open interest</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.symbol} style={{ opacity: r.suspect ? 0.55 : 1 }}>
                  <td className="font-semibold">{r.symbol}</td>
                  <td className="num">{r.expiry ? ymd(r.expiry) : 'perpetual'}</td>
                  <td className="num text-right">{r.days === null ? '—' : r.days.toFixed(0)}</td>
                  <td className="num text-right">{num(r.mark)}</td>
                  <td className="num text-right">{pct(r.basis, 2)}</td>
                  <td className={`num text-right ${(r.annualized ?? 0) > 0 ? 'warn' : 'up'}`}>{pct(r.annualized)}</td>
                  <td className="num text-right">{num(r.openInterest, 0)}</td>
                  <td className="faint">{r.suspect ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- payoff builder

function PayoffTab({ legs, setLegs }: { legs: string; setLegs: (s: string) => void }) {
  const [iv, setIv] = useState(0.5);
  const [days, setDays] = useState(0);
  const [r, setR] = useState<PayoffResponse | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const accountId = useStore((s) => effectiveAccountId(s));
  const run = () => {
    if (!legs.trim()) return;
    setBusy(true);
    setErr(null);
    post<PayoffResponse>('/options/payoff', { legs, iv, days: days || undefined })
      .then(setR)
      .catch((e) => setErr(e.message))
      .finally(() => setBusy(false));
  };
  useEffect(() => run(), [legs]);
  const trade = async () => {
    // place each option leg as a paper market order
    const parts = legs.split(/[,;\n]/).map((s) => s.trim()).filter(Boolean);
    for (const p of parts) {
      const m = /^(long|short|buy|sell)?\s*([\d.]+)?\s*x?\s*([A-Z0-9_.\-]+)/i.exec(p);
      if (!m) continue;
      const sym = m[3].toUpperCase();
      if (!/-[CP]$|\d{6}[CP]\d{8}$/.test(sym)) continue; // underlying legs are traded on the chart
      try {
        await post('/options/orders', { accountId, symbol: sym, side: /^(short|sell)$/i.test(m[1] ?? '') ? 'sell' : 'buy', qty: Number(m[2] ?? 1) });
        toast(`Paper ${/^(short|sell)$/i.test(m[1] ?? '') ? 'sold' : 'bought'} ${m[2] ?? 1} ${sym}`);
      } catch (e) {
        toast(`${sym}: ${(e as Error).message}`, 'error');
        return;
      }
    }
  };
  return (
    <div>
      <div className="mb-2 flex flex-wrap items-end gap-2">
        <label className="flex min-w-[520px] flex-1 flex-col gap-0.5">
          <span className="faint text-[10.5px]">Legs — e.g. long 1 BTC-25DEC26-60000-C, short 1 BTC-25DEC26-70000-C · OCC names for stocks · "long 100 SPY @600" for the underlying</span>
          <textarea className="num h-[54px] w-full" value={legs} onChange={(e) => setLegs(e.target.value)} />
        </label>
        <label className="flex flex-col gap-0.5" title="Vol for legs that have no live IV">
          <span className="faint text-[10.5px]">Fallback IV</span>
          <input className="num w-[70px]" type="number" step="0.05" value={iv} onChange={(e) => setIv(Number(e.target.value))} />
        </label>
        <label className="flex flex-col gap-0.5" title="Second curve: value the position this many days from now">
          <span className="faint text-[10.5px]">Days forward</span>
          <input className="num w-[70px]" type="number" min={0} value={days} onChange={(e) => setDays(Number(e.target.value))} />
        </label>
        <button className="btn" onClick={run} disabled={busy}>
          {busy ? '…' : 'Recalculate'}
        </button>
        <button className="btn btn-primary" onClick={trade} disabled={!legs.trim()} title="Send each option leg as a paper market order on your account">
          Paper trade it
        </button>
      </div>
      {err && <div className="down mb-2">{err}</div>}
      {!legs.trim() && <div className="muted">Add legs from the chain (+ / −) or type them.</div>}
      {r && (
        <>
          <div className="mb-3 grid grid-cols-6 gap-2">
            <Kpi label={r.netPremium >= 0 ? 'Net debit' : 'Net credit'} v={money(Math.abs(r.netPremium))} />
            <Kpi label="Max profit" v={r.maxProfit === null ? 'unlimited' : money(r.maxProfit)} cls="up" />
            <Kpi label="Max loss" v={r.maxLoss === null ? 'unlimited' : money(r.maxLoss)} cls="down" />
            <Kpi label="Breakevens" v={r.breakevens.map((b) => num(b, b < 100 ? 2 : 0)).join(' / ') || '—'} />
            <Kpi label="Delta / Gamma" v={`${num(r.greeks.delta, 3)}`} sub={`Γ ${r.greeks.gamma.toExponential(2)}`} />
            <Kpi label="Vega / Theta" v={`${money(r.greeks.vega)}`} sub={`θ ${money(r.greeks.theta)}/day`} cls={r.greeks.theta >= 0 ? 'up' : 'down'} />
          </div>
          <div className="eyebrow mb-1 flex gap-3">
            P&L by underlying price
            <span className="normal-case tracking-normal">
              <span className="inline-block h-[2px] w-4 align-middle" style={{ background: cssVar('--accent') || '#4f8cff' }} /> at expiry
            </span>
            <span className="normal-case tracking-normal">
              <span className="inline-block h-0 w-4 align-middle" style={{ borderTop: '2px dashed #f59e0b' }} /> {days ? `in ${days} days` : 'today'}
            </span>
            <span className="faint normal-case tracking-normal">spot {num(r.spot)}</span>
          </div>
          <XYChart
            height={300}
            marker={0}
            xLabel={(x) => num(x, x < 100 ? 2 : 0)}
            series={[
              { points: r.points.map((p) => ({ x: p.price, y: p.atExpiry })), color: cssVar('--accent') || '#4f8cff', title: 'expiry' },
              { points: r.points.map((p) => ({ x: p.price, y: p.atDate })), color: '#f59e0b', dashed: true, title: days ? `+${days}d` : 'today' },
            ]}
          />
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- paper book

function BookTab() {
  const accountId = useStore((s) => effectiveAccountId(s));
  const [b, setB] = useState<BookResponse | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [form, setForm] = useState({ symbol: '', side: 'buy', qty: '1', limit: '' });
  const load = () =>
    get<BookResponse>(`/options/book?accountId=${accountId}`)
      .then((x) => (setB(x), setErr(null)))
      .catch((e) => setErr(e.message));
  useEffect(() => {
    load();
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, [accountId]);
  const send = async () => {
    try {
      const r = await post<{ order: { status: string; fillPrice?: number } }>('/options/orders', { accountId, symbol: form.symbol.trim().toUpperCase(), side: form.side, qty: Number(form.qty), type: form.limit ? 'limit' : 'market', limitPrice: form.limit ? Number(form.limit) : undefined });
      toast(`Option order ${r.order.status}${r.order.fillPrice !== undefined ? ` at ${num(r.order.fillPrice)}` : ''}`);
      load();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  return (
    <div>
      {err && <div className="down mb-2">{err}</div>}
      <div className="mb-3 flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-0.5">
          <span className="faint text-[10.5px]">Contract</span>
          <input className="num w-[230px]" placeholder="BTC-25DEC26-60000-C or SPY261218C00600000" value={form.symbol} onChange={(e) => setForm({ ...form, symbol: e.target.value })} />
        </label>
        <select value={form.side} onChange={(e) => setForm({ ...form, side: e.target.value })}>
          <option value="buy">buy</option>
          <option value="sell">sell</option>
        </select>
        <label className="flex flex-col gap-0.5">
          <span className="faint text-[10.5px]">Contracts</span>
          <input className="num w-[70px]" value={form.qty} onChange={(e) => setForm({ ...form, qty: e.target.value })} />
        </label>
        <label className="flex flex-col gap-0.5">
          <span className="faint text-[10.5px]">Limit (USD/unit, blank = market)</span>
          <input className="num w-[110px]" value={form.limit} onChange={(e) => setForm({ ...form, limit: e.target.value })} />
        </label>
        <button className="btn btn-primary" onClick={send} disabled={!form.symbol}>
          Send paper order
        </button>
      </div>
      {b && (
        <>
          <div className="mb-3 grid grid-cols-4 gap-2">
            <Kpi label="Option margin" v={money(b.margin)} sub="longs fully paid · shorts CBOE / Deribit-style" />
            <Kpi label="Unrealised" v={money(b.unrealized)} cls={b.unrealized >= 0 ? 'up' : 'down'} />
            <Kpi label="Account equity" v={money(b.account.equity)} />
            <Kpi label="Free margin" v={money(b.account.freeMargin)} cls={b.account.freeMargin < 0 ? 'down' : ''} />
          </div>
          <table className="tbl w-full text-[11.5px]">
            <thead>
              <tr>
                <th>position</th>
                <th className="text-right">contracts</th>
                <th className="text-right">avg</th>
                <th className="text-right">mark</th>
                <th className="text-right">P&L</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {b.positions.length === 0 && (
                <tr>
                  <td colSpan={6} className="faint">
                    No option positions.
                  </td>
                </tr>
              )}
              {b.positions.map((p) => (
                <tr key={p.symbol}>
                  <td className="font-semibold">{p.symbol}</td>
                  <td className={`num text-right ${p.qty > 0 ? 'up' : 'down'}`}>{p.qty}</td>
                  <td className="num text-right">{num(p.avgPrice)}</td>
                  <td className="num text-right">{num(p.mark)}</td>
                  <td className={`num text-right ${p.unrealized >= 0 ? 'up' : 'down'}`}>{money(p.unrealized)}</td>
                  <td>
                    <button
                      className="btn py-0 text-[10.5px]"
                      onClick={() =>
                        post('/options/close', { accountId, symbol: p.symbol })
                          .then(load)
                          .catch((e) => toast(e.message, 'error'))
                      }
                    >
                      Close
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {b.greeks.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-3">
              {b.greeks.map((g) => (
                <span key={g.underlying} className="chip">
                  {g.underlying}: Δ {num(g.delta, 2)} · Γ {g.gamma.toExponential(2)} · vega {money(g.vega)}/pt · θ {money(g.theta)}/day
                </span>
              ))}
            </div>
          )}
          {b.orders.length > 0 && (
            <div className="mt-3">
              <div className="eyebrow mb-1">Working orders</div>
              {b.orders.map((o) => (
                <div key={o.id} className="flex items-center gap-2">
                  {o.side} {o.qty} {o.symbol} @ {o.limitPrice}
                  <button className="btn py-0 text-[10.5px]" onClick={() => del(`/options/orders/${o.id}?accountId=${accountId}`).then(load)}>
                    Cancel
                  </button>
                </div>
              ))}
            </div>
          )}
          {b.fills.length > 0 && (
            <div className="mt-3">
              <div className="eyebrow mb-1">Fills</div>
              <table className="tbl w-full text-[11.5px]">
                <tbody>
                  {[...b.fills].reverse().slice(0, 20).map((f) => (
                    <tr key={f.id}>
                      <td className="num">{new Date(f.time * 1000).toISOString().slice(0, 16).replace('T', ' ')}</td>
                      <td>{f.kind}</td>
                      <td>
                        {f.side} {f.qty} {f.symbol}
                      </td>
                      <td className="num text-right">{num(f.price)}</td>
                      <td className={`num text-right ${f.realized >= 0 ? 'up' : 'down'}`}>{f.realized ? money(f.realized) : ''}</td>
                      <td className="faint">{f.note ?? ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="faint mt-3 text-[10.5px] leading-snug">
            Options share this account's cash and margin. Equity options are physically settled (an in-the-money option at expiry becomes 100 shares at the strike); Deribit options settle in cash. Early exercise of American options is not modelled. Fees: $0.65 / equity contract, Deribit min(0.03% of underlying, 12.5% of premium).
          </div>
        </>
      )}
    </div>
  );
}

function Kpi({ label, v, sub, cls }: { label: string; v: string; sub?: string; cls?: string }) {
  return (
    <div className="rounded-[10px] p-2.5" style={{ background: 'var(--input)', border: '1px solid var(--border)' }}>
      <div className="faint text-[10.5px] uppercase tracking-wider">{label}</div>
      <div className={`num text-[15px] font-semibold ${cls ?? ''}`}>{v}</div>
      {sub && <div className="faint text-[11px]">{sub}</div>}
    </div>
  );
}
