import { dukascopyNewYorkCloses, fxRateSpread } from '@trader/data';
import { candleFeed, type CandleInput, type FxRateSpread } from '@trader/shared';
import type { FastifyInstance } from 'fastify';
import { parseOptionAdds } from '@trader/shared';
import { BUILTIN_SCENARIOS, FX_RATE_FACTOR, FX_RATE_SCENARIO, isFxPair, type Candle, type OptionRiskLeg, type ScenarioShock, resolveInstrument, scenarioFactorSymbols, scenarioShock, usdPer } from '@trader/shared';

interface Deps {
  acct(id?: string): string;
  broker(id: string): { account: { mode: string }; positions: Map<string, { symbol: string; qty: number }>; summary(): { equity: number } };
  optionLegs(id: string): OptionRiskLeg[];
  proposedOptionLegs?(id: string, extra: { symbol: string; qty: number }[], requireObservedIv?: boolean): Promise<{ legs: OptionRiskLeg[]; unpriced: string[] }>;
  optionPositions(id: string): { symbol: string; contract: { underlying: string } }[];
  fxRateSpread?: typeof fxRateSpread;
  fxCloses?: typeof dukascopyNewYorkCloses;
  getCandles(symbol: string, tf: string, range: { limit?: number }): Promise<CandleInput & { source: string }>;
}
const symbolPattern = /^[A-Z0-9^=._/-]{1,40}$/i;
const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);

/** Strictly validate client-supplied shocks; return 400 instead of quietly omitting malformed moves. */
function validateShocks(raw: unknown): ScenarioShock[] {
  if (!Array.isArray(raw) || raw.length > 50) throw new Error('shocks must be an array of at most 50 scenarios');
  return raw.map((s: unknown) => {
    if (!record(s) || typeof s.name !== 'string' || !s.name.trim() || s.name.length > 120 || !record(s.moves)) throw new Error('each shock needs a name and moves object');
    const moves = Object.entries(s.moves);
    if (moves.length > 8 || moves.some(([key, value]) => !symbolPattern.test(key) || typeof value !== 'number' || !Number.isFinite(value) || value < -1)) throw new Error('moves must contain at most eight valid symbols with finite decimal returns >= -1');
    if (s.ivShift !== undefined && (typeof s.ivShift !== 'number' || !Number.isFinite(s.ivShift))) throw new Error('ivShift must be finite volatility points');
    if (s.ivShifts !== undefined && (!record(s.ivShifts) || Object.entries(s.ivShifts).some(([key, value]) => !symbolPattern.test(key) || typeof value !== 'number' || !Number.isFinite(value)))) throw new Error('ivShifts must map underlying symbols to finite volatility points');
    const names = moves.map(([key]) => key.toUpperCase());
    if (names.includes(FX_RATE_FACTOR)) throw new Error('use rateSpreadBp for FX rate-spread shocks');
    if (s.rateSpreadBp !== undefined && (typeof s.rateSpreadBp !== 'number' || !Number.isFinite(s.rateSpreadBp))) throw new Error('rateSpreadBp must be finite basis points');
    if (new Set(names).size !== names.length) throw new Error('duplicate factor symbols');
    return { name: s.name.trim(), moves: Object.fromEntries(moves.map(([key, value]) => [key.toUpperCase(), value as number])), rateSpreadBp: s.rateSpreadBp as number | undefined, ivShift: s.ivShift as number | undefined, ivShifts: s.ivShifts as Record<string, number> | undefined };
  });
}

