import { useCallback, useEffect, useState } from 'react';
import { get } from '../../lib/api';

interface CotRow {
  key: string;
  label: string;
  matchedName: string;
  reportDate: string;
  openInterest: number;
  long: number;
  short: number;
  net: number;
  netPctOi: number;
  changeNet: number | null;
  percentile: number | null;
  weeks: number;
  crowded: 'long' | 'short' | null;
}

interface ThresholdRow {
  symbol: string;
  name: string;
  category: string;
  triggeredAt: string;
}

interface FtdRow {
  symbol: string;
  quantity: number;
  price: number;
  settlement: string;
  description: string;
}

interface PsxIndex {
  name: string;
  level: string;
  change: string;
  changePct: string;
  direction: 'up' | 'down' | 'flat';
}

interface EdgeData {
  fetchedAt: number;
  cot: { asOf: string | null; rows: CotRow[]; error: string | null };
  threshold: { asOf: string | null; count: number; watchlist: ThresholdRow[]; sample: ThresholdRow[]; error: string | null };
  ftd: { asOf: string | null; file: string | null; total: number; watchlist: FtdRow[]; top: FtdRow[]; error: string | null };
  psx: { asOf: string | null; indices: PsxIndex[]; stats: { label: string; value: string }[]; error: string | null };
  notes: string[];
}

const n = (v: number) => v.toLocaleString('en-US', { maximumFractionDigits: 0 });
const pct = (v: number | null) => (v === null ? '—' : `${Math.round(v * 100)}%`);
const delta = (v: number | null) => (v === null ? '—' : `${v > 0 ? '+' : ''}${n(v)}`);

