/**
 * Factor attribution: how much of a return stream is just exposure to well-known, cheaply harvestable
 * factors — the market, small caps (SMB), value (HML), profitability (RMW), investment (CMA), momentum (MOM) —
 * and how much is left over (alpha). Data: Kenneth French's free data library, daily.
 *
 *   r_t − RF_t = α + β_mkt·MKT_t + β_smb·SMB_t + β_hml·HML_t + β_rmw·RMW_t + β_cma·CMA_t + β_mom·MOM_t + ε_t
 *
 * Standard errors are Newey–West, because daily returns are autocorrelated.
 */
import { ols } from './regression.ts';

export const FACTOR_NAMES = ['MKT', 'SMB', 'HML', 'RMW', 'CMA', 'MOM'] as const;
export type FactorName = (typeof FACTOR_NAMES)[number];

/** Daily factor returns as decimals, keyed by UTC day number. */
export interface FactorData {
  rf: Map<number, number>;
  factors: Record<FactorName, Map<number, number>>;
  from: number;
  to: number;
}

const DAY = 86400;
const ymdToDay = (s: string) => Math.floor(Date.UTC(Number(s.slice(0, 4)), Number(s.slice(4, 6)) - 1, Number(s.slice(6, 8))) / 1000 / DAY);

/**
 * Parse a Ken French daily CSV ("YYYYMMDD, v1, v2, …" in percent after a header row).
 * Only the first (daily) table is read; the files sometimes append annual tables after a blank line.
 */
export function parseFrenchCsv(text: string): { columns: string[]; rows: Map<number, number[]> } {
  const lines = text.split(/\r?\n/);
  let columns: string[] | null = null;
  const rows = new Map<number, number[]>();
  for (const line of lines) {
    const cells = line.split(',').map((c) => c.trim());
    if (!columns) {
      if (cells[0] === '' && cells.length > 1 && cells.slice(1).every((c) => /[A-Za-z]/.test(c))) columns = cells.slice(1);
      continue;
    }
    if (!/^\d{8}$/.test(cells[0])) {
      if (rows.size) break; // end of the daily table
      continue;
    }
    const v = cells.slice(1, columns.length + 1).map(Number);
    if (v.some((x) => !Number.isFinite(x) || x <= -99.99)) continue; // -99.99 / -999 are missing-value codes
    rows.set(ymdToDay(cells[0]), v.map((x) => x / 100));
  }
  if (!columns) throw new Error('not a Ken French CSV (no header row)');
  return { columns, rows };
}

/** Combine the 5-factor file and the momentum file. */
export function buildFactorData(fiveFactorCsv: string, momentumCsv: string): FactorData {
  const ff = parseFrenchCsv(fiveFactorCsv);
  const mo = parseFrenchCsv(momentumCsv);
  const col = (name: RegExp, cols: string[]) => {
    const i = cols.findIndex((c) => name.test(c));
    if (i < 0) throw new Error(`column ${name} missing (have ${cols.join(', ')})`);
    return i;
  };
  const idx = { MKT: col(/^Mkt-RF$/i, ff.columns), SMB: col(/^SMB$/i, ff.columns), HML: col(/^HML$/i, ff.columns), RMW: col(/^RMW$/i, ff.columns), CMA: col(/^CMA$/i, ff.columns), RF: col(/^RF$/i, ff.columns) };
  const im = col(/^Mom/i, mo.columns);
  const factors = Object.fromEntries(FACTOR_NAMES.map((f) => [f, new Map<number, number>()])) as Record<FactorName, Map<number, number>>;
  const rf = new Map<number, number>();
  for (const [d, v] of ff.rows) {
    const m = mo.rows.get(d);
    if (!m) continue;
    rf.set(d, v[idx.RF]);
    factors.MKT.set(d, v[idx.MKT]);
    factors.SMB.set(d, v[idx.SMB]);
    factors.HML.set(d, v[idx.HML]);
    factors.RMW.set(d, v[idx.RMW]);
    factors.CMA.set(d, v[idx.CMA]);
    factors.MOM.set(d, m[im]);
  }
  const days = [...rf.keys()].sort((a, b) => a - b);
  return { rf, factors, from: (days[0] ?? 0) * DAY, to: (days.at(-1) ?? 0) * DAY };
}

