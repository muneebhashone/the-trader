import { useEffect, useMemo, useState } from 'react';
import { type OrderType, type TimeInForce, atr, fmtUsd, fromUnits, marketPhase, resolveInstrument, toUnits, uid } from '@trader/shared';
import { liquidationPrice, riskReward, sizeForRisk } from '@trader/engine';
import { S, chartBars, effectiveAccountId, toast, useStore } from '../lib/store';
import { placeOrder } from '../lib/actions';
import { distanceLabel, qtyLabel, usdPerQuote } from '../lib/money';

type PanelType = 'market' | 'limit' | 'stop' | 'stop_limit' | 'trailing_stop' | 'oco';
const TYPES: { v: PanelType; label: string; help: string }[] = [
  { v: 'market', label: 'Market', help: 'Fill now at the best available price (ask to buy, bid to sell). You pay the spread and maybe slippage.' },
  { v: 'limit', label: 'Limit', help: 'Fill only at your price or better. Buy limits sit below the market, sell limits above.' },
  { v: 'stop', label: 'Stop', help: 'Becomes a market order once price touches the stop. Buy stops sit above the market (breakouts).' },
  { v: 'stop_limit', label: 'Stop-Limit', help: 'When the stop triggers, places a limit order — no slippage beyond your limit, but it may not fill.' },
  { v: 'trailing_stop', label: 'Trailing', help: 'A stop that follows price by a fixed distance/percent and never moves back. Usually used to exit.' },
  { v: 'oco', label: 'OCO', help: 'Two orders, one cancels the other. E.g. buy stop above a range + buy limit at support.' },
];

