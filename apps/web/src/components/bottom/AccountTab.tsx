import { useState } from 'react';
import { type AccountMode, type AccountSettings, type Market, type SlippageMode, type TradingRules, fmtPct, fmtUsd, formatTime } from '@trader/shared';
import { DEFAULT_RULES } from '@trader/engine';
import { get, patch, post, put } from '../../lib/api';
import { refreshAccounts } from '../../lib/actions';
import { S, effectiveAccountId, toast, useStore } from '../../lib/store';
import type { AccountView } from '../../lib/types';
import { errMsg, pnlClass, useAsync, usd } from './util';

/** Real-broker leverage caps (SPEC §3.5). */
const LEV_CAP: Record<Market, number> = { crypto: 125, forex: 2000, stock: 4, commodity: 100 };
const MARKETS: Market[] = ['crypto', 'forex', 'commodity', 'stock'];

interface ResetRow {
  id: number;
  accountId: string;
  time: number;
  reason: string;
  finalBalance: number;
  finalEquity: number;
  stats: { trades?: number; winRate?: number; netPnl?: number; maxDrawdown?: number; avgR?: number | null; run?: number } | null;
}
interface LedgerRow {
  time: number;
  reason: string;
  amount: number;
  balance: number;
  symbol: string | null;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export function AccountTab() {
  const accounts = useStore((s) => s.accounts);
  const activeId = useStore((s) => s.activeAccountId);
  const effId = useStore((s) => effectiveAccountId(s));
  const tradesVersion = useStore((s) => s.tradesVersion);
  const tz = useStore((s) => s.tz);
  const eff = accounts[effId];
  const list = Object.values(accounts).sort((a, b) => a.account.createdAt - b.account.createdAt);

  const resets = useAsync(() => get<ResetRow[]>(`/accounts/${encodeURIComponent(effId)}/resets`), [effId, eff?.account.run], !!effId);
  const ledger = useAsync(() => get<LedgerRow[]>(`/accounts/${encodeURIComponent(effId)}/ledger`), [effId, eff?.account.run, tradesVersion], !!effId);

  async function activate(id: string) {
    try {
      await post(`/accounts/${encodeURIComponent(id)}/activate`);
      await refreshAccounts();
    } catch (e) {
      toast(`Could not switch account: ${errMsg(e)}`, 'error');
    }
  }

  return (
    <div className="h-full overflow-auto">
      <div className="grid gap-2 p-2 [&>*]:min-w-0 [&>*]:overflow-x-auto" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(380px, 1fr))', alignItems: 'start' }}>
        {/* accounts list */}
        <div className="card flex flex-col gap-2" style={{ padding: 0 }}>
          <table className="tbl">
            <thead>
              <tr>
                <th>Account</th>
                <th>Mode</th>
                <th style={{ textAlign: 'right' }}>Balance</th>
                <th style={{ textAlign: 'right' }}>Equity</th>
                <th style={{ textAlign: 'right' }}>Run</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.map((a) => (
                <tr key={a.accountId} style={a.accountId === effId ? { background: 'var(--accent-soft)' } : undefined}>
                  <td>
                    {a.account.name}
                    {a.accountId === effId && <span className="chip chip-up ml-1">in use</span>}
                  </td>
                  <td>
                    <span className={`chip ${a.account.mode === 'replay' ? 'chip-coach' : ''}`}>{a.account.mode === 'live' ? 'paper · live data' : a.account.mode}</span>
                  </td>
                  <td className="num" style={{ textAlign: 'right' }}>{usd(a.summary.balance)}</td>
                  <td className={`num ${pnlClass(a.summary.equity - a.summary.startingBalance)}`} style={{ textAlign: 'right' }}>
                    {usd(a.summary.equity)}
                  </td>
                  <td className="num" style={{ textAlign: 'right' }}>#{a.account.run}</td>
                  <td style={{ textAlign: 'right' }}>
                    {a.account.mode === 'live' ? (
                      a.accountId === activeId ? (
                        <span className="label">active</span>
                      ) : (
                        <button className="btn" style={{ padding: '0 6px' }} onClick={() => activate(a.accountId)}>
                          Switch
                        </button>
                      )
                    ) : (
                      <span className="label" title="The replay account is used automatically during Bar Replay">
                        auto in replay
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <CreateAccount />
        </div>

        {eff ? <Summary a={eff} /> : <div className="card muted">No account loaded.</div>}
        {eff && <SettingsForm key={eff.accountId} a={eff} />}
        {eff && <ResetSection key={`r-${eff.accountId}`} a={eff} onDone={() => { resets.reload(); ledger.reload(); }} />}

        <div className="card" style={{ padding: 0 }}>
          <div className="flex items-center px-2 pt-1">
            <span className="label">Reset log</span>
            <div className="flex-1" />
            {resets.loading && <span className="label">loading…</span>}
          </div>
          {resets.error && <div className="p-2 down">{resets.error}</div>}
          <div style={{ maxHeight: 220, overflow: 'auto' }}>
            <table className="tbl">
              <thead>
                <tr>
                  <th>Time (PKT)</th>
                  <th>Run</th>
                  <th>Reason</th>
                  <th style={{ textAlign: 'right' }}>Final bal.</th>
                  <th style={{ textAlign: 'right' }}>Final eq.</th>
                  <th style={{ textAlign: 'right' }}>Trades</th>
                  <th style={{ textAlign: 'right' }}>Win %</th>
                  <th style={{ textAlign: 'right' }}>Net P&amp;L</th>
                </tr>
              </thead>
              <tbody>
                {(resets.data ?? []).length === 0 && !resets.loading && (
                  <tr>
                    <td colSpan={8} className="muted">
                      No resets yet.
                    </td>
                  </tr>
                )}
                {(resets.data ?? []).map((r) => (
                  <tr key={r.id}>
                    <td className="num muted">{formatTime(r.time, tz)}</td>
                    <td className="num">{r.stats?.run !== undefined ? `#${r.stats.run}` : '—'}</td>
                    <td style={{ whiteSpace: 'normal', maxWidth: 260 }}>{r.reason}</td>
                    <td className="num" style={{ textAlign: 'right' }}>{usd(r.finalBalance)}</td>
                    <td className="num" style={{ textAlign: 'right' }}>{usd(r.finalEquity)}</td>
                    <td className="num" style={{ textAlign: 'right' }}>{r.stats?.trades ?? '—'}</td>
                    <td className="num" style={{ textAlign: 'right' }}>{fmtPct(r.stats?.winRate, 0)}</td>
                    <td className={`num ${pnlClass(r.stats?.netPnl)}`} style={{ textAlign: 'right' }}>{usd(r.stats?.netPnl, true)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="card" style={{ padding: 0 }}>
          <div className="flex items-center px-2 pt-1">
            <span className="label">Ledger (balance changes)</span>
            <div className="flex-1" />
            {ledger.loading && <span className="label">loading…</span>}
          </div>
          {ledger.error && <div className="p-2 down">{ledger.error}</div>}
          <div style={{ maxHeight: 220, overflow: 'auto' }}>
            <table className="tbl">
              <thead>
                <tr>
                  <th>Time (PKT)</th>
                  <th>Type</th>
                  <th>Symbol</th>
                  <th style={{ textAlign: 'right' }}>Amount</th>
                  <th style={{ textAlign: 'right' }}>Balance</th>
                </tr>
              </thead>
              <tbody>
                {(ledger.data ?? []).length === 0 && !ledger.loading && (
                  <tr>
                    <td colSpan={5} className="muted">
                      No balance changes yet.
                    </td>
                  </tr>
                )}
                {(ledger.data ?? []).map((l, i) => (
                  <tr key={i}>
                    <td className="num muted">{formatTime(l.time, tz)}</td>
                    <td>{l.reason}</td>
                    <td className="muted">{l.symbol ?? '—'}</td>
                    <td className={`num ${pnlClass(l.amount)}`} style={{ textAlign: 'right' }}>{usd(l.amount, true)}</td>
                    <td className="num" style={{ textAlign: 'right' }}>{usd(l.balance)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}

function CreateAccount() {
  const [name, setName] = useState('');
  const [balance, setBalance] = useState('10000');
  const [mode, setMode] = useState<AccountMode>('live');
  const [busy, setBusy] = useState(false);

  async function create() {
    const bal = Number(balance);
    if (!name.trim()) return toast('Give the account a name', 'warn');
    if (!Number.isFinite(bal) || bal <= 0) return toast('Starting balance must be a positive number', 'warn');
    setBusy(true);
    try {
      await post<AccountView>('/accounts', { name: name.trim(), mode, balance: bal });
      await refreshAccounts();
      toast(`Account "${name.trim()}" created`, 'success');
      setName('');
    } catch (e) {
      toast(`Could not create account: ${errMsg(e)}`, 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-wrap items-end gap-1.5 px-2 pb-2">
      <label className="flex flex-col gap-0.5" style={{ flex: '1 1 120px' }}>
        <span className="label">New account name</span>
        <input value={name} placeholder="e.g. Forex experiments" onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && create()} />
      </label>
      <label className="flex flex-col gap-0.5" style={{ width: 100 }}>
        <span className="label">Start balance $</span>
        <input type="number" min={1} step={100} className="num" value={balance} onChange={(e) => setBalance(e.target.value)} />
      </label>
      <label className="flex flex-col gap-0.5">
        <span className="label">Mode</span>
        <select value={mode} onChange={(e) => setMode(e.target.value as AccountMode)}>
          <option value="live">live</option>
          <option value="replay">replay</option>
        </select>
      </label>
      <button className="btn btn-primary" disabled={busy} onClick={create}>
        Create
      </button>
    </div>
  );
}

function Summary({ a }: { a: AccountView }) {
  const quotes = useStore((s) => s.quotes);
  const s = a.summary;
  const pkrQ = a.account.settings.showPkr ? quotes['USDPKR'] : undefined;
  const pkrRate = pkrQ ? (pkrQ.bid + pkrQ.ask) / 2 : undefined;
  const pkr = (v: number) =>
    pkrRate ? `₨${(v * pkrRate).toLocaleString('en-US', { maximumFractionDigits: 0 })}` : undefined;
  const ml = s.marginLevel;
  const st = a.account.settings;
  const mlCls = ml === null ? '' : ml <= st.stopOutLevel ? 'down' : ml <= st.marginCallLevel ? 'warn' : 'up';
  const growth = s.startingBalance ? (s.equity - s.startingBalance) / s.startingBalance : 0;

  const row = (k: string, v: string, cls = '', p?: string) => (
    <div className="flex items-baseline justify-between gap-2">
      <span className="label">{k}</span>
      <span className="text-right">
        <span className={`num ${cls}`}>{v}</span>
        {p && <span className="label num ml-1.5">{p}</span>}
      </span>
    </div>
  );

  return (
    <div className="card flex flex-col gap-0.5" style={{ padding: 8 }}>
      <div className="mb-1 flex items-center gap-2">
        <span style={{ fontWeight: 600 }}>{a.account.name}</span>
        <span className={`chip ${a.account.mode === 'replay' ? 'chip-coach' : ''}`}>{a.account.mode === 'live' ? 'paper · live data' : a.account.mode}</span>
        <span className="chip">run #{a.account.run}</span>
        <div className="flex-1" />
        {pkrRate && <span className="label num">USD/PKR {pkrRate.toFixed(2)}</span>}
      </div>
      {row('Balance', usd(s.balance), '', pkr(s.balance))}
      {row('Equity', usd(s.equity), pnlClass(s.equity - s.startingBalance), pkr(s.equity))}
      {row('Unrealized P&L', usd(s.unrealizedPnl, true), pnlClass(s.unrealizedPnl), pkr(s.unrealizedPnl))}
      {row('Used margin', usd(s.usedMargin))}
      {row('Free margin', usd(s.freeMargin), s.freeMargin < 0 ? 'down' : '')}
      {row('Margin level', ml === null ? '—' : fmtPct(ml, 0), mlCls)}
      {row('Starting balance', usd(s.startingBalance))}
      {row('Run return', fmtPct(growth, 2, true), pnlClass(growth))}
      {a.account.settings.showPkr && !pkrRate && <div className="label">PKR rate unavailable (no USDPKR quote yet).</div>}
    </div>
  );
}

function SettingsForm({ a }: { a: AccountView }) {
  const [d, setD] = useState<AccountSettings>(() => structuredClone(a.account.settings));
  const [busy, setBusy] = useState(false);
  const dirty = JSON.stringify(d) !== JSON.stringify(a.account.settings);
  const upd = (p: Partial<AccountSettings>) => setD((x) => ({ ...x, ...p }));
  const setLev = (kind: 'defaultLeverage' | 'maxLeverage', m: Market, raw: string) => {
    const v = clamp(Math.round(Number(raw) || 1), 1, LEV_CAP[m]);
    setD((x) => {
      const next = { ...x, [kind]: { ...x[kind], [m]: v } };
      // keep default <= max
      if (kind === 'maxLeverage' && next.defaultLeverage[m] > v) next.defaultLeverage = { ...next.defaultLeverage, [m]: v };
      if (kind === 'defaultLeverage' && v > next.maxLeverage[m]) next.maxLeverage = { ...next.maxLeverage, [m]: v };
      return next;
    });
  };

  async function save() {
    if (d.stopOutLevel >= d.marginCallLevel) return toast('Stop-out level must be below the margin-call level', 'warn');
    setBusy(true);
    try {
      await patch(`/accounts/${encodeURIComponent(a.accountId)}`, { settings: d });
      await refreshAccounts();
      toast('Settings saved', 'success');
    } catch (e) {
      toast(`Could not save settings: ${errMsg(e)}`, 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card flex flex-col gap-1.5" style={{ padding: 8 }}>
      <div className="flex items-center gap-2">
        <span style={{ fontWeight: 600 }}>Settings</span>
        <span className="label">({a.account.name})</span>
        <div className="flex-1" />
        {dirty && (
          <button className="btn" onClick={() => setD(structuredClone(a.account.settings))}>
            Revert
          </button>
        )}
        <button className="btn btn-primary" disabled={!dirty || busy} onClick={save}>
          {busy ? 'Saving…' : 'Save'}
        </button>
      </div>
      <div className="grid gap-1.5" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }}>
        <label className="flex flex-col gap-0.5">
          <span className="label">Slippage</span>
          <select value={d.slippage} onChange={(e) => upd({ slippage: e.target.value as SlippageMode })}>
            <option value="off">off</option>
            <option value="realistic">realistic</option>
            <option value="harsh">harsh</option>
          </select>
        </label>
        <label className="flex flex-col gap-0.5" title="Replay only: 'through' needs the bar to trade beyond your limit price (realistic queue position); 'touch' fills on a touch">
          <span className="label">Limit fills (replay)</span>
          <select value={d.limitFill ?? 'touch'} onChange={(e) => upd({ limitFill: e.target.value as 'touch' | 'through' })}>
            <option value="touch">on touch</option>
            <option value="through">trade-through</option>
          </select>
        </label>
        <label className="flex flex-col gap-0.5" title="Positions are force-closed when margin level falls to this">
          <span className="label">Stop-out level %</span>
          <input
            type="number"
            className="num"
            min={0}
            max={1000}
            step={5}
            value={Math.round(d.stopOutLevel * 100)}
            onChange={(e) => upd({ stopOutLevel: clamp(Number(e.target.value) || 0, 0, 1000) / 100 })}
          />
        </label>
        <label className="flex flex-col gap-0.5" title="You get a warning when margin level falls to this">
          <span className="label">Margin-call level %</span>
          <input
            type="number"
            className="num"
            min={0}
            max={1000}
            step={5}
            value={Math.round(d.marginCallLevel * 100)}
            onChange={(e) => upd({ marginCallLevel: clamp(Number(e.target.value) || 0, 0, 1000) / 100 })}
          />
        </label>
      </div>
      <table className="tbl">
        <thead>
          <tr>
            <th>Leverage</th>
            <th style={{ textAlign: 'right' }}>Default</th>
            <th style={{ textAlign: 'right' }}>Max</th>
            <th style={{ textAlign: 'right' }}>Broker cap</th>
          </tr>
        </thead>
        <tbody>
          {MARKETS.map((m) => (
            <tr key={m}>
              <td style={{ textTransform: 'capitalize' }}>{m}</td>
              <td style={{ textAlign: 'right' }}>
                <input
                  type="number"
                  className="num"
                  style={{ width: 70, textAlign: 'right', padding: '1px 4px' }}
                  min={1}
                  max={LEV_CAP[m]}
                  value={d.defaultLeverage[m]}
                  onChange={(e) => setLev('defaultLeverage', m, e.target.value)}
                />
              </td>
              <td style={{ textAlign: 'right' }}>
                <input
                  type="number"
                  className="num"
                  style={{ width: 70, textAlign: 'right', padding: '1px 4px' }}
                  min={1}
                  max={LEV_CAP[m]}
                  value={d.maxLeverage[m]}
                  onChange={(e) => setLev('maxLeverage', m, e.target.value)}
                />
              </td>
              <td className="num muted" style={{ textAlign: 'right' }}>
                {m === 'forex' || m === 'commodity' ? `1:${LEV_CAP[m]}` : `${LEV_CAP[m]}×`}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="flex flex-wrap gap-3">
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={d.swaps} onChange={(e) => upd({ swaps: e.target.checked })} /> Swaps / funding
        </label>
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={d.secFees} onChange={(e) => upd({ secFees: e.target.checked })} /> SEC/TAF fees (stocks)
        </label>
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={d.showPkr} onChange={(e) => upd({ showPkr: e.target.checked })} /> Show PKR equivalent
        </label>
      </div>
      <RulesEditor rules={d.rules ?? DEFAULT_RULES} onChange={(rules) => upd({ rules })} />
      {a.account.mode === 'live' && <BrokerBridge accountId={a.account.id} shadow={!!d.route?.shadow} onShadow={(v) => upd({ route: { ...(d.route ?? { shadow: false }), shadow: v } })} />}
    </div>
  );
}

/**
 * Broker bridge: mirror this paper account's fills to a real broker's paper account (Alpaca / OANDA)
 * and compare fill prices — a running audit of how realistic the simulator is.
 */
function BrokerBridge({ accountId, shadow, onShadow }: { accountId: string; shadow: boolean; onShadow: (v: boolean) => void }) {
  const [tick, setTick] = useState(0);
  const st = useAsync(
    () =>
      get<{
        liveAllowed: boolean;
        venues: { venue: string; env: string; ok: boolean; error?: string; account?: { id: string; currency: string; equity: number } }[];
        killed: { at: number; reason: string } | null;
        limits: { allow: string[]; maxOrderUsd: number; maxPositionUsd: number; maxDailyUsd: number; collarBps: number; maxQuoteAgeSec: number };
        streams: Record<string, { up: boolean; since: number; error?: string }>;
        alertChannels: string[];
      }>('/route/status'),
    [tick],
  );
  const [rec, setRec] = useState<{ ok: boolean; breaks: { venue: string; symbol: string; broker: number; expected: number }[]; dust: unknown[]; foreignOrders: unknown[] } | null>(null);
  const [audit, setAudit] = useState<{ id: number; time: number; venue: string | null; action: string; ok: number; symbol: string | null; error: string | null }[] | null>(null);
  const [limits, setLimits] = useState<Record<string, number> | null>(null);
  const refresh = () => setTick((t) => t + 1);
  const kill = async () => {
    if (!confirm('Cancel every open order at every broker and block new orders?')) return;
    const r = await post<{ cancelled: Record<string, unknown> }>('/route/kill', { reason: 'kill switch (app)' });
    toast(`Kill switch engaged. Cancelled: ${JSON.stringify(r.cancelled)}`, 'warn');
    refresh();
  };
  const rearm = async () => (await post('/route/rearm', {}), toast('Routing re-armed', 'info'), refresh());
  const reconcile = async () => {
    try {
      setRec(await get('/route/reconcile'));
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const saveLimits = async () => {
    if (!limits) return;
    try {
      await put('/route/limits', limits);
      toast('Routing limits saved', 'info');
      setLimits(null);
      refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const log = useAsync(() => get<{ fills: number; errors: number; meanDiffBps: number | null; verdict: string; bySymbol: { symbol: string; n: number; meanDiffBps: number }[] }>(`/route/shadow?accountId=${accountId}`), [accountId, shadow]);
  const anyOk = st.data?.venues.some((v) => v.ok);
  return (
    <div className="mt-3 rounded p-2.5" style={{ border: '1px solid var(--border)' }}>
      <div className="flex items-center gap-2">
        <span style={{ fontWeight: 600 }}>Broker bridge</span>
        <span className="faint text-[11px]">{st.data?.liveAllowed ? 'LIVE routing allowed' : 'paper / practice only'}</span>
      </div>
      <div className="mt-1 flex flex-wrap gap-3 text-[11.5px]">
        {st.data?.venues.map((v) => (
          <span key={v.venue} className={v.ok ? 'up' : 'muted'} title={v.error}>
            {v.venue} ({v.env}): {v.ok ? `connected · ${v.account?.currency} ${v.account?.equity.toFixed(0)}` : v.error ?? 'not ready'}
          </span>
        ))}
        {st.error && <span className="down">{st.error}</span>}
      </div>
      {st.data && (
        <div className="mt-2 flex flex-wrap items-center gap-3 text-[11.5px]">
          {st.data.killed ? (
            <>
              <span className="down font-semibold">KILL SWITCH ON — {st.data.killed.reason}</span>
              <button className="btn py-0 text-[11px]" onClick={rearm}>
                Re-arm
              </button>
            </>
          ) : (
            <button className="btn py-0 text-[11px]" style={{ borderColor: 'var(--down)', color: 'var(--down)' }} onClick={kill} title="Cancel every open broker order and refuse new ones">
              Kill switch
            </button>
          )}
          <span className="muted">
            streams: {Object.entries(st.data.streams).map(([v, x]) => `${v} ${x.up ? 'live' : 'down'}`).join(' · ') || 'not running'}
          </span>
          <span className="muted">alerts: {st.data.alertChannels.length ? st.data.alertChannels.join(', ') : 'none set'}</span>
          <button className="btn py-0 text-[11px]" onClick={reconcile}>
            Reconcile
          </button>
          <button className="btn py-0 text-[11px]" onClick={async () => setAudit((await get<{ rows: any[] }>('/route/audit?limit=15')).rows)}>
            Audit log
          </button>
          <button className="btn py-0 text-[11px]" onClick={() => setLimits(limits ? null : { ...st.data!.limits } as any)}>
            Limits
          </button>
        </div>
      )}
      {limits && (
        <div className="mt-2 grid grid-cols-5 gap-2 text-[11px]">
          {(
            [
              ['maxOrderUsd', 'Max order $'],
              ['maxPositionUsd', 'Max position $'],
              ['maxDailyUsd', 'Max per day $'],
              ['collarBps', 'Price collar bp'],
              ['maxQuoteAgeSec', 'Quote max age s'],
            ] as const
          ).map(([k, label]) => (
            <label key={k} className="flex flex-col gap-0.5">
              <span className="label">{label}</span>
              <input type="number" className="num" value={limits[k]} onChange={(e) => setLimits({ ...limits, [k]: Number(e.target.value) })} />
            </label>
          ))}
          <button className="btn btn-primary col-span-5 py-0.5 text-[11px]" onClick={saveLimits}>
            Save limits
          </button>
        </div>
      )}
      {rec && (
        <div className={`mt-2 text-[11.5px] ${rec.ok ? 'up' : 'down'}`}>
          {rec.ok ? 'Reconciled: broker positions match the baseline plus our fills.' : `BREAKS: ${rec.breaks.map((b) => `${b.venue} ${b.symbol} broker ${b.broker} vs expected ${b.expected}`).join('; ')}`}
          {rec.dust.length > 0 && <span className="faint"> · {rec.dust.length} fee-dust difference(s)</span>}
          {rec.foreignOrders.length > 0 && <span className="warn"> · {rec.foreignOrders.length} broker order(s) not sent by us</span>}
        </div>
      )}
      {audit && (
        <table className="tbl mt-2 w-full text-[11px]">
          <tbody>
            {audit.map((r) => (
              <tr key={r.id}>
                <td className="num faint">#{r.id}</td>
                <td className="num">{new Date(r.time * 1000).toISOString().slice(5, 19).replace('T', ' ')}</td>
                <td>{r.venue ?? '—'}</td>
                <td>{r.action}</td>
                <td className={r.ok ? 'up' : 'down'}>{r.ok ? 'ok' : 'err'}</td>
                <td>{r.symbol ?? ''}</td>
                <td className="faint">{r.error ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <label className="mt-2 flex items-center gap-1.5" title="Every fill on this paper account is also sent as a market order to the broker's paper account; both prices are logged.">
        <input type="checkbox" checked={shadow} disabled={!anyOk && !shadow} onChange={(e) => onShadow(e.target.checked)} />
        Shadow fills to the broker's paper account (Alpaca: US stocks & crypto · OANDA: FX & metals)
      </label>
      {log.data && log.data.fills + log.data.errors > 0 && (
        <div className="mt-2 text-[11.5px]">
          <div>{log.data.verdict}</div>
          <div className="faint">
            {log.data.fills} mirrored fills{log.data.errors ? `, ${log.data.errors} not mirrored` : ''}
            {log.data.bySymbol.length > 0 && ' · ' + log.data.bySymbol.map((b) => `${b.symbol} ${b.meanDiffBps >= 0 ? '+' : ''}${b.meanDiffBps.toFixed(1)} bp (${b.n})`).join(' · ')}
          </div>
        </div>
      )}
      <div className="faint mt-1 text-[10.5px]">Keys: ALPACA_KEY_ID / ALPACA_SECRET, OANDA_TOKEN (practice). Real-money routing needs TRADER_ROUTE_LIVE=1 and is never used by shadow mode.</div>
    </div>
  );
}

/** Prop-firm-style guardrails the broker enforces on new exposure. */
function RulesEditor({ rules, onChange }: { rules: TradingRules; onChange: (r: TradingRules) => void }) {
  const set = (p: Partial<TradingRules>) => onChange({ ...rules, ...p });
  const numIn = (label: string, title: string, value: number, apply: (v: number) => void, step = 1, scale = 1) => (
    <label className="flex flex-col gap-0.5" title={title}>
      <span className="label">{label}</span>
      <input type="number" className="num" min={0} step={step} disabled={!rules.enabled} value={Number((value * scale).toFixed(4))} onChange={(e) => apply(Math.max(0, Number(e.target.value) || 0) / scale)} />
    </label>
  );
  return (
    <div className="mt-1 flex flex-col gap-1.5" style={{ borderTop: '1px solid var(--border)', paddingTop: 6 }}>
      <label className="flex items-center gap-1" title="The broker refuses new trades that break these rules — the way a prop firm would. Closing is always allowed.">
        <input type="checkbox" checked={rules.enabled} onChange={(e) => set({ enabled: e.target.checked })} />
        <span style={{ fontWeight: 600 }}>Trading rules</span>
        <span className="label">— enforced by the broker; 0 turns a limit off</span>
      </label>
      <div className="grid gap-1.5" style={{ gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', opacity: rules.enabled ? 1 : 0.5 }}>
        {numIn('Max risk / trade %', 'Loss at the stop as a % of equity', rules.maxRiskPct, (v) => set({ maxRiskPct: v }), 0.25, 100)}
        {numIn('Daily loss limit %', 'No new trades for the rest of the UTC day once today is down this much', rules.maxDailyLossPct, (v) => set({ maxDailyLossPct: v }), 0.5, 100)}
        {numIn('Max trades / day', 'New positions per UTC day', rules.maxTradesPerDay, (v) => set({ maxTradesPerDay: Math.round(v) }))}
        {numIn('Cool off after N losses', 'Losing trades in a row that trigger a pause', rules.cooldownAfterLosses, (v) => set({ cooldownAfterLosses: Math.round(v) }))}
        {numIn('Cool-off minutes', 'How long the pause lasts', rules.cooldownMinutes, (v) => set({ cooldownMinutes: Math.round(v) }), 5)}
        <label className="flex items-center gap-1 self-end" title="Every new position must have a stop loss">
          <input type="checkbox" disabled={!rules.enabled} checked={rules.requireStop} onChange={(e) => set({ requireStop: e.target.checked })} /> Require a stop
        </label>
      </div>
    </div>
  );
}

function ResetSection({ a, onDone }: { a: AccountView; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const [balance, setBalance] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const bal = balance.trim() ? Number(balance) : undefined;
  const balInvalid = bal !== undefined && (!Number.isFinite(bal) || bal <= 0);

  async function doReset() {
    setBusy(true);
    try {
      await post<AccountView>(`/accounts/${encodeURIComponent(a.accountId)}/reset`, { reason: reason.trim(), ...(bal ? { balance: bal } : {}) });
      await refreshAccounts();
      S().set({ tradesVersion: S().tradesVersion + 1 });
      toast(`"${a.account.name}" reset — run #${a.account.run + 1} starts with ${fmtUsd(bal ?? a.account.startingBalance)}`, 'success');
      setReason('');
      setBalance('');
      setConfirming(false);
      onDone();
    } catch (e) {
      toast(`Reset failed: ${errMsg(e)}`, 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card flex flex-col gap-1.5" style={{ padding: 8 }}>
      <div style={{ fontWeight: 600 }}>Reset account</div>
      <div className="label">
        Closes all positions, cancels orders and starts run #{a.account.run + 1}. The current run's results are kept in the reset log and journal.
      </div>
      <label className="flex flex-col gap-0.5">
        <span className="label">Why are you resetting? (required)</span>
        <textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Blew the account over-leveraging gold — starting over with a 1% risk rule" />
      </label>
      <div className="flex items-end gap-1.5">
        <label className="flex flex-col gap-0.5" style={{ width: 160 }}>
          <span className="label">New starting balance (optional)</span>
          <input type="number" className="num" min={1} step={100} placeholder={String(a.account.startingBalance)} value={balance} onChange={(e) => setBalance(e.target.value)} />
        </label>
        <div className="flex-1" />
        {!confirming ? (
          <button className="btn" style={{ borderColor: 'var(--down)', color: 'var(--down)' }} disabled={!reason.trim() || balInvalid} onClick={() => setConfirming(true)}>
            Reset…
          </button>
        ) : (
          <div className="flex items-center gap-1.5">
            <span className="warn">Reset "{a.account.name}" now?</span>
            <button className="btn" disabled={busy} onClick={() => setConfirming(false)}>
              Cancel
            </button>
            <button className="btn-sell" style={{ padding: '3px 10px' }} disabled={busy} onClick={doReset}>
              {busy ? 'Resetting…' : 'Yes, reset'}
            </button>
          </div>
        )}
      </div>
      {balInvalid && <div className="label down">Balance must be a positive number.</div>}
    </div>
  );
}
