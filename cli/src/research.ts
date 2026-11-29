/**
 * Research-integrity commands: the multiple-testing ledger, the free tick archive, point-in-time membership.
 */
import { datasetKey, membersAt, statsVariance } from '@trader/backtest';
import { type CandleFetcher, loadHistory } from '@trader/backtest';
import { aggregateTape, levelDepthFromTape, resolveInstrument, tfSeconds } from '@trader/shared';
import * as repo from '../../apps/server/src/repo.ts';
import { sp500Membership } from '../../apps/server/src/pit-universe.ts';
import { MAX_TICK_DAYS, TICK_DIR, ticksFor } from '../../apps/server/src/ticks-store.ts';
import { trialsSummary } from '../../apps/server/src/trials-ledger.ts';
import { listRuns } from '../../apps/server/src/manifest.ts';

type Flags = Record<string, string | boolean>;

export const RESEARCH_HELP = `
Research integrity
  trials [SYMBOL[,SYMBOL…] [tf]]  The multiple-testing ledger: every optimise / walk-forward ever run, by dataset.
                                A later optimisation on the same data (≥50% overlapping range) deflates its winner
                                against ALL of these trials — across strategies, because a second strategy tried on
                                the same chart is still searching. With a symbol: that dataset's runs in detail.
  ticks <SYMBOL> [--from DATE] [--days 1] [--tf 1h]
                                Download (once, checksum-verified, cached in data/ticks) and inspect the free Binance
                                trade archive: prints, steps, inferred level depth, and a check that bars built from
                                the prints match the exchange's own bars exactly.
  sp500 [DATE]                  S&P 500 members on DATE from the point-in-time history (fja05680/sp500, MIT) —
                                the list a @sp500-pit backtest may trade on that day.
  lab-runs [--limit 20]         Recorded Lab runs from the app / MCP: id, mode, strategy, code commit + hash, data and
                                result hashes, headline numbers (data/runs/).
  lab-replay <id>               Re-run a recorded run from its stored data snapshot (needs the server) and check the
                                result matches bit for bit; if not, says whether the code changed since.`;

const parseTime = (s: string | boolean | undefined) => (!s || s === true ? undefined : /^\d+$/.test(s) ? Number(s) : Math.floor(Date.parse(s) / 1000));
const ymd = (t: number) => (Number.isFinite(t) ? new Date(t * 1000).toISOString().slice(0, 10) : '—');

