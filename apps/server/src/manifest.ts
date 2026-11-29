/**
 * Run manifests: every Lab run (backtest, optimise, walk-forward, portfolio) is recorded with what it needs to be
 * reproduced and audited:
 *   - the request, and the exact job the worker ran (data snapshot included, gzipped)
 *   - the code that ran it: git commit, dirty flag, and a hash of the engine, backtester, shared maths and
 *     strategies, so "same code" is checked, not assumed
 *   - hashes of the data and of the result
 * `replay(id)` runs the stored job again and says whether the result matches bit for bit, and if not, whether
 * the code changed since.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { HistoryFeed } from '@trader/backtest';
import { CODE_ROOT, DATA_DIR } from './paths.ts';
import type { ResearchCostReport } from './research-costs.ts';

export const RUNS_DIR = path.join(DATA_DIR, 'runs');
const KEEP = 300;

const CODE_DIRS = ['packages/engine/src', 'packages/backtest/src', 'packages/shared/src', 'strategies'];
/** keys that change between identical runs (timings, ids) and must not enter the result hash */
const VOLATILE = new Set(['id', 'elapsedMs', 'durationMs', 'ms', 'startedAt', 'finishedAt', 'createdAt']);

export interface RunManifest {
  costs?: ResearchCostReport;
  id: string;
  createdAt: string;
  mode: string;
  strategy: string;
  symbols: string[];
  tf: string;
  range: [number, number] | null;
  request: unknown;
  code: { commit: string | null; dirty: boolean; hash: string };
  strategyFile?: { path: string; hash: string };
  dataHash: string;
  /** Hash of the broader replay inputs, including financing, FX and dividends. */
  replayInputHash: string;
  resultHash: string;
  sources?: unknown;
  candleFeeds?: HistoryFeed[];
  /** a few headline numbers, so a listing is useful without loading the result */
  headline: Record<string, number | string | null>;
}

/** Canonical JSON: sorted keys, numbers to 12 significant digits, volatile keys dropped. */
export function canonical(v: unknown): string {
  const walk = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(walk);
    if (x && typeof x === 'object') {
      const o: Record<string, unknown> = {};
      for (const k of Object.keys(x).sort()) if (!VOLATILE.has(k) && (x as any)[k] !== undefined) o[k] = walk((x as any)[k]);
      return o;
    }
    if (typeof x === 'number') return Number.isFinite(x) ? Number(x.toPrecision(12)) : String(x);
    return x;
  };
  return JSON.stringify(walk(v));
}
export const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex').slice(0, 16);

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  const abs = path.join(CODE_ROOT, dir);
  if (!fs.existsSync(abs)) return out;
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== 'node_modules' && !e.name.startsWith('.') && e.name !== '__pycache__') out.push(...filesUnder(p));
    } else if (/\.(ts|py)$/.test(e.name)) out.push(p);
  }
  return out;
}

