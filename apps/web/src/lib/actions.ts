import type { AlgoOrder, AlgoRequest } from '@trader/shared';
import { type OrderRequest, resolveInstrument } from '@trader/shared';
import { get, post } from './api';
import { S, activeChartCfg, effectiveAccountId, savePrefsSoon, toast, updateChart } from './store';
import { usdPerQuote } from './money';
import type { ReplayState } from './types';

/** Place an order on the effective account (replay account during replay) and log it for lesson checks. */
export async function placeOrder(req: OrderRequest) {
  const s = S();
  const accountId = effectiveAccountId(s);
  const acc = s.accounts[accountId];
  const inst = resolveInstrument(req.symbol);
  const q = s.quotes[req.symbol];
  const refPrice =
    req.type === 'market' ? (q ? (req.side === 'buy' ? q.ask : q.bid) : 0) : req.type === 'limit' ? req.price ?? 0 : req.stopPrice ?? req.price ?? 0;
  try {
    const r = await post<{ order: any; warning?: string }>('/orders', { accountId, ...req });
    S().set({
      orderLog: [
        ...S().orderLog.slice(-200),
        {
          time: Date.now() / 1000,
          accountId,
          symbol: req.symbol,
          side: req.side,
          type: req.type,
          qty: req.qty,
          refPrice: r.order.avgFillPrice ?? refPrice,
          stopLoss: req.stopLoss,
          takeProfit: req.takeProfit,
          leverage: r.order.leverage ?? req.leverage,
          status: r.order.status,
          equity: acc?.summary.equity ?? 0,
          usdPerQuote: usdPerQuote(inst, s.quotes),
        },
      ],
    });
    if (r.warning) toast(r.warning, 'warn');
    else if (r.order.status === 'open') toast(`${req.side.toUpperCase()} ${req.type.replace('_', '-')} order working on ${inst.display}`, 'info');
    return r.order;
  } catch (e) {
    toast((e as Error).message, 'error', 'Order rejected');
    throw e;
  }
}

/** Start bar replay on the active chart. */
export async function startReplay(symbol: string, tf: string, from: string | number, speed?: number) {
  const cfg = activeChartCfg();
  const r = await post<{ state: ReplayState }>('/replay/start', { symbol, tf, from, speed });
  updateChart(S().activeChart, { symbol: r.state.symbol, tf });
  S().set({ replay: r.state, replayChartId: cfg.id });
  savePrefsSoon();
  return r.state;
}

export async function replayControl(action: 'step' | 'play' | 'pause' | 'speed' | 'jump' | 'stop', value?: number | string) {
  try {
    const st = await post<ReplayState | null>('/replay/control', { action, value });
    if (action === 'stop') S().set({ replay: null, replayChartId: null });
    else if (st) S().set({ replay: st });
  } catch (e) {
    toast((e as Error).message, 'error');
  }
}

/** Point the active chart at a symbol (optionally timeframe). Exits replay if needed. */
export async function openSymbol(symbol: string, tf?: string) {
  const s = S();
  const cfg = activeChartCfg();
  if (s.replay && s.replayChartId === cfg.id && s.replay.symbol !== symbol) {
    if (!confirm('Leave bar replay to open this symbol? Open replay positions will be closed.')) return;
    await replayControl('stop');
  }
  updateChart(S().activeChart, { symbol: resolveInstrument(symbol).symbol, ...(tf ? { tf } : {}) });
}

export async function refreshAccounts() {
  const r = await get<{ active: string; accounts: any[] }>('/accounts');
  const accounts: Record<string, any> = {};
  for (const a of r.accounts) accounts[a.accountId] = a;
  S().set({ accounts, activeAccountId: r.active });
}

export async function refreshLessons() {
  const r = await get<{ lessons: any[]; missions: any[]; progress: any[] }>('/lessons');
  S().set({ lessons: r.lessons, missions: r.missions, progress: r.progress });
}

/** Start a TWAP/VWAP execution algo on the active account. */
export async function placeAlgo(req: AlgoRequest) {
  const accountId = effectiveAccountId(S());
  try {
    const r = await post<{ algo: AlgoOrder }>('/algos', { accountId, ...req });
    toast(`${req.style.toUpperCase()} started: ${req.side} ${req.qty} ${req.symbol} over ${Math.round(req.durationSec / 60)} min in ${r.algo.slices} slices`, 'info');
    S().set({ algosVersion: S().algosVersion + 1 });
    return r.algo;
  } catch (e) {
    toast((e as Error).message, 'error', 'Algo rejected');
    throw e;
  }
}
