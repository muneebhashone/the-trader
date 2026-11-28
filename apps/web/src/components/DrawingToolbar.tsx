import { post } from '../lib/api';
import { S, activeChartCfg, removeDrawing, savePrefsSoon, toast, undoDrawing, useStore, type Tool } from '../lib/store';
import { chartRegistry } from '../chart/ChartPane';
import { Icons, type IconName } from './icons';

const GROUPS: { tool: Tool; icon: IconName; label: string; key?: string }[][] = [
  [{ tool: 'cursor', icon: 'cursor', label: 'Cursor', key: 'Esc' }],
  [
    { tool: 'trend', icon: 'trend', label: 'Trend line', key: 'Alt+T' },
    { tool: 'ray', icon: 'ray', label: 'Ray' },
    { tool: 'extended', icon: 'extended', label: 'Extended line' },
    { tool: 'channel', icon: 'channel', label: 'Parallel channel (3 clicks)', key: 'Alt+C' },
  ],
  [
    { tool: 'hline', icon: 'hline', label: 'Horizontal line', key: 'Alt+H' },
    { tool: 'hray', icon: 'hray', label: 'Horizontal ray', key: 'Alt+J' },
    { tool: 'vline', icon: 'vline', label: 'Vertical line', key: 'Alt+V' },
    { tool: 'rect', icon: 'rect', label: 'Rectangle / zone', key: 'Alt+R' },
  ],
  [
    { tool: 'fib', icon: 'fib', label: 'Fib retracement (low → high)', key: 'Alt+F' },
    { tool: 'fibext', icon: 'fibext', label: 'Fib extension (3 clicks)' },
  ],
  [
    { tool: 'long', icon: 'long', label: 'Long position planner', key: 'Alt+L' },
    { tool: 'short', icon: 'short', label: 'Short position planner', key: 'Alt+S' },
  ],
  [
    { tool: 'text', icon: 'text', label: 'Text note', key: 'Alt+X' },
    { tool: 'measure', icon: 'measure', label: 'Measure (price, %, bars)', key: 'Alt+M' },
    { tool: 'volumeProfile', icon: 'measure', label: 'Fixed-range volume profile (drag a range)' },
    { tool: 'anchoredVwap', icon: 'trend', label: 'Anchored VWAP (click a bar)' },
    { tool: 'eraser', icon: 'eraser', label: 'Eraser (click a drawing)' },
  ],
];

export function DrawingToolbar() {
  const tool = useStore((s) => s.tool);
  const magnet = useStore((s) => s.magnet);
  const showSessions = useStore((s) => s.showSessions);

  const snapshot = async () => {
    const h = chartRegistry.get(activeChartCfg().id);
    if (!h) return;
    const png = await h.capture();
    const r = await post<{ file: string }>('/snapshots', { kind: 'manual', symbol: h.symbol, png });
    toast(`Saved ${r.file.split(/[\\/]/).pop()}`, 'success', 'Snapshot');
  };

  return (
    <div className="surface flex w-11 shrink-0 flex-col items-center gap-0.5 overflow-y-auto py-1.5">
      {GROUPS.map((g, gi) => (
        <div key={gi} className="flex w-full flex-col items-center gap-0.5 px-1">
          {gi > 0 && <div className="my-1 h-px w-5" style={{ background: 'var(--border)' }} />}
          {g.map((t) => (
            <button
              key={t.tool}
              className={`icon-btn w-full !py-1.5 ${tool === t.tool ? 'active' : ''}`}
              title={`${t.label}${t.key ? `  ·  ${t.key}` : ''}`}
              onClick={() => S().set({ tool: tool === t.tool ? 'cursor' : t.tool, selectedDrawing: null })}
            >
              {Icons[t.icon]}
            </button>
          ))}
        </div>
      ))}
      <div className="mt-auto flex w-full flex-col items-center gap-0.5 px-1 pt-2">
        <div className="mb-1 h-px w-5" style={{ background: 'var(--border)' }} />
        <button className={`icon-btn w-full !py-1.5 ${magnet ? 'active' : ''}`} title="Magnet: snap to candle open/high/low/close" onClick={() => (S().set({ magnet: !magnet }), savePrefsSoon())}>
          {Icons.magnet}
        </button>
        <button className={`icon-btn w-full !py-1.5 ${showSessions ? 'active' : ''}`} title="Forex session bands (Sydney · Tokyo · London · New York)" onClick={() => (S().set({ showSessions: !showSessions }), savePrefsSoon())}>
          {Icons.sessions}
        </button>
        <button className="icon-btn w-full !py-1.5" title="Undo  ·  Ctrl+Z" onClick={undoDrawing}>
          {Icons.undo}
        </button>
        <button className="icon-btn w-full !py-1.5" title="Save chart snapshot to the journal folder" onClick={() => snapshot().catch((e) => toast(e.message, 'error'))}>
          {Icons.camera}
        </button>
        <button
          className="icon-btn w-full !py-1.5"
          title="Remove all my drawings on this symbol"
          onClick={() => {
            const sym = activeChartCfg().symbol;
            const list = (S().drawings[sym] ?? []).filter((d) => d.author !== 'coach');
            if (!list.length || !confirm(`Remove ${list.length} drawing(s) on ${sym}?`)) return;
            list.forEach((d) => removeDrawing(d));
          }}
        >
          {Icons.trash}
        </button>
      </div>
    </div>
  );
}
