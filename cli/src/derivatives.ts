/**
 * Derivatives commands: option chains, smiles, vol surface, futures curves, multi-leg payoffs, and paper
 * options trading on the app's account (through the running server).
 */
import { futuresCurve, optionChain, YAHOO_FUTURES } from '@trader/data';
import { type OptionQuote, type Smile, americanPrice, buildSmile, bsm, parseLegs, payoff, termStructure, volSurface, yearsTo } from '@trader/shared';

type Flags = Record<string, string | boolean>;
type Out = (obj: unknown, human?: () => void) => void;

export const DERIV_HELP = `
Derivatives (free data: Deribit for BTC/ETH/SOL/XRP, Yahoo for US stocks/ETFs and exchange futures)
  options <BTC|ETH|SPY|…> [--expiry YYYY-MM-DD] [--strikes 14] [--expiries 6] [--rate 0.04]
                                Expiries with ATM IV, 25Δ risk reversal and butterfly, then the chain around
                                the money (bid/ask/mark in USD per unit, IV, delta) for one expiry
  smile <ROOT> [--expiry YYYY-MM-DD]
                                The implied-vol smile (OTM options), ATM IV, skew and curvature
  surface <ROOT>                IV by expiry × log-moneyness (−40% … +40%)
  curve <BTC|ETH|CL|GC|NG|ES|…> Futures term structure: basis and annualised carry (crypto vs index; exchange
                                futures vs the front month). Roots: ${Object.keys(YAHOO_FUTURES).join(' ')}
  payoff "<legs>" [--iv 0.5] [--days N] [--range 0.4]
                                Multi-leg P&L at expiry and N days from now, greeks, breakevens, max P/L.
                                Legs: "long 1 BTC-27DEC26-100000-C, short 1 BTC-27DEC26-110000-C" (prices from
                                the live chain, or add @price; Deribit @ below 1 is read as BTC), OCC names for
                                stocks (SPY261218C00600000), and "long 100 SPY @600" for the underlying
  option-order <SYMBOL> <buy|sell> <QTY> [--limit P]
                                Paper-trade an option on the app account (needs the server running)
  option-book                   Paper option positions, margin, greeks and recent fills`;

const pct = (x: number | null | undefined, d = 1) => (x === null || x === undefined || !Number.isFinite(x) ? '—' : `${(x * 100).toFixed(d)}%`);
const num = (x: number | null | undefined, d = 2) => (x === null || x === undefined || !Number.isFinite(x) ? '—' : x.toFixed(d));
const usd = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? '—' : `${x < 0 ? '-' : ''}$${Math.abs(x).toLocaleString('en-US', { maximumFractionDigits: Math.abs(x) < 10 ? 2 : 0 })}`);
const ymd = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
const flagNum = (f: Flags, k: string) => (f[k] === undefined || f[k] === true ? undefined : Number(f[k]));

function pickExpiry(quotes: OptionQuote[], now: number, want?: string | boolean): number {
  const expiries = [...new Set(quotes.map((q) => q.contract.expiry))].filter((e) => e > now).sort((a, b) => a - b);
  if (!expiries.length) throw new Error('no live expiries');
  if (typeof want === 'string') {
    const e = expiries.find((x) => ymd(x) === want);
    if (!e) throw new Error(`no expiry on ${want}; listed: ${expiries.map(ymd).join(' ')}`);
    return e;
  }
  // default: the first expiry at least a week out (weeklies a day from expiry are mostly noise)
  return expiries.find((e) => e - now > 7 * 86400) ?? expiries[0];
}

function termTable(smiles: Smile[]) {
  console.log('expiry      days   forward      ATM IV  25Δ RR   25Δ BF   strikes');
  for (const s of smiles) console.log(`${ymd(s.expiry)}  ${s.days.toFixed(0).padStart(5)}  ${num(s.forward, 2).padStart(11)}  ${pct(s.atmIv).padStart(7)}  ${pct(s.rr25).padStart(7)}  ${pct(s.bf25).padStart(7)}  ${String(s.points.length).padStart(5)}`);
}

