/**
 * The desktop app's bridge for the summon bar (apps/desktop/src/preload.ts, answered only in the bar's window by
 * apps/desktop/src/summon.ts). Absent in a normal browser.
 */
export type SummonEvent =
  | { type: 'open'; mode: 'type' | 'talk'; app?: string; title?: string }
  | { type: 'talk'; state: 'up' | 'cancel' };

export interface SummonBridge {
  /** Listen for the bar opening and the talk keys being let go. Returns a function that stops listening. */
  onEvent(cb: (ev: SummonEvent) => void): () => void;
  hide(): void;
  setHeight(px: number): void;
  /** What Crewbot is doing, for the mascot by the pointer. Missing in desktop apps before 0.3.1. */
  buddy?(mood: BuddyMood): void;
}

export type BuddyMood = 'idle' | 'listening' | 'thinking' | 'speaking' | 'working';

export const summonBridge: SummonBridge | null = (globalThis as { crewbotSummon?: SummonBridge }).crewbotSummon ?? null;

export const isSummonPage = () => location.hash === '#summon';
