import { spawnSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import fs from 'node:fs';
import type { BarContext, Strategy } from './types.ts';
import type { RunOptions } from './engine.ts';

let detected: { command: string; args: string[] } | null | undefined;
export function findPython(): { command: string; args: string[] } | undefined {
  if (detected !== undefined) return detected ?? undefined;
  for (const [command, ...args] of [['python3'], ['python'], ['py', '-3']]) {
    const r = spawnSync(command, [...args, '--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    if (!r.error && r.status === 0) return detected = { command, args };
  }
  detected = null;
}

const metadataCache = new Map<string, { mtime: number; meta: any }>();

// The worker keeps the Python process alive while the synchronous broker waits for each reply.
// A shared buffer permits the existing synchronous runBacktest API to remain unchanged.
const workerCode = `
const { parentPort, workerData } = require('node:worker_threads');
const { spawn } = require('node:child_process');
const ctl = new Int32Array(workerData.buffer, 0, 3);
const bytes = new Uint8Array(workerData.buffer, 12);
const child = spawn(workerData.command, [...workerData.args, '-u', workerData.file], { stdio: ['pipe','pipe','pipe'], windowsHide: true });
Atomics.store(ctl, 2, child.pid || 0);
let pending = '', stderr = '', dead = '';
function reply(s) { const b = Buffer.from(s); if (b.length > bytes.length) { reply(JSON.stringify({error:'Python response too large'})); return; } bytes.set(b); Atomics.store(ctl, 1, b.length); Atomics.store(ctl, 0, 1); Atomics.notify(ctl, 0); }
child.stdout.setEncoding('utf8');
child.stdout.on('data', chunk => { pending += chunk; const p = pending.indexOf('\\n'); if (p >= 0) { const line = pending.slice(0,p); pending = pending.slice(p+1); reply(line); } });
child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
child.on('error', e => { dead = e.message; reply(JSON.stringify({error:dead})); });
child.on('exit', (code) => { dead = 'Python exited (' + code + '): ' + stderr; reply(JSON.stringify({error:dead})); });
parentPort.on('message', msg => { if (dead) { reply(JSON.stringify({error:dead})); return; } child.stdin.write(msg); });
`;

class PythonProcess {
  private buffer = new SharedArrayBuffer(12 + 1024 * 1024);
  private ctl = new Int32Array(this.buffer, 0, 3);
  private worker: Worker;
  constructor(py: { command: string; args: string[] }, file: string, private timeout: number) {
    this.worker = new Worker(workerCode, { eval: true, workerData: { ...py, file, buffer: this.buffer } });
  }
  send(message: string): any {
    Atomics.store(this.ctl, 0, 0);
    this.worker.postMessage(message);
    if (Atomics.wait(this.ctl, 0, 0, this.timeout) === 'timed-out') throw new Error(`Python strategy timed out after ${this.timeout}ms waiting for a bar response`);
    const line = Buffer.from(new Uint8Array(this.buffer, 12, Atomics.load(this.ctl, 1))).toString('utf8');
    let result: any;
    try { result = JSON.parse(line); } catch { throw new Error(`Python strategy returned invalid JSON: ${line.slice(0, 200)}`); }
    if (result.error) throw new Error(`Python strategy: ${result.error}`);
    if (!Array.isArray(result.actions)) throw new Error('Python strategy response must contain an actions array');
    return result;
  }
  close() { const pid = Atomics.load(this.ctl, 2); if (pid) { try { process.kill(pid); } catch { /* already exited */ } } void this.worker.terminate(); }
}

export function loadPythonStrategy(file: string): Strategy<any> {
  const py = findPython();
  if (!py) throw new Error('Python not found (tried python3, python and py -3)');
  const mtime = fs.statSync(file).mtimeMs;
  let meta: any = metadataCache.get(file)?.mtime === mtime ? metadataCache.get(file)!.meta : undefined;
  if (!meta) {
    const description = spawnSync(py.command, [...py.args, file, '--describe'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    if (description.error || description.status !== 0) throw new Error(`Python strategy metadata failed: ${description.error?.message ?? description.stderr}`);
    try { meta = JSON.parse(description.stdout); } catch { throw new Error('Python strategy --describe must print JSON metadata'); }
    metadataCache.set(file, { mtime, meta });
  }
  if (!meta.name || !meta.params || typeof meta.params !== 'object') throw new Error('Python strategy metadata needs name and params');
  let process: PythonProcess | undefined;
  let opts: RunOptions;
  let initialized = false;
  return {
    name: meta.name, description: meta.description ?? '', params: meta.params, assets: meta.assets ?? [], warmup: () => 1,
    beginRun(runOpts: RunOptions) { opts = runOpts; initialized = false; process = new PythonProcess(py, file, runOpts.pythonTimeoutMs ?? 5000); },
    endRun() { process?.close(); process = undefined; },
    onBar(ctx: BarContext) {
      const assets = Object.fromEntries((meta.assets ?? []).map((symbol: string) => {
        const view = ctx.asset(symbol);
        return [symbol, view.bars ? view.candle() : null];
      }));
      const init = initialized ? '' : JSON.stringify({ t: 'init', params: ctx.params, meta: { symbol: opts.symbol, tf: opts.tf, inst: ctx.inst } }) + '\n';
      initialized = true;
      const msg = { t: 'bar', i: ctx.i, bar: ctx.candle(), position: ctx.position, equity: ctx.equity, assets };
      const reply = process!.send(init + JSON.stringify(msg) + '\n');
      for (const action of reply.actions) {
        if (!action || typeof action !== 'object' || Object.keys(action).length !== 1) throw new Error('Python strategy returned an invalid action');
        if ('buy' in action) ctx.buy(action.buy);
        else if ('sell' in action) ctx.sell(action.sell);
        else if ('exit' in action) ctx.exit(action.exit?.reason);
        else if ('setStops' in action) ctx.setStops(action.setStops);
        else if ('plot' in action) ctx.plot(action.plot.name, action.plot.value);
        else throw new Error(`Python strategy returned an unknown action: ${Object.keys(action)[0]}`);
      }
    },
  } as Strategy<any>;
}
