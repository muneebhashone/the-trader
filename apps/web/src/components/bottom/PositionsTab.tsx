import { useEffect, useState } from 'react';
import { type AlgoOrder, fmtDuration, fmtUsd, resolveInstrument } from '@trader/shared';
import { del, get, post } from '../../lib/api';
import { S, effectiveAccountId, toast, useStore } from '../../lib/store';
import { openSymbol } from '../../lib/actions';
import { qtyLabel } from '../../lib/money';

export function PositionsTab() {
  const acc = useStore((s) => s.accounts[effectiveAccountId(s)]);
  if (!acc) return <div className="muted p-3">Connecting…</div>;
  const close = (symbol: string, qty?: number) => post('/positions/close', { accountId: acc.accountId, symbol, qty }).catch((e) => toast(e.message, 'error'));
  if (!acc.positions.length)
    return <Empty title={`No linear positions in ${acc.account.name}`} hint="Options are on the Desk screen and in the Options panel. To trade, use the ticket on the right, or plan one on the chart with the Long/Short tool (Alt+L / Alt+S) and press “Use in ticket”." />;
  return (
    <table className="tbl">
      <thead>
        <tr>
          <th>Symbol</th>
          <th>Side</th>
          <th className="text-right">Size</th>
          <th className="text-right">Entry</th>
          <th className="text-right">Mark</th>
          <th className="text-right">P&L</th>
          <th className="text-right">R</th>
          <th className="text-right">Stop</th>
          <th className="text-right">Target</th>
          <th className="text-right">Margin</th>
          <th className="text-right">Lev</th>
          <th className="text-right">Fees+Swap</th>
          <th className="text-right">Held</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {acc.positions.map((p) => {
          const inst = resolveInstrument(p.symbol);
          const pp = inst.pricePrecision;
          return (
            <tr key={p.symbol}>
              <td>
                <button className="font-semibold" style={{ border: 'none', background: 'none', padding: 0 }} onClick={() => openSymbol(p.symbol)}>
                  {inst.display}
                </button>
              </td>
              <td className={p.side === 'long' ? 'up' : 'down'}>{p.side.toUpperCase()}</td>
              <td className="num text-right">{qtyLabel(inst, p.qty)}</td>
              <td className="num text-right">{p.avgPrice.toFixed(pp)}</td>
              <td className="num text-right">{p.mark.toFixed(pp)}</td>
              <td className={`num text-right font-semibold ${p.unrealizedPnl >= 0 ? 'up' : 'down'}`}>{fmtUsd(p.unrealizedPnl, true)}</td>
              <td className={`num text-right ${(p.rNow ?? 0) >= 0 ? 'up' : 'down'}`}>{p.rNow !== undefined ? p.rNow.toFixed(2) : '—'}</td>
              <td className="num text-right">{p.stopLoss?.toFixed(pp) ?? <span className="warn">none</span>}</td>
              <td className="num text-right">{p.takeProfit?.toFixed(pp) ?? '—'}</td>
              <td className="num text-right">{fmtUsd(p.margin)}</td>
              <td className="num text-right">{p.leverage}×</td>
              <td className="num text-right">{fmtUsd(-p.fees + p.swap, true)}</td>
              <td className="num text-right">{fmtDuration(Math.max(0, acc.time - p.openedAt))}</td>
              <td className="text-right">
                <button className="btn mr-1 py-0 text-[11px]" onClick={() => close(p.symbol, +(p.qty / 2).toFixed(8))}>
                  Close ½
                </button>
                <button className="btn py-0 text-[11px]" onClick={() => close(p.symbol)}>
                  Close
                </button>
              </td>
            </tr>
          );
        })}
      </tbody>
      {acc.positions.length > 1 && (
        <tfoot>
          <tr>
            <td colSpan={14} className="text-right">
              <button
                className="btn py-0 text-[11px]"
                onClick={() => confirm('Close ALL positions at market?') && post('/positions/close', { accountId: acc.accountId, symbol: '*' }).catch((e) => toast(e.message, 'error'))}
              >
                Close all
              </button>
            </td>
          </tr>
        </tfoot>
      )}
    </table>
  );
}

