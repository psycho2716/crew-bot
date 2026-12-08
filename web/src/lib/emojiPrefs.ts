import { create } from 'zustand';
import { prefGet, prefSet } from './prefs';
import { isEmoji } from '@shared/emoji';

/** Emoji the user added to the reaction picker, saved in this browser. */
const MAX = 18;

function load(): string[] {
  try {
    const v = JSON.parse(prefGet('customEmoji') ?? '[]');
    return Array.isArray(v) ? v.filter((e) => typeof e === 'string' && isEmoji(e)).slice(0, MAX) : [];
  } catch { return []; }
}

interface EmojiPrefs {
  custom: string[];
  add(e: string): void;
  remove(e: string): void;
}

export const useEmojiPrefs = create<EmojiPrefs>((set, get) => ({
  custom: load(),
  add: (e) => {
    if (!isEmoji(e) || get().custom.includes(e)) return;
    const custom = [...get().custom, e].slice(-MAX);
    prefSet('customEmoji', JSON.stringify(custom));
    set({ custom });
  },
  remove: (e) => {
    const custom = get().custom.filter((x) => x !== e);
    prefSet('customEmoji', JSON.stringify(custom));
    set({ custom });
  },
}));
