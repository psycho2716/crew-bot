import { appendRow, getRow, updateRow } from './store.js';
import { protectMessage } from './privacy.js';
import { enqueue, withQuote } from './agent/loop.js';
import { dispatchRoomMessage } from './agent/rooms.js';
import type { AttachmentRef, MessageBody, ReplyRef, Row } from './types.js';

/**
 * The one path a user's chat message takes to a Bot, whether it was typed in the web app or sent from
 * Telegram: sensitive details go to the vault, the message becomes a row, then the Bot's turn is queued.
 */

export type Channel = 'web' | 'telegram';

/** When each user last sent a message from the web app (ms). Telegram uses it to avoid mirroring web chats. */
export const lastWebMessageAt = new Map<string, number>();

/** A short copy of message `seq` in this chat, for a reply. undefined if it isn't a message here. */
export function replyRefFor(b: any, seq: unknown): ReplyRef | undefined {
  const n = Number(seq);
  if (!Number.isInteger(n) || n <= 0) return undefined;
  const row = getRow(b.id, n);
  const body = row?.body as MessageBody | undefined;
  if (row?.kind !== 'message' || body?.type !== 'message') return undefined;
  const files = body.attachments?.length ? `[${body.attachments.map((a) => a.name).join(', ')}]` : '';
  const full = (body.text || files).trim();
  if (!full) return undefined;
  const name = body.from?.name ?? (body.role === 'assistant' ? b.name : 'You');
  return { seq: n, role: body.role, name, text: full.length > 600 ? `${full.slice(0, 600).trimEnd()}…` : full };
}

/** Post a user's message to Bot row `b` (a bots table row). `attachments` must already belong to the user and Bot. */
export function deliverUserMessage(
  userId: string,
  b: any,
  m: { text: string; attachments?: AttachmentRef[]; replySeq?: unknown; showPrivate?: boolean; channel: Channel },
): { row: Row; hidden: number } {
  const typed = m.text.trim();
  const attachments = m.attachments ?? [];
  // Passwords, keys, card numbers etc. go to the vault; the chat (and so the AI) only keeps their names.
  const { text, hidden } = m.showPrivate ? { text: typed, hidden: [] } : protectMessage(userId, b.kind === 'room' ? null : b.id, typed);
  const replyTo = replyRefFor(b, m.replySeq);
  if (m.channel === 'web') lastWebMessageAt.set(userId, Date.now());
  const row = appendRow(b.id, 'message', { type: 'message', role: 'user', text, ...(attachments.length ? { attachments } : {}), ...(replyTo ? { replyTo } : {}), ...(hidden.length ? { hidden } : {}) });
  // Group chats dispatch to their member Bots instead of running their own loop.
  if (b.kind === 'room') dispatchRoomMessage(b.id, withQuote(text, replyTo) + (attachments.length ? `
[Attached: ${attachments.map((a) => a.name).join(', ')}]` : ''), enqueue);
  // Any pending question card is answered by a free-text message.
  else enqueue(b.id, { type: 'user', text, ...(attachments.length ? { attachments } : {}), ...(replyTo ? { replyTo } : {}) });
  return { row, hidden: hidden.length };
}

/** Answer a pending question card. Returns false if `seq` isn't a question card. */
export function answerQuestionCard(userId: string, b: any, seq: number, typed: string): boolean {
  const row = getRow(b.id, seq);
  if (!row || row.body.type !== 'card' || row.body.card !== 'question') return false;
  const { text: answer, hidden } = protectMessage(userId, b.id, String(typed ?? ''));
  updateRow(b.id, row.seq, { ...row.body, status: 'answered', answer });
  appendRow(b.id, 'message', { type: 'message', role: 'user', text: answer, ...(hidden.length ? { hidden } : {}) });
  enqueue(b.id, { type: 'user', text: `[Answer to "${row.body.question}"] ${answer}` });
  return true;
}