async function server<T>(method: string, path: string, body?: unknown): Promise<T> {
  const port = Number(process.env.PORT ?? 4317);
  const r = await fetch(`http://127.0.0.1:${port}/api${path}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) }).catch(() => {
    throw new Error('the app server is not running (npm run dev)');
  });
  const j = (await r.json()) as any;
  if (!r.ok) throw new Error(j.error ?? j.message ?? `HTTP ${r.status}`);
  return j as T;
}

export async function derivCommand(cmd: string, pos: string[], flags: Flags, out: Out): Promise<boolean> {
  const now = Date.now() / 1000;
  switch (cmd) {
    case 'options': {
      const root = (pos[0] ?? 'BTC').toUpperCase();
      const c = await optionChain(root, { expiries: flagNum(flags, 'expiries') ?? 6, rate: flagNum(flags, 'rate') });
      const smiles = termStructure(c.quotes, now, c.rate);
      const exp = pickExpiry(c.quotes, now, flags.expiry);
      const rows = c.quotes.filter((q) => q.contract.expiry === exp);
      const F = rows[0]?.underlyingPrice ?? c.spot;
      const strikes = [...new Set(rows.map((q) => q.contract.strike))].sort((a, b) => a - b);
      const atm = strikes.reduce((best, k, i) => (Math.abs(k - F) < Math.abs(strikes[best] - F) ? i : best), 0);
      const half = Math.floor((flagNum(flags, 'strikes') ?? 14) / 2);
      const shown = strikes.slice(Math.max(0, atm - half), atm + half + 1);
      const T = yearsTo(exp, now);
      const b = c.source === 'deribit' ? 0 : c.rate - c.dividendYield;
      const delta = (q?: OptionQuote) => q?.markIv && T > 0 ? (q.contract.style === 'equity' ? americanPrice(q.contract, { S: c.spot, T, r: c.rate, b, sigma: q.markIv }) : bsm({ S: F, K: q.contract.strike, T, r: c.rate, b, sigma: q.markIv, type: q.contract.type })).delta : null;
      const chain = shown.map((k) => {
        const call = rows.find((q) => q.contract.strike === k && q.contract.type === 'call');
        const put = rows.find((q) => q.contract.strike === k && q.contract.type === 'put');
        return { strike: k, call, put, callDelta: delta(call), putDelta: delta(put) };
      });
      return (
        out({ root: c.root, model: c.source === 'deribit' ? 'european (Black-76)' : 'american (BAW)', source: c.source, spot: c.spot, rate: c.rate, expiry: exp, forward: F, term: smiles.map(({ points, ...s }) => s), chain }, () => {
          console.log(`${c.root} options - model: ${c.source === 'deribit' ? 'european (Black-76)' : 'american (BAW)'} · ${c.source} · spot ${num(c.spot)}${c.source === 'yahoo' ? ` · IVs solved at r=${pct(c.rate, 2)}, dividend yield ${pct(c.dividendYield, 2)}` : ' · premiums in USD (coin price × forward)'}\n`);
          termTable(smiles);
          console.log(`\n${ymd(exp)} chain (forward ${num(F)}, ${(T * 365).toFixed(1)} days). Prices USD per ${c.source === 'deribit' ? 'coin' : 'share (×100 per contract)'}.\n`);
          console.log('   bid      ask     mark    IV    Δ   │   STRIKE   │   bid      ask     mark    IV     Δ');
          for (const r of chain) {
            const side = (q?: OptionQuote, d?: number | null) => `${num(q?.bid).padStart(7)} ${num(q?.ask).padStart(8)} ${num(q?.mark).padStart(8)} ${pct(q?.markIv, 0).padStart(5)} ${num(d, 2).padStart(5)}`;
            const mark = r.strike === strikes[atm] ? '►' : ' ';
            console.log(`${side(r.call, r.callDelta)} │${mark}${String(r.strike).padStart(10)} │ ${side(r.put, r.putDelta)}`);
          }
        }),
        true
      );
    }

    case 'smile': {
      const root = (pos[0] ?? 'BTC').toUpperCase();
      const c = await optionChain(root, { expiries: 8, rate: flagNum(flags, 'rate') });
      const exp = pickExpiry(c.quotes, now, flags.expiry);
      const s = buildSmile(c.quotes, exp, now, c.rate);
      if (!s) throw new Error('no IVs for that expiry');
      return (
        out(s, () => {
          console.log(`${c.root} smile ${ymd(exp)} (${s.days.toFixed(0)} days), forward ${num(s.forward)}: ATM ${pct(s.atmIv)}, 25Δ RR ${pct(s.rr25)}${s.rr25 !== null ? (s.rr25 < 0 ? ' (puts richer — downside fear)' : ' (calls richer — upside chase)') : ''}, 25Δ BF ${pct(s.bf25)}${s.excluded ? ` · ${s.excluded} suspect point(s) left out of ATM, 25Δ and the expected move` : ''}\n`);
          const max = Math.max(...s.points.map((p) => p.iv));
          for (const p of s.points) console.log(`${String(p.strike).padStart(10)} ${p.type === 'call' ? 'C' : 'P'} ${pct(p.logMoneyness, 0).padStart(6)}  ${pct(p.iv).padStart(6)}  ${'█'.repeat(Math.round((p.iv / max) * 40))}${p.suspect ? '  suspect' : ''}`);
        }),
        true
      );
    }

    case 'surface': {
      const root = (pos[0] ?? 'BTC').toUpperCase();
      const c = await optionChain(root, { expiries: 10, rate: flagNum(flags, 'rate') });
      const v = volSurface(c.quotes, now, undefined, c.rate);
      return (
        out(v, () => {
          console.log(`${c.root} implied-vol surface (${c.source}); columns are ln(K/F)\n`);
          console.log('expiry       days ' + v.moneyness.map((m) => `${m > 0 ? '+' : ''}${(m * 100).toFixed(0)}%`.padStart(6)).join(''));
          for (const r of v.rows) console.log(`${ymd(r.expiry)} ${r.days.toFixed(0).padStart(6)} ` + r.iv.map((x) => (x === null ? '     ·' : pct(x, 0).padStart(6))).join('') + (r.excluded ? `  excluded ${r.excluded}` : ''));
        }),
        true
      );
    }

    case 'curve': {
      const root = (pos[0] ?? 'BTC').toUpperCase();
      const c = await futuresCurve(root);
      if (!c.length) throw new Error(`no futures quotes for ${root}`);
      const ref = c[0].source === 'deribit' ? 'index' : 'front month';
      return (
        out(c, () => {
          console.log(`${root} futures curve (${c[0].source}); basis and carry vs the ${ref} ${num(c[0].index)}\n`);
          console.log('contract          expiry      days        mark     basis   annualised   open interest');
          for (const x of c) console.log(`${x.symbol.padEnd(16)}  ${x.expiry ? ymd(x.expiry) : 'perpetual '}  ${x.days === null ? '    —' : x.days.toFixed(0).padStart(5)}  ${num(x.mark).padStart(10)}  ${pct(x.basis, 2).padStart(8)}  ${pct(x.annualized, 1).padStart(10)}  ${x.openInterest.toLocaleString('en-US').padStart(14)}${x.suspect ? '  ? ' + x.suspect : ''}`);
          const far = c.filter((x) => x.annualized !== null && !x.suspect).at(-1);
          if (far) console.log(`\n${far.annualized! > 0 ? 'Contango' : 'Backwardation'}: the far contract implies ${pct(far.annualized)} a year ${far.annualized! > 0 ? '— a long rolled forward pays it (cash-and-carry earns it)' : '— a long rolled forward earns it'}.`);
        }),
        true
      );
    }

    case 'payoff': {
      const text = pos.join(' ');
      if (!text) throw new Error('payoff "long 1 BTC-27DEC26-100000-C, short 1 BTC-27DEC26-110000-C"');
      const firstOption = /([A-Z]+-\d{1,2}[A-Z]{3}\d{2}-[\dd.]+-[CP])|([A-Z.]{1,6}\d{6}[CP]\d{8})/i.exec(text)?.[0];
      let quotes: OptionQuote[] = [];
      let spot = flagNum(flags, 'spot');
      let rate = flagNum(flags, 'rate') ?? 0;
      let divYield = 0;
      let source: 'deribit' | 'yahoo' | null = null;
      if (firstOption) {
        const root = /^[A-Z]+(?=-)/i.exec(firstOption)?.[0] ?? /^[A-Z.]+/i.exec(firstOption)![0];
        const c = await optionChain(root, { expiries: 10, rate: flagNum(flags, 'rate') });
        quotes = c.quotes;
        source = c.source;
        rate = c.rate;
        divYield = c.dividendYield;
        spot ??= c.source === 'deribit' ? quotes.find((q) => q.contract.symbol === firstOption.toUpperCase())?.underlyingPrice ?? c.spot : c.spot;
      }
      if (!spot) throw new Error('--spot is required without an option leg');
      const bySym = new Map(quotes.map((q) => [q.contract.symbol, q]));
      const legs = parseLegs(text, (c) => bySym.get(c.symbol)?.mark ?? undefined, spot);
      for (const l of legs) if (l.kind === 'option') l.iv ??= bySym.get(l.contract.symbol!)?.markIv ?? undefined;
      const days = flagNum(flags, 'days');
      const r = payoff(legs, { spot, now, at: days ? now + days * 86400 : undefined, r: rate, b: source === 'deribit' ? 0 : rate - divYield, iv: flagNum(flags, 'iv') ?? 0.5, range: flagNum(flags, 'range') ?? 0.4, steps: 16 });
      return (
        out({ ...r, legs: legs.map((l) => l.kind === 'option' ? { ...l, model: l.contract.style === 'crypto' ? 'european (Black-76)' : 'american (BAW)' } : l) }, () => {
          console.log(`${legs.length} legs · spot ${num(spot)} · net premium ${usd(r.netPremium)} (${r.netPremium >= 0 ? 'debit' : 'credit'})`);
          for (const l of legs) console.log(`  ${l.qty > 0 ? 'long ' : 'short'} ${Math.abs(l.qty)} ${l.kind === 'option' ? `${l.contract.symbol} @ ${num(l.price)} - model: ${l.contract.style === 'crypto' ? 'european (Black-76)' : 'american (BAW)'}${l.iv ? ` (IV ${pct(l.iv, 0)})` : ''}` : `underlying @ ${num(l.price)}`}`);
          console.log(`\nMax profit ${r.maxProfit === null ? 'unlimited' : usd(r.maxProfit)} · max loss ${r.maxLoss === null ? 'unlimited' : usd(r.maxLoss)} · breakevens ${r.breakevens.map((x) => num(x)).join(', ') || 'none'}`);
          console.log(`Greeks now: Δ ${num(r.greeks.delta, 3)}  Γ ${num(r.greeks.gamma, 5)}  vega ${usd(r.greeks.vega)}/vol pt  theta ${usd(r.greeks.theta)}/day`);
          console.log(`Mark ${usd(r.greeks.value)}  pnl ${usd(r.greeks.pnl)}`);
          console.log(`\n   price      at expiry   ${days ? `in ${days}d` : 'today'}`.padEnd(40));
          const pts = r.points.filter((p, i, a) => i % Math.max(1, Math.floor(a.length / 18)) === 0 || p.price === spot);
          for (const p of pts) console.log(`${num(p.price).padStart(10)}  ${usd(p.atExpiry).padStart(12)}  ${usd(p.atDate).padStart(12)}${p.price === spot ? '  ◄ spot' : ''}`);
        }),
        true
      );
    }

    case 'option-order': {
      const [symbol, side, qty] = pos;
      if (!symbol || (side !== 'buy' && side !== 'sell') || !qty) throw new Error('option-order <SYMBOL> <buy|sell> <QTY> [--limit P]');
      const r = await server<{ order: any }>('POST', '/options/orders', { symbol: symbol.toUpperCase(), side, qty: Number(qty), type: flags.limit ? 'limit' : 'market', limitPrice: flagNum(flags, 'limit') });
      return (out(r, () => console.log(`${r.order.status} ${r.order.side} ${r.order.qty} ${r.order.symbol}${r.order.fillPrice !== undefined ? ` at ${num(r.order.fillPrice)} USD/unit` : r.order.limitPrice ? ` limit ${r.order.limitPrice}` : ''}`)), true);
    }

    case 'option-book': {
      const r = await server<any>('GET', '/options/book');
      return (
        out(r, () => {
          console.log(`Option margin ${usd(r.margin)} · unrealised ${usd(r.unrealized)} · account free margin ${usd(r.account?.freeMargin)}`);
          if (!r.positions.length) console.log('No option positions.');
          for (const p of r.positions) console.log(`  ${p.qty > 0 ? '+' : ''}${p.qty} ${p.symbol.padEnd(22)} avg ${num(p.avgPrice)}  mark ${num(p.mark)}  P&L ${usd(p.unrealized)}`);
          for (const g of r.greeks) console.log(`  ${g.underlying}: Δ ${num(g.delta, 2)}  Γ ${num(g.gamma, 4)}  vega ${usd(g.vega)}/pt  theta ${usd(g.theta)}/day`);
          if (r.orders.length) console.log(`Open orders: ${r.orders.map((o: any) => `${o.side} ${o.qty} ${o.symbol} @ ${o.limitPrice}`).join('; ')}`);
          for (const f of r.fills.slice(-8).reverse()) console.log(`  ${new Date(f.time * 1000).toISOString().slice(0, 16)} ${f.kind.padEnd(10)} ${f.side} ${f.qty} ${f.symbol} @ ${num(f.price)}  realised ${usd(f.realized)}${f.note ? `  (${f.note})` : ''}`);
        }),
        true
      );
    }
  }
  return false;
}
