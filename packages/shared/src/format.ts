import type { Instrument } from './types.ts';

export function fmtPrice(inst: Instrument | undefined, p: number | undefined | null): string {
  if (p === undefined || p === null || !Number.isFinite(p)) return '—';
  return p.toFixed(inst?.pricePrecision ?? 2);
}

export function fmtUsd(v: number | undefined | null, signed = false): string {
  if (v === undefined || v === null || !Number.isFinite(v)) return '—';
  const s = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const sign = v < 0 ? '-' : signed && v > 0 ? '+' : '';
  return `${sign}$${s}`;
}

export function fmtPct(v: number | undefined | null, digits = 2, signed = false): string {
  if (v === undefined || v === null || !Number.isFinite(v)) return '—';
  const sign = signed && v > 0 ? '+' : '';
  return `${sign}${(v * 100).toFixed(digits)}%`;
}

export function fmtQty(q: number, maxDecimals = 6): string {
  return Number(q.toFixed(maxDecimals)).toString();
}

export function fmtDuration(sec: number): string {
  if (sec < 60) return `${Math.round(sec)}s`;
  if (sec < 3600) return `${Math.round(sec / 60)}m`;
  if (sec < 86400) return `${(sec / 3600).toFixed(1)}h`;
  return `${(sec / 86400).toFixed(1)}d`;
}

export function uid(prefix = ''): string {
  return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
