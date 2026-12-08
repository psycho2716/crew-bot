import { useSyncExternalStore } from 'react';

/** Phones: one screen at a time (the Bot list, a chat, or details). */
export const PHONE = '(max-width: 760px)';
/** Narrow windows and tablets: the details panel slides over the chat instead of taking a column. */
export const NARROW = '(max-width: 1100px)';

export const matches = (q: string) => typeof window !== 'undefined' && window.matchMedia(q).matches;

/** True while the media query matches; re-renders when it changes (rotating a phone, resizing a window). */
export function useMedia(q: string): boolean {
  return useSyncExternalStore(
    (cb) => {
      const m = window.matchMedia(q);
      m.addEventListener('change', cb);
      return () => m.removeEventListener('change', cb);
    },
    () => window.matchMedia(q).matches,
    () => false,
  );
}
