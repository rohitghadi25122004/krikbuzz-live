import { useEffect, useId, useRef } from 'react';
import type { MouseEvent, ReactNode } from 'react';

export type IconName = 'live' | 'scorecard' | 'predict' | 'chat' | 'ask' | 'close' | 'up' | 'bat';
const PATHS: Record<IconName, ReactNode> = {
  // A cricket ball with its seam.
  live: <><circle cx="12" cy="12" r="9" /><path d="M9 3.6c3 5 3 11.8 0 16.8M15 3.6c3 5 3 11.8 0 16.8" transform="rotate(35 12 12)" /></>,
  scorecard: <path d="M4 4h16v16H4zM4 9h16M4 14.5h16M14 9v11" />,
  predict: <><circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="4.5" /><path d="M12 1.5v4M12 18.5v4M1.5 12h4M18.5 12h4" /></>,
  chat: <path d="M4 5h16v11h-9l-5 4v-4H4z" />,
  ask: <><path d="M8.5 9a3.5 3.5 0 1 1 5 3.2c-1 .5-1.5 1.2-1.5 2.3" /><path d="M12 18v.5" strokeWidth="2.6" /></>,
  close: <path d="M5 5l14 14M19 5L5 19" />,
  up: <path d="M12 20V5M5.5 11.5L12 5l6.5 6.5" />,
  bat: <path d="M19 3l-4.5 4.5M15.5 6l2.5 2.5-9 11a2 2 0 0 1-3 .2L4.3 18a2 2 0 0 1 .2-3z" />,
};

export function Icon({ name, size = 24 }: { name: IconName; size?: number }) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
      {PATHS[name]}
    </svg>
  );
}

export function ErrorState({ title, message, onRetry }: { title: string; message: string; onRetry?: () => void }) {
  return (
    <div className="state" role="alert">
      <p className="state-title">{title}</p>
      <p>{message}</p>
      {onRetry && <button type="button" className="button" onClick={onRetry}>Try again</button>}
    </div>
  );
}

export function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="state"><p className="state-title">{title}</p>{children}</div>;
}

/** Grey bars in the shape of what is loading. */
export function Skeleton({ rows, label }: { rows: number; label: string }) {
  return (
    <div className="skeleton" role="status">
      <span className="hidden">{label}</span>
      {Array.from({ length: rows }, (_, i) => <span key={i} className="skeleton-row" aria-hidden="true" />)}
    </div>
  );
}

/** A modal sheet: from the bottom on a phone, centred on a wide screen. Mount it to open it. */
export function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode | ((close: () => void) => ReactNode) }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => { if (!ref.current?.open) ref.current?.showModal(); }, []);
  // Always through the dialog's own close(), which gives focus back to the button that opened it.
  const close = (): void => ref.current?.close();
  const onBackdrop = (e: MouseEvent): void => { if (e.target === ref.current) close(); };
  return (
    <dialog ref={ref} className="sheet" aria-labelledby={id} onClose={onClose} onMouseDown={onBackdrop}>
      <div className="sheet-body">
        <div className="sheet-head">
          <h2 id={id}>{title}</h2>
          <button type="button" className="icon-button" aria-label="Close" onClick={close}><Icon name="close" /></button>
        </div>
        {typeof children === 'function' ? children(close) : children}
      </div>
    </dialog>
  );
}
