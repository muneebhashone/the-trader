import type { IChartApi } from 'lightweight-charts';

/** Compose the chart canvas + drawing overlay + a header into one PNG data URL. */
export async function captureChart(chart: IChartApi, svg: SVGSVGElement | null, header: string): Promise<string> {
  const base = chart.takeScreenshot();
  const out = document.createElement('canvas');
  const headerH = 24;
  out.width = base.width;
  out.height = base.height + headerH;
  const ctx = out.getContext('2d')!;
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() || '#131722';
  const fg = getComputedStyle(document.documentElement).getPropertyValue('--text').trim() || '#d1d4dc';
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(base, 0, headerH);
  ctx.fillStyle = fg;
  ctx.font = '13px sans-serif';
  ctx.fillText(header, 8, 16);
  if (svg) {
    const clone = svg.cloneNode(true) as SVGSVGElement;
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    // resolve CSS variables for standalone rendering
    const cs = getComputedStyle(document.documentElement);
    let xml = new XMLSerializer().serializeToString(clone);
    xml = xml.replace(/var\((--[a-z0-9-]+)\)/g, (_, v) => cs.getPropertyValue(v).trim() || '#888');
    const ratio = base.width / (chart.timeScale().width() + chart.priceScale('right').width());
    const w = Number(svg.getAttribute('width')) || svg.clientWidth;
    const h = Number(svg.getAttribute('height')) || svg.clientHeight;
    const img = new Image();
    const url = URL.createObjectURL(new Blob([xml], { type: 'image/svg+xml' }));
    try {
      await new Promise<void>((res, rej) => {
        img.onload = () => res();
        img.onerror = () => rej(new Error('svg render failed'));
        img.src = url;
      });
      ctx.drawImage(img, 0, headerH, w * ratio, h * ratio);
    } catch {
      /* overlay omitted */
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  return out.toDataURL('image/png');
}
