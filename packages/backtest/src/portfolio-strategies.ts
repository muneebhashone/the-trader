/**
 * Built-in portfolio strategies: published, well-studied allocation rules, implemented plainly so they
 * double as templates for your own (`strategies/*.ts` with `kind: 'portfolio'`).
 */
import { KSE100, KSE100_AS_OF, cointegration } from '@trader/shared';
import type { PortfolioStrategy, SymbolView } from './portfolio.ts';

/** annualised-free volatility of daily-ish returns over `n` bars (null if not enough history) */
function vol(v: SymbolView, n: number): number | null {
  if (v.bars < n + 1) return null;
  const rs: number[] = [];
  for (let k = 0; k < n; k++) {
    const a = v.close(k + 1);
    if (a > 0) rs.push(Math.log(v.close(k) / a));
  }
  if (rs.length < 2) return null;
  const m = rs.reduce((a, b) => a + b, 0) / rs.length;
  const sd = Math.sqrt(rs.reduce((a, r) => a + (r - m) ** 2, 0) / (rs.length - 1));
  return sd > 0 ? sd : null;
}

/** symbols that are ready and not stale (closed within `maxAgeBars` of their own timeframe) */
function live(all: SymbolView[], maxAgeSec: number): SymbolView[] {
  return all.filter((v) => v.ready && v.age <= maxAgeSec);
}

const WEEK = 7 * 86400;

export const equalWeight: PortfolioStrategy<{ gross: number }> = {
  name: 'equal-weight',
  kind: 'portfolio',
  description: 'Benchmark: equal weight in every symbol, rebalanced monthly. Any allocation rule should beat this after costs, or it is not worth its complexity.',
  params: { gross: { default: 1, min: 0.5, max: 1, step: 0.25, label: 'fraction of equity invested' } },
  rebalance: 'month',
  onRebalance(ctx) {
    const u = live(ctx.all(), WEEK);
    if (!u.length) return;
    ctx.target(Object.fromEntries(u.map((v) => [v.symbol, ctx.params.gross / u.length])));
  },
};

export const crossSectionalMomentum: PortfolioStrategy<{ lookback: number; skip: number; top: number; absolute: number }> = {
  name: 'xs-momentum',
  kind: 'portfolio',
  description:
    'Cross-sectional momentum (Jegadeesh & Titman 1993; Asness, Moskowitz & Pedersen 2013): rank by the return over `lookback` bars skipping the last `skip`, hold the top N equally, rebalance monthly. With absolute=1 a symbol must also have positive momentum (dual momentum, Antonacci) — otherwise that slot sits in cash.',
  params: {
    lookback: { default: 252, min: 63, max: 252, step: 63, label: 'ranking window (bars)' },
    skip: { default: 21, min: 0, max: 21, step: 21, label: 'recent bars skipped (short-term reversal)' },
    top: { default: 3, min: 1, max: 10, step: 1, label: 'symbols held' },
    absolute: { default: 1, min: 0, max: 1, step: 1, label: 'require positive momentum (0/1)' },
  },
  warmup: (p) => p.lookback + p.skip + 1,
  rebalance: 'month',
  onRebalance(ctx) {
    const { lookback, skip, top, absolute } = ctx.params;
    const ranked = live(ctx.all(), WEEK)
      .map((v) => ({ s: v.symbol, r: v.ret(lookback, skip) }))
      .filter((x): x is { s: string; r: number } => x.r !== null)
      .sort((a, b) => b.r - a.r);
    const n = Math.min(top, ranked.length);
    const w: Record<string, number> = {};
    for (const x of ranked.slice(0, n)) if (!absolute || x.r > 0) w[x.s] = 1 / Math.max(1, top);
    for (const x of ranked) ctx.plot(`mom:${x.s}`, x.r);
    ctx.target(w);
  },
};

export const riskParity: PortfolioStrategy<{ window: number; targetVol: number; maxGross: number }> = {
  name: 'risk-parity',
  kind: 'portfolio',
  description:
    'Naive risk parity (inverse volatility): each symbol gets weight ∝ 1/σ so each contributes about the same risk, scaled so the book targets `targetVol` annualised volatility (ignoring correlations, which is the honest "naive" part). Monthly rebalance.',
  params: {
    window: { default: 63, min: 21, max: 126, step: 21, label: 'volatility window (bars)' },
    targetVol: { default: 0.1, min: 0.05, max: 0.2, step: 0.05, label: 'target annual volatility' },
    maxGross: { default: 1, min: 0.5, max: 2, step: 0.5, label: 'max gross exposure (× equity)' },
  },
  warmup: (p) => p.window + 2,
  rebalance: 'month',
  onRebalance(ctx) {
    const { window, targetVol, maxGross } = ctx.params;
    const u = live(ctx.all(), WEEK)
      .map((v) => ({ s: v.symbol, sd: vol(v, window), bpy: v.inst.market === 'crypto' ? 365 : 252 }))
      .filter((x): x is { s: string; sd: number; bpy: number } => x.sd !== null);
    if (!u.length) return;
    const ann = u.map((x) => ({ s: x.s, sd: x.sd * Math.sqrt(x.bpy) }));
    const sum = ann.reduce((a, x) => a + 1 / x.sd, 0);
    const raw = ann.map((x) => ({ s: x.s, w: 1 / x.sd / sum, sd: x.sd }));
    // book volatility if the names were uncorrelated: √Σ(wᵢσᵢ)²
    const bookVol = Math.sqrt(raw.reduce((a, x) => a + (x.w * x.sd) ** 2, 0));
    const scale = bookVol > 0 ? Math.min(maxGross, targetVol / bookVol) : 1;
    ctx.target(Object.fromEntries(raw.map((x) => [x.s, x.w * scale])));
  },
};

