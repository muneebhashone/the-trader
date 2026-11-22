import { useCallback, useEffect, useRef, useState } from 'react';
import { type TradeFlag, fmtUsd, resolveInstrument } from '@trader/shared';

/** One-line plain-English explanations of auto-flags. */
export const FLAG_INFO: Record<TradeFlag, { label: string; text: string }> = {
  no_stop: { label: 'No stop', text: 'No stop loss — one bad move can wipe out many wins.' },
  stop_added_late: { label: 'Stop added late', text: 'The stop was set only after entry — the risk was undefined while the trade was live.' },
  stop_moved_away: { label: 'Stop moved away', text: 'The stop was moved further from entry, increasing the loss you had planned to accept.' },
  risk_over_2pct: { label: 'Risk > 2%', text: 'More than 2% of equity was at risk on this trade — a short losing streak gets expensive fast.' },
  revenge_size: { label: 'Revenge size', text: 'Size jumped right after a loss — trying to win it back usually makes it worse.' },
  liquidated: { label: 'Liquidated', text: 'The broker force-closed the position because margin ran out.' },
  high_leverage: { label: 'High leverage', text: 'Exposure was more than 10× equity — a small move against you hits the account hard.' },
  averaged_down: { label: 'Averaged down', text: 'Added to a losing position — this grows the loss instead of cutting it.' },
};

export function flagLabel(f: string): string {
  return (FLAG_INFO as Record<string, { label: string } | undefined>)[f]?.label ?? f.replace(/_/g, ' ');
}
export function flagText(f: string): string {
  return (FLAG_INFO as Record<string, { text: string } | undefined>)[f]?.text ?? '';
}
/** Severe flags get a red chip, the rest amber. */
export function flagChipClass(f: string): string {
  return f === 'liquidated' || f === 'no_stop' ? 'chip chip-down' : 'chip chip-warn';
}

export const EXIT_REASON: Record<string, string> = {
  manual: 'Manual',
  sl: 'Stop loss',
  tp: 'Take profit',
  liquidation: 'Liquidation',
  reversal: 'Reversal',
  order: 'Order',
  replay_end: 'Replay end',
  reset: 'Reset',
};

/** Size in the market's natural unit: lots (forex), shares (stock), coin units (crypto). */
export function fmtSize(symbol: string, units: number): string {
  const inst = resolveInstrument(symbol);
  if (inst.market === 'forex' || inst.market === 'commodity') {
    const lots = units / inst.lotSize;
    return `${+lots.toFixed(2)} lot${lots === 1 ? '' : 's'}`;
  }
  if (inst.market === 'stock') return `${+units.toFixed(3)} sh`;
  return `${+units.toFixed(6)} ${inst.base}`;
}

export function fmtPx(symbol: string, p: number | undefined | null): string {
  if (p === undefined || p === null || !Number.isFinite(p)) return '—';
  return p.toFixed(resolveInstrument(symbol).pricePrecision);
}

export function fmtR(r: number | undefined | null): string {
  if (r === undefined || r === null || !Number.isFinite(r)) return '—';
  return `${r > 0 ? '+' : ''}${r.toFixed(2)}R`;
}

export function pnlClass(v: number | undefined | null): string {
  if (v === undefined || v === null || !Number.isFinite(v) || v === 0) return '';
  return v > 0 ? 'up' : 'down';
}

export const usd = (v: number | undefined | null, signed = false) => fmtUsd(v, signed);

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export interface AsyncState<T> {
  data: T | undefined;
  error: string | null;
  loading: boolean;
  reload: () => void;
}

/** Fetch-on-deps hook with stale-response protection. Keeps the previous data while reloading. */
export function useAsync<T>(fn: () => Promise<T>, deps: readonly unknown[], enabled = true): AsyncState<T> {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [nonce, setNonce] = useState(0);
  const fnRef = useRef(fn);
  fnRef.current = fn;

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    setLoading(true);
    fnRef
      .current()
      .then((d) => {
        if (!alive) return;
        setData(d);
        setError(null);
      })
      .catch((e: unknown) => {
        if (alive) setError(errMsg(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce, enabled]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { data, error, loading, reload };
}

/** Read a CSS custom property from the document root. */
export function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/** Image URL for a snapshot path like `snapshots/xyz.png`. */
export function snapshotUrl(path: string): string {
  return path.startsWith('/') || path.startsWith('http') ? path : `/${path}`;
}
