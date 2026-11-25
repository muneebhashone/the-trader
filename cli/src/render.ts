/**
 * Headless chart renderer for the coach: candles + overlays + levels -> PNG.
 * Independent of the browser app, so the coach can look at any symbol / timeframe / date range
 * without touching the learner's screen.
 */
import { Resvg } from '@resvg/resvg-js';
import { type Candle, type IndicatorType, INDICATORS, computeIndicator, formatTime } from '@trader/shared';

export interface RenderLevel {
  price: number;
  label?: string;
  kind?: 'support' | 'resistance' | 'coach' | 'entry' | 'sl' | 'tp' | 'poc' | 'va';
}

export interface RenderOptions {
  title: string;
  candles: Candle[];
  /** indicator specs computed on `calcCandles` (warm-up included), drawn for the visible `candles` */
  overlays?: string[];
  calcCandles?: Candle[];
  levels?: RenderLevel[];
  /** vertical shaded window (unix seconds) */
  highlight?: { from: number; to: number; label?: string };
  /** fixed-range volume profile drawn on the right side of the plot */
  profile?: { bins: { lo: number; hi: number; volume: number }[]; poc: number; vah: number; val: number; from?: number };
  /** shaded price bands */
  zones?: { lo: number; hi: number; label?: string; color?: string }[];
  precision?: number;
  width?: number;
  height?: number;
}

