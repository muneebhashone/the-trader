import type { Candle } from './types.ts';

export interface VolumeProfile {
  from: number;
  to: number;
  low: number;
  high: number;
  binSize: number;
  bins: { price: number; lo: number; hi: number; volume: number }[];
  poc: number;
  vah: number;
  val: number;
  /** high-volume nodes (acceptance) and low-volume nodes (rejection / fast travel), strongest first */
  hvn: number[];
  lvn: number[];
  totalVolume: number;
}

/** Fixed-range volume profile. Each candle's volume is spread evenly across its high-low range. */
export function volumeProfile(candles: Candle[], nBins = 60, valueAreaPct = 0.7): VolumeProfile {
  if (!candles.length) throw new Error('no candles for profile');
  const high = Math.max(...candles.map((c) => c.high));
  const low = Math.min(...candles.map((c) => c.low));
  const binSize = (high - low) / nBins || 1;
  const vol = new Array(nBins).fill(0);
  for (const c of candles) {
    const v = c.volume || 0;
    if (!v) continue;
    const r = c.high - c.low;
    if (r <= 0) {
      vol[Math.min(nBins - 1, Math.floor((c.close - low) / binSize))] += v;
      continue;
    }
    const b0 = Math.max(0, Math.floor((c.low - low) / binSize));
    const b1 = Math.min(nBins - 1, Math.floor((c.high - low) / binSize));
    for (let b = b0; b <= b1; b++) {
      const lo = low + b * binSize;
      const hi = lo + binSize;
      const overlap = Math.min(hi, c.high) - Math.max(lo, c.low);
      if (overlap > 0) vol[b] += (v * overlap) / r;
    }
  }
  const total = vol.reduce((a, b) => a + b, 0);
  if (!total) throw new Error('no volume in range (this symbol may not report volume)');
  const pocIdx = vol.indexOf(Math.max(...vol));
  let a = pocIdx;
  let b = pocIdx;
  let acc = vol[pocIdx];
  while (acc < total * valueAreaPct && (a > 0 || b < nBins - 1)) {
    const down = a > 0 ? vol[a - 1] : -1;
    const up = b < nBins - 1 ? vol[b + 1] : -1;
    if (up >= down) acc += vol[++b];
    else acc += vol[--a];
  }
  const mid = (i: number) => low + (i + 0.5) * binSize;
  // smoothed profile for node detection
  const sm = vol.map((_, i) => {
    let s = 0;
    let n = 0;
    for (let j = i - 2; j <= i + 2; j++) if (j >= 0 && j < nBins) { s += vol[j]; n++; }
    return s / n;
  });
  const hvn: { i: number; v: number }[] = [];
  const lvn: { i: number; v: number }[] = [];
  for (let i = 2; i < nBins - 2; i++) {
    if (sm[i] >= sm[i - 1] && sm[i] >= sm[i + 1] && sm[i] >= sm[i - 2] && sm[i] >= sm[i + 2]) hvn.push({ i, v: sm[i] });
    if (sm[i] <= sm[i - 1] && sm[i] <= sm[i + 1] && sm[i] <= sm[i - 2] && sm[i] <= sm[i + 2]) lvn.push({ i, v: sm[i] });
  }
  const avg = total / nBins;
  return {
    from: candles[0].time,
    to: candles[candles.length - 1].time,
    low,
    high,
    binSize,
    bins: vol.map((v, i) => ({ price: mid(i), lo: low + i * binSize, hi: low + (i + 1) * binSize, volume: v })),
    poc: mid(pocIdx),
    vah: low + (b + 1) * binSize,
    val: low + a * binSize,
    hvn: hvn.filter((x) => x.v > avg).sort((p, q) => q.v - p.v).slice(0, 5).map((x) => mid(x.i)),
    lvn: lvn.filter((x) => x.v < avg * 0.6).sort((p, q) => p.v - q.v).slice(0, 5).map((x) => mid(x.i)),
    totalVolume: total,
  };
}
