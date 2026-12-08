import { create } from 'zustand';
import { prefGet, prefSet } from './prefs';

/**
 * Settings → General preferences, saved in this browser. Each one is applied as an attribute on <html>
 * so CSS can react: data-text-size, data-motion, data-effects.
 */

export type TextSize = 'small' | 'default' | 'large';
export type Motion = 'system' | 'reduce';
export type SendKey = 'enter' | 'mod-enter';

interface UiPrefs {
  textSize: TextSize;
  motion: Motion;
  /** Theme decorations (Halloween bats and cobweb). */
  effects: boolean;
  /** Bots wear Halloween costumes while the Halloween theme is on. */
  dressUp: boolean;
  sendKey: SendKey;
  /** Desktop notifications when a Bot replies or needs approval while you're elsewhere. */
  notify: boolean;
  set<K extends keyof Prefs>(key: K, value: Prefs[K]): void;
}
type Prefs = Pick<UiPrefs, 'textSize' | 'motion' | 'effects' | 'dressUp' | 'sendKey' | 'notify'>;

const pick = <T extends string>(v: string | null, ok: readonly T[], d: T): T => (ok.includes(v as T) ? (v as T) : d);

const initial: Prefs = {
  textSize: pick(prefGet('textSize'), ['small', 'default', 'large'] as const, 'default'),
  motion: pick(prefGet('motion'), ['system', 'reduce'] as const, 'system'),
  effects: prefGet('effects') !== '0',
  dressUp: prefGet('dressUp') !== '0',
  sendKey: pick(prefGet('sendKey'), ['enter', 'mod-enter'] as const, 'enter'),
  // Only on if the browser still allows it; permission can be withdrawn outside the app.
  notify: prefGet('notify') === '1' && typeof Notification !== 'undefined' && Notification.permission === 'granted',
};

function apply(p: Prefs) {
  const root = document.documentElement;
  root.dataset.textSize = p.textSize;
  root.dataset.motion = p.motion;
  root.dataset.effects = p.effects ? 'on' : 'off';
}

export const useUiPrefs = create<UiPrefs>((set, get) => ({
  ...initial,
  set(key, value) {
    prefSet(key, typeof value === 'boolean' ? (value ? '1' : '0') : String(value));
    set({ [key]: value } as Partial<UiPrefs>);
    apply(get());
  },
}));

apply(initial);

export const modKeyLabel = () => (typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl');
