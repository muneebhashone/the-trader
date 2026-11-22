import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { GlossaryEntry } from '@trader/shared';
import { get } from '../../lib/api';
import { S, useStore } from '../../lib/store';

let glossaryLoad: Promise<void> | null = null;

/** Load /api/glossary into the store once (no-op if already loaded or loading). */
export function ensureGlossary(): Promise<void> {
  if (S().glossary.length) return Promise.resolve();
  if (!glossaryLoad) {
    glossaryLoad = get<GlossaryEntry[]>('/glossary')
      .then((g) => S().set({ glossary: g }))
      .catch(() => {
        glossaryLoad = null; // allow retry later
      });
  }
  return glossaryLoad;
}

export function findTerm(glossary: GlossaryEntry[], term: string): GlossaryEntry | undefined {
  const k = term.trim().toLowerCase();
  return glossary.find((g) => g.term.toLowerCase() === k || g.aliases?.some((a) => a.toLowerCase() === k));
}

/** Inline glossary term with a hover tooltip. Renders plain text when the term is unknown. */
export function Term({ term, children }: { term: string; children?: ReactNode }) {
  const glossary = useStore((s) => s.glossary);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number; above: boolean } | null>(null);
  const ref = useRef<HTMLSpanElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);

  if (!glossary.length) void ensureGlossary();
  const entry = findTerm(glossary, term);

  useLayoutEffect(() => {
    if (!open || !ref.current) return;
    const r = ref.current.getBoundingClientRect();
    const w = 260;
    const h = tipRef.current?.offsetHeight ?? 80;
    const left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8));
    const above = r.bottom + h + 8 > window.innerHeight && r.top - h - 8 > 0;
    setPos({ left, top: above ? r.top - h - 6 : r.bottom + 6, above });
  }, [open]);

  if (!entry) return <>{children ?? term}</>;

  return (
    <span
      ref={ref}
      className="term"
      tabIndex={0}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => {
        setOpen(false);
        setPos(null);
      }}
      onFocus={() => setOpen(true)}
      onBlur={() => {
        setOpen(false);
        setPos(null);
      }}
    >
      {children ?? term}
      {open && (
        <div
          ref={tipRef}
          role="tooltip"
          className="fixed z-50 rounded-md border p-2 text-xs leading-snug shadow-lg"
          style={{
            width: 260,
            left: pos?.left ?? -9999,
            top: pos?.top ?? -9999,
            background: 'var(--panel)',
            borderColor: 'var(--border2)',
            color: 'var(--text)',
            pointerEvents: 'none',
          }}
        >
          <div className="mb-1 font-semibold">{entry.term}</div>
          <div>{entry.short}</div>
          {entry.long && <div className="muted mt-1">{entry.long}</div>}
        </div>
      )}
    </span>
  );
}