export async function researchCommand(cmd: string, pos: string[], flags: Flags, fetch: () => CandleFetcher, out: (obj: unknown, human?: () => void) => void): Promise<boolean> {
  switch (cmd) {
    case 'lab-runs': {
      const runs = listRuns(Number(flags.limit ?? 20));
      out({ runs }, () => {
        if (!runs.length) return console.log('No recorded runs yet. Runs from the app, the API or the MCP research_run tool are recorded in data/runs/.');
        for (const r of runs) {
          const h = r.headline;
          const sr = typeof h.sharpe === 'number' ? `SR ${h.sharpe.toFixed(2)}${h.outOfSample === 'yes' ? ' OOS' : ''}` : '';
          console.log(`${r.id}  ${r.createdAt.slice(0, 16)}  ${r.mode.padEnd(21)} ${r.strategy.padEnd(20)} ${r.symbols.slice(0, 3).join(',')}${r.symbols.length > 3 ? `+${r.symbols.length - 3}` : ''} ${r.tf}  ${sr}  code ${r.code.commit ?? '?'}${r.code.dirty ? '+dirty' : ''}/${r.code.hash}  result ${r.resultHash}`);
        }
      });
      return true;
    }
    case 'lab-replay': {
      if (!pos[0]) throw new Error('usage: lab-replay <run id>  (see lab-runs)');
      const port = Number(process.env.PORT ?? 4317);
      const res = await globalThis.fetch(`http://127.0.0.1:${port}/api/lab-runs/${encodeURIComponent(pos[0])}/replay`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => null);
      if (!res) throw new Error('lab-replay needs the server running (npm run dev)');
      const r: any = await res.json();
      if (!res.ok) throw new Error(r?.error ?? r?.message ?? `HTTP ${res.status}`);
      out(r, () => {
        console.log(`${r.match ? 'MATCH' : 'DIFFERENT'}  ${r.verdict}`);
        console.log(`  result ${r.resultHash.original} → ${r.resultHash.replay}   data ${r.dataHash}   code ${r.code.original.hash} → ${r.code.now.hash}`);
        for (const d of r.diffs) console.log(`  ${d.key}: ${d.original} → ${d.replay}`);
      });
      return true;
    }
    case 'trials': {
      if (pos[0]) {
        const key = datasetKey(pos[0].split(',').map((s) => resolveInstrument(s).symbol), pos[1] ?? '1d');
        const rows = repo.trialsFor(key);
        return (
          out({ key, rows }, () => {
            if (!rows.length) return console.log(`No optimisation has been run on ${key} yet.`);
            let n = 0;
            for (const r of rows) {
              n += r.n;
              const v = statsVariance(r);
              console.log(`${new Date(r.time * 1000).toISOString().slice(0, 16)}  ${r.kind.padEnd(21)} ${r.strategy.padEnd(22)} ${ymd(r.from)} → ${ymd(r.to)}  ${String(r.n).padStart(5)} trials${v !== null ? `  sd(SR/bar) ${Math.sqrt(v).toFixed(4)}` : ''}`);
            }
            console.log(`\n${n} trials on ${key}. The next optimisation on overlapping data counts all of them.`);
          }),
          true
        );
      }
      const g = await trialsSummary();
      return (
        out(g, () => {
          if (!g.length) return console.log('The ledger is empty: no optimisation or walk-forward has been run yet.');
          for (const x of g)
            console.log(`${x.key.padEnd(34)} ${String(x.trials).padStart(6)} trials in ${String(x.runs).padStart(3)} run(s)  ${ymd(x.from)} → ${ymd(x.to)}  ${Object.entries(x.strategies).map(([s, n]) => `${s} ${n}${x.strategySources[s] === 'not loaded' ? ' (not loaded)' : ''}`).join(', ')}`);
          console.log('\nEach dataset\'s total is the N its next Deflated Sharpe is judged against.');
        }),
        true
      );
    }

    case 'ticks': {
      const [sym] = pos;
      if (!sym) throw new Error('usage: ticks <SYMBOL> [--from DATE] [--days 1] [--tf 1h]');
      const days = flags.days ? Number(flags.days) : 1;
      if (!(days >= 1 && days <= MAX_TICK_DAYS)) throw new Error(`--days takes 1–${MAX_TICK_DAYS}`);
      // default: the last complete UTC day (the archive publishes the morning after)
      const from = parseTime(flags.from) ?? (Math.floor(Date.now() / 86400000) - 1 - days) * 86400;
      const to = from + days * 86400;
      const t0 = Date.now();
      const r = await ticksFor(sym, from, to, (d, i, n, cached) => !flags.json && process.stderr.write(`\r  ${d} (${i}/${n}${cached ? ', cached' : ''})   `));
      if (!flags.json) process.stderr.write('\n');
      const tape = r.tape;
      const tf = String(flags.tf ?? '1h');
      const built = aggregateTape(tape, tfSeconds(tf));
      let exact = 0;
      let compared = 0;
      if (built.length) {
        const ex = await loadHistory(fetch(), resolveInstrument(sym).symbol, tf, { from, to: to - 1 }).catch(() => ({ candles: [] }));
        const byTime = new Map(ex.candles.map((c) => [c.time, c]));
        for (const b of built) {
          const c = byTime.get(b.time);
          if (!c) continue;
          compared++;
          if (c.open === b.open && c.high === b.high && c.low === b.low && c.close === b.close) exact++;
        }
      }
      const depth = tape.length ? levelDepthFromTape(tape, 0, tape.length) : undefined;
      const res = { symbol: tape.symbol, days: r.days, missing: r.missing, steps: tape.length, bars: built.length, barsCompared: compared, barsExact: exact, levelDepth: depth, cache: TICK_DIR, ms: Date.now() - t0 };
      return (
        out(res, () => {
          console.log(`${tape.symbol}: ${r.days.length} day(s) ${r.days[0] ?? ''}${r.days.length > 1 ? ` → ${r.days[r.days.length - 1]}` : ''}${r.missing.length ? `, missing ${r.missing.join(', ')}` : ''}`);
          console.log(`  ${tape.length.toLocaleString()} print steps (consecutive same-price, same-side prints merged within a minute)`);
          console.log(`  ${tf} bars built from prints: ${built.length}; identical to the exchange's bars: ${exact}/${compared}`);
          console.log(`  inferred resting depth per level (median volume at levels traded through): ${depth?.toPrecision(3) ?? '—'} ${resolveInstrument(sym).base}`);
          console.log(`  cached in ${TICK_DIR} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
        }),
        true
      );
    }

    case 'sp500': {
      const t = parseTime(pos[0]) ?? Math.floor(Date.now() / 1000);
      const mem = await sp500Membership();
      const list = membersAt(mem, t);
      return (
        out({ date: ymd(t), count: list.length, source: mem.source, members: list }, () => {
          console.log(`${list.length} S&P 500 members on ${ymd(t)} — ${mem.source}`);
          console.log(list.join(' '));
        }),
        true
      );
    }
  }
  return false;
}
