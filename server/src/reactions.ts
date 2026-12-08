import { db } from './db.js';
import { getRow, updateRow } from './store.js';
import type { MessageBody, Reaction, Row } from './types.js';

import { isEmoji } from './emoji.js';
export { isEmoji };

const same = (a: Reaction, b: Reaction) => a.by === b.by && (a.by === 'user' || a.botId === b.botId);

/** Turn your reaction with this emoji on or off. */
export function toggleUserReaction(botId: string, seq: number, emoji: string): Row | null {
  const row = getRow(botId, seq);
  if (!row || row.body.type !== 'message' || row.body.streaming) return null;
  const b = row.body as MessageBody;
  const mine: Reaction = { emoji, by: 'user', name: 'You' };
  const list = b.reactions ?? [];
  const has = list.some((r) => same(r, mine) && r.emoji === emoji);
  const next = has ? list.filter((r) => !(same(r, mine) && r.emoji === emoji)) : [...list, mine];
  return updateRow(botId, seq, { ...b, reactions: next });
}

/** A Bot reacts to a message; it keeps one reaction per message, so a new one replaces its last. */
export function setBotReaction(chatId: string, seq: number, bot: { id: string; name: string }, emoji: string): Row | null {
  const row = getRow(chatId, seq);
  if (!row || row.body.type !== 'message') return null;
  const b = row.body as MessageBody;
  const r: Reaction = { emoji, by: 'bot', botId: bot.id, name: bot.name };
  const list = (b.reactions ?? []).filter((x) => !same(x, r));
  return updateRow(chatId, seq, { ...b, reactions: [...list, r] });
}

/** The most recent message you typed in this chat (not one from another Bot or a routine). */
export function latestUserMessage(chatId: string): number | null {
  const bot = db.prepare('SELECT generation FROM bots WHERE id=?').get(chatId) as any;
  if (!bot) return null;
  const rows = db.prepare("SELECT seq, body FROM rows WHERE bot_id=? AND generation=? AND kind='message' ORDER BY seq DESC LIMIT 40").all(chatId, bot.generation) as any[];
  for (const r of rows) {
    const b = JSON.parse(r.body) as MessageBody;
    if (b.role === 'user' && (!b.from || b.from.kind === 'voice')) return r.seq;
  }
  return null;
}
