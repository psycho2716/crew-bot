import { create } from 'zustand';
import type { ReplyRef } from '@shared/types';

/** The message the user is replying to, per chat. Set from a message's Reply button, shown above the composer. */
export const useReply = create<{ byBot: Record<string, ReplyRef | undefined>; set: (botId: string, r: ReplyRef | null) => void }>((set) => ({
  byBot: {},
  set: (botId, r) => set((s) => ({ byBot: { ...s.byBot, [botId]: r ?? undefined } })),
}));

/** Scroll to a message in the transcript and flash it. */
export function jumpToMessage(seq: number) {
  const el = document.getElementById(`msg-${seq}`);
  if (!el) return false;
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  el.classList.remove('is-flash');
  void el.offsetWidth; // restart the animation
  el.classList.add('is-flash');
  return true;
}