export interface Attribution {
  n: number;
  from: number;
  to: number;
  /** annualised alpha (×252) and its Newey–West t-stat */
  alphaAnn: number;
  alphaT: number;
  loadings: { factor: FactorName; beta: number; t: number }[];
  r2: number;
  /** share of the strategy's annualised excess return explained by each factor (β × mean factor return) */
  contribution: { factor: FactorName | 'alpha'; annReturn: number }[];
  /** annualised excess return of the strategy over RF */
  excessReturnAnn: number;
  lags: number;
  /** factor data ends here: the library is updated monthly with a lag */
  factorDataTo: number;
  verdict: string;
  notes: string[];
}

/**
 * Attribute a daily level series (equity or price, keyed by UTC day number) to the factors.
 * Returns are taken between consecutive days on which both the series and the factor data exist.
 */
export function factorAttribution(
  levels: Map<number, number>,
  data: FactorData,
  factors: readonly FactorName[] = FACTOR_NAMES,
  opts: { priceOnly?: boolean } = {},
): Attribution | null {
  const days = [...levels.keys()].filter((d) => data.rf.has(d)).sort((a, b) => a - b);
  const y: number[] = [];
  const X: number[][] = [];
  const used: number[] = [];
  for (let i = 1; i < days.length; i++) {
    const d = days[i];
    // gaps (weekend for a 24/7 series) compound into one period; factors are for day d only, so skip multi-day gaps
    if (d - days[i - 1] > 4) continue;
    const r = levels.get(d)! / levels.get(days[i - 1])! - 1;
    y.push(r - data.rf.get(d)!);
    X.push(factors.map((f) => data.factors[f].get(d)!));
    used.push(d);
  }
  if (y.length < 60) return null;
  const fit = ols(y, X, { lags: 'auto' });
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const loadings = factors.map((f, j) => ({ factor: f, beta: fit.beta[j + 1], t: fit.t[j + 1] }));
  const contribution = [
    ...loadings.map((l, j) => ({ factor: l.factor as FactorName | 'alpha', annReturn: l.beta * mean(X.map((r) => r[j])) * 252 })),
    { factor: 'alpha' as const, annReturn: fit.beta[0] * 252 },
  ];
  const alphaAnn = fit.beta[0] * 252;
  const alphaT = fit.t[0];
  const big = loadings.filter((l) => Math.abs(l.t) >= 2 && Math.abs(l.beta) >= 0.1).map((l) => `${l.factor} ${l.beta >= 0 ? '+' : ''}${l.beta.toFixed(2)}`);
  const verdict =
    (Math.abs(alphaT) < 2
      ? `No reliable alpha: ${(alphaAnn * 100).toFixed(1)}% a year with t = ${alphaT.toFixed(1)} could be luck.`
      : alphaAnn > 0
        ? `Alpha of ${(alphaAnn * 100).toFixed(1)}% a year (t = ${alphaT.toFixed(1)}) after factor exposures.`
        : `Negative alpha: ${(alphaAnn * 100).toFixed(1)}% a year (t = ${alphaT.toFixed(1)}) — the factors alone would have done better.`) +
    (big.length ? ` Significant exposures: ${big.join(', ')} — that part of the return is available cheaply in an index or factor fund.` : '');
  return {
    n: y.length,
    from: used[0] * DAY,
    to: used[used.length - 1] * DAY,
    alphaAnn,
    alphaT,
    loadings,
    r2: fit.r2,
    contribution,
    excessReturnAnn: mean(y) * 252,
    lags: fit.lags,
    factorDataTo: data.to,
    verdict,
    notes: [
      ...(opts.priceOnly
        ? ['Prices exclude dividends, while the factors are total returns: a stock position shows roughly its dividend yield (SPY ≈ 1.3–2%/yr) as negative alpha. Read alpha relative to buy & hold of the same symbol.']
        : []),
      ...(data.to < used[used.length - 1] * DAY + 40 * DAY && Date.now() / 1000 - data.to > 20 * DAY ? [`The factor library ends ${new Date(data.to * 1000).toISOString().slice(0, 10)}; later days are not attributed.`] : []),
    ],
  };
}
