import { Worker } from 'node:worker_threads';
import { allStrategies, type BacktestConfig, gridFromSpecs, loadHistory, type Objective, OBJECTIVES, type Params, type SearchSpace, spaceSize } from '@trader/backtest';
import type { MarketHub } from '@trader/data';
import { type Candle, isValidTf, resolveInstrument, tfSeconds } from '@trader/shared';
import { STRATEGY_DIR } from './paths.ts';

export interface BacktestJob {
  mode: 'backtest' | 'optimize' | 'walkforward';
  strategy: string;
  strategyDir: string;
  symbol: string;
  tf: string;
  params: Params;
  config: BacktestConfig;
  candles: Candle[];
  magnifier?: Candle[];
  audit?: boolean;
  space?: SearchSpace;
  objective?: Objective;
  minTrades?: number;
  maxDrawdown?: number;
  maxTrials?: number;
  folds?: number;
  oosFraction?: number;
  anchored?: boolean;
}

export interface BacktestRequest {
  mode?: BacktestJob['mode'];
  strategy: string;
  symbol: string;
  tf?: string;
  from?: number;
  to?: number;
  params?: Params;
  config?: Omit<BacktestConfig, 'magnifier' | 'tradeFrom' | 'fast'>;
  magnify?: string;
  audit?: boolean;
  /** parameters to search (each over its min/max/step); others stay at `params` */
  optimize?: string[];
  objective?: Objective;
  minTrades?: number;
  maxDrawdown?: number;
  maxTrials?: number;
  folds?: number;
  oosFraction?: number;
  anchored?: boolean;
}

export class BacktestService {
  private running = 0;
  constructor(
    private hub: MarketHub,
    private onProgress: (id: string, p: { done: number; total: number }) => void = () => {},
  ) {}

  async strategies() {
    const { strategies, errors } = await allStrategies(STRATEGY_DIR);
    return {
      dir: STRATEGY_DIR,
      errors,
      objectives: OBJECTIVES,
      strategies: strategies.map((s) => ({ name: s.name, description: s.description, builtin: !!(s as any).builtin, params: s.params })),
    };
  }

  async run(req: BacktestRequest, id = String(Date.now())) {
    const mode = req.mode ?? 'backtest';
    const tf = req.tf ?? '1d';
    if (!req.strategy || !req.symbol) throw new Error('strategy and symbol required');
    if (!isValidTf(tf)) throw new Error(`invalid timeframe ${tf}`);
    if (this.running >= 2) throw new Error('two backtests are already running — wait for one to finish');
    const inst = resolveInstrument(req.symbol);
    const fetch = (s: string, t: string, r: { from?: number; to?: number; limit?: number }) => this.hub.getCandles(s, t, r);
    const { candles, sources } = await loadHistory(fetch, inst.symbol, tf, { from: req.from, to: req.to, limit: req.from === undefined ? 5000 : undefined });
    if (candles.length < 50) throw new Error(`only ${candles.length} ${tf} bars of ${inst.display} available — choose a longer range or a higher timeframe`);
    let magnifier: Candle[] | undefined;
    if (req.magnify) {
      if (!(tfSeconds(req.magnify) < tfSeconds(tf))) throw new Error('the magnifier timeframe must be lower than the test timeframe');
      magnifier = (await loadHistory(fetch, inst.symbol, req.magnify, { from: candles[0].time, to: candles[candles.length - 1].time + tfSeconds(tf) })).candles;
    }
    let space: SearchSpace | undefined;
    if (mode !== 'backtest') {
      const { strategies } = await allStrategies(STRATEGY_DIR);
      const s = strategies.find((x) => x.name === req.strategy);
      if (!s) throw new Error(`unknown strategy ${req.strategy}`);
      space = gridFromSpecs(s, req.optimize?.length ? req.optimize : undefined, Object.fromEntries(Object.entries(req.params ?? {}).filter(([k]) => !req.optimize?.includes(k))));
    }
    const job: BacktestJob = {
      mode,
      strategy: req.strategy,
      strategyDir: STRATEGY_DIR,
      symbol: inst.symbol,
      tf,
      params: req.params ?? {},
      config: req.config ?? {},
      candles,
      magnifier,
      audit: req.audit,
      space,
      objective: req.objective,
      minTrades: req.minTrades,
      maxDrawdown: req.maxDrawdown,
      maxTrials: Math.min(req.maxTrials ?? 1000, 5000),
      folds: req.folds,
      oosFraction: req.oosFraction,
      anchored: req.anchored,
    };
    this.running++;
    try {
      const out = await new Promise<any>((resolve, reject) => {
        const w = new Worker(new URL('./backtest-worker.ts', import.meta.url), { workerData: job, execArgv: ['--import', 'tsx'] });
        const timer = setTimeout(() => {
          w.terminate();
          reject(new Error('backtest timed out after 10 minutes — narrow the grid or the date range'));
        }, 600_000);
        w.on('message', (m) => {
          if (m.progress) this.onProgress(id, m.progress);
          else if (m.done) {
            clearTimeout(timer);
            resolve(m.done);
            w.terminate();
          } else if (m.error) {
            clearTimeout(timer);
            reject(new Error(m.error));
            w.terminate();
          }
        });
        w.on('error', (e) => {
          clearTimeout(timer);
          reject(e);
        });
      });
      return { id, sources, bars: candles.length, gridSize: space ? spaceSize(space) : undefined, candles: mode === 'backtest' ? candles : undefined, ...out };
    } finally {
      this.running--;
    }
  }
}
