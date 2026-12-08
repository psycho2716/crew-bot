import { useId } from 'react';
import { create } from 'zustand';
import { palette } from '../lib/colors';
import { prefGet, prefSet } from '../lib/prefs';
import { useConfigUI } from '../configStore';
import { useUiPrefs } from '../lib/uiPrefs';
import { HALLOWEEN_COSTUMES, type Costume } from './halloweenCostumes';

/**
 * Halloween costumes for Bots (drawings from OpenMausBot, Apache-2.0; see halloweenCostumes.ts).
 * Worn while the Halloween theme is on and "Dress up Bots" is enabled. Each Bot gets a costume picked
 * from its id, or the one chosen for it in Bot settings (saved in this browser).
 */

export { HALLOWEEN_COSTUMES };

function hash(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

interface Picks { picks: Record<string, string>; pick(botId: string, costume: string | null): void }
const KEY = 'halloweenCostumes';
const read = (): Record<string, string> => { try { return JSON.parse(prefGet(KEY) ?? '{}') ?? {}; } catch { return {}; } };
export const useCostumePicks = create<Picks>((set, get) => ({
  picks: read(),
  pick(botId, costume) {
    const picks = { ...get().picks };
    if (costume) picks[botId] = costume; else delete picks[botId];
    prefSet(KEY, JSON.stringify(picks));
    set({ picks });
  },
}));

export function costumeFor(botKey: string, picked?: string): Costume {
  return HALLOWEEN_COSTUMES.find((c) => c.id === picked) ?? HALLOWEEN_COSTUMES[hash(botKey) % HALLOWEEN_COSTUMES.length];
}

/** True while Bots should wear costumes. */
export function useDressedUp(): boolean {
  const theme = useConfigUI((s) => s.theme);
  const dressUp = useUiPrefs((s) => s.dressUp);
  return theme === 'halloween' && dressUp;
}

function mix(hex: string, toward: string, t: number): string {
  const a = Number.parseInt(hex.slice(1, 7), 16);
  const b = Number.parseInt(toward.slice(1, 7), 16);
  const ch = (s: number) => Math.round(((a >> s) & 0xff) + ((((b >> s) & 0xff) - ((a >> s) & 0xff)) * t));
  return `#${[ch(16), ch(8), ch(0)].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/** A Bot in costume, at rest: eyes and (where the drawing has none) a smile. */
export function CostumeAvatar({ costume, color, size, title, className }: { costume: Costume; color: string; size: number; title?: string; className?: string }) {
  const uid = useId().replace(/:/g, '');
  const bot = palette(color).fill;
  const body = costume.paint === 'bone' ? costume.bone ?? '#F1EDE6' : costume.paint === 'pale' ? mix(bot, '#FFFFFF', 0.86) : bot;
  const fill = (f: string) => (f === 'body' ? body : f === 'accent' ? bot : f);
  // Dark costumes (a black Bot's pumpkin, say) get a light face so the eyes still show.
  const lum = (hex: string) => { const n = Number.parseInt(hex.slice(1, 7), 16); return (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255; };
  const ink = lum(body) < 0.22 ? '#F8EFE2' : costume.eyes.ink;
  const mouthInk = lum(body) < 0.22 ? '#F8EFE2' : costume.eyes.mouthInk;
  const e = costume.eyes;
  const eye = (side: -1 | 1) => ({ x: r2(e.cx + side * e.dx - e.w / 2), y: r2(e.cy - e.h / 2), width: e.w, height: e.h, rx: r2(Math.min(e.w, e.h) / 2) });
  const mw = e.dx * 0.46;
  const depth = mw * 0.5;
  const my = e.mouthY ?? e.cy + e.h * 0.5 + e.dx * 0.42;
  const smile = `M${r2(e.cx - mw)} ${r2(my - depth * 0.35)} Q${r2(e.cx)} ${r2(my + depth)} ${r2(e.cx + mw)} ${r2(my - depth * 0.35)}`;
  return (
    <span className={`bot-avatar bot-avatar--costume ${className ?? ''}`} style={{ width: size, height: size }} title={title} role="img" aria-label={title ? `${title} (${costume.name})` : costume.name}>
      <svg width={size} height={size} viewBox="-14 -14 268 268" style={{ position: 'absolute', inset: 0, overflow: 'visible' }} aria-hidden>
        <defs><clipPath id={`costume-${uid}`}><path d={costume.clip} /></clipPath></defs>
        {costume.parts.map((p, i) => <path key={i} d={p.d} fill={fill(p.fill)} />)}
        <g clipPath={`url(#costume-${uid})`} fill={ink}>
          <rect {...eye(-1)} />
          <rect {...eye(1)} />
        </g>
        {e.mouth && <path d={smile} fill="none" stroke={mouthInk} strokeWidth={e.w * 0.36} strokeLinecap="round" />}
      </svg>
    </span>
  );
}
