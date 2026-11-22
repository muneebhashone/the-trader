import { S, activeChartCfg, removeDrawing, useStore, type Tool } from '../lib/store';
import { Icons, type IconName } from './icons';

const TOOLS: { tool: Tool; icon: IconName; label: string; key?: string }[] = [
  { tool: 'cursor', icon: 'cursor', label: 'Cursor', key: 'Esc' },
  { tool: 'trend', icon: 'trend', label: 'Trend line', key: 'Alt+T' },
  { tool: 'ray', icon: 'ray', label: 'Ray' },
  { tool: 'extended', icon: 'extended', label: 'Extended line' },
  { tool: 'hline', icon: 'hline', label: 'Horizontal line', key: 'Alt+H' },
  { tool: 'hray', icon: 'hray', label: 'Horizontal ray', key: 'Alt+J' },
  { tool: 'vline', icon: 'vline', label: 'Vertical line', key: 'Alt+V' },
  { tool: 'rect', icon: 'rect', label: 'Rectangle / zone', key: 'Alt+R' },
  { tool: 'channel', icon: 'channel', label: 'Parallel channel (3 clicks)', key: 'Alt+C' },
  { tool: 'fib', icon: 'fib', label: 'Fib retracement (low → high)', key: 'Alt+F' },
  { tool: 'fibext', icon: 'fibext', label: 'Fib extension (3 clicks)' },
  { tool: 'long', icon: 'long', label: 'Long position (risk/reward)', key: 'Alt+L' },
  { tool: 'short', icon: 'short', label: 'Short position (risk/reward)', key: 'Alt+S' },
  { tool: 'text', icon: 'text', label: 'Text note', key: 'Alt+X' },
  { tool: 'measure', icon: 'measure', label: 'Measure (price, %, bars)', key: 'Alt+M' },
  { tool: 'eraser', icon: 'eraser', label: 'Eraser (click a drawing)' },
];

export function DrawingToolbar() {
  const tool = useStore((s) => s.tool);
  return (
    <div className="panel bd flex w-11 shrink-0 flex-col items-center gap-0.5 overflow-y-auto border-r py-1">
      {TOOLS.map((t, i) => (
        <div key={t.tool} className="w-full px-1">
          {(i === 1 || i === 4 || i === 7 || i === 11 || i === 13) && <div className="bd my-1 border-t" />}
          <button
            className={`icon-btn w-full ${tool === t.tool ? 'active' : ''}`}
            title={`${t.label}${t.key ? ` (${t.key})` : ''}`}
            onClick={() => S().set({ tool: tool === t.tool ? 'cursor' : t.tool, selectedDrawing: null })}
          >
            {Icons[t.icon]}
          </button>
        </div>
      ))}
      <div className="bd my-1 w-8 border-t" />
      <button
        className="icon-btn"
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
  );
}