export const trendPortfolio: PortfolioStrategy<{ fast: number; slow: number; window: number; targetVol: number }> = {
  name: 'trend-portfolio',
  kind: 'portfolio',
  description:
    'Diversified trend following, the managed-futures core (Hurst, Ooi & Pedersen, "A Century of Evidence on Trend-Following"): long each symbol whose fast EMA is above its slow EMA, flat otherwise; inverse-volatility sizing so each position risks about the same. Weekly rebalance.',
  params: {
    fast: { default: 50, min: 20, max: 100, step: 10, label: 'fast EMA' },
    slow: { default: 200, min: 100, max: 300, step: 50, label: 'slow EMA' },
    window: { default: 63, min: 21, max: 126, step: 21, label: 'volatility window' },
    targetVol: { default: 0.1, min: 0.05, max: 0.2, step: 0.05, label: 'per-position annual vol budget ÷ √N' },
  },
  warmup: (p) => p.slow + 2,
  rebalance: 'week',
  onRebalance(ctx) {
    const { fast, slow, window, targetVol } = ctx.params;
    const u = live(ctx.all(), WEEK);
    if (!u.length) return;
    const per = targetVol / Math.sqrt(u.length);
    const w: Record<string, number> = {};
    for (const v of u) {
      const f = v.ind.ema(fast);
      const sl = v.ind.ema(slow);
      const sd = vol(v, window);
      if (f === null || sl === null || sd === null || f <= sl) continue;
      w[v.symbol] = Math.min(1 / u.length * 2, per / (sd * Math.sqrt(v.inst.market === 'crypto' ? 365 : 252)));
    }
    const gross = Object.values(w).reduce((a, b) => a + b, 0);
    if (gross > 1) for (const k of Object.keys(w)) w[k] /= gross;
    ctx.target(w);
  },
};

export const pairsSpread: PortfolioStrategy<{ lookback: number; formation: number; formationGap: number; refit: number; entryZ: number; exitZ: number; gate: boolean; maxHoldBars: number }> = {
  name: 'pairs-spread', kind: 'portfolio',
  description: 'Two-leg log-price spread with a rolling Engle–Granger cointegration gate.',
  params: {
    lookback: { type: 'number', default: 60, min: 30, max: 120, step: 30 },
    formation: { type: 'number', default: 0, min: 0, max: 120, step: 30 },
    formationGap: { type: 'number', default: 5, min: 1, max: 20, step: 5 },
    refit: { type: 'number', default: 20, min: 1, max: 60, step: 10 },
    entryZ: { type: 'number', default: 2, min: 1, max: 3, step: 0.5 },
    exitZ: { type: 'number', default: 0.5, min: 0, max: 1, step: 0.5 },
    gate: { type: 'bool', default: true },
    maxHoldBars: { type: 'number', default: 30, min: 5, max: 90, step: 5 },
  },
  warmup: p => (p.formation || p.lookback) + p.formationGap,
  rebalance: 'bar',
  onRebalance(ctx) {
    if (ctx.symbols.length !== 2) throw new Error('pairs-spread requires exactly two symbols');
    const [a, b] = ctx.symbols.map(s => ctx.sym(s));
    if (!a.ready || !b.ready || !a.fresh || !b.fresh) return;
    const n = Math.floor(ctx.params.formation || ctx.params.lookback);
    const gap = ctx.params.formationGap;
    const refit = ctx.params.refit;
    if (n < 10 || !Number.isInteger(ctx.params.formation || ctx.params.lookback) || !Number.isInteger(gap) || gap < 1 || !Number.isInteger(refit) || refit < 1 || ctx.params.entryZ <= ctx.params.exitZ || ctx.params.exitZ < 0 || ctx.params.maxHoldBars < 1) { ctx.exit(); ctx.state.direction = 0; return; }
    if (Array.from({ length: n + gap }, (_, i) => a.candle(i).time === b.candle(i).time).some(v => !v)) { ctx.exit(); ctx.state.direction = 0; return; }
    let fit = ctx.state.fit as ReturnType<typeof cointegration> | undefined;
    const countSinceFit = Number(ctx.state.countSinceFit ?? refit);
    if (countSinceFit >= refit) {
      const y = Array.from({ length: n }, (_, i) => Math.log(a.close(gap + n - 1 - i)));
      const x = Array.from({ length: n }, (_, i) => Math.log(b.close(gap + n - 1 - i)));
      fit = cointegration(y, x);
      ctx.state.fit = fit;
      ctx.state.countSinceFit = 1;
    } else ctx.state.countSinceFit = countSinceFit + 1;
    const open = !!fit?.rejects;
    const count = Number(ctx.state.gateCount ?? 0) + 1;
    const openCount = Number(ctx.state.gateOpen ?? 0) + (open ? 1 : 0);
    ctx.state.gateCount = count; ctx.state.gateOpen = openCount;
    ctx.plot('gateOpenShare', openCount / count);
    ctx.plot('gateOpen', open ? 1 : 0);
    if (!fit || fit.beta <= 0) { ctx.exit(); ctx.state.direction = 0; return; }
    const sd = Math.sqrt(fit.residuals.reduce((sum, r) => sum + r * r, 0) / (n - 1));
    if (!(sd > 0)) { ctx.exit(); ctx.state.direction = 0; return; }
    const z = (Math.log(a.close()) - fit.alpha - fit.beta * Math.log(b.close())) / sd;
    ctx.plot('spreadZ', z); ctx.plot('beta', fit.beta); ctx.plot('adf', fit.adf);
    let direction = Number(ctx.state.direction ?? 0);
    let held = Number(ctx.state.held ?? 0);
    if (direction && (direction * z >= -ctx.params.exitZ || held >= ctx.params.maxHoldBars || (ctx.params.gate && !open))) { direction = 0; held = 0; }
    else if (!direction && (!ctx.params.gate || open)) {
      if (z <= -ctx.params.entryZ) direction = 1;
      else if (z >= ctx.params.entryZ) direction = -1;
    }
    ctx.state.direction = direction;
    ctx.state.held = direction ? held + 1 : 0;
    if (!direction) ctx.exit();
    else { const w = 1 / (1 + fit.beta); ctx.target({ [a.symbol]: direction * w, [b.symbol]: -direction * fit.beta * w }); }
  },
};

