import { INDICATORS, uid } from '@trader/shared';
import { updateChart, useStore } from '../lib/store';
import { Modal } from './Modal';

const BLURB: Record<string, string> = {
  sma: 'Average of the last N closes. Smooths noise, shows direction. Lags.',
  ema: 'Moving average that weights recent prices more — reacts faster than SMA.',
  vwap: 'Average price weighted by volume, resets daily. Institutions benchmark against it.',
  bb: 'Moving average ± 2 standard deviations. Bands widen in volatility, squeeze in calm.',
  volume: 'How much traded per bar. Moves on high volume carry more conviction.',
  rsi: 'Momentum 0–100. Above 70 = stretched up, below 30 = stretched down. Not a reversal signal by itself.',
  macd: 'Difference of two EMAs + signal line. Crossovers show momentum shifts.',
  stoch: 'Where the close sits in the recent high-low range (0–100).',
  atr: 'Average True Range — typical bar size. Use it to size stops.',
};

export function IndicatorMenu({ onClose }: { onClose: () => void }) {
  const idx = useStore((s) => s.activeChart);
  const cfg = useStore((s) => s.charts[s.activeChart]);
  const add = (type: (typeof INDICATORS)[number]['type']) => {
    const meta = INDICATORS.find((m) => m.type === type)!;
    updateChart(idx, { indicators: [...cfg.indicators, { id: uid('i_'), type, params: { ...meta.defaults } }] });
  };
  const setParam = (id: string, k: string, v: number) =>
    updateChart(idx, { indicators: cfg.indicators.map((i) => (i.id === id ? { ...i, params: { ...i.params, [k]: v } } : i)) });

  return (
    <Modal title={`Indicators — ${cfg.symbol}`} onClose={onClose} width={560}>
      {cfg.indicators.length > 0 && (
        <div className="mb-3">
          <div className="label mb-1">On this chart</div>
          {cfg.indicators.map((i) => {
            const meta = INDICATORS.find((m) => m.type === i.type)!;
            return (
              <div key={i.id} className="flex items-center gap-2 py-1">
                <span className="w-44">{meta.name}</span>
                {Object.keys(meta.defaults).map((k) => (
                  <label key={k} className="flex items-center gap-1 text-[11px]">
                    <span className="muted">{k}</span>
                    <input type="number" className="w-16" value={i.params[k] ?? meta.defaults[k]} onChange={(e) => setParam(i.id, k, Number(e.target.value))} />
                  </label>
                ))}
                <button className="icon-btn ml-auto" onClick={() => updateChart(idx, { indicators: cfg.indicators.filter((x) => x.id !== i.id) })}>
                  ✕
                </button>
              </div>
            );
          })}
        </div>
      )}
      <label className="menu-item" title="Approximation: each bar's volume is distributed across its high–low range; no tick data is used.">
        <input type="checkbox" checked={!!cfg.visibleProfile} onChange={(e) => updateChart(idx, { visibleProfile: e.target.checked })} /> Visible-range volume profile (70% value area)
      </label>
      <div className="label mb-1">Add</div>
      {INDICATORS.map((m) => (
        <button key={m.type} className="menu-item rounded" onClick={() => add(m.type)}>
          <span className="w-44 font-medium">{m.name}</span>
          <span className="muted flex-1 text-[12px]">{BLURB[m.type]}</span>
          <span className="chip">{m.overlay ? 'overlay' : 'pane'}</span>
        </button>
      ))}
    </Modal>
  );
}
