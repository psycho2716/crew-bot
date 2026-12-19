import { appendRow, getLive, getRow, updateRow } from './store.js';
import type { SpeakerCheck } from './voiceprint.js';
import { protectMessage } from './privacy.js';
import { enqueue, isBotBusy, withQuote, type SummonContext, type Trigger } from './agent/loop.js';
import { createSubagent, helperOf, resourceBotId } from './agent/subagents.js';
import { saveSecret } from './vault.js';
import { dispatchRoomMessage } from './agent/rooms.js';
import type { AttachmentRef, MessageBody, ReplyRef, Row } from './types.js';

/** Test seam. Production uses the real queue and subagent creator. */
export interface DeliverHooks {
  isBotBusy: (botId: string) => boolean;
  enqueue: (botId: string, trigger: Trigger) => void;
  createSubagent: (parentId: string, goal: string, label?: string) => { id: string; name: string } | Promise<{ id: string; name: string }>;
}

/**
 * The one path a user's chat message takes to a Bot, whether it was typed in the web app or sent from
 * Telegram: sensitive details go to the vault, the message becomes a row, then the Bot's turn is queued.
 */

export type Channel = 'web' | 'telegram';

/** When each user last sent a message from the web app (ms). Telegram uses it to avoid mirroring web chats. */
export const lastWebMessageAt = new Map<string, number>();

/** A short copy of message `seq` in this chat, for a reply. undefined if it isn't a message here. */
export async function replyRefFor(b: any, seq: unknown): Promise<ReplyRef | undefined> {
  const n = Number(seq);
  if (!Number.isInteger(n) || n <= 0) return undefined;
  const row = await getRow(b.id, n);
  const body = row?.body as MessageBody | undefined;
  if (row?.kind !== 'message' || body?.type !== 'message') return undefined;
  const files = body.attachments?.length ? `[${body.attachments.map((a) => a.name).join(', ')}]` : '';
  const full = (body.text || files).trim();
  if (!full) return undefined;
  const name = body.from?.name ?? (body.role === 'assistant' ? b.name : 'You');
  return { seq: n, role: body.role, name, text: full.length > 600 ? `${full.slice(0, 600).trimEnd()}…` : full };
}

/** Post a user's message to Bot row `b` (a bots table row). `attachments` must already belong to the user and Bot. */
export async function deliverUserMessage(
  userId: string,
  b: any,
  m: { text: string; attachments?: AttachmentRef[]; replySeq?: unknown; showPrivate?: boolean; channel: Channel; speaker?: SpeakerCheck | null; summoned?: SummonContext },
  hooks?: Partial<DeliverHooks>,
): Promise<{ row: Row; hidden: number }> {
  const typed = m.text.trim();
  const attachments = m.attachments ?? [];
  // Passwords, keys, card numbers etc. go to the vault; the chat (and so the AI) only keeps their names.
  const { text, hidden } = m.showPrivate ? { text: typed, hidden: [] } : (await protectMessage(userId, b.kind === 'room' ? null : b.id, typed));
  const replyTo = await replyRefFor(b, m.replySeq);
  if (m.channel === 'web') lastWebMessageAt.set(userId, Date.now());
  // Voice ID applies to the primary Bot only, and only once the account has a voiceprint.
  const speaker = m.speaker && Number(b.is_primary) && m.speaker.enrolled ? m.speaker : undefined;
  const shown = speaker ? { speaker: { status: speaker.status, source: speaker.source } } : {};
  const row = await appendRow(b.id, 'message', { type: 'message', role: 'user', text, ...(attachments.length ? { attachments } : {}), ...(replyTo ? { replyTo } : {}), ...(hidden.length ? { hidden } : {}), ...shown });
  const trigger = { type: 'user' as const, text, ...(attachments.length ? { attachments } : {}), ...(replyTo ? { replyTo } : {}), ...(speaker ? { speaker } : {}), ...(m.summoned ? { summoned: m.summoned } : {}) };
  const start = hooks?.enqueue ?? enqueue;
  const spawn = hooks?.createSubagent ?? createSubagent;
  const busy = (hooks?.isBotBusy ?? isBotBusy)(b.id) || getLive(b.id).isRunning;
  // Group chats dispatch to their member Bots instead of running their own loop.
  // Only the user's own text counts: a quoted reply or a file name must not wake someone.
  if (b.kind === 'room') await dispatchRoomMessage(b.id, text, start);
  // sqlite stores multitask as 0/1. A turn still in the queue, or a live run (including an approval pause), forks a helper.
  // Chatter about the current work ("Hello!", "thanks", "go ahead", "is it done?") waits for the running
  // turn instead: a helper can't answer it and only echoes back into the chat.
  else if (!!b.multitask && !b.hidden && !b.parent_bot_id && busy && (attachments.length > 0 || !isFollowUpChatter(text))) {
    const quoted = withQuote(text, replyTo);
    const files = attachments.length ? `\n[Attached: ${attachments.map((a) => a.name).join(', ')}]` : '';
    const goal = `[The user sent this while you were busy on another task. Work on it independently and report back with send_to_bot to ${b.name} when done. Do not message the user directly.]\n\n${quoted}${files}`;
    const label = (text || attachments[0]?.name || 'Task').replace(/\s+/g, ' ').slice(0, 32);
    try {
      const sub = await spawn(b.id, goal, label);
      // Same user trigger the parent would have run, aimed at the helper so its turn actually starts.
      start(sub.id, { type: 'user', text: goal, ...(attachments.length ? { attachments } : {}), ...(speaker ? { speaker } : {}) });
      await appendRow(b.id, 'event', { type: 'event', event: 'subagent-started', text: `Parallel helper started: ${sub.name}`, ref: sub.id });
    } catch {
      start(b.id, trigger);
    }
  }
  // Any pending question card is answered by a free-text message.
  else start(b.id, trigger);
  return { row, hidden: hidden.length };
}

