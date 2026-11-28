import { useEffect, useMemo, useState } from 'react';
import { type OrderType, type TimeInForce, atr, fmtUsd, fromUnits, isLotBased, marketPhase, resolveInstrument, toUnits, uid } from '@trader/shared';
import { liquidationPrice, riskReward, sizeForRisk } from '@trader/engine';
import { S, chartBars, effectiveAccountId, toast, useStore } from '../lib/store';
import { placeAlgo, placeOrder } from '../lib/actions';
import { distanceLabel, qtyLabel, usdPerQuote } from '../lib/money';
import { riskHud } from '../lib/risk';

const COMMODITY_HOURS: Record<string, string> = {
  cme: 'Trades nearly 24h Mon–Fri; daily 1h break 03:00–04:00 PKT (02:00–03:00 in US summer).',
  cbot_grains: 'Trades 06:00–18:45 and 19:30–00:20 PKT, Mon–Fri (1h earlier in US summer).',
  ice_softs: 'Trades ~14:15–23:30 PKT, Mon–Fri (1h earlier in US summer).',
};

type PanelType = 'market' | 'limit' | 'stop' | 'stop_limit' | 'trailing_stop' | 'oco';
const TYPES: { v: PanelType; label: string; help: string }[] = [
  { v: 'market', label: 'Market', help: 'Fill now at the best available price (ask to buy, bid to sell). You pay the spread and maybe slippage.' },
  { v: 'limit', label: 'Limit', help: 'Fill only at your price or better. Buy limits sit below the market, sell limits above.' },
  { v: 'stop', label: 'Stop', help: 'Becomes a market order once price touches the stop. Buy stops sit above the market (breakouts).' },
  { v: 'stop_limit', label: 'Stop Lmt', help: 'When the stop triggers, places a limit order — no slippage beyond your limit, but it may not fill.' },
  { v: 'trailing_stop', label: 'Trail', help: 'A stop that follows price by a fixed distance/percent and never moves back. Usually used to exit.' },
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
  // execution: send now, or work the order over time (market orders only, live accounts)
  const [exec, setExec] = useState<'now' | 'twap' | 'vwap'>('now');
  const [algoMin, setAlgoMin] = useState('30');
  const [algoLimit, setAlgoLimit] = useState('');

  const maxLev = Math.max(1, Math.min(inst.maxLeverage, account?.account.settings.maxLeverage[inst.market] ?? inst.maxLeverage));
  const existing = account?.positions.find((p) => p.symbol === symbol);

  // reset sensible defaults when the symbol changes
  useEffect(() => {
    setPrice('');
    setStopPrice('');
    setSl('');
    setTp('');
    setQty(inst.market === 'forex' ? '0.1' : inst.market === 'commodity' ? '0.01' : inst.market === 'stock' ? '10' : '');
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
      if (type === 'market' && exec !== 'now') {
        const mins = Number(algoMin);
        if (!(mins >= 1)) throw new Error('Set the execution window in minutes');
        await placeAlgo({ symbol, side, qty: units, style: exec, durationSec: Math.round(mins * 60), leverage: lev, limitPrice: Number(algoLimit) || undefined });
        if (slV !== undefined || tpV !== undefined) toast('Algos fill in slices: add the stop and target on the position once it has filled.', 'info');
        return;
      }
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
  const unitName = isLotBased(inst) ? 'lots' : inst.market === 'stock' ? 'shares' : inst.base;
  const input = (v: string, set: (x: string) => void, ph?: string, invalid?: boolean) => (
    <input className="num w-full text-right" value={v} placeholder={ph} onChange={(e) => set(e.target.value)} style={invalid ? { borderColor: 'var(--down)' } : undefined} />
  );
  const setStopAtr = (k: number) => entry && (setUseSL(true), setSl((entry - dir * atrV * k).toFixed(p)));
  const setTargetR = (r: number) => {
    if (!entry || slV === undefined) return toast('Set a stop first — targets are measured in multiples of your risk (R).', 'info');
    setUseTP(true);
    setTp((entry + dir * Math.abs(entry - slV) * r).toFixed(p));
  };

  // pre-trade checklist: the habits that separate survivors from blow-ups
  const hud = riskHud(account, quotes);
  const totalRiskAfter = hud && riskPctActual !== undefined ? hud.openRiskPct + riskPctActual : undefined;
  const checks: { ok: boolean; soft?: boolean; label: string; why: string }[] = [
    { ok: useSL && slV !== undefined && !slWrong, label: 'Stop loss set', why: 'Decide where you are wrong before you enter.' },
    { ok: (riskPctActual ?? 99) <= 2, soft: (riskPctActual ?? 99) <= 3, label: `Risk ≤ 2%${riskPctActual !== undefined ? ` (${riskPctActual.toFixed(2)}%)` : ''}`, why: '10 losses in a row at 1% costs ~10%. At 5% it costs ~40%.' },
    { ok: rr !== null && rr >= 1.5, soft: rr !== null && rr >= 1, label: `Reward ≥ 1.5R${rr !== null ? ` (${rr.toFixed(1)}R)` : ''}`, why: 'With 2R targets you can be wrong 60% of the time and still make money.' },
    { ok: (totalRiskAfter ?? 0) <= 5, soft: (totalRiskAfter ?? 0) <= 8, label: `Total open risk ≤ 5%${totalRiskAfter !== undefined ? ` (${totalRiskAfter.toFixed(1)}%)` : ''}`, why: 'Correlated positions can all stop out together.' },
    { ok: isReplay || phase === 'open', soft: true, label: isReplay || phase === 'open' ? 'Market open' : `Market ${phase} — order will queue`, why: 'Closed markets gap at the open; stops can fill worse.' },
  ];
  const passed = checks.filter((c) => c.ok).length;
  const riskShare = riskUsd !== undefined && rewardUsd !== undefined && riskUsd + rewardUsd > 0 ? riskUsd / (riskUsd + rewardUsd) : 0.5;
  const sideColor = side === 'buy' ? 'var(--up)' : 'var(--down)';

  return (
    <div className="flex flex-col gap-3 p-3 text-[12px]">
      {/* side */}
      <div className="grid grid-cols-2 gap-1.5 rounded-[12px] p-1" style={{ background: 'var(--input)', border: '1px solid var(--border)' }}>
        {(['sell', 'buy'] as const).map((s) => {
          const on = side === s;
          const c = s === 'buy' ? 'var(--up)' : 'var(--down)';
          return (
            <button
              key={s}
              className="rounded-[9px] px-2 py-1.5 text-left transition-all"
              style={{ background: on ? c : 'transparent', color: on ? '#fff' : 'var(--muted)', boxShadow: on ? `0 6px 16px -8px ${c}` : undefined, border: 'none' }}
              onClick={() => setSide(s)}
            >
              <div className="text-[10.5px] font-semibold uppercase tracking-wider opacity-90">{s === 'buy' ? 'Buy / Long' : 'Sell / Short'}</div>
              <div className="num text-[15px] font-semibold tracking-tight" style={{ color: on ? '#fff' : 'var(--text)' }}>
                {quote ? (s === 'buy' ? quote.ask : quote.bid).toFixed(p) : '—'}
              </div>
            </button>
          );
        })}
      </div>
      <div className="faint -mt-1.5 flex justify-between px-1 text-[10.5px]">
        <span>
          {isReplay ? <span className="warn">Replay</span> : phase === 'open' ? 'Market open' : `Market ${phase}`}
          {quote && ' · spread '}
          {quote && <span className="num">{inst.pipSize ? `${((quote.ask - quote.bid) / inst.pipSize).toFixed(1)} ${inst.market === 'forex' ? 'pips' : 'ticks'}` : (quote.ask - quote.bid).toFixed(p)}</span>}
        </span>
        <span title="Average True Range: the typical size of one bar. Stops tighter than ~1 ATR get hit by noise.">
          ATR <span className="num">{atrV.toFixed(p)}</span>
        </span>
      </div>

      {/* type */}
      <div>
        <div className="seg flex w-full">
          {TYPES.map((t) => (
            <button key={t.v} className={`flex-1 !px-1 text-[11.5px] ${type === t.v ? 'active' : ''}`} onClick={() => setType(t.v)} title={t.help}>
              {t.label}
            </button>
          ))}
        </div>
        <div className="faint mt-1.5 px-0.5 text-[11px] leading-snug">{help}</div>
      </div>

      {(type === 'limit' || type === 'stop_limit') && <Field label="Limit price">{input(price, setPrice, mkt?.toFixed(p))}</Field>}
      {(type === 'stop' || type === 'stop_limit') && <Field label="Trigger price">{input(stopPrice, setStopPrice, mkt?.toFixed(p))}</Field>}
      {type === 'trailing_stop' && (
        <Field label="Trail by">
          <div className="flex gap-1">
            {input(trail, setTrail, trailMode === 'percent' ? '1.5' : atrV.toFixed(p))}
            <select value={trailMode} onChange={(e) => setTrailMode(e.target.value as 'amount' | 'percent')}>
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
              <select value={oco1Type} onChange={(e) => setOco1Type(e.target.value as 'limit' | 'stop')}>
                <option value="stop">stop</option>
                <option value="limit">limit</option>
              </select>
              {input(price, setPrice, 'price')}
            </div>
          </Field>
          <Field label="Leg 2">
            <div className="flex gap-1">
              <select value={oco2Type} onChange={(e) => setOco2Type(e.target.value as 'limit' | 'stop')}>
                <option value="limit">limit</option>
                <option value="stop">stop</option>
              </select>
              {input(oco2Price, setOco2Price, 'price')}
            </div>
          </Field>
        </>
      )}

      {/* stop & target */}
      <div className="grid grid-cols-2 gap-2">
        <div className="flex flex-col gap-1">
          <label className="flex items-center gap-1.5 text-[11px] font-medium">
            <input type="checkbox" checked={useSL} onChange={(e) => setUseSL(e.target.checked)} disabled={type === 'trailing_stop'} />
            <span style={{ color: 'var(--down)' }}>Stop loss</span>
          </label>
          {input(useSL ? sl : '', setSl, useSL ? defSl?.toFixed(p) : 'none', slWrong)}
          <div className="flex gap-1">
            {[1, 1.5, 2].map((k) => (
              <button key={k} className="chip flex-1 justify-center hover:brightness-125" style={{ border: 'none' }} onClick={() => setStopAtr(k)} title={`Stop ${k}× ATR from entry`}>
                {k} ATR
              </button>
            ))}
          </div>
          <div className={`num text-[10.5px] ${slWrong ? 'down' : 'faint'}`}>{useSL && slV !== undefined && entry ? (slWrong ? `must be ${side === 'buy' ? 'below' : 'above'} entry` : distanceLabel(inst, entry, slV)) : 'no stop'}</div>
        </div>
        <div className="flex flex-col gap-1">
          <label className="flex items-center gap-1.5 text-[11px] font-medium">
            <input type="checkbox" checked={useTP} onChange={(e) => setUseTP(e.target.checked)} />
            <span style={{ color: 'var(--up)' }}>Take profit</span>
          </label>
          {input(useTP ? tp : '', setTp, useTP ? defTp?.toFixed(p) : 'none', tpWrong)}
          <div className="flex gap-1">
            {[1.5, 2, 3].map((r) => (
              <button key={r} className="chip flex-1 justify-center hover:brightness-125" style={{ border: 'none' }} onClick={() => setTargetR(r)} title={`Target at ${r}× your risk`}>
                {r}R
              </button>
            ))}
          </div>
          <div className={`num text-[10.5px] ${tpWrong ? 'down' : 'faint'}`}>{useTP && tpV !== undefined && entry ? (tpWrong ? `must be ${side === 'buy' ? 'above' : 'below'} entry` : distanceLabel(inst, entry, tpV)) : 'no target'}</div>
        </div>
      </div>

      {/* size */}
      <div className="card !p-3">
        <div className="mb-2 flex items-center justify-between">
          <div className="seg">
            <button className={sizeMode === 'risk' ? 'active' : ''} onClick={() => setSizeMode('risk')} title="Size so that hitting the stop loses exactly this % of equity">
              By risk
            </button>
            <button className={sizeMode === 'qty' ? 'active' : ''} onClick={() => setSizeMode('qty')}>
              By {unitName}
            </button>
          </div>
          <span className="num text-[12px] font-semibold">{qtyLabel(inst, units)}</span>
        </div>
        {sizeMode === 'risk' ? (
          <>
            <div className="flex items-baseline justify-between">
              <span className="num text-[20px] font-semibold tracking-tight">
                {Number(riskPct || 0).toFixed(2).replace(/\.?0+$/, '')}
                <span className="muted text-[13px]">%</span>
              </span>
              <span className="num muted text-[12px]">{fmtUsd(riskBudget)} at risk</span>
            </div>
            <input type="range" min={0.25} max={3} step={0.25} value={Number(riskPct) || 1} onChange={(e) => setRiskPct(e.target.value)} className="mt-1 w-full" />
            <div className="faint flex justify-between text-[10px]">
              <span>0.25%</span>
              <span>1% pro default</span>
              <span>3%</span>
            </div>
            {!useSL && <div className="warn mt-1 text-[11px]">Sizing by risk needs a stop loss.</div>}
          </>
        ) : (
          <Field label={`Size (${unitName})`}>{input(qty, setQty, inst.market === 'forex' ? '0.10' : inst.market === 'commodity' ? '0.01' : '0')}</Field>
        )}
        <div className="faint mt-1.5 text-[10.5px]">
          {inst.market === 'forex' && `${units.toLocaleString()} ${inst.base} · `}
          {inst.market === 'commodity' && `${units.toLocaleString()} ${inst.base}${units === 1 ? '' : 's'} · `}
          {pipValue !== undefined && `${fmtUsd(pipValue)} per ${inst.market === 'forex' ? 'pip' : 'tick'} · `}
          {fmtUsd(notional)} notional
        </div>
      </div>

      {/* execution algo (market orders only) */}
      {type === 'market' && !isReplay && (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-1.5" title="Now: one market order. TWAP: equal slices over the window. VWAP: slices follow the session's typical volume curve (bigger at the open and close for US stocks). Big orders move thin markets less when worked over time — but the price can run away from you meanwhile.">
            <span className="label w-[96px]">Execution</span>
            {(['now', 'twap', 'vwap'] as const).map((x) => (
              <button key={x} className={`btn flex-1 py-0.5 text-[11px] ${exec === x ? 'btn-primary' : ''}`} onClick={() => setExec(x)}>
                {x === 'now' ? 'Now' : x.toUpperCase()}
              </button>
            ))}
          </div>
          {exec !== 'now' && (
            <>
              <Field label="Window (min)">{input(algoMin, setAlgoMin, '30')}</Field>
              <Field label={side === 'buy' ? 'Max price' : 'Min price'}>{input(algoLimit, setAlgoLimit, 'optional')}</Field>
              <div className="faint text-[10.5px] leading-snug">
                About {Math.min(120, Math.max(5, Math.round(Number(algoMin) || 0)))} slices. The fill report shows implementation shortfall against the arrival price. Stops are added after it fills.
              </div>
            </>
          )}
        </div>
      )}

      {/* leverage & tif */}
      <div className="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-2">
        <div>
          <div className="mb-0.5 flex justify-between text-[11px]">
            <span className="muted">Leverage</span>
            <span className="num font-medium">
              {lev}× <span className="faint">/ {maxLev}×</span>
            </span>
          </div>
          <input type="range" min={1} max={maxLev} step={1} value={lev} onChange={(e) => setLev(Number(e.target.value))} className="w-full" disabled={!!existing} />
        </div>
        <select value={tif} onChange={(e) => setTif(e.target.value as TimeInForce)} className="text-[11.5px]" title="GTC: until cancelled · DAY: expires at session end · IOC/FOK: fill immediately or cancel">
          <option value="GTC">GTC</option>
          <option value="DAY">DAY</option>
          <option value="IOC">IOC</option>
          <option value="FOK">FOK</option>
        </select>
      </div>
      {existing && <div className="faint -mt-1 text-[10.5px]">Adding to the open position uses its leverage ({existing.leverage}×).</div>}

      {/* checklist */}
      <div className="rounded-[10px] p-2.5" style={{ background: 'var(--input)', border: '1px solid var(--border)' }}>
        <div className="mb-1.5 flex items-center justify-between">
          <span className="eyebrow">Pre-trade check</span>
          <span className={`num text-[11px] font-semibold ${passed === checks.length ? 'up' : passed >= checks.length - 1 ? 'warn' : 'down'}`}>
            {passed}/{checks.length}
          </span>
        </div>
        <div className="flex flex-col gap-1">
          {checks.map((c) => (
            <div key={c.label} className="flex items-center gap-2 text-[11.5px]" title={c.why}>
              <span
                className="grid h-[15px] w-[15px] shrink-0 place-items-center rounded-full text-[9px] font-bold"
                style={{ background: c.ok ? 'var(--up-soft)' : c.soft ? 'var(--warn-soft)' : 'var(--down-soft)', color: c.ok ? 'var(--up)' : c.soft ? 'var(--warn)' : 'var(--down)' }}
              >
                {c.ok ? '✓' : '!'}
              </span>
              <span style={{ color: c.ok ? 'var(--text2)' : 'var(--text)' }}>{c.label}</span>
            </div>
          ))}
        </div>
      </div>

      {/* details */}
      <details className="group text-[11.5px]">
        <summary className="muted flex cursor-pointer list-none items-center gap-1 select-none">
          <svg width="8" height="8" viewBox="0 0 10 10" className="transition-transform group-open:rotate-90">
            <path d="M3 1l4 4-4 4" stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round" />
          </svg>
          Costs & margin
        </summary>
        <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1">
          <Kv k="Entry ≈" v={entry?.toFixed(p) ?? '—'} />
          <Kv k="Margin" v={fmtUsd(margin)} warn={margin > (account?.summary.freeMargin ?? Infinity)} />
          <Kv k="Fees (in + out)" v={fmtUsd(fee)} />
          <Kv k="Exposure" v={equity ? `${(notional / equity).toFixed(2)}× equity` : '—'} warn={equity > 0 && notional / equity > 10} />
          {liq !== undefined && <Kv k="Liquidation ≈" v={liq.toFixed(p)} warn />}
        </div>
        <div className="faint mt-2 leading-snug">
          {inst.market === 'forex' && `1 lot = ${inst.lotSize.toLocaleString()} ${inst.base}. Positions held past 02:00/03:00 PKT pay or earn swap (triple on Wednesday). `}
          {inst.market === 'crypto' && `Fees ${(inst.makerFee * 100).toFixed(2)}% maker / ${(inst.takerFee * 100).toFixed(2)}% taker. Leverage above 1× pays funding every 8h. `}
          {inst.market === 'stock' && 'US stocks trade 19:30–02:00 PKT (18:30–01:00 in US summer). Overnight gaps can skip your stop. '}
          {inst.market === 'commodity' &&
            `1 lot = ${inst.lotSize.toLocaleString()} ${inst.base}s (one exchange contract), priced in ${inst.quote === 'USX' ? 'US cents' : 'USD'} per ${inst.base}. ${COMMODITY_HOURS[inst.session] ?? ''} Swap at 02:00/03:00 PKT, triple on Friday.`}
          <span className="block">Units: {fromUnits(inst, units)} {unitName}</span>
        </div>
      </details>
      <div className="sticky bottom-0 -mx-3 -mb-3 mt-1 flex flex-col gap-2.5 px-3 pb-3 pt-2.5" style={{ background: 'color-mix(in srgb, var(--panel) 92%, transparent)', backdropFilter: 'blur(10px)', borderTop: '1px solid var(--border)' }}>
      {/* risk : reward */}
      {riskUsd !== undefined && (
        <div>
          <div className="mb-1 flex items-center justify-between text-[11px]">
            <span className="num down">−{fmtUsd(riskUsd)}</span>
            <span className="num font-semibold">{rr !== null ? `1 : ${rr.toFixed(2)}` : 'no target'}</span>
            <span className="num up">{rewardUsd !== undefined ? `+${fmtUsd(rewardUsd)}` : '—'}</span>
          </div>
          <div className="flex h-1.5 gap-[3px] overflow-hidden rounded-full">
            <div className="h-full rounded-full transition-all" style={{ width: `${riskShare * 100}%`, background: 'var(--down)' }} />
            <div className="h-full flex-1 rounded-full transition-all" style={{ background: rewardUsd !== undefined ? 'var(--up)' : 'var(--panel2)' }} />
          </div>
        </div>
      )}

      {/* submit */}
      <button className={`${side === 'buy' ? 'btn-buy' : 'btn-sell'} flex flex-col items-center py-2.5`} disabled={busy || !quote} onClick={submit}>
        <span className="text-[13.5px] font-semibold">{busy ? 'Sending…' : `${side === 'buy' ? 'Buy' : 'Sell'} ${qtyLabel(inst, units)}${type === 'market' ? (exec !== 'now' && !isReplay ? ` · ${exec.toUpperCase()} ${algoMin}m` : '') : ` · ${TYPES.find((t) => t.v === type)!.label}`}`}</span>
        {!busy && riskUsd !== undefined && (
          <span className="num text-[10.5px] opacity-85">
            risk {fmtUsd(riskUsd)}
            {rewardUsd !== undefined && ` · reward ${fmtUsd(rewardUsd)}`}
          </span>
        )}
      </button>
      {!quote && <div className="faint -mt-1.5 text-center text-[11px]">Waiting for a price…</div>}

      </div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[96px_1fr] items-center gap-2">
      <span className="label">{label}</span>
      {children}
    </div>
  );
}

function Kv({ k, v, warn }: { k: string; v: string; warn?: boolean }) {
  return (
    <>
      <span className="faint">{k}</span>
      <span className={`num text-right ${warn ? 'warn' : ''}`} style={warn ? undefined : { color: 'var(--text2)' }}>
        {v}
      </span>
    </>
  );
}
