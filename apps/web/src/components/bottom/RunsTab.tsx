import { useEffect, useState } from 'react';
import { get, post } from '../../lib/api';
import { toast } from '../../lib/store';
import { Empty } from './PositionsTab';

interface Run {
  id: string;
  strategy: string;
  symbol: string;
  tf: string;
  accountId: string;
  startedAt: number;
  status: 'running' | 'stopped' | 'error';
  lastBar?: number;
  error?: string;
  shadow?: boolean;
}
interface Drift {
  bars: number;
  liveReturn: number;
  btReturn: number;
  gap: number;
  trackingError: number | null;
  btTrades: number;
  liveTrades: number;
  matched: number;
  entrySlipBps: number | null;
  snapshots: { time: number; liveEquity: number; btEquity: number; target: number; live: number; price: number; action?: string }[];
  verdict: string;
}

const pct = (v: number) => `${(v * 100).toFixed(2)}%`;
const ts = (t: number) => new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ');

/** Forward tests: Lab strategies running unchanged on live data, each on its own paper account. */
export function RunsTab() {
  const [runs, setRuns] = useState<Run[]>([]);
  const [sel, setSel] = useState<string | null>(null);
  const [drift, setDrift] = useState<Drift | null>(null);
  const [form, setForm] = useState({ strategy: 'donchian-breakout', symbol: 'BTCUSDT', tf: '1h', balance: 10000, shadow: false });
  const [strategies, setStrategies] = useState<string[]>([]);
  const load = () => get<{ runs: Run[] }>('/runs').then((r) => setRuns(r.runs)).catch(() => {});
  useEffect(() => {
    load();
    get<{ strategies: { name: string }[] }>('/strategies').then((r) => setStrategies(r.strategies.map((s) => s.name))).catch(() => {});
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    if (!sel) return setDrift(null);
    const f = () => get<Drift>(`/runs/${sel}/drift`).then(setDrift).catch(() => setDrift(null));
    f();
    const t = setInterval(f, 15000);
    return () => clearInterval(t);
  }, [sel]);

  const start = async () => {
    try {
      const r = await post<{ run: Run }>('/runs', form);
      toast(`Forward test started: ${r.run.strategy} on ${r.run.symbol} ${r.run.tf}`, 'info');
      await load();
      setSel(r.run.id);
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const stop = async (id: string) => {
    await post(`/runs/${id}/stop`, { flatten: true });
    load();
  };

  return (
    <div className="flex h-full min-h-0 text-[12px]">
      <div className="w-[52%] min-w-0 overflow-auto" style={{ borderRight: '1px solid var(--border)' }}>
        <div className="flex flex-wrap items-center gap-2 px-3 py-2 hair-b">
          <select value={form.strategy} onChange={(e) => setForm({ ...form, strategy: e.target.value })}>
            {strategies.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
          <input className="w-[90px]" value={form.symbol} onChange={(e) => setForm({ ...form, symbol: e.target.value.toUpperCase() })} />
          <input className="w-[48px]" value={form.tf} onChange={(e) => setForm({ ...form, tf: e.target.value })} />
          <input className="num w-[80px]" type="number" value={form.balance} onChange={(e) => setForm({ ...form, balance: Number(e.target.value) })} title="paper balance" />
          <label className="flex items-center gap-1" title="also mirror this run's fills to the broker's paper account">
            <input type="checkbox" checked={form.shadow} onChange={(e) => setForm({ ...form, shadow: e.target.checked })} /> shadow
          </label>
          <button className="btn btn-primary py-0.5 text-[11px]" onClick={start}>
            Start forward test
          </button>
        </div>
        {runs.length === 0 ? (
          <Empty title="No forward tests" hint="A forward test runs a Lab strategy, unchanged, on live prices on its own paper account, and compares what happened with what the backtest of the same bars says. It is the last test before real money." />
        ) : (
          <table className="tbl w-full">
            <thead>
              <tr>
                <th>Strategy</th>
                <th>Market</th>
                <th>Since</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {[...runs].reverse().map((r) => (
                <tr key={r.id} className="cursor-pointer" style={{ background: sel === r.id ? 'var(--panel2)' : undefined }} onClick={() => setSel(r.id)}>
                  <td className="font-semibold">{r.strategy}</td>
                  <td>
                    {r.symbol} {r.tf}
                    {r.shadow ? ' · shadow' : ''}
                  </td>
                  <td className="num">{ts(r.startedAt)}</td>
                  <td className={r.error ? 'down' : r.status === 'running' ? 'up' : 'muted'} title={r.error}>
                    {r.error ? 'error' : r.status}
                  </td>
                  <td className="text-right">
                    {r.status === 'running' && (
                      <button className="btn py-0 text-[10.5px]" onClick={(e) => (e.stopPropagation(), stop(r.id))}>
                        Stop
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div className="min-w-0 flex-1 overflow-auto p-3">
        {!drift ? (
          <div className="faint">Select a run to see live vs backtest.</div>
        ) : (
          <>
            <div className="mb-2 grid grid-cols-4 gap-2">
              <Kpi label="Live" v={pct(drift.liveReturn)} />
              <Kpi label="Backtest, same bars" v={pct(drift.btReturn)} />
              <Kpi label="Gap" v={`${drift.gap >= 0 ? '+' : ''}${drift.gap.toFixed(2)} pp`} cls={drift.gap < -0.5 ? 'down' : ''} />
              <Kpi label="Entries vs backtest" v={drift.entrySlipBps !== null ? `${drift.entrySlipBps.toFixed(1)} bp` : '—'} sub={`${drift.matched} matched · ${drift.liveTrades}/${drift.btTrades} trades`} />
            </div>
            <div className="mb-2">{drift.verdict}</div>
            <table className="tbl w-full">
              <thead>
                <tr>
                  <th>Bar</th>
                  <th className="text-right">Price</th>
                  <th className="text-right">Target</th>
                  <th className="text-right">Live</th>
                  <th className="text-right">Live eq</th>
                  <th className="text-right">Backtest eq</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {[...drift.snapshots].reverse().slice(0, 60).map((s) => (
                  <tr key={s.time}>
                    <td className="num">{ts(s.time)}</td>
                    <td className="num text-right">{s.price.toFixed(2)}</td>
                    <td className="num text-right">{s.target}</td>
                    <td className="num text-right">{s.live}</td>
                    <td className="num text-right">{s.liveEquity.toFixed(2)}</td>
                    <td className="num text-right">{s.btEquity.toFixed(2)}</td>
                    <td className="faint">{s.action ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>
    </div>
  );
}

function Kpi({ label, v, sub, cls }: { label: string; v: string; sub?: string; cls?: string }) {
  return (
    <div className="rounded-[10px] p-2" style={{ background: 'var(--input)', border: '1px solid var(--border)' }}>
      <div className="faint text-[10.5px] uppercase tracking-wider">{label}</div>
      <div className={`num text-[15px] font-semibold ${cls ?? ''}`}>{v}</div>
      {sub && <div className="faint text-[11px]">{sub}</div>}
    </div>
  );
}