export function registerScenarioRoutes(app: FastifyInstance, d: Deps) {
  app.post('/api/risk/scenarios', async (req: any, reply) => {
    const body = req.body ?? {};
    let shocks: ScenarioShock[];
    try {
      if (!record(body) || (body.includeBuiltins !== undefined && typeof body.includeBuiltins !== 'boolean')) throw new Error('invalid request');
      shocks = [...(body.includeBuiltins === false ? [] : BUILTIN_SCENARIOS), ...validateShocks(body.shocks ?? [])];
      if (body.add !== undefined && (!Array.isArray(body.add) || body.add.length > 50 || body.add.some((p: unknown) => !record(p) || typeof p.symbol !== 'string' || !symbolPattern.test(p.symbol) || typeof p.usd !== 'number' || !Number.isFinite(p.usd)))) throw new Error('add must contain positions with symbol and finite USD exposure');
    } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    const accountId = d.acct(typeof body.accountId === 'string' ? body.accountId : undefined);
    const b = d.broker(accountId);
    const proposed = (await d.proposedOptionLegs?.(accountId, parseOptionAdds(body.addOptions ?? []), true)) ?? { legs: [], unpriced: [] };
    const legs = [...(b.account.mode === 'live' ? d.optionLegs(accountId) : []), ...proposed.legs];
    const heldOptions = b.account.mode === 'live' ? d.optionPositions(accountId) : [];
    const unpricedOptions = heldOptions.filter((p) => !legs.some((l) => l.symbol === p.symbol)).map((p) => ({ symbol: p.symbol, underlying: p.contract.underlying })).concat(proposed.unpriced.map((sym) => ({ symbol: `${sym} (proposed)`, underlying: sym.split('-')[0] })));
    const extra = (body.add ?? []) as { symbol: string; usd: number }[];
    const underlyings = [...b.positions.values()].map(p => p.symbol).concat(extra.map(p => p.symbol.toUpperCase()), legs.map(l => l.underlying));
    const fxSymbols = [...new Set(underlyings.filter(isFxPair).map(s => s.toUpperCase()))];
    if (fxSymbols.length && body.includeBuiltins !== false) shocks.push(FX_RATE_SCENARIO);
    const symbols = [...new Set([...underlyings, ...scenarioFactorSymbols(shocks, underlyings)])];
    const cache = new Map<string, Promise<CandleInput & { source: string }>>();
    const fetch = (symbol: string, _tf: string, _range: { limit?: number }) => {
      if (!cache.has(symbol)) cache.set(symbol, d.getCandles(symbol, '1d', { limit: 501 }));
      return cache.get(symbol)!;
    };
    const history: Record<string, Candle[]> = {};
    const sources: { symbol: string; source: string; venue?: string | null; transport?: string; failover?: string; bars?: number; from?: number; to?: number; quoteTime?: number }[] = [];
    const warnings: string[] = [];
    for (const leg of legs) {
      if (leg.source) sources.push({ symbol: leg.symbol, source: leg.source, quoteTime: leg.quoteTime });
      if (leg.quoteTime && Date.now() / 1000 - leg.quoteTime > 300) warnings.push(`${leg.symbol}: option quote is older than five minutes (possibly a closed market).`);
    }
    const load = async (symbol: string) => {
      try {
        const result = await fetch(symbol, '1d', { limit: 501 });
        const candles = result.candles.slice(-501);
        if (!candles.length) throw new Error('no daily bars');
        history[symbol.toUpperCase()] = candles;
        sources.push({ symbol, source: result.source, ...candleFeed(result, symbol), bars: candles.length, from: candles[0].time, to: candles.at(-1)?.time });
        if (Date.now() / 1000 - candles[candles.length - 1].time > 7 * 86400) warnings.push(`${symbol}: latest daily bar is over seven days old.`);
      } catch (e) { warnings.push(`${symbol}: daily history unavailable: ${(e as Error).message}`); }
    };
    await Promise.all(symbols.map(load));
    const positions: { symbol: string; exposureUsd: number | null }[] = [];
    for (const p of b.positions.values()) {
      const inst = resolveInstrument(p.symbol);
      const close = history[p.symbol.toUpperCase()]?.at(-1)?.close;
      let exposureUsd: number | null = null;
      if (close && Number.isFinite(close) && close > 0) {
        try { exposureUsd = p.qty * close * await usdPer(inst.quote, async (s, tf, range) => { const result = await fetch(s, tf, range); if (!sources.some((v) => v.symbol === s)) sources.push({ symbol: s, source: result.source, ...candleFeed(result, s), bars: result.candles.length }); return result; }); }
        catch (e) { warnings.push(`${p.symbol}: USD conversion unavailable: ${(e as Error).message}`); }
      }
      if (exposureUsd === null) warnings.push(`${p.symbol}: unable to value position in USD`);
      positions.push({ symbol: p.symbol.toUpperCase(), exposureUsd });
    }
    for (const p of extra) {
      const symbol = p.symbol.toUpperCase();
      const existing = positions.find((x) => x.symbol === symbol);
      if (existing && existing.exposureUsd !== null) existing.exposureUsd += p.usd;
      else positions.push({ symbol, exposureUsd: p.usd });
    }
    const rateSpreads: Record<string, FxRateSpread> = {};
    if (shocks.some(s => s.rateSpreadBp !== undefined)) {
      await Promise.all(fxSymbols.map(async symbol => {
        const { base, quote } = resolveInstrument(symbol);
        try {
          const rate = await (d.fxRateSpread ?? fxRateSpread)(base, quote, (history[symbol] ?? []).map(c => c.time));
          rateSpreads[symbol] = rate;
          for (const source of rate.sources) sources.push({ symbol, source, bars: rate.levels.length, from: rate.levels[0]?.time, to: rate.levels.at(-1)?.time });
          warnings.push(...rate.warnings.map(w => `${symbol}: ${w}`));
        } catch (e) { warnings.push(`${symbol}: rates spread unavailable. ${(e as Error).message}`); }
      }));
    }
    const fxCloses: Record<string, Candle[]> = {};
    const factors = [...new Set(shocks.flatMap(s => Object.keys(s.moves)))];
    const needsFxAlignment = fxSymbols.length > 0 && fxSymbols.some(s => factors.some(f => f !== s)) || factors.some(isFxPair);
    if (needsFxAlignment) {
      const to = Math.floor(Date.now() / 1000);
      const from = Math.min(to - 800 * 86400, ...Object.values(history).map(cs => cs[0].time));
      await Promise.all([...new Set([...fxSymbols, ...factors.filter(isFxPair)])].map(async symbol => {
        try {
          const result = await (d.fxCloses ?? dukascopyNewYorkCloses)(symbol, from, to);
          fxCloses[symbol] = result.candles;
          warnings.push(...result.warnings);
          sources.push({ symbol, source: result.source, ...candleFeed(result, symbol), bars: result.candles.length, from: result.candles[0]?.time, to: result.candles.at(-1)?.time });
        } catch (e) { warnings.push(`${symbol} 16:00 New York close unavailable: ${(e as Error).message}`); }
      }));
    }
    const report = scenarioShock({ positions, options: legs, unpricedOptions }, history, b.summary().equity, shocks, rateSpreads, fxCloses);
    return { accountId, ...report, sources, warnings: [...report.warnings, ...warnings] };
  });
}
