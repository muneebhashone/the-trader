import { useMemo } from 'react';
import { marked } from 'marked';

const mdCache = new Map<string, string>();
function renderMd(md: string): string {
  let html = mdCache.get(md);
  if (html === undefined) {
    html = marked.parse(md, { async: false }) as string;
    if (mdCache.size > 300) mdCache.clear();
    mdCache.set(md, html);
  }
  return html;
}

/** Rendered markdown (trusted local content). */
export function Md({ text, className = '' }: { text: string; className?: string }) {
  const html = useMemo(() => renderMd(text), [text]);
  return <div className={`md ${className}`} dangerouslySetInnerHTML={{ __html: html }} />;
}
