import { db } from './db.js';
import { getRow, updateRow } from './store.js';
import type { MessageBody, Reaction, Row } from './types.js';

import { isEmoji } from './emoji.js';
export { isEmoji };

const same = (a: Reaction, b: Reaction) => a.by === b.by && (a.by === 'user' || a.botId === b.botId);

/** Turn your reaction with this emoji on or off. */
export async function toggleUserReaction(botId: string, seq: number, emoji: string): Promise<Row | null> {
  const row = await getRow(botId, seq);
  if (!row || row.body.type !== 'message' || row.body.streaming || row.body.deleted) return null;
  const b = row.body as MessageBody;
  const mine: Reaction = { emoji, by: 'user', name: 'You' };
  const list = b.reactions ?? [];
  const has = list.some((r) => same(r, mine) && r.emoji === emoji);
  const next = has ? list.filter((r) => !(same(r, mine) && r.emoji === emoji)) : [...list, mine];
  return await updateRow(botId, seq, { ...b, reactions: next });
}

/**
 * Delete a message from the chat. The row stays as an empty marker (rather than being removed) so every open
 * device gets the change through the usual row updates and hides it. What the Bot already read stays in its
 * conversation history: this clears the chat, not the Bot's memory of it.
 */
export async function deleteMessage(botId: string, seq: number): Promise<Row | null> {
  const row = await getRow(botId, seq);
  if (!row || row.body.type !== 'message' || row.body.streaming) return null;
  const b = row.body as MessageBody;
  const marker: MessageBody = { type: 'message', role: b.role, text: '', deleted: true, ...(b.from ? { from: b.from } : {}) };
  return await updateRow(botId, seq, marker);
}

/** A Bot reacts to a message; it keeps one reaction per message, so a new one replaces its last. */
export async function setBotReaction(chatId: string, seq: number, bot: { id: string; name: string }, emoji: string): Promise<Row | null> {
  const row = await getRow(chatId, seq);
  if (!row || row.body.type !== 'message') return null;
  const b = row.body as MessageBody;
  const r: Reaction = { emoji, by: 'bot', botId: bot.id, name: bot.name };
  const list = (b.reactions ?? []).filter((x) => !same(x, r));
  return await updateRow(chatId, seq, { ...b, reactions: [...list, r] });
}

/** The most recent message you typed in this chat (not one from another Bot or a routine). */
export async function latestUserMessage(chatId: string): Promise<number | null> {
  const bot = await db.prepare('SELECT generation FROM bots WHERE id=?').get(chatId) as any;
  if (!bot) return null;
  const rows = await db.prepare("SELECT seq, body FROM rows WHERE bot_id=? AND generation=? AND kind='message' ORDER BY seq DESC LIMIT 40").all(chatId, bot.generation) as any[];
  for (const r of rows) {
    const b = JSON.parse(r.body) as MessageBody;
    if (b.role === 'user' && (!b.from || b.from.kind === 'voice')) return r.seq;
  }
  return null;
}