/** What code would run a backtest right now. */
export function codeFingerprint(strategyPath?: string): RunManifest['code'] {
  const h = createHash('sha256');
  const excluded = strategyPath ? path.resolve(strategyPath) : undefined;
  for (const f of CODE_DIRS.flatMap(filesUnder).sort().filter(f => path.resolve(CODE_ROOT, f) !== excluded)) {
    h.update(f.replace(/\\/g, '/'));
    h.update(fs.readFileSync(path.join(CODE_ROOT, f)).toString('utf8').replace(/\r\n/g, '\n'));
  }
  let commit: string | null = null;
  let dirty = false;
  try {
    commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: CODE_ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    const relative = excluded ? path.relative(CODE_ROOT, excluded).replace(/\\/g, '/') : '';
    const exclusions = relative && !relative.startsWith('../') && !path.isAbsolute(relative) ? [`:(exclude)${relative}`] : [];
    dirty = execFileSync('git', ['status', '--porcelain', '--', ...CODE_DIRS, ...exclusions], { cwd: CODE_ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().length > 0;
  } catch {
    /* not a git checkout */
  }
  return { commit, dirty, hash: h.digest('hex').slice(0, 16) };
}

/** The part of a worker result that defines "the same answer". */
export function resultHash(out: any): string {
  return sha(canonical(out?.result ?? out));
}

function headline(out: any): RunManifest['headline'] {
  const r = out?.result ?? {};
  // backtest: result.metrics · optimise: bestResult.metrics + deflatedSharpe · walk-forward: oos* fields
  const m = r.metrics ?? r.bestResult?.metrics ?? {};
  const pick = (...xs: unknown[]) => (xs.find((x) => typeof x === 'number') as number | undefined) ?? null;
  const cpcvOos = out?.kind === 'cpcv' && r.pathSharpes?.length > 0 && r.chosen?.length > 0;
  const walkOos = (out?.kind === 'walkforward' || out?.kind === 'portfolio-walkforward') && r.folds?.some((f: { oos: unknown }) => f.oos != null);
  return {
    kind: out?.kind ?? null,
    trades: pick(m.trades, r.oosTrades),
    totalReturn: pick(m.totalReturn, r.oosReturn),
    sharpe: pick(m.sharpe, r.oosSharpe),
    maxDrawdown: pick(m.maxDrawdown, r.oosMaxDrawdown),
    deflatedSharpe: pick(r.deflatedSharpe),
    efficiency: pick(r.efficiency),
    ...(r.headline?.coverage ? { requestedFrom: r.headline.coverage.requested.from, requestedTo: r.headline.coverage.requested.to, actualFrom: r.headline.coverage.actual.from, actualTo: r.headline.coverage.actual.to, coverageFraction: r.headline.coverage.fraction, verdict: r.headline.verdict ?? out.verdict ?? null } : {}),
    outOfSample: cpcvOos || walkOos ? 'yes' : 'no',
    sampleBasis: cpcvOos ? 'CPCV path Sharpe from held-out segments. DSR and PBO use full-sample returns.'
      : walkOos ? 'Walk-forward headline reports held-out fold metrics.' : 'No evaluated held-out segment in the headline.',
    ...(out?.kind === 'cpcv' ? { sharpe: r.headline?.oosSharpeStatistic?.value ?? r.headline?.oosSharpeMedian ?? null, pbo: r.headline?.pbo ?? null, verdict: r.headline?.verdict ?? null } : {}),
  };
}

function priceIdentity(job: any, sources?: unknown, feeds?: HistoryFeed[]) {
  const ordered = (candles: any[] | undefined) => candles?.map(c => ({ time: c.time, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume })).sort((a, b) => a.time - b.time);
  const prices = job.universe ? Object.fromEntries(Object.entries(job.universe as Record<string, any[]>).map(([s, cs]) => [s, ordered(cs)])) : ordered(job.candles);
  const priceSources = Array.isArray(sources) ? [...sources].sort() : sources;
  // Keep venue tied to its symbol and range. Transport and failover commentary do not change the prices.
  const orderedFeeds = feeds?.map(({ symbol, from, to, source, venue }) => ({ symbol, from, to, source, venue }))
    .sort((a, b) => a.symbol.localeCompare(b.symbol) || a.from - b.from || a.to - b.to || a.source.localeCompare(b.source));
  const venues: NonNullable<typeof orderedFeeds> = [];
  for (const feed of orderedFeeds ?? []) {
    const prior = venues.at(-1);
    if (prior && prior.symbol === feed.symbol && prior.source === feed.source && prior.venue === feed.venue) prior.to = Math.max(prior.to, feed.to);
    else venues.push(feed);
  }
  // Price identity is independent of strategy, financing availability, fetch metadata and source ordering.
  const data = { symbols: job.universe ? Object.keys(job.universe).sort() : [job.symbol], tf: job.tf, prices, sources: priceSources, ...(venues?.length ? { venues } : {}) };
  return data;
}

export function dataFingerprint(job: any, sources?: unknown, feeds?: HistoryFeed[]): string {
  return sha(canonical(priceIdentity(job, sources, feeds)));
}

/** Identity of the actual search, independent of ledger state and request time. */
export function searchFingerprint(job: any, sources?: unknown, feeds?: HistoryFeed[]): string {
  const { costs, config, historyCoverage, priorTrials, priorLoadedTrials, preRegistered, registrationPrior, ledgerContributorIds, excludedLedgerContributorIds, dataWarnings, strategyDir, candles, universe, force, ...settings } = job;
  const strategyHash = job.strategyPath ? sha(fs.readFileSync(job.strategyPath)) : undefined;
  // Costs-only reruns reuse the same searches and evaluations. Replay still hashes the actual costs.
  const { costMultiplier, ...searchConfig } = config ?? {};
  return sha(canonical({ dataHash: dataFingerprint(job, sources, feeds), settings: { ...settings, config: searchConfig }, strategyHash }));
}

export function recordRun(id: string, request: unknown, job: any, out: any, extra: { sources?: unknown; candleFeeds?: HistoryFeed[] } = {}): RunManifest {
  fs.mkdirSync(RUNS_DIR, { recursive: true });
  const data = priceIdentity(job, extra.sources, extra.candleFeeds);
  const replayInputs = { data, magnifier: job.magnifier, assets: job.assets, fx: job.fx, financing: job.financing, financingBySymbol: job.financingBySymbol, dividends: job.dividends, dividendsBySymbol: job.dividendsBySymbol, membership: job.membership, inst: job.inst, instruments: job.instruments, config: job.config };

  const symbols = job.universe ? Object.keys(job.universe) : [job.symbol];
  const bars = job.candles ?? (job.universe ? Object.values(job.universe)[0] : undefined);
  const m: RunManifest = {
    id,
    createdAt: new Date().toISOString(),
    mode: job.mode,
    strategy: job.strategy,
    symbols,
    tf: job.tf,
    range: (bars as any[])?.length ? [(bars as any[])[0].time, (bars as any[]).at(-1).time] : null,
    request,
    costs: job.costs,
    code: codeFingerprint(job.strategyPath),
    ...(job.strategyPath ? { strategyFile: { path: path.resolve(job.strategyPath), hash: sha(fs.readFileSync(job.strategyPath)) } } : {}),
    dataHash: sha(canonical(data)),
    replayInputHash: sha(canonical(replayInputs)),
    resultHash: resultHash(out),
    sources: extra.sources,
    candleFeeds: extra.candleFeeds,
    headline: headline(out),
  };
  fs.writeFileSync(path.join(RUNS_DIR, `${id}.job.json.gz`), zlib.gzipSync(JSON.stringify(job)));
  fs.writeFileSync(path.join(RUNS_DIR, `${id}.json`), JSON.stringify(m, null, 2));
  prune();
  return m;
}

function prune() {
  const ms = fs.readdirSync(RUNS_DIR).filter((f) => /^[\w-]+\.json$/.test(f));
  if (ms.length <= KEEP) return;
  const byAge = ms.map((f) => ({ f, t: fs.statSync(path.join(RUNS_DIR, f)).mtimeMs })).sort((a, b) => a.t - b.t);
  for (const { f } of byAge.slice(0, ms.length - KEEP)) {
    const id = f.replace(/\.json$/, '');
    for (const x of [`${id}.json`, `${id}.job.json.gz`]) fs.rmSync(path.join(RUNS_DIR, x), { force: true });
  }
}

export function listRuns(limit = 50): RunManifest[] {
  if (!fs.existsSync(RUNS_DIR)) return [];
  return fs
    .readdirSync(RUNS_DIR)
    .filter((f) => /^[\w-]+\.json$/.test(f))
    .map((f) => JSON.parse(fs.readFileSync(path.join(RUNS_DIR, f), 'utf8')) as RunManifest)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, limit);
}

export function loadRun(id: string): { manifest: RunManifest; job: any } {
  if (!/^[\w-]+$/.test(id)) throw new Error(`bad run id ${id}`);
  const mf = path.join(RUNS_DIR, `${id}.json`);
  if (!fs.existsSync(mf)) throw new Error(`no run ${id} (see /api/lab-runs)`);
  return { manifest: JSON.parse(fs.readFileSync(mf, 'utf8')), job: JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(RUNS_DIR, `${id}.job.json.gz`))).toString('utf8')) };
}

