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
import { get, post, socket } from '../lib/api';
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

const INDICATOR_COLORS = ['#f5b83d', '#5b8cff', '#ec6fa8', '#39c5d8', '#9bd15a', '#ff8a4c', '#b08cff'];

function themeColors() {
  const cs = getComputedStyle(document.documentElement);
  const v = (n: string) => cs.getPropertyValue(n).trim();
  return { bg: v('--panel'), text: v('--muted'), grid: v('--grid'), border: v('--border'), up: v('--up'), down: v('--down'), accent: v('--accent') };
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
      layout: { background: { type: ColorType.Solid, color: c.bg }, textColor: c.text, fontSize: 11, fontFamily: "Inter, -apple-system, 'Segoe UI', sans-serif", attributionLogo: false, panes: { separatorColor: c.border, separatorHoverColor: c.grid } },
      grid: { vertLines: { color: c.grid }, horzLines: { color: c.grid } },
      crosshair: { mode: CrosshairMode.Normal, vertLine: { color: c.text, width: 1, style: LineStyle.Dashed, labelBackgroundColor: '#3a404c' }, horzLine: { color: c.text, width: 1, style: LineStyle.Dashed, labelBackgroundColor: '#3a404c' } },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.12, bottom: 0.12 } },
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false, rightOffset: 8 },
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
      rightPriceScale: { borderVisible: false },
      timeScale: { borderVisible: false, tickMarkFormatter: (t: Time, type: number) => fmtTick(t as number, type, tz) },
      localization: {
        timeFormatter: (t: Time) => {
          const p = zonedParts(t as number, tz);
          const d = `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
          return tfSec >= 86400 ? d : `${d} ${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
        },
        priceFormatter: (p: number) => p.toFixed(inst.pricePrecision),
      },
    });
    const sr = seriesRef.current;
    if (sr && (cfg.chartType === 'candles' || cfg.chartType === 'heikin')) sr.applyOptions({ upColor: c.up, downColor: c.down, wickUpColor: c.up, wickDownColor: c.down } as any);
    else if (sr && cfg.chartType === 'bars') sr.applyOptions({ upColor: c.up, downColor: c.down } as any);
    setTick((x) => x + 1);
  }, [theme, tz, tfSec, inst.pricePrecision]);

  // main series by chart type
  useEffect(() => {
    const chart = chartRef.current!;
    if (seriesRef.current) {
      markersRef.current?.detach();
      chart.removeSeries(seriesRef.current);
    }
    const opts = { priceFormat: { type: 'price' as const, precision: inst.pricePrecision, minMove: inst.tickSize }, priceLineStyle: LineStyle.Dotted };
    const tc = themeColors();
    let s: ISeriesApi<SeriesType>;
    switch (cfg.chartType) {
      case 'bars':
        s = chart.addSeries(BarSeries, { ...opts, upColor: tc.up, downColor: tc.down, thinBars: false });
        break;
      case 'line':
        s = chart.addSeries(LineSeries, { ...opts, color: tc.accent, lineWidth: 2 });
        break;
      case 'area':
        s = chart.addSeries(AreaSeries, { ...opts, lineColor: tc.accent, lineWidth: 2, topColor: 'rgba(91,140,255,0.28)', bottomColor: 'rgba(91,140,255,0)' });
        break;
      default:
        s = chart.addSeries(CandlestickSeries, { ...opts, upColor: tc.up, downColor: tc.down, borderVisible: false, wickUpColor: tc.up, wickDownColor: tc.down });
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
          // retry: the server may be restarting (tsx watch) or a provider may be failing over
          let r: { candles: Candle[]; source: string } | undefined;
          for (let attempt = 0; ; attempt++) {
            try {
              r = await get<{ candles: Candle[]; source: string }>(`/candles?symbol=${encodeURIComponent(inst.symbol)}&tf=${tf}&limit=1000`);
              break;
            } catch (err) {
              if (cancelled || attempt >= 5) throw err;
              await new Promise((res) => setTimeout(res, 1000 * 2 ** attempt));
            }
          }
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
          else list.push(chart.addSeries(LineSeries, { ...lineOpts, color: out === 'signal' || out === 'd' ? '#f2545b' : color }, p));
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
          s.setData(bars.map((b) => ({ time: b.time as UTCTimestamp, value: b.volume, color: b.close >= b.open ? 'rgba(43,196,138,0.35)' : 'rgba(242,84,91,0.35)' })) as any);
        } else if (name === 'histogram') {
          s.setData(bars.map((b, j) => (vals[j] === null ? { time: b.time as UTCTimestamp } : { time: b.time as UTCTimestamp, value: vals[j], color: (vals[j] as number) >= 0 ? 'rgba(43,196,138,0.6)' : 'rgba(242,84,91,0.6)' })) as any);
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
            ms.push({ time: bt as UTCTimestamp, position: t.side === 'long' ? 'belowBar' : 'aboveBar', shape: t.side === 'long' ? 'arrowUp' : 'arrowDown', color: t.side === 'long' ? '#2bc48a' : '#f2545b', text: t.side === 'long' ? 'B' : 'S' });
          if (t.closedAt) {
            const ct = bucketStart(Math.floor(t.closedAt), tfSec);
            if (ct >= first && ct <= lastT) ms.push({ time: ct as UTCTimestamp, position: t.side === 'long' ? 'aboveBar' : 'belowBar', shape: 'circle', color: t.pnl >= 0 ? '#2bc48a' : '#f2545b', text: `${t.pnl >= 0 ? '+' : ''}${t.pnl.toFixed(0)}` });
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
    void coach;
    return user;
  }, [drawingsAll, annotations, inst.symbol]);

  const last = barsRef.current[barsRef.current.length - 1];
  const shown = legend ?? last;
  const prev = shown ? barsRef.current[barsRef.current.indexOf(shown) - 1] : undefined;
  const change = shown && prev ? (shown.close - prev.close) / prev.close : null;
  const phase = marketPhase(inst.session, Date.now() / 1000);

  return (
    <div
      className="relative h-full w-full"
      style={{ boxShadow: active && layout > 1 ? 'inset 0 0 0 1px color-mix(in srgb, var(--accent) 55%, transparent)' : undefined }}
      onPointerDownCapture={() => {
        if (S().activeChart !== index) S().set({ activeChart: index });
      }}
    >
      <div ref={wrapRef} className="absolute inset-0" />
      <Overlay geo={geo} width={size.w} height={size.h} tick={tick} inst={inst} tfSec={tfSec} drawings={drawings} visibleProfile={!!cfg.visibleProfile} account={account} svgRef={svgRef} />
      <button className="absolute right-16 top-2 z-10 chip" title="Create a one-shot price crossing alert" onClick={() => {
        const value = Number(window.prompt(`Alert price for ${inst.symbol}`, String(quote?.last ?? last?.close ?? '')));
        if (!(value > 0)) return;
        const current = quote?.last ?? last?.close;
        const direction = current !== undefined && value < current ? 'down' : 'up';
        post('/price-alerts', { symbol: inst.symbol, price: value, direction }).then(() => toast(`Alert set: ${inst.symbol} crosses ${direction} ${value}`, 'success')).catch((e) => toast(e.message, 'error'));
      }}>＋ Alert</button>
      <div className="pointer-events-none absolute left-3 top-2.5 z-10 flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[13px] font-semibold tracking-tight" style={{ color: 'var(--text)' }}>
            {inst.display}
          </span>
          <span className="chip">{tf.toUpperCase()}</span>
          <span className="faint text-[12px]">{inst.name}</span>
          {isReplay && <span className="chip chip-warn">Replay</span>}
          {!isReplay && inst.market !== 'crypto' && phase !== 'open' && (
            <span className="chip">
              <span className="dot" style={{ background: 'var(--faint)' }} />
              {phase === 'closed' ? 'Market closed' : phase === 'pre' ? 'Pre-market' : 'After hours'}
            </span>
          )}
          {!isReplay && (inst.market === 'crypto' || phase === 'open') && (
            <span className="chip chip-up">
              <span className="dot live" style={{ background: 'var(--up)', color: 'var(--up)' }} />
              Live
            </span>
          )}
          {quote?.delayedSec && !isReplay && (
            <span className="chip chip-down" title={`No free real-time source for this market: prices are ${Math.round(quote.delayedSec / 60)} min behind the exchange`}>
              DELAYED ~{Math.max(1, Math.round(quote.delayedSec / 60))} min
            </span>
          )}
          {quote?.synthSpread && !isReplay && (
            <span className="chip" title="This feed has no bid/ask; the spread shown is indicative, not a real quote">
              indicative spread
            </span>
          )}
        </div>
        {shown && (
          <div className="num flex items-center gap-2.5 text-[11.5px]">
            {(
              [
                ['O', shown.open],
                ['H', shown.high],
                ['L', shown.low],
                ['C', shown.close],
              ] as const
            ).map(([k, v]) => (
              <span key={k}>
                <span className="faint mr-1">{k}</span>
                <span style={{ color: 'var(--text2)' }}>{v.toFixed(inst.pricePrecision)}</span>
              </span>
            ))}
            {change !== null && <span className={change >= 0 ? 'up' : 'down'}>{fmtPct(change, 2, true)}</span>}
          </div>
        )}
        {cfg.indicators.length > 0 && (
          <div className="pointer-events-auto flex flex-col gap-0.5 text-[11px]">
            {cfg.indicators.map((i, k) => (
              <span key={i.id} className="muted group flex items-center gap-1.5">
                <span className="dot" style={{ background: i.type === 'volume' ? 'var(--faint)' : (i.color ?? INDICATOR_COLORS[k % INDICATOR_COLORS.length]) }} />
                {INDICATORS.find((m) => m.type === i.type)?.name.split(' (')[0]} <span className="faint">{Object.values(i.params).join(' · ')}</span>
                <button
                  className="icon-btn invisible px-1 py-0 text-[10px] group-hover:visible"
                  title="Remove indicator"
                  onClick={() => updateChart(index, { indicators: cfg.indicators.filter((x) => x.id !== i.id) })}
                >
                  ✕
                </button>
              </span>
            ))}
          </div>
        )}
      </div>
      {loading && (
        <div className="muted absolute left-1/2 top-1/2 z-10 flex -translate-x-1/2 items-center gap-2">
          <span className="dot live animate-pulse" style={{ background: 'var(--accent)', color: 'var(--accent)' }} />
          Loading {inst.display}
        </div>
      )}
      {error && (
        <div className="absolute left-1/2 top-1/2 z-10 -translate-x-1/2 text-center">
          <div className="down">{error}</div>
          <div className="muted mt-1 text-[11px]">Try another timeframe — free sources limit intraday history for forex & stocks.</div>
        </div>
      )}
      <button
        className="icon-btn absolute bottom-9 right-[72px] z-10"
        style={{ background: 'var(--panel2)', boxShadow: 'var(--shadow)' }}
        title="Jump to the latest bar"
        onClick={() => {
          chartRef.current?.timeScale().scrollToRealTime();
          toastOnce();
        }}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
          <path d="M5 12h12M13 6l6 6-6 6M21 4v16" />
        </svg>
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
