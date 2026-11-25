import type { MarketHub } from '@trader/data';
import { type Candle, resolveInstrument, tfSeconds, uid } from '@trader/shared';
import type { BrokerManager } from './brokers.ts';
import type { Bus } from './bus.ts';
import * as repo from './repo.ts';

export interface ReplayState {
  id: string;
  symbol: string;
  tf: string;
  index: number;
  total: number;
  cursorTime: number;
  startTime: number;
  playing: boolean;
  speed: number;
  barsAdvanced: number;
  ended: boolean;
  /** how fills inside each bar are simulated: real lower-timeframe bars, or a generated O→H/L→C path */
  intrabar?: { tf: string; realBars: number; syntheticBars: number };
}

const WARMUP = 300;
const FORWARD = 3000;
const PREFETCH_BARS = 60;

/** lower timeframe used to drive fills inside a replay bar (≤ ~300 sub-bars per bar) */
function subTfFor(tf: string): string | null {
  const sec = tfSeconds(tf);
  if (sec <= 60) return null;
  if (sec <= 4 * 3600) return '1m';
  if (sec <= 86400) return '5m';
  return '1h';
}

export class ReplayManager {
  private bars: Candle[] = [];
  private state: ReplayState | null = null;
  private timer: NodeJS.Timeout | null = null;
  private sub = new Map<number, Candle[]>();
  private subUntil = -1; // last bar index whose sub-bars were requested
  private subLoading: Promise<void> | null = null;

  constructor(
    private hub: MarketHub,
    private brokers: BrokerManager,
    private bus: Bus,
  ) {
    const saved = repo.kvGet<{ symbol: string; tf: string; cursorTime: number; speed: number } | null>('replay', null);
    if (saved) this.restore = saved;
  }

  /** last session, offered to resume after a restart */
  restore: { symbol: string; tf: string; cursorTime: number; speed: number } | null = null;

  get current() {
    return this.state;
  }

  async start(symbol: string, tf: string, fromIso: string | number, speed = 2) {
    this.pause();
    const inst = resolveInstrument(symbol);
    const tfSec = tfSeconds(tf);
    const from = typeof fromIso === 'number' ? fromIso : Math.floor(Date.parse(fromIso) / 1000);
    if (!Number.isFinite(from)) throw new Error('Invalid start date');
    if (from > Date.now() / 1000 - tfSec * 5) throw new Error('Start date must be in the past');
    const [before, after] = await Promise.all([
      this.hub.getCandles(inst.symbol, tf, { to: from - 1, limit: WARMUP }),
      this.hub.getCandles(inst.symbol, tf, { from, limit: FORWARD }),
    ]);
    const map = new Map<number, Candle>();
    for (const c of [...before.candles, ...after.candles]) map.set(c.time, c);
    const bars = [...map.values()].sort((a, b) => a.time - b.time);
    // never reveal the still-forming live bar
    const nowBucket = Math.floor(Date.now() / 1000 / tfSec) * tfSec;
    while (bars.length && bars[bars.length - 1].time >= nowBucket) bars.pop();
    const index = bars.findIndex((b) => b.time >= from) - 1;
    if (bars.length < 10 || index < 0 || index >= bars.length - 1)
      throw new Error(`Not enough history for ${inst.display} ${tf} around that date (data source limits intraday history — try a later date or the 1d timeframe).`);

    // close any previous replay positions
    const broker = this.brokers.get(this.brokers.replayAccountId());
    broker.flatten('replay_end');
    broker.quotes.clear();
    broker.setTime(bars[index].time + tfSec);
    const last = bars[index];
    broker.onQuote({ symbol: inst.symbol, bid: last.close - inst.defaultSpread / 2, ask: last.close + inst.defaultSpread / 2, last: last.close, time: last.time + tfSec - 1, kind: 'path' });

    this.bars = bars;
    this.state = {
      id: uid('rp_'),
      symbol: inst.symbol,
      tf,
      index,
      total: bars.length,
      cursorTime: bars[index].time,
      startTime: bars[index].time,
      playing: false,
      speed,
      barsAdvanced: 0,
      ended: false,
      intrabar: { tf: subTfFor(tf) ?? tf, realBars: 0, syntheticBars: 0 },
    };
    this.sub.clear();
    this.subUntil = index;
    this.subLoading = null;
    await this.prefetchSub().catch(() => {});
    this.save();
    this.broadcast();
    this.brokers.markDirty(broker.account.id);
    return { state: this.state, history: bars.slice(0, index + 1) };
  }