/**
 * A message that isn't a separate task: a greeting or thanks, a go-ahead, or a question about the work
 * already under way. A parallel helper would have nothing to do with it.
 */
export function isFollowUpChatter(text: string): boolean {
  const t = text.trim().toLowerCase().replace(/[\s!.,?…]+$/g, '');
  if (!t) return true;
  if (/^(hi+|hello|hey+|yo|sup|good (morning|afternoon|evening|night)|thanks?( you)?|thank you|thx|ty|ok(ay)?|k|cool|great|nice|perfect|awesome|got it|noted|sure|yes|yeah|yep|no|nope|lol|haha|👍|🙏|❤️)$/.test(t)) return true;
  if (/^((ok(ay)?|yes|sure|then|so|please|pls|now)[\s,]+)*(go ahead|continue|carry on|keep going|proceed|do it|complete it|finish it|finish up|go on|try again|retry)( (please|now|then))?$/.test(t)) return true;
  return /^(is it|are (you|they)|is (that|this|everything)|did (it|you|they)|have (you|they)|has it)\b.{0,40}\b(done|finished|complete|ready|working|uploaded|sent|fixed)$/.test(t)
    || /^(any (update|news|progress)|status( update)?|how'?s it going|how is it going|where are we|progress)$/.test(t);
}

/**
 * Save the keys the user typed into a pending key card. The values go only to the encrypted vault:
 * the card keeps masked hints, and the Bot is told the $NAMEs, never the values. Names come from the
 * card (the Bot's request), not from the client. Returns an error message, or null when saved.
 */
export async function saveSecretCard(
  userId: string, b: { id: string }, seq: number, input: { values?: unknown; shared?: unknown },
  hooks?: { enqueue?: (botId: string, trigger: Trigger) => void },
): Promise<string | null> {
  const row = await getRow(b.id, seq);
  if (!row || row.body.type !== 'card' || row.body.card !== 'secret') return 'Not a key card';
  if (row.body.status !== 'pending') return 'This card was already used';
  const card = row.body;
  const raw = (input.values && typeof input.values === 'object' ? input.values : {}) as Record<string, unknown>;
  const values = card.fields.map((f) => ({ f, value: typeof raw[f.name] === 'string' ? (raw[f.name] as string).trim() : '' }));
  const missing = values.filter(({ f, value }) => !f.optional && !value).map(({ f }) => f.label);
  if (missing.length) return `Fill in: ${missing.join(', ')}`;
  const filled = values.filter(({ value }) => value);
  if (!filled.length) return 'Nothing to save';
  for (const { value } of filled) if (value.length > 16_000) return 'That value is too long';
  const shared = typeof input.shared === 'boolean' ? input.shared : card.shared;
  // Mark the card used before saving, so a second submit racing this one is refused.
  await updateRow(b.id, row.seq, { ...card, shared, status: 'saved', saved: [] });
  // A helper's keys belong to the Bot it works for (the one this card is on).
  const owner = shared ? null : await resourceBotId(b.id);
  const saved: { name: string; hint: string }[] = [];
  try {
    for (const { f, value } of filled) {
      const s = await saveSecret(userId, { botId: owner, name: f.name, value, service: card.service, note: card.reason.slice(0, 300) });
      saved.push({ name: s.name, hint: s.hint });
    }
  } catch (e) {
    await updateRow(b.id, row.seq, { ...card, status: saved.length ? 'saved' : 'pending', ...(saved.length ? { saved } : {}) });
    throw e;
  }
  await updateRow(b.id, row.seq, { ...card, shared, status: 'saved', saved });
  const names = saved.map((s) => `$${s.name}`).join(', ');
  const skipped = values.filter(({ value }) => !value).map(({ f }) => `$${f.name}`);
  const note = `[The user saved ${names} for ${card.service}${shared ? ' (shared with all their Bots)' : ''}${skipped.length ? `; left ${skipped.join(', ')} empty` : ''}. `
    + 'You never see the values. They are set as environment variables in every shell command, so use $NAME there, '
    + `for example write a config file with printf '%s' "$NAME" > file. Never echo, print or send a value anywhere except the service it is for. Continue the task.]`;
  const child = card.forBotId;
  const send = hooks?.enqueue ?? enqueue;
  send(child && child !== b.id && (await helperOf(b.id, child)) ? child : b.id, { type: 'user', text: note });
  return null;
}

/** Answer a pending question card. Returns false if `seq` isn't a question card. */
export async function answerQuestionCard(userId: string, b: any, seq: number, typed: string): Promise<boolean> {
  const row = await getRow(b.id, seq);
  if (!row || row.body.type !== 'card' || row.body.card !== 'question') return false;
  const { text: answer, hidden } = await protectMessage(userId, b.id, String(typed ?? ''));
  await updateRow(b.id, row.seq, { ...row.body, status: 'answered', answer });
  await appendRow(b.id, 'message', { type: 'message', role: 'user', text: answer, ...(hidden.length ? { hidden } : {}) });
  const child = row.body.forBotId;
  const prompt = `[Answer to "${row.body.question}"] ${answer}`;
  if (child && child !== b.id && (await helperOf(b.id, child))) enqueue(child, { type: 'user', text: prompt });
  else enqueue(b.id, { type: 'user', text: prompt });
  return true;
}
