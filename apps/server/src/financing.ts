/**
 * Live financing: replaces invented swap/funding numbers with real ones.
 *  - forex currency pairs: OANDA account financing (annual long/short rate + per-weekday days charged), hourly
 *  - metals & energy (OKX perps) and leveraged crypto: OKX live funding rate + funding times, every 5 minutes
 *  - stocks: Alpaca published margin schedule (static in the catalog, labelled as such)
 *  - forex without a keyed OANDA account: the central-bank policy-rate differential from FRED (free), with a
 *    labelled 0.5%/yr broker markup each side, Wednesday triple, so FX carry is never silently zero
 *  - anything without a real source: financing 'none' (nothing is charged rather than a guess)
 */
import { type Instrument, resolveInstrument } from '@trader/shared';
import { type MarketHub, OandaProvider, policyRateHistory } from '@trader/data';

type Override = Partial<Instrument>;

export class FinancingService {
  private over = new Map<string, Override>();
  private timers: NodeJS.Timeout[] = [];
  private oandaRates: Map<string, { long: number; short: number; days: number[] }> | null = null;
  lastError: string | null = null;

  constructor(
    private hub: MarketHub,
    private symbols: () => string[],
    private log: (m: string) => void = () => {},
  ) {}

  start() {
    this.refreshOanda().catch(() => {});
    this.refreshFunding().catch(() => {});
    this.refreshPolicy().catch(() => {});
    this.timers.push(setInterval(() => this.refreshPolicy().catch(() => {}), 6 * 3600_000));
    this.timers.push(setInterval(() => this.refreshOanda().catch(() => {}), 3600_000));
    this.timers.push(setInterval(() => this.refreshFunding().catch(() => {}), 300_000));
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
  }

  /** instrument with live financing applied */
  resolve = (symbol: string): Instrument => {
    const base = resolveInstrument(symbol);
    const o = this.over.get(base.symbol) ?? this.oandaOverride(base) ?? this.policyOverride(base);
    return o ? { ...base, ...o } : base;
  };

  snapshot() {
    return Object.fromEntries([...this.over.entries()].map(([k, v]) => [k, v]));
  }

  private oandaOverride(inst: Instrument): Override | undefined {
    if (!this.oandaRates || inst.market !== 'forex' || !inst.sources.oanda || inst.sources.okx) return undefined;
    const r = this.oandaRates.get(inst.sources.oanda);
    if (!r) return undefined;
    return { financing: 'swap', swapLong: r.long, swapShort: r.short, swapDays: r.days, financingSource: 'OANDA live account financing', financingAsOf: this.oandaAt };
  }

  private policy = new Map<string, number>();
  private policyAt = 0;
  /** Fallback when OANDA's account financing is not available: (base rate − quote rate) ∓ markup, per year. */
  private policyOverride(inst: Instrument): Override | undefined {
    if (inst.market !== 'forex' || inst.sources.okx || (this.oandaRates && inst.sources.oanda && this.oandaRates.has(inst.sources.oanda))) return undefined;
    const b = this.policy.get(inst.symbol.slice(0, 3));
    const q = this.policy.get(inst.symbol.slice(3, 6));
    if (b === undefined || q === undefined) return undefined;
    const markup = 0.005;
    return {
      financing: 'swap',
      swapLong: b - q - markup,
      swapShort: q - b - markup,
      swapDays: [0, 1, 1, 3, 1, 1, 0],
      financingSource: `policy-rate differential from FRED (${inst.symbol.slice(0, 3)} ${(b * 100).toFixed(2)}%, ${inst.symbol.slice(3, 6)} ${(q * 100).toFixed(2)}%) with a 0.50%/yr markup each side; an estimate, not a broker's rate (no OANDA account connected)`,
      financingAsOf: this.policyAt,
    };
  }

  private async refreshPolicy() {
    const ccys = new Set<string>();
    for (const s of this.symbols()) {
      const i = resolveInstrument(s);
      if (i.market === 'forex') for (const c of [i.symbol.slice(0, 3), i.symbol.slice(3, 6)]) ccys.add(c);
    }
    for (const c of ['USD', 'EUR', 'JPY', 'GBP', 'CHF', 'AUD', 'CAD', 'NZD']) ccys.add(c);
    await Promise.all(
      [...ccys].map(async (c) => {
        try {
          const h = await policyRateHistory(c);
          if (h?.length) this.policy.set(c, h[h.length - 1].rate);
        } catch (e) {
          this.lastError = `fred ${c}: ${(e as Error).message}`;
        }
      }),
    );
    this.policyAt = Math.floor(Date.now() / 1000);
  }

  private oandaAt = 0;
  private async refreshOanda() {
    const p = this.hub.providers.forex.find((x) => x instanceof OandaProvider) as OandaProvider | undefined;
    if (!p) return;
    try {
      this.oandaRates = await p.financingRates();
      this.oandaAt = Math.floor(Date.now() / 1000);
      this.log(`[financing] OANDA swap rates loaded for ${this.oandaRates.size} instruments`);
    } catch (e) {
      this.lastError = `oanda: ${(e as Error).message}`;
      this.log(`[financing] ${this.lastError}`);
    }
  }

  /** OKX perp id that carries the real funding for this instrument, if any */
  private perpId(inst: Instrument): string | undefined {
    if (inst.market === 'crypto') return inst.sources.okx ? `${inst.sources.okx}-SWAP` : undefined;
    if (inst.market === 'forex' || inst.market === 'commodity') return inst.sources.okx?.endsWith('-SWAP') ? inst.sources.okx : undefined;
    return undefined;
  }

  private async refreshFunding() {
    const want = new Set<string>();
    for (const s of this.symbols()) want.add(resolveInstrument(s).symbol);
    const targets = [...want].map((s) => resolveInstrument(s)).filter((i) => this.perpId(i));
    await Promise.all(
      targets.map(async (inst) => {
        const id = this.perpId(inst)!;
        try {
          const r = await fetch(`https://www.okx.com/api/v5/public/funding-rate?instId=${id}`, { signal: AbortSignal.timeout(8000) });
          const j = (await r.json()) as any;
          const d = j.data?.[0];
          if (j.code !== '0' || !d) throw new Error(j.msg || 'no data');
          const t = Math.floor(Number(d.fundingTime) / 1000);
          const n = Math.floor(Number(d.nextFundingTime) / 1000);
          this.over.set(inst.symbol, {
            financing: 'funding',
            fundingRate: Number(d.fundingRate),
            nextFundingTime: t,
            fundingIntervalSec: n > t ? n - t : 28800,
            financingSource: `OKX ${id} live funding`,
            financingAsOf: Math.floor(Date.now() / 1000),
          });
        } catch (e) {
          // keep the last real value if we had one; never fall back to a guess
          this.lastError = `okx ${id}: ${(e as Error).message}`;
        }
      }),
    );
  }
}