export function EdgeLive() {
  const [data, setData] = useState<EdgeData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (refresh = false) => {
    setBusy(true);
    setErr(null);
    try {
      setData(await get<EdgeData>(`/edge-data${refresh ? '?refresh=1' : ''}`));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
  }, [load]);

  const age = data ? Math.max(0, Math.round((Date.now() / 1000 - data.fetchedAt) / 60)) : null;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="flex items-center gap-3 px-5 pt-4">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold">Live signals</div>
          <div className="faint text-[11px]">
            {data ? `Fetched ${age}m ago from the publishers · stored locally` : busy ? 'Fetching from CFTC and Nasdaq…' : 'Not loaded'}
          </div>
        </div>
        <button className="btn" disabled={busy} onClick={() => load(true)}>
          {busy ? 'Fetching…' : 'Refresh'}
        </button>
      </div>

      {err && <div className="down px-5 pt-2 text-xs">Could not load: {err}</div>}

      {data && (
        <div className="flex flex-col gap-4 p-5">
          {/* CFTC positioning */}
          <section className="rounded-md border bd">
            <div className="flex items-center gap-2 px-3 py-2 hair-b">
              <span className="text-[12.5px] font-semibold">CFTC positioning — non-commercial net</span>
              <span className="chip">{data.cot.asOf ?? 'n/a'}</span>
              <span className="ml-auto faint text-[11px]">weekly · 3-day lag by design</span>
            </div>
            {data.cot.error ? (
              <div className="down px-3 py-2 text-xs">CFTC: {data.cot.error}</div>
            ) : !data.cot.rows.length ? (
              <div className="muted px-3 py-2 text-xs">No matching contracts in this week's report.</div>
            ) : (
              <table className="w-full text-[11.5px]">
                <thead>
                  <tr className="faint text-left">
                    <th className="px-3 py-1 font-medium">Contract</th>
                    <th className="px-2 py-1 text-right font-medium">Net</th>
                    <th className="px-2 py-1 text-right font-medium">% of OI</th>
                    <th className="px-2 py-1 text-right font-medium">Δ week</th>
                    <th className="px-2 py-1 text-right font-medium">%ile</th>
                    <th className="px-3 py-1 font-medium">Crowding</th>
                  </tr>
                </thead>
                <tbody>
                  {data.cot.rows.map((r) => (
                    <tr key={r.key} className="border-t bd">
                      <td className="px-3 py-1">
                        <div className="font-medium">{r.label}</div>
                        <div className="faint text-[10px]">{r.weeks}w history</div>
                      </td>
                      <td className="num px-2 py-1 text-right">{n(r.net)}</td>
                      <td className="num px-2 py-1 text-right">{r.netPctOi.toFixed(1)}%</td>
                      <td className="num px-2 py-1 text-right" style={{ color: (r.changeNet ?? 0) > 0 ? 'var(--up)' : (r.changeNet ?? 0) < 0 ? 'var(--down)' : undefined }}>
                        {delta(r.changeNet)}
                      </td>
                      <td className="num px-2 py-1 text-right">{pct(r.percentile)}</td>
                      <td className="px-3 py-1">
                        {r.crowded === 'long' ? (
                          <span className="chip chip-down">crowded long</span>
                        ) : r.crowded === 'short' ? (
                          <span className="chip chip-up">crowded short</span>
                        ) : (
                          <span className="faint">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          {/* threshold list */}
          <section className="rounded-md border bd">
            <div className="flex items-center gap-2 px-3 py-2 hair-b">
              <span className="text-[12.5px] font-semibold">Reg SHO threshold list</span>
              <span className="chip">{data.threshold.asOf ?? 'n/a'}</span>
              <span className="ml-auto faint text-[11px]">{data.threshold.count} securities</span>
            </div>
            {data.threshold.error ? (
              <div className="down px-3 py-2 text-xs">Threshold list: {data.threshold.error}</div>
            ) : (
              <div className="flex flex-col gap-2 px-3 py-2 text-[11.5px]">
                {data.threshold.watchlist.length > 0 ? (
                  <div>
                    <div className="label mb-1 uppercase" style={{ color: 'var(--warn)' }}>
                      on your watchlist
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {data.threshold.watchlist.map((r) => (
                        <span key={r.symbol} className="chip" title={r.name}>
                          {r.symbol}
                        </span>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="muted">Nothing on your watchlist is on the list today.</div>
                )}
                <details>
                  <summary className="faint cursor-pointer text-[11px]">sample of {data.threshold.sample.length} names</summary>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {data.threshold.sample.map((r) => (
                      <span key={r.symbol} className="chip" title={r.name}>
                        {r.symbol}
                      </span>
                    ))}
                  </div>
                </details>
              </div>
            )}
          </section>

          {/* SEC fails-to-deliver */}
          <section className="rounded-md border bd">
            <div className="flex items-center gap-2 px-3 py-2 hair-b">
              <span className="text-[12.5px] font-semibold">SEC fails-to-deliver</span>
              <span className="chip">{data.ftd.asOf ?? 'n/a'}</span>
              <span className="ml-auto faint text-[11px]">{data.ftd.file ?? ''}</span>
            </div>
            {data.ftd.error ? (
              <div className="down px-3 py-2 text-xs">FTD: {data.ftd.error}</div>
            ) : (
              <div className="flex flex-col gap-2 px-3 py-2 text-[11.5px]">
                {data.ftd.watchlist.length > 0 && (
                  <div>
                    <div className="label mb-1 uppercase" style={{ color: 'var(--warn)' }}>
                      on your watchlist
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {data.ftd.watchlist.map((r) => (
                        <span key={r.symbol} className="chip" title={r.description}>
                          {r.symbol} · {n(r.quantity)}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
                <div className="faint text-[10.5px]">{n(data.ftd.total)} symbols summed across the file. Largest cumulative fails:</div>
                <table className="w-full text-[11px]">
                  <thead>
                    <tr className="faint text-left">
                      <th className="py-1 font-medium">Symbol</th>
                      <th className="py-1 font-medium">Name</th>
                      <th className="py-1 text-right font-medium">Fails</th>
                      <th className="py-1 text-right font-medium">Last settle</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.ftd.top.slice(0, 12).map((r) => (
                      <tr key={r.symbol} className="border-t bd">
                        <td className="py-1 font-medium">{r.symbol}</td>
                        <td className="faint max-w-[220px] truncate py-1" title={r.description}>
                          {r.description}
                        </td>
                        <td className="num py-1 text-right">{n(r.quantity)}</td>
                        <td className="num faint py-1 text-right">{r.settlement}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* PSX */}
          <section className="rounded-md border bd">
            <div className="flex items-center gap-2 px-3 py-2 hair-b">
              <span className="text-[12.5px] font-semibold">PSX — Pakistan Stock Exchange</span>
              <span className="chip">{data.psx.asOf ?? 'n/a'}</span>
              <span className="ml-auto faint text-[11px]">data portal snapshot</span>
            </div>
            {data.psx.error ? (
              <div className="down px-3 py-2 text-xs">PSX: {data.psx.error}</div>
            ) : (
              <div className="flex flex-col gap-2 px-3 py-2">
                <div className="grid grid-cols-3 gap-2">
                  {data.psx.indices.slice(0, 9).map((x) => (
                    <div key={x.name} className="rounded border bd px-2 py-1">
                      <div className="faint text-[10px]">{x.name}</div>
                      <div className="num text-[12px] font-semibold">{x.level}</div>
                      <div
                        className="num text-[10.5px]"
                        style={{ color: x.direction === 'up' ? 'var(--up)' : x.direction === 'down' ? 'var(--down)' : 'var(--muted)' }}
                      >
                        {x.change} ({x.changePct})
                      </div>
                    </div>
                  ))}
                </div>
                {data.psx.stats.length > 0 && (
                  <div className="flex flex-wrap gap-3">
                    {data.psx.stats.map((s, i) => (
                      <div key={`${s.label}-${i}`} className="flex items-baseline gap-1">
                        <span className="faint text-[10px] uppercase">{s.label}</span>
                        <span className="num text-[11px]">{s.value}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>

          <div className="rounded-md border p-3" style={{ borderColor: 'var(--warn)', background: 'color-mix(in srgb, var(--warn) 7%, transparent)' }}>
            <div className="label mb-1 font-semibold uppercase" style={{ color: 'var(--warn)' }}>
              How to read this
            </div>
            <ul className="m-0 flex list-disc flex-col gap-1 pl-4 text-[11.5px] leading-relaxed">
              {data.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
              <li>
                Positioning is context, not a signal. Extremes tell you who is already committed — and therefore who has to unwind.
              </li>
            </ul>
          </div>
        </div>
      )}
    </div>
  );
}
