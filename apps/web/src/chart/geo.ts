import type { IChartApi, ISeriesApi, SeriesType, Logical } from 'lightweight-charts';
import type { Candle } from '@trader/shared';

/** Maps (time, price) <-> pixel coordinates, including times between/after bars. */
export class Geo {
  constructor(
    public chart: IChartApi,
    public series: ISeriesApi<SeriesType>,
    public bars: Candle[],
    public tfSec: number,
  ) {}

  logicalOf(t: number): number {
    const b = this.bars;
    if (!b.length) return 0;
    if (t <= b[0].time) return (t - b[0].time) / this.tfSec;
    const last = b.length - 1;
    if (t >= b[last].time) return last + (t - b[last].time) / this.tfSec;
    let lo = 0;
    let hi = last;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (b[mid].time <= t) lo = mid;
      else hi = mid;
    }
    const span = b[hi].time - b[lo].time || this.tfSec;
    return lo + (t - b[lo].time) / span;
  }

  timeOf(logical: number): number {
    const b = this.bars;
    if (!b.length) return 0;
    const last = b.length - 1;
    if (logical <= 0) return b[0].time + logical * this.tfSec;
    if (logical >= last) return b[last].time + (logical - last) * this.tfSec;
    const i = Math.floor(logical);
    const f = logical - i;
    return b[i].time + f * (b[i + 1].time - b[i].time);
  }

  x(t: number): number {
    const c = this.chart.timeScale().logicalToCoordinate(this.logicalOf(t) as Logical);
    return c ?? -9999;
  }

  t(x: number): number {
    const l = this.chart.timeScale().coordinateToLogical(x);
    return Math.round(this.timeOf(l ?? 0));
  }

  y(p: number): number {
    const c = this.series.priceToCoordinate(p);
    return c ?? -9999;
  }

  p(y: number): number {
    return (this.series.coordinateToPrice(y) as number | null) ?? 0;
  }

  /** nearest bar to a time */
  barAt(t: number): Candle | undefined {
    const l = Math.round(this.logicalOf(t));
    return this.bars[Math.max(0, Math.min(this.bars.length - 1, l))];
  }

  /** snap a price to the nearest OHLC value of the bar under x (magnet) */
  magnet(x: number, y: number, radiusPx = 18): { t: number; p: number } {
    const t = this.t(x);
    const bar = this.barAt(t);
    const p = this.p(y);
    if (!bar) return { t, p };
    let best = p;
    let bestD = radiusPx;
    for (const v of [bar.open, bar.high, bar.low, bar.close]) {
      const d = Math.abs(this.y(v) - y);
      if (d < bestD) {
        bestD = d;
        best = v;
      }
    }
    return { t: bestD < radiusPx ? bar.time : t, p: best };
  }

  key(width: number, height: number): string {
    const r = this.chart.timeScale().getVisibleLogicalRange();
    const a = this.series.coordinateToPrice(0);
    const b = this.series.coordinateToPrice(height);
    return `${r?.from.toFixed(3)}|${r?.to.toFixed(3)}|${a}|${b}|${width}|${height}|${this.bars.length}`;
  }
}