function AlgosTable({ accountId }: { accountId: string }) {
  const version = useStore((s) => s.algosVersion);
  const [algos, setAlgos] = useState<AlgoOrder[]>([]);
  useEffect(() => {
    let live = true;
    get<{ algos: AlgoOrder[] }>(`/algos?accountId=${accountId}`)
      .then((r) => live && setAlgos(r.algos.slice(0, 12)))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [accountId, version]);
  if (!algos.length) return null;
  return (
    <table className="tbl mb-2">
      <thead>
        <tr>
          <th>Algo</th>
          <th>Symbol</th>
          <th>Side</th>
          <th className="text-right">Done</th>
          <th className="text-right">Slices</th>
          <th className="text-right">Arrival</th>
          <th className="text-right">Avg fill</th>
          <th className="text-right" title="Implementation shortfall: how much worse than the price when you decided, in basis points (positive = cost)">Shortfall</th>
          <th className="text-right">Ends</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {algos.map((a) => {
          const inst = resolveInstrument(a.symbol);
          const pp = inst.pricePrecision;
          return (
            <tr key={a.id} title={a.note}>
              <td>
                <span className="chip">{a.style.toUpperCase()}</span> <span className={a.status === 'active' ? 'up' : 'muted'}>{a.status}</span>
              </td>
              <td className="font-semibold">{inst.display}</td>
              <td className={a.side === 'buy' ? 'up' : 'down'}>{a.side.toUpperCase()}</td>
              <td className="num text-right">
                {qtyLabel(inst, a.filledQty)} / {qtyLabel(inst, a.qty)}
              </td>
              <td className="num text-right">
                {a.childCount}/{a.slices}
                {a.skipped ? ` (${a.skipped} skipped)` : ''}
              </td>
              <td className="num text-right">{a.arrivalPrice?.toFixed(pp) ?? '—'}</td>
              <td className="num text-right">{a.avgPrice?.toFixed(pp) ?? '—'}</td>
              <td className={`num text-right ${(a.shortfallBps ?? 0) > 0 ? 'down' : 'up'}`}>{a.shortfallBps !== undefined ? `${a.shortfallBps.toFixed(1)} bp` : '—'}</td>
              <td className="num text-right">{new Date(a.end * 1000).toLocaleTimeString([], { timeZone: S().tz, hour: '2-digit', minute: '2-digit' })}</td>
              <td className="text-right">
                {a.status === 'active' && (
                  <button className="btn py-0 text-[11px]" onClick={() => del(`/algos/${a.id}?accountId=${accountId}`).catch((e) => toast(e.message, 'error'))}>
                    Stop
                  </button>
                )}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

export function OrdersTab() {
  const acc = useStore((s) => s.accounts[effectiveAccountId(s)]);
  if (!acc) return null;
  if (!acc.orders.length)
    return (
      <>
        <AlgosTable accountId={acc.accountId} />
        <Empty title="No working orders" hint="Limit, stop and protective stop-loss / take-profit orders wait here until they fill or you cancel them. TWAP/VWAP algos (Order panel → Execution) show above." />
      </>
    );
  return (
    <>
    <AlgosTable accountId={acc.accountId} />
    <table className="tbl">
      <thead>
        <tr>
          <th>Symbol</th>
          <th>Side</th>
          <th>Type</th>
          <th>Role</th>
          <th className="text-right">Size</th>
          <th className="text-right">Price</th>
          <th className="text-right">Trigger</th>
          <th>TIF</th>
          <th>OCO</th>
          <th className="text-right">Placed</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {acc.orders.map((o) => {
          const inst = resolveInstrument(o.symbol);
          const pp = inst.pricePrecision;
          return (
            <tr key={o.id}>
              <td className="font-semibold">{inst.display}</td>
              <td className={o.side === 'buy' ? 'up' : 'down'}>{o.side.toUpperCase()}</td>
              <td>
                {o.type.replace('_', '-')}
                {o.triggered ? ' (triggered)' : ''}
              </td>
              <td>{o.kind === 'sl' ? <span className="chip chip-down">stop loss</span> : o.kind === 'tp' ? <span className="chip chip-up">take profit</span> : o.reduceOnly ? 'reduce' : 'entry'}</td>
              <td className="num text-right">{qtyLabel(inst, o.qty)}</td>
              <td className="num text-right">{o.price?.toFixed(pp) ?? '—'}</td>
              <td className="num text-right">{o.stopPrice?.toFixed(pp) ?? (o.trailPercent ? `${o.trailPercent}%` : o.trailAmount ?? '—')}</td>
              <td>{o.tif}</td>
              <td>{o.ocoGroup ? '✓' : ''}</td>
              <td className="num text-right">{new Date(o.createdAt * 1000).toLocaleString([], { timeZone: S().tz, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</td>
              <td className="text-right">
                <button className="btn py-0 text-[11px]" onClick={() => del(`/orders/${o.id}?accountId=${acc.accountId}`).catch((e) => toast(e.message, 'error'))}>
                  Cancel
                </button>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
    </>
  );
}

export function Empty({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="flex h-full min-h-[120px] flex-col items-center justify-center gap-1.5 px-6 text-center">
      <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="var(--faint)" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <path d="M4 19h16M6 15l4-5 3 3 5-7" />
      </svg>
      <div className="text-[12.5px] font-medium" style={{ color: 'var(--text2)' }}>{title}</div>
      {hint && <div className="faint max-w-[460px] text-[11.5px] leading-relaxed">{hint}</div>}
    </div>
  );
}