  /** load real lower-timeframe bars for the next PREFETCH_BARS bars (async, ahead of the cursor) */
  private prefetchSub(): Promise<void> {
    if (this.subLoading) return this.subLoading;
    const s = this.state;
    const subTf = s && subTfFor(s.tf);
    if (!s || !subTf) return Promise.resolve();
    const i0 = this.subUntil + 1;
    const i1 = Math.min(this.bars.length - 1, i0 + PREFETCH_BARS - 1);
    if (i0 > i1) return Promise.resolve();
    const tfSec = tfSeconds(s.tf);
    const from = this.bars[i0].time;
    const to = this.bars[i1].time + tfSec - 1;
    const id = s.id;
    this.subLoading = (async () => {
      try {
        const per = Math.ceil(tfSec / tfSeconds(subTf));
        const r = await this.hub.getCandles(s.symbol, subTf, { from, to, limit: per * (i1 - i0 + 1) + per });
        if (this.state?.id !== id) return;
        let j = i0;
        for (const c of r.candles) {
          while (j < i1 && c.time >= this.bars[j + 1].time) j++;
          const b = this.bars[j];
          if (c.time < b.time || c.time >= b.time + tfSec) continue;
          const list = this.sub.get(b.time) ?? [];
          list.push(c);
          this.sub.set(b.time, list);
        }
        this.subUntil = i1;
      } catch {
        // no lower-timeframe history here: these bars use the generated path (counted in state.intrabar)
        if (this.state?.id === id) this.subUntil = i1;
      } finally {
        this.subLoading = null;
      }
    })();
    return this.subLoading;
  }

  history() {
    if (!this.state) return [];
    return this.bars.slice(0, this.state.index + 1);
  }

  step(n = 1) {
    const s = this.state;
    if (!s) throw new Error('No replay running');
    const broker = this.brokers.get(this.brokers.replayAccountId());
    const tfSec = tfSeconds(s.tf);
    const out: Candle[] = [];
    for (let i = 0; i < n; i++) {
      if (s.index + 1 >= this.bars.length) {
        s.ended = true;
        this.pause();
        this.bus.broadcast({ t: 'event', accountId: broker.account.id, e: { type: 'notice', level: 'info', message: 'Replay reached the end of the loaded data.' } });
        break;
      }
      s.index++;
      const bar = this.bars[s.index];
      const subs = this.sub.get(bar.time);
      const subTf = subTfFor(s.tf);
      if (subs?.length && subTf) {
        // real intrabar order of events: feed the actual lower-timeframe bars
        const subSec = tfSeconds(subTf);
        for (const sb of subs) broker.onBar(s.symbol, sb, subSec);
        if (s.intrabar) s.intrabar.realBars++;
      } else {
        broker.onBar(s.symbol, bar, tfSec);
        if (s.intrabar) s.intrabar.syntheticBars++;
      }
      this.sub.delete(bar.time);
      s.cursorTime = bar.time;
      s.barsAdvanced++;
      out.push(bar);
    }
    if (this.subUntil - s.index < PREFETCH_BARS / 2) this.prefetchSub().catch(() => {});
    if (out.length) this.bus.broadcast({ t: 'replay_bars', id: s.id, bars: out, state: s });
    this.saveSoon();
    return s;
  }

  /** jump forward to a time, processing every bar on the way */
  jump(toIso: string | number) {
    const s = this.state;
    if (!s) throw new Error('No replay running');
    const to = typeof toIso === 'number' ? toIso : Math.floor(Date.parse(toIso) / 1000);
    if (to <= s.cursorTime) throw new Error('Replay can only jump forward (restart to go back).');
    let n = 0;
    while (s.index + 1 + n < this.bars.length && this.bars[s.index + 1 + n].time <= to) n++;
    return this.step(Math.max(n, 1));
  }

  play(speed?: number) {
    const s = this.state;
    if (!s) throw new Error('No replay running');
    if (speed) s.speed = Math.min(Math.max(speed, 0.25), 50);
    this.pauseTimer();
    s.playing = true;
    const interval = 1000 / s.speed;
    this.timer = setInterval(() => {
      try {
        this.step(1);
      } catch {
        this.pause();
      }
    }, interval);
    this.broadcast();
    return s;
  }

  setSpeed(speed: number) {
    const s = this.state;
    if (!s) throw new Error('No replay running');
    s.speed = Math.min(Math.max(speed, 0.25), 50);
    if (s.playing) this.play();
    else this.broadcast();
    return s;
  }

  private pauseTimer() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  pause() {
    this.pauseTimer();
    if (this.state) {
      this.state.playing = false;
      this.broadcast();
    }
    return this.state;
  }

  stop() {
    this.pause();
    const broker = this.brokers.get(this.brokers.replayAccountId());
    broker.flatten('replay_end');
    this.brokers.markDirty(broker.account.id);
    this.state = null;
    this.bars = [];
    repo.kvSet('replay', null);
    this.restore = null;
    this.bus.broadcast({ t: 'replay_state', state: null });
  }

  private broadcast() {
    this.bus.broadcast({ t: 'replay_state', state: this.state });
  }

  private saveTimer: NodeJS.Timeout | null = null;
  private saveSoon() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save();
    }, 1000);
  }
  private save() {
    if (this.state) repo.kvSet('replay', { symbol: this.state.symbol, tf: this.state.tf, cursorTime: this.state.cursorTime, speed: this.state.speed });
  }
}
