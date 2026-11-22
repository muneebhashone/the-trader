import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AreaSeries,
  BarSeries,
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  createChart,
  createSeriesMarkers,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesType,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import {
  type Candle,
  type Drawing,
  INDICATORS,
  bucketStart,
  computeIndicator,
  fmtPct,
  heikinAshi,
  marketPhase,
  mergeCandles,
  resolveInstrument,
  tfSeconds,
  zonedParts,
} from '@trader/shared';
import { get, socket } from '../lib/api';
import { S, chartBars, effectiveAccountId, loadDrawings, toast, updateChart, useStore, type ChartConfig } from '../lib/store';
import type { TradeRow } from '../lib/types';
import { Geo } from './geo';
import { Overlay } from './Overlay';
import { captureChart } from './snapshot';

export interface ChartHandle {
  id: string;
  symbol: string;
  tf: string;
  capture: () => Promise<string>;
  visibleRange: () => { from: number; to: number } | null;
}
export const chartRegistry = new Map<string, ChartHandle>();

const INDICATOR_COLORS = ['#f5a623', '#2962ff', '#e91e63', '#00bcd4', '#8bc34a', '#ff5722', '#9c27b0'];

function themeColors() {
  const cs = getComputedStyle(document.documentElement);
  const v = (n: string) => cs.getPropertyValue(n).trim();
  return { bg: v('--bg'), text: v('--muted'), grid: v('--border'), border: v('--border2') };
}

function fmtTick(t: number, type: number, tz: string) {
  const p = zonedParts(t, tz);
  const M = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  if (type === 0) return String(p.year);
  if (type === 1) return M[p.month - 1];
  if (type === 2) return String(p.day);
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
}

