/**
 * "Am I ready to trade real money?" — answered from the journal, not from how the last week felt.
 *
 * Each check is a bar that professional allocators and prop-firm evaluations actually use: a sample big
 * enough to mean something, an edge whose confidence interval clears zero, a drawdown you could survive
 * with real money, and the habits (stops, sizing, no revenge trades) that keep a real account alive.
 */
import type { Trade } from './types.ts';
import { bootstrapMeanCI } from './quant.ts';

export interface ReadinessCheck {
  id: string;
  label: string;
  pass: boolean;
  /** pass / fail, or no-data when there is nothing yet to judge (not a failure of the trader) */
  status?: 'pass' | 'fail' | 'no-data';
  /** 0..1 progress toward passing */
  progress: number;
  value: string;
  target: string;
  why: string;
}

export interface Readiness {
  ready: boolean;
  passed: number;
  total: number;
  checks: ReadinessCheck[];
  next: string;
}

export interface ReadinessOptions {
  minTrades?: number;
  maxDrawdown?: number;
  /** Current held options positions that breach account risk rules. */
  ruleBreaches?: number;
}

export function computeReadiness(all: Trade[], startingBalance: number, opts: ReadinessOptions = {}): Readiness {
  const minTrades = opts.minTrades ?? 100;
  const maxDd = opts.maxDrawdown ?? 0.2;
  const trades = all.filter((t) => t.status === 'closed' && t.exitReason !== 'reset').sort((a, b) => (a.closedAt ?? 0) - (b.closedAt ?? 0));
  const n = trades.length;
  const checks: ReadinessCheck[] = [];
  const pct = (v: number, d = 1) => `${(v * 100).toFixed(d)}%`;

  checks.push({
    id: 'sample',
    label: 'Enough trades',
    pass: n >= minTrades,
    progress: Math.min(1, n / minTrades),
    value: String(n),
    target: `≥ ${minTrades}`,
    why: 'Under ~100 trades, a winning record is mostly luck. The confidence interval is too wide to say anything.',
  });

  // edge: per-trade return on equity, so position sizing differences don't distort it
  const rets = trades.map((t) => (t.equityAtOpen > 0 ? t.pnl / t.equityAtOpen : 0));
  const ci = bootstrapMeanCI(rets, 0.95);
  checks.push({
    id: 'edge',
    label: 'Edge clears zero (95% confidence)',
    pass: !!ci && ci.lo > 0,
    progress: !ci ? 0 : ci.lo > 0 ? 1 : ci.mean > 0 ? Math.max(0, Math.min(0.9, ci.mean / (ci.mean - ci.lo))) : 0,
    value: ci ? `${pct(ci.mean, 2)} / trade (CI ${pct(ci.lo, 2)} … ${pct(ci.hi, 2)})` : '—',
    target: 'lower bound > 0',
    why: 'Positive average return is not enough; the bootstrap interval of that average has to stay above zero.',
  });

  const rs = trades.filter((t) => typeof t.rMultiple === 'number').map((t) => t.rMultiple as number);
  const expR = rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : null;
  checks.push({
    id: 'expectancy',
    label: 'Expectancy per trade',
    pass: expR !== null && expR >= 0.1 && rs.length >= Math.min(30, minTrades),
    progress: expR === null ? 0 : Math.max(0, Math.min(1, expR / 0.1)),
    value: expR === null ? 'no stops recorded' : `${expR.toFixed(2)}R over ${rs.length} trades`,
    target: '≥ 0.10R',
    why: 'Below ~0.1R per trade, real-world costs, slippage and bad days eat the edge.',
  });

  let eq = startingBalance;
  let peak = eq;
  let dd = 0;
  for (const t of trades) {
    eq += t.pnl;
    peak = Math.max(peak, eq);
    if (peak > 0) dd = Math.max(dd, 1 - eq / peak);
  }
  checks.push({
    id: 'drawdown',
    label: 'Survivable drawdown',
    pass: n > 0 && dd <= maxDd,
    progress: n === 0 ? 0 : dd <= maxDd ? 1 : Math.max(0, maxDd / dd),
    value: pct(dd),
    target: `≤ ${pct(maxDd, 0)}`,
    why: 'Most traders abandon a method, or a prop firm closes the account, somewhere past a 20% drawdown.',
  });

  const recent = trades.slice(-Math.max(minTrades, 50));
  const rate = (f: (t: Trade) => boolean) => (recent.length ? recent.filter(f).length / recent.length : 0);
  const stopRate = rate((t) => t.initialStop !== undefined && !t.flags.includes('stop_added_late'));
  checks.push({
    id: 'stops',
    label: 'Stop on every trade',
    pass: recent.length > 0 && stopRate >= 0.95,
    progress: Math.min(1, stopRate / 0.95),
    value: pct(stopRate, 0),
    target: '≥ 95% placed at entry',
    why: 'One trade without a stop can undo a hundred with one.',
  });

  const overRisk = rate((t) => t.flags.includes('risk_over_2pct') || t.flags.includes('high_leverage'));
  checks.push({
    id: 'sizing',
    label: 'Consistent sizing',
    pass: recent.length > 0 && overRisk <= 0.05,
    progress: recent.length ? Math.max(0, 1 - overRisk / 0.25) : 0,
    value: `${pct(overRisk, 0)} oversized`,
    target: '≤ 5% over 2% risk or 10× exposure',
    why: 'Oversized trades decide the account. Consistent size lets the edge, not one trade, decide.',
  });

  const tilt = rate((t) => t.flags.includes('revenge_size') || t.flags.includes('averaged_down') || t.flags.includes('stop_moved_away'));
  checks.push({
    id: 'tilt',
    label: 'No tilt',
    pass: recent.length > 0 && tilt <= 0.02,
    progress: recent.length ? Math.max(0, 1 - tilt / 0.2) : 0,
    value: `${pct(tilt, 0)} revenge / averaging down / stop moved away`,
    target: '≤ 2%',
    why: 'These are the habits that turn a bad day into a blown account, and real money makes them worse, not better.',
  });

  const liq = recent.filter((t) => t.flags.includes('liquidated')).length;
  checks.push({
    id: 'liquidation',
    label: 'No stop-outs',
    pass: recent.length > 0 && liq === 0,
    progress: recent.length ? (liq === 0 ? 1 : 0) : 0,
    value: String(liq),
    target: '0',
    why: 'Being liquidated means the leverage was wrong, not just the trade.',
  });

  // consistency: the edge should show up in most of the record, not one hot streak
  const thirds = [0, 1, 2].map((k) => trades.slice(Math.floor((k * n) / 3), Math.floor(((k + 1) * n) / 3)).reduce((a, t) => a + t.pnl, 0));
  const posThirds = n >= 30 ? thirds.filter((x) => x > 0).length : 0;
  checks.push({
    id: 'consistency',
    label: 'Consistent over time',
    pass: posThirds >= 2 && thirds[2] > 0,
    progress: n >= 30 ? posThirds / 3 : 0,
    value: n >= 30 ? `${posThirds} of 3 periods profitable, latest ${thirds[2] > 0 ? 'up' : 'down'}` : 'needs 30+ trades',
    target: '≥ 2 of 3, latest profitable',
    why: 'One great month in a flat year is variance. The latest third matters most: it is the trader you are now.',
  });

  if ((opts.ruleBreaches ?? 0) > 0) checks.push({ id: 'held_rule_breach', label: 'Resolve held rule breaches', pass: false, status: 'fail', progress: 0, value: `${opts.ruleBreaches} held options rule breach(es)`, target: '0', why: 'A held position exceeds an account rule.' });
  const passed = checks.filter((c) => c.pass).length;
  const ready = passed === checks.length;
  const firstFail = checks.find((c) => !c.pass);
  const next = (opts.ruleBreaches ?? 0) > 0 ? 'Resolve the rule breach first before continuing to trade.' : ready
    ? 'Every check passes. Start live with a small fraction of the planned size, and keep journaling. The same checks apply to live results.'
    : firstFail!.id === 'sample'
      ? `Keep trading the same method: ${minTrades - n} more trades before the statistics mean anything.`
      : `Next: ${firstFail!.label.toLowerCase()} (${firstFail!.value}; target ${firstFail!.target}).`;
  for (const c of checks) {
    c.status = c.pass ? 'pass' : n === 0 && c.id !== 'sample' && c.id !== 'held_rule_breach' ? 'no-data' : 'fail';
    if (c.status === 'no-data') c.value = `no closed trades yet (${c.value})`;
  }
  return { ready, passed, total: checks.length, checks, next };
}