export const BUILTIN_PORTFOLIO_STRATEGIES: PortfolioStrategy<any>[] = [equalWeight, crossSectionalMomentum, riskParity, trendPortfolio, pairsSpread];

/** Ready-made universes for `@name` in the CLI and the Lab. Today's lists: survivorship applies. */
export const UNIVERSES: Record<string, { symbols: string[]; description: string }> = {
  crypto: { symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'BNBUSDT', 'DOGEUSDT', 'ADAUSDT', 'AVAXUSDT', 'LINKUSDT', 'DOTUSDT'], description: 'Ten large-cap crypto assets (Binance spot)' },
  sectors: { symbols: ['XLK', 'XLF', 'XLE', 'XLV', 'XLY', 'XLP', 'XLI', 'XLB', 'XLU', 'XLRE', 'XLC'], description: 'US sector SPDR ETFs — the classic sector-rotation universe' },
  assets: { symbols: ['SPY', 'QQQ', 'IWM', 'EFA', 'EEM', 'TLT', 'IEF', 'GLD', 'DBC', 'VNQ'], description: 'Global asset classes: US/intl/EM equity, Treasuries, gold, commodities, REITs (ETFs)' },
  allweather: { symbols: ['SPY', 'TLT', 'IEF', 'GLD', 'DBC'], description: 'Stocks, long and mid bonds, gold, commodities — a risk-parity classic' },
  megacaps: { symbols: ['AAPL', 'MSFT', 'NVDA', 'AMZN', 'META', 'GOOGL', 'TSLA', 'AVGO', 'BRK.B', 'JPM'], description: 'US mega-caps (heavy survivorship bias: these are today’s winners)' },
  fx: { symbols: ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF', 'NZDUSD'], description: 'G10 majors (OANDA)' },
  kse100: { symbols: KSE100.map((k) => k.symbol), description: `PSX KSE-100 constituents as of ${KSE100_AS_OF} (cash market, PKR)` },
  kse_liquid: { symbols: ['OGDC', 'PPL', 'PSO', 'LUCK', 'HBL', 'MEBL', 'ENGRO', 'SYS', 'MCB', 'UBL', 'FFC', 'EFERT', 'HUBC', 'MARI', 'POL'], description: 'Fifteen of the most liquid PSX names' },
};

/** "@crypto", "BTCUSDT,ETHUSDT", or "@sectors,SPY" → symbol list */
export function resolveUniverse(spec: string): string[] {
  const out: string[] = [];
  for (const part of spec.split(',').map((x) => x.trim()).filter(Boolean)) {
    if (part.startsWith('@')) {
      const u = UNIVERSES[part.slice(1).toLowerCase()];
      if (!u) throw new Error(`unknown universe ${part}. Known: ${Object.keys(UNIVERSES).map((k) => '@' + k).join(', ')}`);
      out.push(...u.symbols);
    } else out.push(part.toUpperCase());
  }
  return [...new Set(out)];
}