export function ChartPane({ index }: { index: number }) {
  const cfg = useStore((s) => s.charts[index]) as ChartConfig;
  const active = useStore((s) => s.activeChart === index);
  const layout = useStore((s) => s.layout);
  const theme = useStore((s) => s.theme);
  const tz = useStore((s) => s.tz);
  const replay = useStore((s) => s.replay);
  const replayChartId = useStore((s) => s.replayChartId);
  const isReplay = !!replay && replayChartId === cfg.id;
  const symbol = isReplay ? replay!.symbol : cfg.symbol;
  const tf = isReplay ? replay!.tf : cfg.tf;
  const inst = useMemo(() => resolveInstrument(symbol), [symbol]);
  const tfSec = tfSeconds(tf);
  const quote = useStore((s) => s.quotes[symbol]);
  const drawingsAll = useStore((s) => s.drawings[symbol]);
  const annotations = useStore((s) => s.coach.annotations);
  const account = useStore((s) => s.accounts[effectiveAccountId(s)]);
  const showBidAsk = useStore((s) => s.showBidAsk);
  const tradesVersion = useStore((s) => s.tradesVersion);

  const wrapRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<SeriesType> | null>(null);
  const markersRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const indRef = useRef(new Map<string, ISeriesApi<SeriesType>[]>());
  const barsRef = useRef<Candle[]>([]);
  const priceLines = useRef<IPriceLine[]>([]);
  const loadingMore = useRef(false);
  const exhausted = useRef(false);
  const [geo, setGeo] = useState<Geo | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [tick, setTick] = useState(0);
  const [legend, setLegend] = useState<Candle | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dataVersion, setDataVersion] = useState(0);

  // ------------------------------------------------------------ chart lifecycle
  useEffect(() => {
    const el = wrapRef.current!;
    const c = themeColors();
    const chart = createChart(el, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: c.bg }, textColor: c.text, fontSize: 11, panes: { separatorColor: c.border } },
      grid: { vertLines: { color: c.grid }, horzLines: { color: c.grid } },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: c.border },
      timeScale: { borderColor: c.border, timeVisible: true, secondsVisible: false, rightOffset: 8 },
    });
    chartRef.current = chart;
    chart.subscribeClick(() => {
      if (S().tool === 'cursor') S().set({ selectedDrawing: null });
    });
    chart.subscribeCrosshairMove((p) => {
      if (!p.time) return setLegend(null);
      const t = p.time as number;
      const b = barsRef.current;
      let lo = 0, hi = b.length - 1;
      while (lo <= hi) {
        const m = (lo + hi) >> 1;
        if (b[m].time === t) return setLegend(b[m]);
        if (b[m].time < t) lo = m + 1;
        else hi = m - 1;
      }
    });
    return () => {
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
      indRef.current.clear();
    };
  }, []);

  // theme & timezone
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const c = themeColors();
    chart.applyOptions({
      layout: { background: { type: ColorType.Solid, color: c.bg }, textColor: c.text, panes: { separatorColor: c.border } },
      grid: { vertLines: { color: c.grid }, horzLines: { color: c.grid } },
      rightPriceScale: { borderColor: c.border },
      timeScale: { borderColor: c.border, tickMarkFormatter: (t: Time, type: number) => fmtTick(t as number, type, tz) },
      localization: {
        timeFormatter: (t: Time) => {
          const p = zonedParts(t as number, tz);
          const d = `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
          return tfSec >= 86400 ? d : `${d} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
        },
        priceFormatter: (p: number) => p.toFixed(inst.pricePrecision),
      },
    });
    setTick((x) => x + 1);
  }, [theme, tz, tfSec, inst.pricePrecision]);

  // main series by chart type
  useEffect(() => {
    const chart = chartRef.current!;
    if (seriesRef.current) {
      markersRef.current?.detach();
      chart.removeSeries(seriesRef.current);
    }
    const opts = { priceFormat: { type: 'price' as const, precision: inst.pricePrecision, minMove: inst.tickSize } };
    let s: ISeriesApi<SeriesType>;
    switch (cfg.chartType) {
      case 'bars':
        s = chart.addSeries(BarSeries, { ...opts, upColor: '#26a69a', downColor: '#ef5350' });
        break;
      case 'line':
        s = chart.addSeries(LineSeries, { ...opts, color: '#2962ff', lineWidth: 2 });
        break;
      case 'area':
        s = chart.addSeries(AreaSeries, { ...opts, lineColor: '#2962ff', topColor: 'rgba(41,98,255,0.35)', bottomColor: 'rgba(41,98,255,0.02)' });
        break;
      default:
        s = chart.addSeries(CandlestickSeries, { ...opts, upColor: '#26a69a', downColor: '#ef5350', borderVisible: false, wickUpColor: '#26a69a', wickDownColor: '#ef5350' });
    }
    seriesRef.current = s;
    markersRef.current = createSeriesMarkers(s, []);
    priceLines.current = [];
    applyData(true);
    setGeo(new Geo(chart, s, barsRef.current, tfSec));
    setDataVersion((v) => v + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cfg.chartType, inst.symbol]);

  const transform = (bars: Candle[]) => {
    const src = cfg.chartType === 'heikin' ? heikinAshi(bars) : bars;
    if (cfg.chartType === 'line' || cfg.chartType === 'area') return src.map((b) => ({ time: b.time as UTCTimestamp, value: b.close }));
    return src.map((b) => ({ time: b.time as UTCTimestamp, open: b.open, high: b.high, low: b.low, close: b.close }));
  };

  const applyData = (fit = false) => {
    const s = seriesRef.current;
    if (!s) return;
    s.setData(transform(barsRef.current) as any);
    chartBars.set(cfg.id, barsRef.current);
    if (fit) {
      const n = barsRef.current.length;
      chartRef.current?.timeScale().setVisibleLogicalRange({ from: Math.max(0, n - 150), to: n + 8 });
    }
  };

  // ------------------------------------------------------------ data loading
  useEffect(() => {
    let cancelled = false;
    exhausted.current = false;
    setError(null);
    setLoading(true);
    barsRef.current = [];
    // indicator series still hold the previous dataset; clear them so the time scale
    // doesn't keep a union of old + new timestamps (squashes the new bars to one edge)
    for (const list of indRef.current.values()) for (const s of list) s.setData([]);
    applyData();
    loadDrawings(inst.symbol).catch(() => {});
    const load = async () => {
      try {
        if (isReplay) {
          const r = await get<{ history: Candle[] }>('/replay');
          if (cancelled) return;
          barsRef.current = r.history;
        } else {
          const r = await get<{ candles: Candle[]; source: string }>(`/candles?symbol=${encodeURIComponent(inst.symbol)}&tf=${tf}&limit=1000`);
          if (cancelled) return;
          barsRef.current = r.candles;
          if (!r.candles.length) setError('No data for this symbol/timeframe.');
        }
        applyData(true);
        setGeo(new Geo(chartRef.current!, seriesRef.current!, barsRef.current, tfSec));
        setDataVersion((v) => v + 1);
      } catch (e) {
        if (!cancelled) setError((e as Error).message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    load();

    const unsubs: (() => void)[] = [];
    const key = `${cfg.id}:${inst.symbol}:${tf}`;
    if (!isReplay) {
      socket.sendPersistent(`candles:${cfg.id}`, { t: 'sub_candles', key, symbol: inst.symbol, tf });
      unsubs.push(
        socket.on('candle', (m) => {
          if (m.key !== key) return;
          const c: Candle = m.c;
          const b = barsRef.current;
          if (!b.length) return;
          const last = b[b.length - 1];
          if (c.time < last.time) return;
          if (c.time === last.time) b[b.length - 1] = c;
          else b.push(c);
          const s = seriesRef.current;
          if (!s) return;
          const tr = transform(b.slice(-2));
          s.update(tr[tr.length - 1] as any);
          bump();
        }),
      );
    } else {
      unsubs.push(
        socket.on('replay_bars', (m) => {
          if (m.state.symbol !== inst.symbol) return;
          const b = barsRef.current;
          for (const c of m.bars as Candle[]) {
            if (b.length && c.time <= b[b.length - 1].time) continue;
            b.push(c);
          }
          const s = seriesRef.current;
          if (!s) return;
          if (cfg.chartType === 'heikin') applyData();
          else for (const c of m.bars as Candle[]) s.update(transform([c])[0] as any);
          bump(true);
        }),
      );
    }
    return () => {
      cancelled = true;
      for (const u of unsubs) u();
      if (!isReplay) socket.sendPersistent(`candles:${cfg.id}`, null), socket.send({ t: 'unsub_candles', key });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inst.symbol, tf, isReplay, isReplay ? replay!.id : '']);

  // throttle indicator recompute on live updates
  const bumpTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bump = (now = false) => {
    if (now) return setDataVersion((v) => v + 1);
    if (bumpTimer.current) return;
    bumpTimer.current = setTimeout(() => {
      bumpTimer.current = null;
      setDataVersion((v) => v + 1);
    }, 700);
  };

  // load older history when scrolling left
  useEffect(() => {
    const chart = chartRef.current!;
    const handler = (r: { from: number; to: number } | null) => {
      if (!r || isReplay || loadingMore.current || exhausted.current || !barsRef.current.length) return;
      if (r.from > 15) return;
      loadingMore.current = true;
      const first = barsRef.current[0].time;
      get<{ candles: Candle[] }>(`/candles?symbol=${encodeURIComponent(inst.symbol)}&tf=${tf}&limit=1000&to=${first - 1}`)
        .then((res) => {
          const older = res.candles.filter((c) => c.time < first);
          if (!older.length) {
            exhausted.current = true;
            return;
          }
          const range = chart.timeScale().getVisibleLogicalRange();
          barsRef.current = mergeCandles(older, barsRef.current);
          applyData();
          if (range) chart.timeScale().setVisibleLogicalRange({ from: range.from + older.length, to: range.to + older.length });
          setGeo(new Geo(chart, seriesRef.current!, barsRef.current, tfSec));
          setDataVersion((v) => v + 1);
        })
        .catch(() => (exhausted.current = true))
        .finally(() => (loadingMore.current = false));
    };
    chart.timeScale().subscribeVisibleLogicalRangeChange(handler as any);
    return () => chart.timeScale().unsubscribeVisibleLogicalRangeChange(handler as any);
  }, [inst.symbol, tf, isReplay, tfSec]);

  // keep geo's bar reference current
  useEffect(() => {
    if (chartRef.current && seriesRef.current) setGeo(new Geo(chartRef.current, seriesRef.current, barsRef.current, tfSec));
  }, [dataVersion, tfSec]);

  // ------------------------------------------------------------ indicators
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    for (const list of indRef.current.values()) for (const s of list) chart.removeSeries(s);
    indRef.current.clear();
    let pane = 1;
    cfg.indicators.forEach((ind, k) => {
      const meta = INDICATORS.find((m) => m.type === ind.type);
      if (!meta) return;
      const color = ind.color ?? INDICATOR_COLORS[k % INDICATOR_COLORS.length];
      const list: ISeriesApi<SeriesType>[] = [];
      const lineOpts = { lineWidth: 1 as const, priceLineVisible: false, lastValueVisible: true, crosshairMarkerVisible: false };
      if (ind.type === 'volume') {
        const s = chart.addSeries(HistogramSeries, { priceScaleId: 'vol', priceFormat: { type: 'volume' }, lastValueVisible: false, priceLineVisible: false });
        s.priceScale().applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
        list.push(s);
      } else if (meta.overlay) {
        for (const out of meta.outputs) list.push(chart.addSeries(LineSeries, { ...lineOpts, color: out === 'middle' ? color : out === 'value' ? color : `${color}aa`, lineStyle: out === 'middle' ? LineStyle.Dashed : LineStyle.Solid }));
      } else {
        const p = pane++;
        for (const out of meta.outputs) {
          if (out === 'histogram') list.push(chart.addSeries(HistogramSeries, { priceLineVisible: false, lastValueVisible: false }, p));
          else list.push(chart.addSeries(LineSeries, { ...lineOpts, color: out === 'signal' || out === 'd' ? '#ef5350' : color }, p));
        }
        if (ind.type === 'rsi' || ind.type === 'stoch') {
          list[0].createPriceLine({ price: ind.type === 'rsi' ? 70 : 80, color: '#787b86', lineStyle: LineStyle.Dashed, lineWidth: 1, axisLabelVisible: false, title: '' });
          list[0].createPriceLine({ price: ind.type === 'rsi' ? 30 : 20, color: '#787b86', lineStyle: LineStyle.Dashed, lineWidth: 1, axisLabelVisible: false, title: '' });
        }
        const panes = chart.panes();
        panes[p]?.setHeight(110);
      }
      indRef.current.set(ind.id, list);
    });
    setDataVersion((v) => v + 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(cfg.indicators), cfg.chartType, inst.symbol]);

  useEffect(() => {
    const bars = barsRef.current;
    if (!bars.length) return;
    for (const ind of cfg.indicators) {
      const list = indRef.current.get(ind.id);
      const meta = INDICATORS.find((m) => m.type === ind.type);
      if (!list || !meta) continue;
      const out = computeIndicator(ind.type, bars, { ...meta.defaults, ...ind.params });
      meta.outputs.forEach((name, i) => {
        const s = list[i];
        if (!s) return;
        const vals = out[name];
        if (ind.type === 'volume') {
          s.setData(bars.map((b) => ({ time: b.time as UTCTimestamp, value: b.volume, color: b.close >= b.open ? 'rgba(38,166,154,0.45)' : 'rgba(239,83,80,0.45)' })) as any);
        } else if (name === 'histogram') {
          s.setData(bars.map((b, j) => (vals[j] === null ? { time: b.time as UTCTimestamp } : { time: b.time as UTCTimestamp, value: vals[j], color: (vals[j] as number) >= 0 ? 'rgba(38,166,154,0.6)' : 'rgba(239,83,80,0.6)' })) as any);
        } else {
          s.setData(bars.map((b, j) => (vals[j] === null ? { time: b.time as UTCTimestamp } : { time: b.time as UTCTimestamp, value: vals[j] as number })) as any);
        }
      });
    }
  }, [dataVersion, JSON.stringify(cfg.indicators)]);

  // ------------------------------------------------------------ bid/ask lines
  useEffect(() => {
    const s = seriesRef.current;
    if (!s) return;
    for (const l of priceLines.current) s.removePriceLine(l);
    priceLines.current = [];
    if (!showBidAsk || !quote || isReplay) return;
    priceLines.current.push(
      s.createPriceLine({ price: quote.bid, color: 'rgba(239,83,80,0.55)', lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: false, title: '' }),
      s.createPriceLine({ price: quote.ask, color: 'rgba(38,166,154,0.55)', lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: false, title: '' }),
    );
  }, [quote?.bid, quote?.ask, showBidAsk, isReplay, dataVersion]);

  // ------------------------------------------------------------ trade markers
  useEffect(() => {
    const accId = effectiveAccountId();
    if (!accId) return;
    let cancelled = false;
    get<TradeRow[]>(`/trades?accountId=${accId}&symbol=${inst.symbol}&limit=80`)
      .then((trades) => {
        if (cancelled || !markersRef.current) return;
        const bars = barsRef.current;
        if (!bars.length) return;
        const first = bars[0].time;
        const lastT = bars[bars.length - 1].time;
        const ms: any[] = [];
        for (const t of trades) {
          const bt = bucketStart(Math.floor(t.openedAt), tfSec);
          if (bt >= first && bt <= lastT)
            ms.push({ time: bt as UTCTimestamp, position: t.side === 'long' ? 'belowBar' : 'aboveBar', shape: t.side === 'long' ? 'arrowUp' : 'arrowDown', color: t.side === 'long' ? '#26a69a' : '#ef5350', text: t.side === 'long' ? 'B' : 'S' });
          if (t.closedAt) {
            const ct = bucketStart(Math.floor(t.closedAt), tfSec);
            if (ct >= first && ct <= lastT) ms.push({ time: ct as UTCTimestamp, position: t.side === 'long' ? 'aboveBar' : 'belowBar', shape: 'circle', color: t.pnl >= 0 ? '#26a69a' : '#ef5350', text: `${t.pnl >= 0 ? '+' : ''}${t.pnl.toFixed(0)}` });
          }
        }
        ms.sort((a, b) => a.time - b.time);
        markersRef.current.setMarkers(ms);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [inst.symbol, tfSec, tradesVersion, dataVersion > 0, isReplay]);

  // ------------------------------------------------------------ overlay sizing & redraw
  useEffect(() => {
    let raf = 0;
    let lastKey = '';
    const loop = () => {
      const chart = chartRef.current;
      const s = seriesRef.current;
      if (chart && s) {
        const w = chart.timeScale().width();
        const h = chart.panes()[0]?.getHeight() ?? 0;
        const g = new Geo(chart, s, barsRef.current, tfSec);
        const key = g.key(w, h);
        if (key !== lastKey) {
          lastKey = key;
          setSize((p) => (p.w === w && p.h === h ? p : { w, h }));
          setTick((t) => t + 1);
        }
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [tfSec]);

  // ------------------------------------------------------------ registry for snapshots & bridge
  useEffect(() => {
    const h: ChartHandle = {
      id: cfg.id,
      symbol: inst.symbol,
      tf,
      capture: () => captureChart(chartRef.current!, svgRef.current, `${inst.display} · ${tf} · ${new Date().toISOString().slice(0, 16)}Z${isReplay ? ' · REPLAY' : ''}`),
      visibleRange: () => {
        const r = chartRef.current?.timeScale().getVisibleLogicalRange();
        const b = barsRef.current;
        if (!r || !b.length) return null;
        const g = new Geo(chartRef.current!, seriesRef.current!, b, tfSec);
        return { from: Math.round(g.timeOf(Math.max(0, r.from))), to: Math.round(g.timeOf(Math.min(b.length - 1, r.to))) };
      },
    };
    chartRegistry.set(cfg.id, h);
    return () => {
      chartRegistry.delete(cfg.id);
    };
  }, [cfg.id, inst.symbol, tf, isReplay, tfSec]);

  // ------------------------------------------------------------ render
  const drawings: Drawing[] = useMemo(() => {
    const user = drawingsAll ?? [];
    const coach: Drawing[] = annotations
      .filter((a) => a.symbol === inst.symbol)
      .map((a) => ({ id: a.id, symbol: a.symbol, type: a.type === 'zone' ? 'rect' : a.type === 'label' ? 'text' : (a.type as Drawing['type']), points: a.points, text: a.text, color: a.color, author: 'coach', createdAt: 0, locked: true }));
    return [...user, ...coach];
  }, [drawingsAll, annotations, inst.symbol]);

  const last = barsRef.current[barsRef.current.length - 1];
  const shown = legend ?? last;
  const prev = shown ? barsRef.current[barsRef.current.indexOf(shown) - 1] : undefined;
  const change = shown && prev ? (shown.close - prev.close) / prev.close : null;
  const phase = marketPhase(inst.session, Date.now() / 1000);

  return (
    <div
      className="relative h-full w-full"
      style={{ outline: active && layout > 1 ? '1px solid var(--accent)' : undefined, outlineOffset: -1 }}
      onPointerDownCapture={() => {
        if (S().activeChart !== index) S().set({ activeChart: index });
      }}
    >
      <div ref={wrapRef} className="absolute inset-0" />
      <Overlay geo={geo} width={size.w} height={size.h} tick={tick} inst={inst} tfSec={tfSec} drawings={drawings} account={account} svgRef={svgRef} />
      <div className="pointer-events-none absolute left-2 top-1 z-10 flex flex-wrap items-center gap-x-3 text-[12px]">
        <span className="font-semibold" style={{ color: 'var(--text)' }}>
          {inst.display} · {tf.toUpperCase()}
        </span>
        <span className="muted">{inst.name}</span>
        {isReplay && <span className="chip chip-warn">REPLAY</span>}
        {!isReplay && inst.market !== 'crypto' && phase !== 'open' && <span className="chip">{phase === 'closed' ? 'Market closed' : phase === 'pre' ? 'Pre-market' : 'After hours'}</span>}
        {quote?.synthSpread && !isReplay && <span className="chip" title="This feed has no bid/ask; a typical spread is simulated">synthetic spread</span>}
        {shown && (
          <span className="num muted">
            O <span style={{ color: 'var(--text)' }}>{shown.open.toFixed(inst.pricePrecision)}</span> H <span style={{ color: 'var(--text)' }}>{shown.high.toFixed(inst.pricePrecision)}</span> L{' '}
            <span style={{ color: 'var(--text)' }}>{shown.low.toFixed(inst.pricePrecision)}</span> C <span style={{ color: 'var(--text)' }}>{shown.close.toFixed(inst.pricePrecision)}</span>{' '}
            {change !== null && <span className={change >= 0 ? 'up' : 'down'}>{fmtPct(change, 2, true)}</span>}
          </span>
        )}
      </div>
      {cfg.indicators.length > 0 && (
        <div className="absolute left-2 top-6 z-10 flex flex-col gap-0.5 text-[11px]">
          {cfg.indicators.map((i) => (
            <span key={i.id} className="muted group flex items-center gap-1">
              {INDICATORS.find((m) => m.type === i.type)?.name.split(' (')[0]} {Object.values(i.params).join(', ')}
              <button
                className="icon-btn hidden px-1 py-0 group-hover:inline"
                title="Remove indicator"
                onClick={() => updateChart(index, { indicators: cfg.indicators.filter((x) => x.id !== i.id) })}
              >
                ✕
              </button>
            </span>
          ))}
        </div>
      )}
      {loading && <div className="muted absolute left-1/2 top-1/2 z-10 -translate-x-1/2">Loading {inst.display}…</div>}
      {error && (
        <div className="absolute left-1/2 top-1/2 z-10 -translate-x-1/2 text-center">
          <div className="down">{error}</div>
          <div className="muted mt-1 text-[11px]">Try another timeframe — free sources limit intraday history for forex & stocks.</div>
        </div>
      )}
      <button
        className="btn absolute bottom-8 right-16 z-10 text-[11px]"
        style={{ background: 'var(--panel)' }}
        title="Scroll to the latest bar"
        onClick={() => {
          chartRef.current?.timeScale().scrollToRealTime();
          toastOnce();
        }}
      >
        ⇥
      </button>
    </div>
  );
}

let toasted = false;
function toastOnce() {
  if (toasted) return;
  toasted = true;
  toast('Tip: Alt+H horizontal line · Alt+T trendline · Alt+F fib · Alt+L long position · Esc cancels.', 'info');
}
