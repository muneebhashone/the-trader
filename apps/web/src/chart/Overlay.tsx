import { useEffect, useRef, useState } from 'react';
import { type Drawing, type DrawingPoint, type DrawingType, type Instrument, anchoredVwap, volumeProfile, atr, fmtUsd, fxSessions, uid } from '@trader/shared';
import type { Geo } from './geo';
import { S, toast, upsertDrawing, removeDrawing, useStore, type Tool } from '../lib/store';
import { distanceLabel, pnlUsd, qtyLabel, usdPerQuote } from '../lib/money';
import type { AccountView } from '../lib/types';
import { patch, post, del } from '../lib/api';

const NEEDS: Partial<Record<DrawingType, number>> = {
  anchoredVwap: 1, volumeProfile: 2, trend: 2, ray: 2, extended: 2, hline: 1, hray: 1, vline: 1, rect: 2, channel: 3, fib: 2, fibext: 3, long: 1, short: 1, text: 1, measure: 2, marker: 1,
};
const FIB = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
const FIB_EXT = [0, 0.618, 1, 1.272, 1.618, 2.618];
const COLORS = { user: '#2962ff', coach: 'var(--coach)' };

interface Props {
  geo: Geo | null;
  width: number;
  height: number;
  tick: number;
  inst: Instrument;
  tfSec: number;
  drawings: Drawing[];
  visibleProfile: boolean;
  account?: AccountView;
  svgRef: React.RefObject<SVGSVGElement | null>;
}

type Drag =
  | { kind: 'point'; d: Drawing; idx: number }
  | { kind: 'move'; d: Drawing; x0: number; y0: number }
  | { kind: 'line'; id: string; price: number; onDrop: (p: number) => void };

export function Overlay(props: Props) {
  if (!props.geo || props.width <= 0 || props.height <= 0) return <svg ref={props.svgRef} className="overlay-svg" style={{ position: 'absolute', inset: 0, zIndex: 5, pointerEvents: 'none' }} />;
  return <OverlayInner {...props} geo={props.geo} />;
}

