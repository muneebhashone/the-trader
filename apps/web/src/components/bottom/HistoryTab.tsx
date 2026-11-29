import { useState } from 'react';
import { type Fill, fmtDuration, formatTime } from '@trader/shared';
import { get } from '../../lib/api';
import { openSymbol } from '../../lib/actions';
import { effectiveAccountId, useStore } from '../../lib/store';
import type { TradeRow } from '../../lib/types';
import { EXIT_REASON, flagChipClass, flagLabel, flagText, fmtPx, fmtR, fmtSize, pnlClass, useAsync, usd } from './util';

type View = 'trades' | 'fills';

export function HistoryTab() {
  const [view, setView] = useState<View>('trades');
  const accountId = useStore((s) => effectiveAccountId(s));
  const run = useStore((s) => s.accounts[effectiveAccountId(s)]?.account.run);
  const tradesVersion = useStore((s) => s.tradesVersion);
  const tz = useStore((s) => s.tz);

  const trades = useAsync(
    () => get<TradeRow[]>(`/trades?accountId=${encodeURIComponent(accountId)}&status=closed&limit=500&kind=linear`),
    [accountId, run, tradesVersion],
    view === 'trades' && !!accountId,
  );
  const fills = useAsync(
    () => get<Fill[]>(`/accounts/${encodeURIComponent(accountId)}/fills`),
    [accountId, tradesVersion],
    view === 'fills' && !!accountId,
  );

  const cur = view === 'trades' ? trades : fills;
  const closed = (trades.data ?? []).filter((t) => t.status === 'closed').sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0));
  const net = closed.reduce((a, t) => a + t.pnl, 0);

  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-1 border-b px-2 py-1 bd">
        <button className={`tab ${view === 'trades' ? 'active' : ''}`} style={{ padding: '2px 8px' }} onClick={() => setView('trades')}>
          Trades
        </button>
        <button className={`tab ${view === 'fills' ? 'active' : ''}`} style={{ padding: '2px 8px' }} onClick={() => setView('fills')}>
          Fills
        </button>
        <div className="flex-1" />
        {view === 'trades' && closed.length > 0 && (
          <span className="label">
            {closed.length} closed{run ? ` · run #${run}` : ''} · net <span className={`num ${pnlClass(net)}`}>{usd(net, true)}</span>
          </span>
        )}
        {cur.loading && <span className="label">loading…</span>}
        <button className="icon-btn" title="Refresh" onClick={cur.reload}>
          ↻
        </button>
      </div>
      {cur.error && <div className="px-3 py-2 down">Could not load: {cur.error}</div>}
      <div className="min-h-0 flex-1 overflow-auto">
        {view === 'trades' ? (
          closed.length === 0 && !trades.loading ? (
            <div className="p-4 muted">No closed trades in this run yet. Place a trade — or use Bar Replay to practice fast.</div>
          ) : (
            <table className="tbl">
              <thead>
                <tr>
                  <th>Closed (PKT)</th>
                  <th>Symbol</th>
                  <th>Side</th>
                  <th style={{ textAlign: 'right' }}>Size</th>
                  <th style={{ textAlign: 'right' }}>Entry</th>
                  <th style={{ textAlign: 'right' }}>Exit</th>
                  <th style={{ textAlign: 'right' }}>P&amp;L</th>
                  <th style={{ textAlign: 'right' }}>R</th>
                  <th>Exit</th>
                  <th>Flags</th>
                  <th style={{ textAlign: 'right' }}>Duration</th>
                </tr>
              </thead>
              <tbody>
                {closed.map((t) => (
                  <tr key={t.id}>
                    <td className="num muted">{formatTime(t.closedAt ?? t.openedAt, tz)}</td>
                    <td>
                      <button className="icon-btn" style={{ padding: 0 }} onClick={() => openSymbol(t.symbol)} title="Open on chart">
                        {t.symbol}
                      </button>
                      {t.mode === 'replay' && <span className="chip ml-1">replay</span>}
                    </td>
                    <td className={t.side === 'long' ? 'up' : 'down'}>{t.side === 'long' ? 'Long' : 'Short'}</td>
                    <td className="num" style={{ textAlign: 'right' }}>{fmtSize(t.symbol, t.qty)}</td>
                    <td className="num" style={{ textAlign: 'right' }}>{fmtPx(t.symbol, t.entryPrice)}</td>
                    <td className="num" style={{ textAlign: 'right' }}>{fmtPx(t.symbol, t.exitPrice)}</td>
                    <td className={`num ${pnlClass(t.pnl)}`} style={{ textAlign: 'right' }}>{usd(t.pnl, true)}</td>
                    <td className={`num ${pnlClass(t.rMultiple)}`} style={{ textAlign: 'right' }}>{fmtR(t.rMultiple)}</td>
                    <td className="muted">{t.exitReason ? EXIT_REASON[t.exitReason] ?? t.exitReason : '—'}</td>
                    <td>
                      <div className="flex flex-wrap gap-1">
                        {t.flags.map((f) => (
                          <span key={f} className={flagChipClass(f)} title={flagText(f)}>
                            {flagLabel(f)}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className="num muted" style={{ textAlign: 'right' }}>{fmtDuration((t.closedAt ?? t.openedAt) - t.openedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )
        ) : (fills.data ?? []).length === 0 && !fills.loading ? (
          <div className="p-4 muted">No fills yet.</div>
        ) : (
          <table className="tbl">
            <thead>
              <tr>
                <th>Time (PKT)</th>
                <th>Symbol</th>
                <th>Side</th>
                <th>Kind</th>
                <th style={{ textAlign: 'right' }}>Size</th>
                <th style={{ textAlign: 'right' }}>Price</th>
                <th style={{ textAlign: 'right' }}>Fee</th>
                <th>Liquidity</th>
                <th style={{ textAlign: 'right' }}>Realized</th>
              </tr>
            </thead>
            <tbody>
              {(fills.data ?? []).map((f) => (
                <tr key={f.id}>
                  <td className="num muted">{formatTime(f.time, tz)}</td>
                  <td>{f.symbol}</td>
                  <td className={f.side === 'buy' ? 'up' : 'down'}>{f.side === 'buy' ? 'Buy' : 'Sell'}</td>
                  <td className="muted">{f.kind}</td>
                  <td className="num" style={{ textAlign: 'right' }}>{fmtSize(f.symbol, f.qty)}</td>
                  <td className="num" style={{ textAlign: 'right' }}>{fmtPx(f.symbol, f.price)}</td>
                  <td className="num muted" style={{ textAlign: 'right' }}>{usd(f.fee)}</td>
                  <td className="muted">{f.liquidity}</td>
                  <td className={`num ${pnlClass(f.realizedPnl)}`} style={{ textAlign: 'right' }}>
                    {f.realizedPnl ? usd(f.realizedPnl, true) : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
