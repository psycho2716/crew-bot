import { prefGet, prefSet } from '../lib/prefs';

/**
 * Settings → Voice → Call Crewbot: how the desktop's Call Crewbot bar behaves. Saved in this browser's storage,
 * which the desktop app's main window and its summon bar share (same origin, same Electron session), so a change
 * in Settings reaches the bar the next time it opens.
 */

export type SummonTalk = 'gemini' | 'record';

export interface SummonPrefs {
  /** The Bot that answers: '' means the primary Bot. */
  botId: string;
  /** Talking: a Gemini Live call (default), or record, transcribe and send as a typed message. */
  talk: SummonTalk;
  /** Gemini Live voice for these calls: '' means the Bot's own Gemini voice. */
  voice: string;
  /** The Bot says hello when the call starts. */
  greet: boolean;
  /** Seconds of quiet before the call hangs up. */
  hangUpSec: number;
}

export const HANG_UP_CHOICES = [30, 60, 120, 300] as const;

export const DEFAULT_SUMMON_PREFS: SummonPrefs = { botId: '', talk: 'gemini', voice: '', greet: false, hangUpSec: 60 };

const KEY = 'summon';

/** The saved settings, each value checked; anything missing or unknown falls back to the default. */
export function readSummonPrefs(): SummonPrefs {
  let raw: Record<string, unknown> = {};
  try { raw = JSON.parse(prefGet(KEY) ?? '{}') as Record<string, unknown>; } catch { /* default */ }
  const d = DEFAULT_SUMMON_PREFS;
  const str = (v: unknown, max: number) => (typeof v === 'string' && v.length <= max ? v : '');
  return {
    botId: str(raw.botId, 80),
    talk: raw.talk === 'record' ? 'record' : d.talk,
    voice: str(raw.voice, 40),
    greet: typeof raw.greet === 'boolean' ? raw.greet : d.greet,
    hangUpSec: HANG_UP_CHOICES.includes(raw.hangUpSec as (typeof HANG_UP_CHOICES)[number]) ? (raw.hangUpSec as number) : d.hangUpSec,
  };
}

export function saveSummonPrefs(next: SummonPrefs): SummonPrefs {
  prefSet(KEY, JSON.stringify(next));
  return next;
}