function OverlayInner({ geo, width, height, inst, tfSec, drawings, visibleProfile, account, svgRef }: Props & { geo: Geo }) {
  const tool = useStore((s) => s.tool);
  const selected = useStore((s) => s.selectedDrawing);
  const magnet = useStore((s) => s.magnet);
  const showSessions = useStore((s) => s.showSessions);
  const quotes = useStore((s) => s.quotes);
  const [pending, setPending] = useState<{ type: DrawingType; points: DrawingPoint[] } | null>(null);
  const [hover, setHover] = useState<DrawingPoint | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [dragPrice, setDragPrice] = useState<number | null>(null);
  const [dragDrawing, setDragDrawing] = useState<Drawing | null>(null);
  const [measure, setMeasure] = useState<DrawingPoint[] | null>(null);
  const profileStart = useRef<DrawingPoint | null>(null);
  const sessionCache = useRef(new Map<number, ReturnType<typeof fxSessions>>());

  useEffect(() => {
    setPending(null);
    if (tool !== 'measure') setMeasure(null);
  }, [tool, inst.symbol]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPending(null);
        setMeasure(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const g = geo;

  const local = (e: { clientX: number; clientY: number }) => {
    const r = svgRef.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const toPoint = (x: number, y: number): DrawingPoint => (magnet ? g.magnet(x, y) : { t: g.t(x), p: g.p(y) });

  // ------------------------------------------------------------------ creation
  const creating = tool !== 'cursor' && tool !== 'eraser';
  const onCreateDown = (e: React.PointerEvent) => {
    if (!creating || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const { x, y } = local(e);
    let pt = toPoint(x, y);
    const type = tool as DrawingType;
    if (type === 'anchoredVwap') { const bar = g.barAt(pt.t); if (bar) pt = { t: bar.time, p: bar.close }; }
    if (type === 'volumeProfile') { profileStart.current = pt; e.currentTarget.setPointerCapture(e.pointerId); return; }
    if (type === 'measure') {
      if (!measure || measure.length === 2) setMeasure([pt, pt]);
      else setMeasure([measure[0], pt]);
      return;
    }
    const pts = [...(pending?.points ?? []), pt];
    if (pts.length < (NEEDS[type] ?? 2)) {
      setPending({ type, points: pts });
      return;
    }
    finish(type, pts);
  };

  const finish = (type: DrawingType, pts: DrawingPoint[]) => {
    let points = pts;
    let text: string | undefined;
    if (type === 'long' || type === 'short') {
      const a = atr(g.bars.slice(-100), 14).at(-1) ?? pts[0].p * 0.01;
      const dir = type === 'long' ? 1 : -1;
      const entry = pts[0];
      points = [entry, { t: entry.t + tfSec * 20, p: entry.p + dir * a * 3 }, { t: entry.t, p: entry.p - dir * a * 1.5 }];
    }
    if (type === 'text') {
      text = window.prompt('Text') ?? '';
      if (!text) {
        setPending(null);
        return;
      }
    }
    const bands = type === 'anchoredVwap' ? Math.min(2, Math.max(0, Number(window.prompt('VWAP bands: 0, 1 or 2 standard deviations', '2')) || 0)) as 0 | 1 | 2 : undefined;
    const d: Drawing = { id: uid('d_'), symbol: inst.symbol, type, points, text, bands, createdAt: Date.now() / 1000, author: 'user' };
    upsertDrawing(d);
    setPending(null);
    S().set({ tool: 'cursor', selectedDrawing: d.id });
  };

  const onMove = (e: React.PointerEvent) => {
    if (!creating) return;
    const { x, y } = local(e);
    const pt = toPoint(x, y);
    setHover(pt);
    if (tool === 'measure' && measure && measure.length === 2 && measure[0] === measure[1]) setMeasure([measure[0], pt]);
  };

  // ------------------------------------------------------------------ dragging
  useDragListeners(drag, (e) => {
    if (!drag) return;
    const { x, y } = local(e);
    if (drag.kind === 'line') {
      setDragPrice(g.p(y));
    } else if (drag.kind === 'point') {
      const pts = drag.d.points.slice();
      const pt = toPoint(x, y);
      if (drag.d.type === 'long' || drag.d.type === 'short') {
        // entry(0): move both; target(1)/stop(2): price only (+ target sets width)
        if (drag.idx === 0) pts[0] = { t: pt.t, p: pt.p };
        if (drag.idx === 1) pts[1] = { t: Math.max(pt.t, pts[0].t + tfSec), p: pt.p };
        if (drag.idx === 2) pts[2] = { t: pts[0].t, p: pt.p };
        pts[2] = { ...pts[2], t: pts[0].t };
      } else pts[drag.idx] = pt;
      setDragDrawing({ ...drag.d, points: pts });
    } else if (drag.kind === 'move') {
      const dx = x - drag.x0;
      const dy = y - drag.y0;
      const pts = drag.d.points.map((p) => ({ t: g.t(g.x(p.t) + dx), p: g.p(g.y(p.p) + dy) }));
      setDragDrawing({ ...drag.d, points: pts });
    }
  }, () => {
    if (!drag) return;
    if (drag.kind === 'line') {
      if (dragPrice !== null) drag.onDrop(dragPrice);
      setDragPrice(null);
    } else if (dragDrawing) upsertDrawing(dragDrawing);
    setDrag(null);
    setDragDrawing(null);
  });

  const startDrawingDrag = (e: React.PointerEvent, d: Drawing, idx?: number) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    if (tool === 'eraser') {
      if (d.author === 'coach') post(`/coach/annotations/${d.id}/dismiss`).catch(() => {});
      else removeDrawing(d);
      return;
    }
    S().set({ selectedDrawing: d.id });
    if (d.locked || d.author === 'coach') return;
    const { x, y } = local(e);
    if (idx !== undefined) setDrag({ kind: 'point', d, idx });
    else setDrag({ kind: 'move', d, x0: x, y0: y });
  };

  // ------------------------------------------------------------------ order/position lines
  type Line = { id: string; price: number; color: string; label: string; dashed?: boolean; onDrop?: (p: number) => void; actions?: { label: string; title: string; run: () => void }[]; pnlAt?: (p: number) => number };
  const lines: Line[] = [];
  if (account) {
    const accId = account.accountId;
    const q = quotes[inst.symbol];
    const atrNow = atr(g.bars.slice(-100), 14).at(-1) ?? (q?.last ?? 1) * 0.01;
    for (const p of account.positions.filter((x) => x.symbol === inst.symbol)) {
      const long = p.side === 'long';
      const stops = (body: { sl?: number | null; tp?: number | null }) =>
        post('/positions/stops', { accountId: accId, symbol: p.symbol, ...body }).catch((e) => toast(e.message, 'error'));
      const pnlAt = (price: number) => pnlUsd(inst, p.side, p.qty, p.avgPrice, price, quotes);
      lines.push({
        id: `pos-${p.symbol}`,
        price: p.avgPrice,
        color: long ? '#2bc48a' : '#f2545b',
        label: `${long ? 'LONG' : 'SHORT'} ${qtyLabel(inst, p.qty)}  ${fmtUsd(p.unrealizedPnl, true)}${p.rNow !== undefined ? `  ${p.rNow.toFixed(2)}R` : ''}`,
        actions: [
          ...(p.stopLoss === undefined ? [{ label: '+SL', title: 'Add stop loss (drag to adjust)', run: () => stops({ sl: +(long ? p.mark - atrNow : p.mark + atrNow).toFixed(inst.pricePrecision) }) }] : []),
          ...(p.takeProfit === undefined ? [{ label: '+TP', title: 'Add take profit', run: () => stops({ tp: +(long ? p.mark + 2 * atrNow : p.mark - 2 * atrNow).toFixed(inst.pricePrecision) }) }] : []),
          { label: '✕', title: 'Close position at market', run: () => post('/positions/close', { accountId: accId, symbol: p.symbol }).catch((e) => toast(e.message, 'error')) },
        ],
      });
      if (p.stopLoss !== undefined)
        lines.push({ id: `sl-${p.symbol}`, price: p.stopLoss, color: '#f2545b', dashed: true, label: 'SL', pnlAt, onDrop: (v) => stops({ sl: +v.toFixed(inst.pricePrecision) }), actions: [{ label: '✕', title: 'Remove stop loss', run: () => stops({ sl: null }) }] });
      if (p.takeProfit !== undefined)
        lines.push({ id: `tp-${p.symbol}`, price: p.takeProfit, color: '#2bc48a', dashed: true, label: 'TP', pnlAt, onDrop: (v) => stops({ tp: +v.toFixed(inst.pricePrecision) }), actions: [{ label: '✕', title: 'Remove take profit', run: () => stops({ tp: null }) }] });
    }
    for (const o of account.orders.filter((x) => x.symbol === inst.symbol && x.kind !== 'sl' && x.kind !== 'tp')) {
      const field = o.type === 'limit' ? 'price' : 'stopPrice';
      const price = (o.type === 'limit' ? o.price : o.stopPrice) ?? o.price;
      if (price === undefined) continue;
      lines.push({
        id: `ord-${o.id}`,
        price,
        color: '#f5a623',
        dashed: true,
        label: `${o.side.toUpperCase()} ${o.type.replace('_', '-').toUpperCase()} ${qtyLabel(inst, o.qty)}`,
        onDrop: o.type === 'trailing_stop' ? undefined : (v) => patch(`/orders/${o.id}`, { accountId: accId, [field]: +v.toFixed(inst.pricePrecision) }).catch((e) => toast(e.message, 'error')),
        actions: [{ label: '✕', title: 'Cancel order', run: () => del(`/orders/${o.id}?accountId=${accId}`).catch((e) => toast(e.message, 'error')) }],
      });
    }
  }

  // ------------------------------------------------------------------ render helpers
  const X = (t: number) => g.x(t);
  const Y = (p: number) => g.y(p);
  const px = (p: number) => p.toFixed(inst.pricePrecision);

  const extend = (x1: number, y1: number, x2: number, y2: number, both: boolean) => {
    const dx = x2 - x1;
    const dy = y2 - y1;
    if (Math.abs(dx) < 1e-6) return { x1, y1: both ? 0 : y1, x2, y2: dy > 0 ? height : 0 };
    const k = dy / dx;
    const xr = dx >= 0 ? width : 0;
    const out = { x1, y1, x2: xr, y2: y1 + k * (xr - x1) };
    if (both) {
      const xl = dx >= 0 ? 0 : width;
      out.x1 = xl;
      out.y1 = y1 + k * (xl - x1);
    }
    return out;
  };

  const profile = (a: number, b: number) => {
    const from = Math.min(a, b), to = Math.max(a, b);
    const bars = g.bars.filter(c => c.time >= from && c.time <= to);
    if (!bars.length) return null;
    try {
      const v = volumeProfile(bars);
      const right = Math.min(width - 65, X(to));
      const maxWidth = Math.max(20, Math.min(160, Math.abs(X(to) - X(from)) * 0.4));
      const max = Math.max(...v.bins.map(bin => bin.volume));
      return <g style={{ pointerEvents: 'all' }}>
        <title>Approximation: bar volume is distributed evenly over each bar's high–low range; tick data is not used. Value area: 70%.</title>
        {v.bins.map((bin, i) => <rect key={i} x={right - maxWidth * bin.volume / max} y={Math.min(Y(bin.lo), Y(bin.hi))} width={maxWidth * bin.volume / max} height={Math.max(1, Math.abs(Y(bin.lo) - Y(bin.hi)))} fill={bin.price >= v.val && bin.price <= v.vah ? '#5b8cff' : '#787b86'} fillOpacity={0.5} />)}
        {([[v.poc, 'POC', '#f5b83d'], [v.vah, 'VAH', '#5b8cff'], [v.val, 'VAL', '#5b8cff']] as const).map(([price, label, color]) => <g key={label}><line x1={X(from)} x2={right} y1={Y(price)} y2={Y(price)} stroke={color} strokeDasharray="4 3" /><text x={right} y={Y(price) - 2} fill={color} fontSize={10}>{label}</text></g>)}
        {v.hvn.map(price => <text key={`h${price}`} x={right - maxWidth} y={Y(price)} fill="#2bc48a" fontSize={9}>HVN</text>)}
        {v.lvn.map(price => <text key={`l${price}`} x={right - maxWidth} y={Y(price)} fill="#f2545b" fontSize={9}>LVN</text>)}
      </g>;
    } catch { return null; }
  };

  const renderDrawing = (d: Drawing, isPreview = false) => {
    const coach = d.author === 'coach';
    const color = d.color ?? (coach ? COLORS.coach : COLORS.user);
    const sel = selected === d.id;
    const sw = sel ? 2 : 1.5;
    const dash = coach ? '6 4' : undefined;
    const pts = d.points;
    const P = pts.map((p) => ({ x: X(p.t), y: Y(p.p) }));
    const els: React.ReactNode[] = [];
    const hit = (node: React.ReactNode) => node; // marker for clarity
    const line = (x1: number, y1: number, x2: number, y2: number, key: string, extra: React.SVGProps<SVGLineElement> = {}) => (
      <g key={key}>
        <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={color} strokeWidth={sw} strokeDasharray={dash} {...extra} />
        {!isPreview && <line x1={x1} y1={y1} x2={x2} y2={y2} stroke="transparent" strokeWidth={12} style={{ pointerEvents: 'stroke', cursor: 'move' }} onPointerDown={(e) => startDrawingDrag(e, d)} />}
      </g>
    );
    const priceTag = (y: number, p: number, key: string) => (
      <g key={key}>
        <rect x={width - 64} y={y - 9} width={62} height={18} rx={3} fill={color} />
        <text x={width - 33} y={y + 4} fontSize={11} fill="#fff" textAnchor="middle">{px(p)}</text>
      </g>
    );
    switch (d.type) {
      case 'volumeProfile':
        if (pts.length > 1) els.push(<g key="profile" onPointerDown={(e) => { if (!isPreview) startDrawingDrag(e, d); }}>{profile(pts[0].t, pts[1].t)}</g>);
        break;
      case 'anchoredVwap': {
        if (!pts[0]) break;
        const values = anchoredVwap(g.bars, pts[0].t);
        const offsets = [0, ...Array.from({ length: d.bands ?? 0 }, (_, i) => i + 1).flatMap(i => [-i, i])];
        for (const offset of offsets) {
          const path = values.map((v, i) => `${i ? 'L' : 'M'}${X(v.time)},${Y(v.value + offset * v.sigma)}`).join(' ');
          els.push(<path key={`v${offset}`} d={path} fill="none" stroke={color} strokeWidth={offset ? 1 : 2} strokeDasharray={offset ? '4 4' : undefined} style={{ pointerEvents: 'stroke', cursor: 'move' }} onPointerDown={(e) => startDrawingDrag(e, d)} />);
        }
        break;
      }
      case 'trend':
        if (P[1]) els.push(line(P[0].x, P[0].y, P[1].x, P[1].y, 'l'));
        break;
      case 'ray':
      case 'extended':
        if (P[1]) {
          const e = extend(P[0].x, P[0].y, P[1].x, P[1].y, d.type === 'extended');
          els.push(line(e.x1, e.y1, e.x2, e.y2, 'l'));
        }
        break;
      case 'hline':
        els.push(line(0, P[0].y, width, P[0].y, 'l'), priceTag(P[0].y, pts[0].p, 'tag'));
        break;
      case 'hray':
        els.push(line(P[0].x, P[0].y, width, P[0].y, 'l'), priceTag(P[0].y, pts[0].p, 'tag'));
        break;
      case 'vline':
        els.push(line(P[0].x, 0, P[0].x, height, 'l'));
        break;
      case 'rect':
        if (P[1]) {
          const x = Math.min(P[0].x, P[1].x), y = Math.min(P[0].y, P[1].y);
          els.push(
            <rect key="r" x={x} y={y} width={Math.abs(P[1].x - P[0].x)} height={Math.abs(P[1].y - P[0].y)} fill={color} fillOpacity={0.12} stroke={color} strokeWidth={sw} strokeDasharray={dash}
              style={{ pointerEvents: isPreview ? 'none' : 'all', cursor: 'move' }} onPointerDown={(e) => startDrawingDrag(e, d)} />,
          );
        }
        break;
      case 'channel':
        if (P[1]) {
          els.push(line(P[0].x, P[0].y, P[1].x, P[1].y, 'a'));
          if (P[2]) {
            const k = (P[1].y - P[0].y) / (P[1].x - P[0].x || 1);
            const off = P[2].y - (P[0].y + k * (P[2].x - P[0].x));
            els.push(
              <polygon key="f" points={`${P[0].x},${P[0].y} ${P[1].x},${P[1].y} ${P[1].x},${P[1].y + off} ${P[0].x},${P[0].y + off}`} fill={color} fillOpacity={0.08} style={{ pointerEvents: 'none' }} />,
              line(P[0].x, P[0].y + off, P[1].x, P[1].y + off, 'b'),
              line(P[0].x, P[0].y + off / 2, P[1].x, P[1].y + off / 2, 'm', { strokeOpacity: 0.4, strokeDasharray: '3 3' }),
            );
          }
        }
        break;
      case 'fib':
      case 'fibext':
        if (P[1]) {
          const levels = d.type === 'fib' ? FIB : FIB_EXT;
          const x1 = Math.min(P[0].x, P[1].x);
          const priceAt = (l: number) => (d.type === 'fib' ? pts[1].p - (pts[1].p - pts[0].p) * l : pts[2] ? pts[2].p + (pts[1].p - pts[0].p) * l : NaN);
          els.push(line(P[0].x, P[0].y, P[1].x, P[1].y, 'diag', { strokeOpacity: 0.5, strokeDasharray: '4 4' }));
          for (const l of levels) {
            const pr = priceAt(l);
            if (!Number.isFinite(pr)) continue;
            const y = Y(pr);
            const c = l === 0.618 || l === 1.618 ? '#f5a623' : l === 0.5 ? '#2bc48a' : color;
            els.push(
              <g key={l}>
                <line x1={x1} y1={y} x2={width} y2={y} stroke={c} strokeWidth={1} strokeOpacity={0.8} />
                <line x1={x1} y1={y} x2={width} y2={y} stroke="transparent" strokeWidth={10} style={{ pointerEvents: isPreview ? 'none' : 'stroke', cursor: 'move' }} onPointerDown={(e) => startDrawingDrag(e, d)} />
                <text x={x1 + 4} y={y - 3} fontSize={10} fill={c}>{l} ({px(pr)})</text>
              </g>,
            );
          }
        }
        break;
      case 'long':
      case 'short': {
        if (pts.length < 3) break;
        const [e, t, s] = P;
        const x1 = e.x, x2 = Math.max(t.x, e.x + 20);
        const rr = Math.abs(pts[1].p - pts[0].p) / (Math.abs(pts[0].p - pts[2].p) || 1);
        const q = quotes[inst.symbol];
        const eq = account?.summary.equity ?? 10000;
        const riskUsd = eq * 0.01;
        const perUnit = Math.abs(pts[0].p - pts[2].p) * usdPerQuote(inst, quotes);
        const units = perUnit > 0 ? Math.floor(riskUsd / perUnit / inst.qtyStep) * inst.qtyStep : 0;
        void q;
        els.push(
          <rect key="tp" x={x1} y={Math.min(e.y, t.y)} width={x2 - x1} height={Math.abs(t.y - e.y)} fill="#2bc48a" fillOpacity={0.18} style={{ pointerEvents: isPreview ? 'none' : 'all', cursor: 'move' }} onPointerDown={(ev) => startDrawingDrag(ev, d)} />,
          <rect key="sl" x={x1} y={Math.min(e.y, s.y)} width={x2 - x1} height={Math.abs(s.y - e.y)} fill="#f2545b" fillOpacity={0.18} style={{ pointerEvents: isPreview ? 'none' : 'all', cursor: 'move' }} onPointerDown={(ev) => startDrawingDrag(ev, d)} />,
          <line key="e" x1={x1} y1={e.y} x2={x2} y2={e.y} stroke={color} strokeWidth={1.5} />,
          <text key="t1" x={x1 + 4} y={t.y + (t.y < e.y ? 13 : -4)} fontSize={11} fill="#2bc48a">Target {px(pts[1].p)} ({distanceLabel(inst, pts[0].p, pts[1].p)})</text>,
          <text key="t2" x={x1 + 4} y={s.y + (s.y > e.y ? -4 : 13)} fontSize={11} fill="#f2545b">Stop {px(pts[2].p)} ({distanceLabel(inst, pts[0].p, pts[2].p)})</text>,
          <text key="t3" x={x1 + 4} y={e.y - 4} fontSize={11} fill="var(--text)">R:R {rr.toFixed(2)} · 1% risk ≈ {qtyLabel(inst, units)}</text>,
        );
        if (sel && !isPreview)
          els.push(
            <g key="use" style={{ pointerEvents: 'all', cursor: 'pointer' }} onPointerDown={(ev) => {
              ev.stopPropagation();
              S().set({ orderDraft: { side: d.type === 'long' ? 'buy' : 'sell', type: 'limit', price: +px(pts[0].p), stopLoss: +px(pts[2].p), takeProfit: +px(pts[1].p), nonce: Date.now() }, rightTab: 'trade' });
              toast('Order ticket filled from the position tool — review and submit.', 'info');
            }}>
              <rect x={x2 + 4} y={e.y - 10} width={86} height={20} rx={3} fill="var(--accent)" />
              <text x={x2 + 47} y={e.y + 4} fontSize={11} fill="#fff" textAnchor="middle">Use in ticket</text>
            </g>,
          );
        break;
      }
      case 'text':
      case 'marker': {
        const isMarker = d.type === 'marker';
        els.push(
          <g key="t" style={{ pointerEvents: isPreview ? 'none' : 'all', cursor: 'move' }} onPointerDown={(e) => startDrawingDrag(e, d)}>
            {isMarker && <path d={`M${P[0].x},${P[0].y} l-6,-10 l12,0 z`} fill={color} />}
            <text x={P[0].x + (isMarker ? 0 : 0)} y={P[0].y - (isMarker ? 14 : 0)} fontSize={12} fill={color} textAnchor={isMarker ? 'middle' : 'start'} style={{ paintOrder: 'stroke', stroke: 'var(--bg)', strokeWidth: 3 }}>
              {d.text}
            </text>
          </g>,
        );
        break;
      }
    }
    if (coach && d.text && d.type !== 'text' && d.type !== 'marker' && P[0]) {
      const lx = Math.max(4, Math.min(P[0].x, width - 200));
      els.push(
        <text key="cl" x={lx + 4} y={P[0].y - 6} fontSize={11} fill={color} style={{ paintOrder: 'stroke', stroke: 'var(--bg)', strokeWidth: 3 }}>
          Coach: {d.text}
        </text>,
      );
    }
    if (sel && !isPreview && !coach)
      P.forEach((p, i) =>
        els.push(
          hit(<circle key={`h${i}`} cx={d.type === 'hline' ? Math.min(Math.max(p.x, 20), width - 80) : p.x} cy={p.y} r={5} fill="var(--bg)" stroke={color} strokeWidth={2} style={{ pointerEvents: 'all', cursor: 'grab' }} onPointerDown={(e) => startDrawingDrag(e, d, i)} />),
        ),
      );
    return <g key={d.id}>{els}</g>;
  };

  // pending preview
  let preview: Drawing | null = null;
  if (creating && hover) {
    const type = tool as DrawingType;
    const pts = [...(pending?.points ?? []), hover];
    if (type !== 'measure') preview = { id: '__preview', symbol: inst.symbol, type, points: type === 'long' || type === 'short' ? [] : pts, createdAt: 0 };
  }

  // sessions band (intraday only)
  const sessionEls: React.ReactNode[] = [];
  if (showSessions && tfSec < 86400 && inst.market !== 'stock' && g.bars.length) {
    const r = g.chart.timeScale().getVisibleLogicalRange();
    if (r) {
      const from = Math.max(0, Math.floor(r.from));
      const to = Math.min(g.bars.length - 1, Math.ceil(r.to));
      const barW = from <= to ? Math.max(1, (g.x(g.bars[Math.min(to, from + 1)]?.time ?? 0) - g.x(g.bars[from].time)) || 2) : 2;
      const lanes: [keyof ReturnType<typeof fxSessions>, string][] = [['sydney', '#9c27b0'], ['tokyo', '#ff9800'], ['london', '#2196f3'], ['newyork', '#4caf50']];
      if (to - from < 1500 && from <= to)
        for (let i = from; i <= to; i++) {
          const t = g.bars[i].time;
          let s = sessionCache.current.get(t);
          if (!s) {
            s = fxSessions(t);
            sessionCache.current.set(t, s);
          }
          const x = g.x(t) - barW / 2;
          lanes.forEach(([k, c], li) => {
            if (s![k]) sessionEls.push(<rect key={`${i}-${k}`} x={x} y={height - 12 + li * 3} width={barW + 0.5} height={2.5} fill={c} fillOpacity={0.7} />);
          });
        }
    }
  }

  const all = drawings.map((d) => (dragDrawing && dragDrawing.id === d.id ? dragDrawing : d));
  const measureEl = (() => {
    if (!measure || measure.length < 2) return null;
    const [a, b] = measure;
    const x1 = X(a.t), y1 = Y(a.p), x2 = X(b.t), y2 = Y(b.p);
    const up = b.p >= a.p;
    const bars = Math.round(Math.abs(g.logicalOf(b.t) - g.logicalOf(a.t)));
    const c = up ? '#2bc48a' : '#f2545b';
    return (
      <g style={{ pointerEvents: 'none' }}>
        <rect x={Math.min(x1, x2)} y={Math.min(y1, y2)} width={Math.abs(x2 - x1)} height={Math.abs(y2 - y1)} fill={c} fillOpacity={0.15} stroke={c} />
        <rect x={(x1 + x2) / 2 - 85} y={Math.max(y1, y2) + 6} width={170} height={34} rx={4} fill={c} />
        <text x={(x1 + x2) / 2} y={Math.max(y1, y2) + 20} fontSize={11} fill="#fff" textAnchor="middle">{(b.p - a.p).toFixed(inst.pricePrecision)} ({(((b.p - a.p) / a.p) * 100).toFixed(2)}%)</text>
        <text x={(x1 + x2) / 2} y={Math.max(y1, y2) + 34} fontSize={11} fill="#fff" textAnchor="middle">{bars} bars{inst.pipSize ? ` · ${((b.p - a.p) / inst.pipSize).toFixed(1)} pips` : ''}</text>
      </g>
    );
  })();

  return (
    <svg
      ref={svgRef}
      className="overlay-svg"
      width={width}
      height={height}
      style={{ position: 'absolute', left: 0, top: 0, zIndex: 5, pointerEvents: creating ? 'all' : 'none', cursor: creating ? 'crosshair' : undefined }}
      onPointerDown={onCreateDown}
      onPointerMove={onMove}
      onPointerUp={(e) => {
        if (tool !== 'volumeProfile' || !profileStart.current) return;
        const start = profileStart.current; profileStart.current = null;
        const { x, y } = local(e); const end = toPoint(x, y);
        if (Math.abs(g.logicalOf(end.t) - g.logicalOf(start.t)) >= 0.5) finish('volumeProfile', [start, end]);
      }}
      onPointerLeave={() => setHover(null)}
    >
      <g>{sessionEls}</g>
      {visibleProfile && (() => { const r = g.chart.timeScale().getVisibleLogicalRange(); return r ? profile(g.timeOf(Math.max(0, r.from)), g.timeOf(Math.min(g.bars.length - 1, r.to))) : null; })()}
      {all.map((d) => renderDrawing(d))}
      {preview && renderDrawing(preview, true)}
      {measureEl}
      {lines.map((l) => {
        const isDragging = drag?.kind === 'line' && drag.id === l.id;
        const price = isDragging && dragPrice !== null ? dragPrice : l.price;
        const y = Y(price);
        if (y < -50 || y > height + 50) return null;
        const pnl = l.pnlAt ? l.pnlAt(price) : null;
        const text = `${l.label} ${px(price)}${pnl !== null ? `  ${fmtUsd(pnl, true)}` : ''}${isDragging ? `  (${distanceLabel(inst, l.price, price)})` : ''}`;
        const w = Math.min(width - 80, 8 + text.length * 6.2);
        return (
          <g key={l.id}>
            <line x1={0} y1={y} x2={width} y2={y} stroke={l.color} strokeWidth={1} strokeDasharray={l.dashed ? '5 4' : undefined} />
            {l.onDrop && <line x1={0} y1={y} x2={width} y2={y} stroke="transparent" strokeWidth={10} style={{ pointerEvents: 'stroke', cursor: 'ns-resize' }} onPointerDown={(e) => { if (e.button !== 0) return; e.stopPropagation(); e.preventDefault(); setDragPrice(l.price); setDrag({ kind: 'line', id: l.id, price: l.price, onDrop: l.onDrop! }); }} />}
            <g transform={`translate(${width * 0.35},${y - 9})`} style={{ pointerEvents: 'all', cursor: l.onDrop ? 'ns-resize' : 'default' }}
              onPointerDown={(e) => { if (!l.onDrop || e.button !== 0) return; e.stopPropagation(); e.preventDefault(); setDragPrice(l.price); setDrag({ kind: 'line', id: l.id, price: l.price, onDrop: l.onDrop }); }}>
              <rect width={w} height={18} rx={3} fill="var(--panel)" stroke={l.color} />
              <text x={6} y={13} fontSize={11} fill={l.color}>{text}</text>
              {(l.actions ?? []).map((a, i) => (
                <g key={a.label} transform={`translate(${w + 2 + i * 30},0)`} style={{ cursor: 'pointer' }} onPointerDown={(e) => { e.stopPropagation(); e.preventDefault(); a.run(); }}>
                  <title>{a.title}</title>
                  <rect width={28} height={18} rx={3} fill={l.color} />
                  <text x={14} y={13} fontSize={10} fill="#fff" textAnchor="middle">{a.label}</text>
                </g>
              ))}
            </g>
          </g>
        );
      })}
    </svg>
  );
}

function useDragListeners(active: unknown, move: (e: PointerEvent) => void, up: () => void) {
  const mv = useRef(move);
  const u = useRef(up);
  mv.current = move;
  u.current = up;
  useEffect(() => {
    if (!active) return;
    const m = (e: PointerEvent) => mv.current(e);
    const x = () => u.current();
    window.addEventListener('pointermove', m);
    window.addEventListener('pointerup', x, { once: true });
    return () => {
      window.removeEventListener('pointermove', m);
      window.removeEventListener('pointerup', x);
    };
  }, [active]);
}

export type { Tool };
