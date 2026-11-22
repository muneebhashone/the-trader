import { useEffect } from 'react';

export function Modal({ title, onClose, children, width = 480 }: { title: string; onClose: () => void; children: React.ReactNode; width?: number }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose]);
  return (
    <div className="backdrop fixed inset-0 z-[100] flex items-start justify-center pt-[11vh]" onMouseDown={onClose}>
      <div className="pop flex max-h-[78vh] flex-col p-5" style={{ width, maxWidth: '94vw' }} onMouseDown={(e) => e.stopPropagation()}>
        <div className="mb-3 flex items-center justify-between">
          <div className="text-[15px] font-semibold tracking-tight">{title}</div>
          <button className="icon-btn !p-1" onClick={onClose} title="Close (Esc)">
            <svg width="14" height="14" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>
        <div className="-mx-1 min-h-0 flex-1 overflow-auto px-1">{children}</div>
      </div>
    </div>
  );
}