export interface ReplayReport {
  costs?: ResearchCostReport;
  id: string;
  match: boolean;
  resultHash: { original: string; replay: string };
  dataHash: string;
  code: { original: RunManifest['code']; now: RunManifest['code']; changed: boolean };
  verdict: string;
  /** headline numbers that differ, when the result does not match */
  diffs: { key: string; original: unknown; replay: unknown }[];
}

export function compareReplay(manifest: RunManifest, out: any): ReplayReport {
  const now = codeFingerprint(manifest.strategyFile?.path);
  const h = resultHash(out);
  const match = h === manifest.resultHash;
  let strategyChanged = false;
  if (manifest.strategyFile) {
    try { strategyChanged = sha(fs.readFileSync(manifest.strategyFile.path)) !== manifest.strategyFile.hash; } catch { strategyChanged = true; }
  }
  const changed = now.hash !== manifest.code.hash || strategyChanged;
  const hl = headline(out);
  const diffs = Object.keys(hl)
    .filter((k) => canonical(hl[k]) !== canonical(manifest.headline[k]))
    .map((k) => ({ key: k, original: manifest.headline[k], replay: hl[k] }));
  const verdict = match
    ? `Reproduced exactly (result ${h}) on the same data${changed ? ', even though the code has changed since' : ' and the same code'}.`
    : changed
      ? `Different result: the code changed since the run (${manifest.code.commit ?? '?'}${manifest.code.dirty ? '+dirty' : ''} → ${now.commit ?? '?'}${now.dirty ? '+dirty' : ''}). Check out the original commit to reproduce it.`
      : 'Different result on the same data and the same code: the run is not deterministic. That is a bug; please report it.';
  return { id: manifest.id, costs: manifest.costs, match, resultHash: { original: manifest.resultHash, replay: h }, dataHash: manifest.dataHash, code: { original: manifest.code, now, changed }, verdict, diffs };
}