const C = {
  bg: '#0f1218', grid: '#1e2430', text: '#9aa4b2', title: '#e6e9ef',
  up: '#26a69a', down: '#ef5350', bb: '#4c8dff', bbFill: 'rgba(76,141,255,0.07)', mid: '#f0b429',
  ema: ['#c678dd', '#56b6c2', '#e5c07b'], sup: '#26a69a', res: '#ef5350', coach: '#b388ff', entry: '#4c8dff', sl: '#ff1744', tp: '#00e676', poc: '#ffb300', va: '#ffd54f',
};

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function renderChart(o: RenderOptions): { svg: string; png: Buffer; legend: Record<string, number | null> } {
  const W = o.width ?? 1600;
  const H = o.height ?? 900;
  const pad = { l: 12, r: 92, t: 54, b: 34 };
  const volH = 70;
  const cs = o.candles;
  if (!cs.length) throw new Error('no candles to render');
  const prec = o.precision ?? 2;

  // overlays
  const calc = o.calcCandles ?? cs;
  const offset = calc.findIndex((c) => c.time === cs[0].time);
  const series: { name: string; color: string; values: (number | null)[]; dash?: string; width?: number }[] = [];
  let bands: { upper: (number | null)[]; lower: (number | null)[] } | null = null;
  const legend: Record<string, number | null> = {};
  let emaIdx = 0;
  for (const spec of o.overlays ?? []) {
    const [type, ...ps] = spec.split(':');
    const meta = INDICATORS.find((m) => m.type === type);
    if (!meta || !meta.overlay) throw new Error(`overlay "${type}" not supported (overlays: ${INDICATORS.filter((m) => m.overlay).map((m) => m.type).join(', ')})`);
    const keys = Object.keys(meta.defaults);
    const params: Record<string, number> = { ...meta.defaults };
    ps.forEach((v, i) => keys[i] && (params[keys[i]] = Number(v)));
    const r = computeIndicator(type as IndicatorType, calc, params) as Record<string, (number | null)[]>;
    const vis = (s: (number | null)[]) => (offset >= 0 ? s.slice(offset, offset + cs.length) : s.slice(-cs.length));
    if (type === 'bb') {
      bands = { upper: vis(r.upper), lower: vis(r.lower) };
      series.push({ name: `BB(${params.period},${params.mult}) upper`, color: C.bb, values: bands.upper });
      series.push({ name: 'BB lower', color: C.bb, values: bands.lower });
      series.push({ name: 'BB mid', color: C.mid, values: vis(r.middle), dash: '6 4' });
    } else {
      const k = Object.keys(r)[0];
      series.push({ name: `${type.toUpperCase()}(${Object.values(params).join(',')})`, color: C.ema[emaIdx++ % C.ema.length], values: vis(r[k]), width: 2 });
    }
  }
  for (const s of series) legend[s.name] = s.values[s.values.length - 1] ?? null;

  // scales
  let lo = Math.min(...cs.map((c) => c.low));
  let hi = Math.max(...cs.map((c) => c.high));
  for (const s of series) for (const v of s.values) if (v !== null) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
  const span0 = hi - lo || hi * 0.01;
  for (const l of o.levels ?? []) if (l.price >= lo - span0 * 0.3 && l.price <= hi + span0 * 0.3) { lo = Math.min(lo, l.price); hi = Math.max(hi, l.price); }
  for (const z of o.zones ?? []) { lo = Math.min(lo, z.lo); hi = Math.max(hi, z.hi); }
  const span = hi - lo;
  lo -= span * 0.04; hi += span * 0.04;
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b - volH - 8;
  const n = cs.length;
  const step = plotW / n;
  const x = (i: number) => pad.l + step * (i + 0.5);
  const y = (p: number) => pad.t + ((hi - p) / (hi - lo)) * plotH;
  const out: string[] = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family="Helvetica, Arial, sans-serif">`);
  out.push(`<rect width="100%" height="100%" fill="${C.bg}"/>`);

  // grid + price axis
  const ticks = 8;
  for (let i = 0; i <= ticks; i++) {
    const p = lo + ((hi - lo) * i) / ticks;
    out.push(`<line x1="${pad.l}" x2="${W - pad.r}" y1="${y(p)}" y2="${y(p)}" stroke="${C.grid}"/>`);
    out.push(`<text x="${W - pad.r + 6}" y="${y(p) + 4}" fill="${C.text}" font-size="12">${p.toFixed(prec)}</text>`);
  }
  // time axis (PKT)
  const tickEvery = Math.max(1, Math.round(n / 10));
  const intraday = n > 1 && cs[1].time - cs[0].time < 86400;
  for (let i = 0; i < n; i += tickEvery) {
    out.push(`<line x1="${x(i)}" x2="${x(i)}" y1="${pad.t}" y2="${H - pad.b}" stroke="${C.grid}"/>`);
    const t = formatTime(cs[i].time);
    out.push(`<text x="${x(i)}" y="${H - pad.b + 18}" fill="${C.text}" font-size="12" text-anchor="middle">${intraday ? t.slice(5) : t.slice(0, 10)}</text>`);
  }

  // highlight window
  if (o.highlight) {
    const i0 = cs.findIndex((c) => c.time >= o.highlight!.from);
    let i1 = cs.findIndex((c) => c.time > o.highlight!.to);
    if (i1 < 0) i1 = n;
    if (i0 >= 0 && i1 > i0) {
      out.push(`<rect x="${x(i0) - step / 2}" y="${pad.t}" width="${(i1 - i0) * step}" height="${plotH}" fill="rgba(179,136,255,0.06)"/>`);
      if (o.highlight.label) out.push(`<text x="${x(i0) + 4}" y="${pad.t + 16}" fill="${C.coach}" font-size="13">${esc(o.highlight.label)}</text>`);
    }
  }

  // bollinger fill
  if (bands) {
    const pts: string[] = [];
    const back: string[] = [];
    bands.upper.forEach((v, i) => v !== null && pts.push(`${x(i)},${y(v)}`));
    for (let i = n - 1; i >= 0; i--) { const v = bands.lower[i]; if (v !== null) back.push(`${x(i)},${y(v)}`); }
    if (pts.length) out.push(`<polygon points="${[...pts, ...back].join(' ')}" fill="${C.bbFill}"/>`);
  }

  // zones
  for (const z of o.zones ?? []) {
    const col = z.color ?? C.coach;
    out.push(`<rect x="${pad.l}" y="${y(z.hi)}" width="${plotW}" height="${Math.max(2, y(z.lo) - y(z.hi))}" fill="${col}" opacity="0.13"/>`);
    if (z.label) out.push(`<text x="${pad.l + plotW * 0.35}" y="${y(z.hi) + 15}" fill="${col}" font-size="13" font-weight="bold">${esc(z.label)}</text>`);
  }

  // volume profile (right side)
  if (o.profile) {
    const pw = plotW * 0.22;
    const vmaxP = Math.max(...o.profile.bins.map((b) => b.volume)) || 1;
    const right = W - pad.r;
    if (o.profile.from) {
      const i0 = cs.findIndex((c) => c.time >= o.profile!.from!);
      if (i0 > 0) out.push(`<line x1="${x(i0) - step / 2}" x2="${x(i0) - step / 2}" y1="${pad.t}" y2="${pad.t + plotH}" stroke="${C.poc}" stroke-dasharray="3 4" opacity="0.6"/>`);
    }
    for (const b of o.profile.bins) {
      if (b.hi < lo || b.lo > hi) continue;
      const len = (b.volume / vmaxP) * pw;
      const inVA = b.lo >= o.profile.val - 1e-9 && b.hi <= o.profile.vah + 1e-9;
      out.push(`<rect x="${right - len}" y="${y(b.hi)}" width="${len}" height="${Math.max(1, y(b.lo) - y(b.hi) - 1)}" fill="${inVA ? C.va : '#8a8f98'}" opacity="${inVA ? 0.28 : 0.18}"/>`);
    }
  }

  // volume
  const vmax = Math.max(...cs.map((c) => c.volume || 0)) || 1;
  const vBase = H - pad.b;
  cs.forEach((c, i) => {
    const h = ((c.volume || 0) / vmax) * volH;
    out.push(`<rect x="${x(i) - step * 0.35}" y="${vBase - h}" width="${Math.max(1, step * 0.7)}" height="${h}" fill="${c.close >= c.open ? C.up : C.down}" opacity="0.35"/>`);
  });

  // candles
  cs.forEach((c, i) => {
    const col = c.close >= c.open ? C.up : C.down;
    out.push(`<line x1="${x(i)}" x2="${x(i)}" y1="${y(c.high)}" y2="${y(c.low)}" stroke="${col}" stroke-width="1"/>`);
    const top = y(Math.max(c.open, c.close));
    const bh = Math.max(1, Math.abs(y(c.open) - y(c.close)));
    out.push(`<rect x="${x(i) - step * 0.35}" y="${top}" width="${Math.max(1, step * 0.7)}" height="${bh}" fill="${col}"/>`);
  });

  // overlay lines
  for (const s of series) {
    let d = '';
    s.values.forEach((v, i) => { if (v !== null) d += `${d ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`; });
    if (d) out.push(`<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${s.width ?? 1.5}"${s.dash ? ` stroke-dasharray="${s.dash}"` : ''}/>`);
  }

  // levels
  for (const l of o.levels ?? []) {
    if (l.price < lo || l.price > hi) continue;
    const col = l.kind === 'resistance' ? C.res : l.kind === 'coach' ? C.coach : l.kind && l.kind in C ? (C as any)[l.kind] : C.sup;
    out.push(`<line x1="${pad.l}" x2="${W - pad.r}" y1="${y(l.price)}" y2="${y(l.price)}" stroke="${col}" stroke-width="${l.kind === 'poc' || l.kind === 'sl' || l.kind === 'tp' || l.kind === 'entry' ? 2 : 1.5}" stroke-dasharray="${l.kind === 'poc' ? 'none' : '8 5'}" opacity="0.9"/>`);
    out.push(`<rect x="${W - pad.r}" y="${y(l.price) - 9}" width="${pad.r}" height="18" fill="${col}"/>`);
    out.push(`<text x="${W - pad.r + 4}" y="${y(l.price) + 4}" fill="#000" font-size="12" font-weight="bold">${l.price.toFixed(prec)}</text>`);
    if (l.label) out.push(`<text x="${pad.l + 6}" y="${y(l.price) - 5}" fill="${col}" font-size="13">${esc(l.label)}</text>`);
  }

  // title + legend
  const last = cs[n - 1];
  out.push(`<text x="${pad.l + 4}" y="24" fill="${C.title}" font-size="18" font-weight="bold">${esc(o.title)}</text>`);
  out.push(`<text x="${pad.l + 4}" y="44" fill="${C.text}" font-size="13">${esc(`${formatTime(cs[0].time)} → ${formatTime(last.time)} PKT · last ${last.close.toFixed(prec)}`)}${
    Object.entries(legend).map(([k, v]) => ` · ${esc(k)} ${v === null ? '—' : v.toFixed(prec)}`).join('')}</text>`);
  out.push('</svg>');
  const svg = out.join('\n');
  const png = new Resvg(svg, { font: { loadSystemFonts: true }, fitTo: { mode: 'original' } }).render().asPng();
  return { svg, png: Buffer.from(png), legend };
}
