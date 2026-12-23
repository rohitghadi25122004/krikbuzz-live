import { useEffect, useState, useSyncExternalStore } from 'react';
import type { RefObject } from 'react';

const wide = '(min-width: 1000px)';
export function useWide(): boolean {
  return useSyncExternalStore(
    (fn) => { const q = matchMedia(wide); q.addEventListener('change', fn); return () => q.removeEventListener('change', fn); },
    () => matchMedia(wide).matches,
  );
}

/** Height kept clear for the sticky score at the top of the screen. */
export const STICKY_PX = 56;

/** True once the element has gone up past the sticky score. Keeps its last answer while the element is hidden. */
export function useScrolledPast(ref: RefObject<HTMLElement | null>, enabled = true): boolean {
  const [past, setPast] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled) return;
    // The huge bottom margin makes everything below the screen count as visible, so only "above" is reported.
    const io = new IntersectionObserver(([entry]) => {
      if (entry && (entry.isIntersecting || el.offsetParent !== null)) setPast(!entry.isIntersecting);
    }, { rootMargin: `-${STICKY_PX}px 0px 1000000px 0px` });
    io.observe(el);
    return () => io.disconnect();
  }, [ref, enabled]);
  return past;
}