export function OrderPanel() {
  const cfg = useStore((s) => s.charts[s.activeChart]);
  const replay = useStore((s) => s.replay);
  const replayChartId = useStore((s) => s.replayChartId);
  const isReplay = !!replay && replayChartId === cfg.id;
  const symbol = isReplay ? replay!.symbol : cfg.symbol;
  const inst = useMemo(() => resolveInstrument(symbol), [symbol]);
  const liveQuote = useStore((s) => s.quotes[symbol]);
  const quotes = useStore((s) => s.quotes);
  const account = useStore((s) => s.accounts[effectiveAccountId(s)]);
  const draft = useStore((s) => s.orderDraft);
  useStore((s) => s.replay?.index); // re-render on replay bars

  const bars = chartBars.get(cfg.id) ?? [];
  const lastBar = bars[bars.length - 1];
  const quote = isReplay
    ? lastBar && { bid: lastBar.close - inst.defaultSpread / 2, ask: lastBar.close + inst.defaultSpread / 2, last: lastBar.close }
    : liveQuote;
  const atrV = useMemo(() => atr(bars.slice(-100), 14).at(-1) ?? (quote?.last ?? 0) * 0.01, [bars.length, symbol, lastBar?.time]);

  const [side, setSide] = useState<'buy' | 'sell'>('buy');
  const [type, setType] = useState<PanelType>('market');
  const [sizeMode, setSizeMode] = useState<'qty' | 'risk'>('risk');
  const [qty, setQty] = useState('');
  const [riskPct, setRiskPct] = useState('1');
  const [price, setPrice] = useState('');
  const [stopPrice, setStopPrice] = useState('');
  const [trail, setTrail] = useState('');
  const [trailMode, setTrailMode] = useState<'amount' | 'percent'>('percent');
  const [useSL, setUseSL] = useState(true);
  const [useTP, setUseTP] = useState(true);
  const [sl, setSl] = useState('');
  const [tp, setTp] = useState('');
  const [lev, setLev] = useState(1);
  const [tif, setTif] = useState<TimeInForce>('GTC');
  const [oco2Type, setOco2Type] = useState<'limit' | 'stop'>('limit');
  const [oco2Price, setOco2Price] = useState('');
  const [oco1Type, setOco1Type] = useState<'limit' | 'stop'>('stop');
  const [busy, setBusy] = useState(false);

  const maxLev = Math.max(1, Math.min(inst.maxLeverage, account?.account.settings.maxLeverage[inst.market] ?? inst.maxLeverage));
  const existing = account?.positions.find((p) => p.symbol === symbol);

  // reset sensible defaults when the symbol changes
  useEffect(() => {
    setPrice('');
    setStopPrice('');
    setSl('');
    setTp('');
    setQty(inst.market === 'forex' ? '0.1' : inst.market === 'stock' ? '10' : '');
    setLev(Math.min(maxLev, account?.account.settings.defaultLeverage[inst.market] ?? 1));
    setTrail('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol]);

  // apply drafts from the chart's position tool
  useEffect(() => {
    if (!draft) return;
    if (draft.side) setSide(draft.side);
    if (draft.type) setType(draft.type);
    if (draft.price !== undefined) setPrice(String(draft.price));
    if (draft.stopLoss !== undefined) (setUseSL(true), setSl(String(draft.stopLoss)));
    if (draft.takeProfit !== undefined) (setUseTP(true), setTp(String(draft.takeProfit)));
    S().set({ orderDraft: null });
  }, [draft?.nonce]);

  const p = inst.pricePrecision;
  const mkt = quote ? (side === 'buy' ? quote.ask : quote.bid) : undefined;
  const entry = type === 'market' || type === 'trailing_stop' ? mkt : type === 'limit' ? Number(price) || mkt : type === 'oco' ? Number(price) || mkt : Number(stopPrice) || mkt;
  const dir = side === 'buy' ? 1 : -1;
  const defSl = entry ? +(entry - dir * atrV * 1.5).toFixed(p) : undefined;
  const defTp = entry ? +(entry + dir * atrV * 3).toFixed(p) : undefined;
  const slV = useSL ? (sl === '' ? defSl : Number(sl)) : undefined;
  const tpV = useTP ? (tp === '' ? defTp : Number(tp)) : undefined;
  const usdq = usdPerQuote(inst, quotes);
  const equity = account?.summary.equity ?? 0;
  const riskBudget = (equity * Number(riskPct || 0)) / 100;
  const units =
    sizeMode === 'risk' && slV !== undefined && entry
      ? sizeForRisk(inst, entry, slV, riskBudget, usdq)
      : toUnits(inst, Number(qty) || 0);
  const notional = entry ? units * entry * usdq : 0;
  const margin = notional / lev;
  const riskUsd = slV !== undefined && entry ? Math.abs(entry - slV) * units * usdq : undefined;
  const rewardUsd = tpV !== undefined && entry ? Math.abs(tpV - entry) * units * usdq : undefined;
  const rr = entry ? riskReward(side, entry, slV, tpV) : null;
  const feeRate = type === 'limit' ? inst.makerFee : inst.takerFee;
  const fee = notional * feeRate * 2;
  const liq = lev > 1 && entry ? liquidationPrice(side === 'buy' ? 'long' : 'short', entry, lev, account?.account.settings.stopOutLevel ?? 0.5) : undefined;
  const pipValue = inst.pipSize ? inst.pipSize * units * usdq : undefined;
  const riskPctActual = riskUsd !== undefined && equity ? (riskUsd / equity) * 100 : undefined;
  const phase = marketPhase(inst.session, Date.now() / 1000);
  const slWrong = slV !== undefined && entry !== undefined && (side === 'buy' ? slV >= entry : slV <= entry);
  const tpWrong = tpV !== undefined && entry !== undefined && (side === 'buy' ? tpV <= entry : tpV >= entry);

  const submit = async () => {
    if (!units || units <= 0) return toast('Set a size (or a stop loss when sizing by risk).', 'warn');
    if (slWrong) return toast(`Stop loss must be ${side === 'buy' ? 'below' : 'above'} the entry.`, 'warn');
    if (tpWrong) return toast(`Take profit must be ${side === 'buy' ? 'above' : 'below'} the entry.`, 'warn');
    setBusy(true);
    try {
      const base = { symbol, side, qty: units, leverage: lev, tif, stopLoss: slV, takeProfit: tpV };
      if (type === 'oco') {
        const group = uid('g_');
        const p1 = Number(price), p2 = Number(oco2Price);
        if (!p1 || !p2) throw new Error('Both OCO prices are required');
        const leg = (t: 'limit' | 'stop', pr: number) => ({ ...base, type: t as OrderType, ...(t === 'limit' ? { price: pr } : { stopPrice: pr }), ocoGroup: group });
        await placeOrder(leg(oco1Type, p1));
        await placeOrder(leg(oco2Type, p2));
      } else {
        const req: any = { ...base, type };
        if (type === 'limit' || type === 'stop_limit') req.price = Number(price) || undefined;
        if (type === 'stop' || type === 'stop_limit') req.stopPrice = Number(stopPrice) || undefined;
        if (type === 'trailing_stop') {
          req[trailMode === 'percent' ? 'trailPercent' : 'trailAmount'] = Number(trail);
          delete req.stopLoss;
        }
        await placeOrder(req);
      }
    } catch {
      /* toast shown */
    } finally {
      setBusy(false);
    }
  };

  const help = TYPES.find((t) => t.v === type)!.help;
  const unitName = inst.market === 'forex' ? 'lots' : inst.market === 'stock' ? 'shares' : inst.base;
  const input = (v: string, set: (x: string) => void, ph?: string) => <input className="num w-full text-right" value={v} placeholder={ph} onChange={(e) => set(e.target.value)} />;

  return (
    <div className="flex flex-col gap-2 p-2 text-[12px]">
      <div className="flex items-center justify-between">
        <div>
          <span className="text-[14px] font-semibold">{inst.display}</span> <span className="muted">{inst.name}</span>
        </div>
        {isReplay ? <span className="chip chip-warn">replay</span> : phase !== 'open' && <span className="chip">{phase}</span>}
      </div>
      <div className="grid grid-cols-[1fr_auto_1fr] items-stretch gap-1">
        <button className={`btn-sell rounded py-1.5 ${side === 'sell' ? '' : 'opacity-50'}`} onClick={() => setSide('sell')}>
          <div className="text-[11px]">SELL</div>
          <div className="num text-[14px] font-semibold">{quote ? quote.bid.toFixed(p) : '—'}</div>
        </button>
        <div className="muted flex flex-col items-center justify-center text-[10px]" title="Spread: the gap between bid and ask — your cost to enter">
          <span>spread</span>
          <span className="num">{quote ? (inst.pipSize ? ((quote.ask - quote.bid) / inst.pipSize).toFixed(1) : (quote.ask - quote.bid).toFixed(p)) : '—'}</span>
        </div>
        <button className={`btn-buy rounded py-1.5 ${side === 'buy' ? '' : 'opacity-50'}`} onClick={() => setSide('buy')}>
          <div className="text-[11px]">BUY</div>
          <div className="num text-[14px] font-semibold">{quote ? quote.ask.toFixed(p) : '—'}</div>
        </button>
      </div>

      <div className="flex flex-wrap gap-0.5">
        {TYPES.map((t) => (
          <button key={t.v} className={`tab px-2 py-1 ${type === t.v ? 'active' : ''}`} onClick={() => setType(t.v)}>
            {t.label}
          </button>
        ))}
      </div>
      <div className="muted text-[11px] leading-snug">{help}</div>

      {(type === 'limit' || type === 'stop_limit') && (
        <Field label="Limit price">
          {input(price, setPrice, mkt?.toFixed(p))}
        </Field>
      )}
      {(type === 'stop' || type === 'stop_limit') && <Field label="Stop (trigger)">{input(stopPrice, setStopPrice, mkt?.toFixed(p))}</Field>}
      {type === 'trailing_stop' && (
        <Field label="Trail">
          <div className="flex gap-1">
            {input(trail, setTrail, trailMode === 'percent' ? '1.5' : atrV.toFixed(p))}
            <select value={trailMode} onChange={(e) => setTrailMode(e.target.value as any)}>
              <option value="percent">%</option>
              <option value="amount">price</option>
            </select>
          </div>
        </Field>
      )}
      {type === 'oco' && (
        <>
          <Field label="Leg 1">
            <div className="flex gap-1">
              <select value={oco1Type} onChange={(e) => setOco1Type(e.target.value as any)}>
                <option value="stop">stop</option>
                <option value="limit">limit</option>
              </select>
              {input(price, setPrice, 'price')}
            </div>
          </Field>
          <Field label="Leg 2">
            <div className="flex gap-1">
              <select value={oco2Type} onChange={(e) => setOco2Type(e.target.value as any)}>
                <option value="limit">limit</option>
                <option value="stop">stop</option>
              </select>
              {input(oco2Price, setOco2Price, 'price')}
            </div>
          </Field>
        </>
      )}

      <div className="flex items-center gap-1">
        <button className={`tab px-2 py-0.5 ${sizeMode === 'risk' ? 'active' : ''}`} onClick={() => setSizeMode('risk')} title="Size the position so hitting the stop loses exactly this % of equity">
          Size by risk
        </button>
        <button className={`tab px-2 py-0.5 ${sizeMode === 'qty' ? 'active' : ''}`} onClick={() => setSizeMode('qty')}>
          Size by {unitName}
        </button>
      </div>
      {sizeMode === 'risk' ? (
        <Field label="Risk % of equity">
          <div className="flex items-center gap-1">
            {input(riskPct, setRiskPct, '1')}
            {[0.5, 1, 2].map((r) => (
              <button key={r} className="btn px-1.5 py-0 text-[11px]" onClick={() => setRiskPct(String(r))}>
                {r}%
              </button>
            ))}
          </div>
        </Field>
      ) : (
        <Field label={`Size (${unitName})`}>{input(qty, setQty, inst.market === 'forex' ? '0.10' : '0')}</Field>
      )}
      <div className="muted -mt-1 text-right text-[11px]">
        = {qtyLabel(inst, units)}
        {inst.market === 'forex' && ` (${units.toLocaleString()} units)`}
        {sizeMode === 'risk' && !useSL && <span className="warn"> — sizing by risk needs a stop loss</span>}
      </div>

      <Field label={`Leverage (max ${maxLev}×)`}>
        <div className="flex items-center gap-2">
          <input type="range" min={1} max={maxLev} step={1} value={lev} onChange={(e) => setLev(Number(e.target.value))} className="flex-1" disabled={!!existing} />
          <input className="num w-14 text-right" value={lev} disabled={!!existing} onChange={(e) => setLev(Math.max(1, Math.min(maxLev, Number(e.target.value) || 1)))} />
        </div>
      </Field>
      {existing && <div className="muted -mt-1 text-[11px]">Adding to an open position uses its leverage ({existing.leverage}×).</div>}

      <div className="grid grid-cols-2 gap-2">
        <div>
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={useSL} onChange={(e) => setUseSL(e.target.checked)} disabled={type === 'trailing_stop'} />
            <span className="down">Stop loss</span>
          </label>
          {useSL && input(sl, setSl, defSl?.toFixed(p))}
          {useSL && slV !== undefined && entry && <div className={`text-[10px] ${slWrong ? 'down' : 'muted'}`}>{distanceLabel(inst, entry, slV)}</div>}
        </div>
        <div>
          <label className="flex items-center gap-1">
            <input type="checkbox" checked={useTP} onChange={(e) => setUseTP(e.target.checked)} />
            <span className="up">Take profit</span>
          </label>
          {useTP && input(tp, setTp, defTp?.toFixed(p))}
          {useTP && tpV !== undefined && entry && <div className={`text-[10px] ${tpWrong ? 'down' : 'muted'}`}>{distanceLabel(inst, entry, tpV)}</div>}
        </div>
      </div>
      <Field label="Time in force">
        <select value={tif} onChange={(e) => setTif(e.target.value as TimeInForce)} className="w-full" title="GTC: until cancelled · DAY: expires at session end · IOC/FOK: fill immediately or cancel">
          <option value="GTC">GTC — good till cancelled</option>
          <option value="DAY">DAY — expires at session end</option>
          <option value="IOC">IOC — immediate or cancel</option>
          <option value="FOK">FOK — fill or kill</option>
        </select>
      </Field>

      <div className="card grid grid-cols-2 gap-x-3 gap-y-0.5 p-2 text-[11px]">
        <Kv k="Entry ≈" v={entry?.toFixed(p) ?? '—'} />
        <Kv k="Notional" v={fmtUsd(notional)} />
        <Kv k="Margin" v={fmtUsd(margin)} warn={margin > (account?.summary.freeMargin ?? Infinity)} />
        <Kv k="Est. fees (in+out)" v={fmtUsd(fee)} />
        <Kv k="Risk" v={riskUsd !== undefined ? `${fmtUsd(riskUsd)} (${riskPctActual!.toFixed(2)}%)` : 'no stop!'} warn={riskUsd === undefined || (riskPctActual ?? 0) > 2} />
        <Kv k="Reward" v={rewardUsd !== undefined ? fmtUsd(rewardUsd) : '—'} />
        <Kv k="R:R" v={rr !== null ? `1 : ${rr.toFixed(2)}` : '—'} warn={rr !== null && rr < 1} />
        {pipValue !== undefined && <Kv k="Pip value" v={fmtUsd(pipValue)} />}
        {liq !== undefined && <Kv k="Liq. price ≈" v={liq.toFixed(p)} warn />}
        <Kv k="Exposure" v={equity ? `${(notional / equity).toFixed(2)}× equity` : '—'} warn={equity > 0 && notional / equity > 10} />
      </div>
      {!useSL && type !== 'trailing_stop' && <div className="warn text-[11px]">No stop loss: one bad move can erase many good trades. The journal will flag it.</div>}
      {(riskPctActual ?? 0) > 2 && <div className="warn text-[11px]">Risking more than 2% of equity on one trade.</div>}

      <button className={`${side === 'buy' ? 'btn-buy' : 'btn-sell'} py-2 text-[13px] font-semibold`} disabled={busy || !quote} onClick={submit}>
        {busy ? 'Sending…' : `${side === 'buy' ? 'Buy' : 'Sell'} ${qtyLabel(inst, units)} ${type === 'market' ? '@ market' : type.replace('_', ' ')}`}
      </button>
      {!quote && <div className="muted text-[11px]">Waiting for a price…</div>}
      <div className="muted text-[10px]">
        {inst.market === 'forex' && `1 lot = ${inst.lotSize.toLocaleString()} ${inst.base}. `}
        {inst.market === 'crypto' && `Fees: ${(inst.makerFee * 100).toFixed(2)}% maker / ${(inst.takerFee * 100).toFixed(2)}% taker. Leverage > 1× pays funding every 8h. `}
        {inst.market === 'stock' && 'US stocks trade 18:30–01:00 PKT (19:30–02:00 in winter). Gaps happen overnight. '}
        {inst.market === 'forex' && 'Positions held past 02:00/03:00 PKT pay or earn swap (triple on Wednesday).'}
      </div>
      <div className="muted text-[10px]">Units: {fromUnits(inst, units)} {unitName}</div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[110px_1fr] items-center gap-2">
      <span className="label">{label}</span>
      {children}
    </div>
  );
}

function Kv({ k, v, warn }: { k: string; v: string; warn?: boolean }) {
  return (
    <>
      <span className="muted">{k}</span>
      <span className={`num text-right ${warn ? 'warn' : ''}`}>{v}</span>
    </>
  );
}
