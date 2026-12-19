import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { getBotRow, getLive } from '../store.js';
import { interrupt } from './loop.js';
import { consolidateBot } from './memory.js';
import { SUMMON_CHAT_LABEL, deleteSubagent, isSummonChat } from './subagents.js';

/**
 * Temporary chats for the desktop's Call Crewbot bar. Each time the bar opens, typed requests go to a new hidden
 * child of the answering Bot: same name, instructions, voice, memories, apps and keys, but its own empty
 * conversation, so nothing from the Bot's main chat shows or is read aloud in the bar. Closing the bar ends it:
 * what it learned is saved to the Bot's memories, then the chat is deleted.
 */

/** A chat the bar never closed (the app quit, the network dropped) is removed after this long without activity. */
export const SUMMON_CHAT_IDLE_MS = 30 * 60_000;

export interface SummonChatHooks {
  consolidate: (chatId: string, parentId: string) => Promise<unknown>;
  interrupt: (botId: string) => void;
}
const defaultHooks: SummonChatHooks = {
  consolidate: (chatId, parentId) => consolidateBot(chatId, { into: parentId }),
  interrupt,
};

/** Start a temporary chat with the user's Bot `parentId`. Null when the Bot isn't theirs or can't take one. */
export async function createSummonChat(userId: string, parentId: string): Promise<{ id: string } | null> {
  const p = await getBotRow(parentId);
  if (!p || p.user_id !== userId || Number(p.hidden) || p.kind === 'room') return null;
  const id = newId('tmp');
  const at = now();
  await db.prepare(
    `INSERT INTO bots(id,user_id,name,label,description,instructions,avatar_shape,avatar_color,mode,is_primary,effort,model,voice,voice_speed,voice_language,voice_engine,gemini_voice,parent_bot_id,hidden,multitask,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,?,?,?,1,0,?,?)`,
  ).run(id, userId, p.name, SUMMON_CHAT_LABEL, p.description ?? '', p.instructions ?? '', p.avatar_shape, p.avatar_color, p.mode, p.effort, p.model ?? null,
    p.voice, p.voice_speed, p.voice_language, p.voice_engine, p.gemini_voice ?? null, parentId, at, at);
  return { id };
}

/** The user's temporary chat `chatId`, or null. */
export async function summonChatOf(userId: string, chatId: string) {
  const b = await getBotRow(chatId);
  return b && b.user_id === userId && isSummonChat(b) ? b : null;
}

/** End a temporary chat: stop its work, keep what it learned in the Bot's memories, delete it. */
export async function endSummonChat(userId: string, chatId: string, hooks: Partial<SummonChatHooks> = {}): Promise<boolean> {
  const b = await summonChatOf(userId, chatId);
  if (!b) return false;
  const h = { ...defaultHooks, ...hooks };
  if (getLive(chatId).isRunning) h.interrupt(chatId);
  try { await h.consolidate(chatId, String(b.parent_bot_id)); } catch (e: any) { console.warn('[summon-chat] saving memories failed', e?.message ?? e); }
  await deleteSubagent(String(b.parent_bot_id), chatId);
  for (const t of ['compactions', 'memory_jobs', 'attachments']) await db.prepare(`DELETE FROM ${t} WHERE bot_id=?`).run(chatId);
  return true;
}

/** Remove temporary chats with no activity for `idleMs` (their bar was never closed). */
export async function sweepSummonChats(idleMs = SUMMON_CHAT_IDLE_MS, hooks: Partial<SummonChatHooks> = {}, at = now()): Promise<number> {
  const chats = await db.prepare('SELECT id, user_id, created_at FROM bots WHERE COALESCE(hidden,0)=1 AND label=?').all(SUMMON_CHAT_LABEL) as { id: string; user_id: string; created_at: number }[];
  let ended = 0;
  for (const c of chats) {
    if (getLive(c.id).isRunning) continue;
    const last = (await db.prepare('SELECT MAX(created_at) t FROM rows WHERE bot_id=?').get(c.id) as { t?: number | null } | undefined)?.t ?? 0;
    if (at - Math.max(Number(last) || 0, Number(c.created_at) || 0) < idleMs) continue;
    if (await endSummonChat(c.user_id, c.id, hooks)) ended++;
  }
  return ended;
}
