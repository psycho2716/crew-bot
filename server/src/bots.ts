import { db, now } from './db.js';
import { newId } from './lib/ids.js';
import { hub } from './lib/hub.js';
import { getBot } from './store.js';
import type { AvatarColor, AvatarShape } from './types.js';

export const SHAPES: AvatarShape[] = ['blob', 'pebble', 'bean', 'egg', 'squircle', 'tablet', 'capsule', 'cylinder', 'hex', 'gem', 'crystal', 'wedge', 'shield', 'dome', 'arch', 'cloud', 'teardrop', 'leaf', 'square', 'sparkle', 'clover', 'flower', 'heart', 'house', 'star', 'circle', 'comm', 'cyber', 'diamond', 'chat', 'crown', 'gear'];
/** The bot faces new Bots are given (the picker's set). Older names stay valid for existing Bots. */
const PICK_SHAPES: AvatarShape[] = ['capsule', 'circle', 'square', 'hex', 'wedge', 'shield', 'comm', 'cyber', 'blob', 'dome', 'star'];
export const COLORS: AvatarColor[] = ['black', 'brown', 'red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'violet', 'magenta', 'gray'];

export function hashPick<T>(id: string, list: T[]): T {
  let h = 0x811c9dc5;
  for (const ch of id) { h ^= ch.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return list[h % list.length];
}

/** Most Bots one account can have (group chats not counted), so a Bot can't create them without end. */
export const MAX_BOTS = 50;

export async function botCount(userId: string): Promise<number> {
  return (await db.prepare("SELECT COUNT(*) AS n FROM bots WHERE user_id=? AND COALESCE(kind,'bot')<>'room' AND COALESCE(hidden,0)=0").get(userId) as any).n;
}

/** New Bots talk through Gemini Live when the account (or server) has a Gemini key, else xAI. */
async function defaultVoiceEngine(userId: string): Promise<'gemini' | 'xai'> {
  // Loaded on use: gemini.ts pulls in the auth routes, which import this module.
  const { geminiReady } = await import('./gemini.js');
  return (await geminiReady(userId).catch(() => false)) ? 'gemini' : 'xai';
}

export async function createBot(userId: string, b: { name: string; label?: string; description?: string; instructions?: string; avatarShape?: string; avatarColor?: string; mode?: string; isPrimary?: boolean }) {
  const id = newId('bot');
  const shape = SHAPES.includes(b.avatarShape as AvatarShape) ? b.avatarShape : hashPick(id, PICK_SHAPES);
  const color = COLORS.includes(b.avatarColor as AvatarColor) ? b.avatarColor : hashPick(id, COLORS.filter((c) => c !== 'black'));
  await db.prepare(
        'INSERT INTO bots(id,user_id,name,label,description,instructions,avatar_shape,avatar_color,mode,is_primary,voice_engine,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      ).run(id, userId, b.name.trim().slice(0, 60) || 'New Bot', b.label ?? '', b.description ?? '', b.instructions ?? '', shape, color, b.mode === 'teammate' ? 'teammate' : 'personal', b.isPrimary ? 1 : 0, await defaultVoiceEngine(userId), now(), now());
  hub.emit(userId, { type: 'roster' });
  return (await getBot(id))!;
}
