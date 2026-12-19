import { PC_CAMERA_KEY, PC_SCREEN_KEY } from './box/pc-core.js';
import crypto from 'node:crypto';
import { Hono } from 'hono';
import { db, now } from './db.js';
import { hub } from './lib/hub.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { appEnv } from './env.js';
import { decryptKey, encryptKey } from './providers/store.js';
import { getBotRow, getRow } from './store.js';
import { interrupt, resolveApproval } from './agent/loop.js';
import { answerQuestionCard, deliverUserMessage, lastWebMessageAt } from './messages.js';
import { MAX_FILE_BYTES, saveSentAttachment } from './attachments.js';
import type { AttachmentRef, CardBody, MessageBody, Row, ServerEvent } from './types.js';
import { isFreeTextOption } from './questions.js';
import { transcribeAudio } from './voice.js';
import { checkVoice, hasProfile, type SpeakerCheck } from './voiceprint.js';

/**
 * Telegram bridge: the user talks to their primary Bot (chief of staff) through their own Telegram bot.
 *
 * - The user makes a bot with @BotFather and pastes its token in Settings → Telegram. The token is checked
 *   with getMe and stored encrypted, like other provider keys. It is never logged or shown to a model.
 * - They link their own Telegram chat with a one-time code (a t.me/<bot>?start=<code> link). Only that
 *   chat is accepted afterwards; every other chat is ignored.
 * - Updates arrive by long polling (getUpdates), so it works on localhost without a public URL.
 * - Incoming messages take the same path as a web chat message (messages.ts). The Bot's replies,
 *   check-ins, routine results and approval / question cards are sent back to the chat.
 */

/** Telegram Bot API base URL; override for a self-hosted Bot API server (or a mock in tests). */
const API = (process.env.TELEGRAM_API_URL ?? 'https://api.telegram.org').replace(/\/+$/, '');
const LINK_TTL_MS = 30 * 60_000;
const POLL_TIMEOUT_S = Number(process.env.TELEGRAM_POLL_TIMEOUT ?? 25);
const MAX_MSG = 4096;
/** Bot API bots can download files up to 20 MB; attachments are capped lower. */
const MAX_DOWNLOAD = Math.min(MAX_FILE_BYTES, 20 * 1024 * 1024);
/** A web-app message within this window means the user is chatting there: replies aren't mirrored to Telegram. */
const WEB_ACTIVE_MS = 15 * 60_000;
/** Rows older than this are never sent (an old row rewritten, e.g. by a reaction, isn't news). */
const FRESH_MS = 10 * 60_000;

// Schema: server/migrations.

export interface TelegramState {
  /** A bot token is saved. */
  connected: boolean;
  botUsername: string | null;
  /** A Telegram chat is linked. */
  linked: boolean;
  chatName: string | null;
  /** While waiting for the user to open the link. */
  linkUrl: string | null;
  linkCode: string | null;
  linkExpiresAt: number | null;
  /** Polling problem, if any (never contains the token). */
  error: string | null;
}

// ---------- Bot API client ----------

class TgError extends Error {
  constructor(public method: string, public code: number, description: string, public retryAfter?: number) {
    super(`Telegram ${method}: ${description}`);
  }
}

async function tg<T = any>(token: string, method: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${API}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params ?? {}),
      signal,
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    // Never include the URL (it holds the token) or the error's cause.
    throw new TgError(method, 0, 'network error');
  }
  const j = (await res.json().catch(() => null)) as any;
  if (!j?.ok) throw new TgError(method, j?.error_code ?? res.status, String(j?.description ?? res.statusText).slice(0, 200), j?.parameters?.retry_after);
  return j.result as T;
}

async function downloadFile(token: string, fileId: string): Promise<Buffer> {
  const f = await tg<{ file_path?: string; file_size?: number }>(token, 'getFile', { file_id: fileId });
  if (!f.file_path) throw new Error('Telegram did not return a file path');
  if (f.file_size && f.file_size > MAX_DOWNLOAD) throw new Error('too big');
  const res = await fetch(`${API}/file/bot${token}/${f.file_path}`).catch(() => null);
  if (!res?.ok) throw new Error('Could not download the file from Telegram');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_DOWNLOAD) throw new Error('too big');
  return buf;
}

// ---------- links ----------

interface Link { userId: string; token: string; botTgId: number; botUsername: string; chatId: number | null; chatName: string | null; linkCode: string | null; linkExpires: number | null; offset: number }

async function getLink(userId: string): Promise<Link | null> {
  const r = await db.prepare('SELECT * FROM telegram_links WHERE user_id=?').get(userId) as any;
  if (!r) return null;
  const token = decryptKey(r.token_enc);
  if (!token) return null; // SESSION_SECRET changed: the user has to paste the token again
  return { userId, token, botTgId: r.bot_tg_id, botUsername: r.bot_username, chatId: r.chat_id ?? null, chatName: r.chat_name ?? null, linkCode: r.link_code ?? null, linkExpires: r.link_expires ?? null, offset: r.update_offset };
}

const newLinkCode = () => crypto.randomBytes(12).toString('base64url');
const linkUrlFor = (username: string, code: string) => `https://t.me/${username}?start=${code}`;
const primaryOf = async (userId: string) => await db.prepare('SELECT * FROM bots WHERE user_id=? AND is_primary=1').get(userId) as any;

async function viewOf(userId: string): Promise<TelegramState> {
  const l = await getLink(userId);
  const pending = !!l?.linkCode && (l.linkExpires ?? 0) > now();
  return {
    connected: !!l,
    botUsername: l?.botUsername ?? null,
    linked: !!l?.chatId,
    chatName: l?.chatName ?? null,
    linkUrl: pending ? linkUrlFor(l!.botUsername, l!.linkCode!) : null,
    linkCode: pending ? l!.linkCode : null,
    linkExpiresAt: pending ? l!.linkExpires : null,
    error: pollers.get(userId)?.error ?? null,
  };
}

/** Connection status for the model. Never includes the token or the one-time link code. */
export async function telegramStatusForPrompt(userId: string): Promise<string> {
  const s = await viewOf(userId);
  const who = s.botUsername ? `@${s.botUsername}` : 'the saved bot';
  const chat = s.chatName ? s.chatName.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
  let status = !s.connected
    ? 'not connected (no BotFather token saved)'
    : !s.linked
      ? `${who} saved; waiting for the user to link their chat`
      : `connected as ${who}${chat ? `, linked chat "${chat}"` : ', chat linked'}`;
  if (s.error) status += `; ${s.error.replace(/\s+/g, ' ').trim()}`;
  if (appEnv('NO_SCHEDULER') === '1') status += '. Polling is off when the scheduler is disabled';
  return status;
}

// ---------- polling ----------

interface Poller { ctrl: AbortController; error: string | null }
const pollers = new Map<string, Poller>();

export function startPolling(userId: string) {
  stopPolling(userId);
  const p: Poller = { ctrl: new AbortController(), error: null };
  pollers.set(userId, p);
  void pollLoop(userId, p);
}

export function stopPolling(userId: string) {
  pollers.get(userId)?.ctrl.abort();
  pollers.delete(userId);
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((r) => {
  const t = setTimeout(r, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
});

async function pollLoop(userId: string, p: Poller) {
  let backoff = 1000;
  while (!p.ctrl.signal.aborted) {
    const link = await getLink(userId);
    if (!link) { p.error = 'The saved bot token can’t be read. Paste it again.'; return; }
    try {
      const updates = await tg<any[]>(link.token, 'getUpdates', { offset: link.offset, timeout: POLL_TIMEOUT_S, allowed_updates: ['message', 'callback_query'] }, p.ctrl.signal);
      p.error = null;
      backoff = 1000;
      for (const u of updates) {
        if (p.ctrl.signal.aborted) return;
        // Move past this update before handling it, so a crash can't replay it forever.
        await db.prepare('UPDATE telegram_links SET update_offset=? WHERE user_id=?').run(u.update_id + 1, userId);
        try { await handleUpdate(userId, u); } catch (e) { console.warn('[telegram] update failed:', (e as Error).message); }
      }
    } catch (e) {
      if (p.ctrl.signal.aborted) return;
      const err = e as TgError;
      if (err.code === 401 || err.code === 404) {
        p.error = 'Telegram rejected the bot token. It may have been revoked; paste a new one.';
        console.warn('[telegram] token rejected; polling stopped for a user');
        return;
      }
      p.error = err.code === 409 ? 'Another program is reading this bot’s messages (a webhook or another server). Stop it, or make a new bot.' : err.message;
      await sleep(err.retryAfter ? err.retryAfter * 1000 : backoff, p.ctrl.signal);
      backoff = Math.min(backoff * 2, 60_000);
    }
  }
}

// ---------- incoming ----------

async function handleUpdate(userId: string, u: any) {
  const link = await getLink(userId);
  if (!link) return;
  if (u.message) return handleMessage(link, u.message);
  if (u.callback_query) return handleCallback(link, u.callback_query);
}

async function handleMessage(link: Link, msg: any) {
  const chat = msg.chat;
  if (chat?.type !== 'private') return;
  let text: string = msg.text ?? msg.caption ?? '';

  // Linking: "/start <code>" with the current, unexpired code links this chat (replacing any earlier one).
  const start = /^\/start(?:@\w+)?(?:\s+(\S+))?\s*$/.exec(text.trim());
  if (start?.[1] && link.linkCode && (link.linkExpires ?? 0) > now() && safeEqual(start[1], link.linkCode)) {
    const name = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ') || (msg.from?.username ? `@${msg.from.username}` : 'Telegram');
    await db.prepare('UPDATE telegram_links SET chat_id=?, chat_name=?, link_code=NULL, link_expires=NULL, updated_at=? WHERE user_id=?').run(chat.id, name.slice(0, 80), now(), link.userId);
    const bot = await primaryOf(link.userId);
    await send(link.userId, { text: `Connected. You’re chatting with ${bot?.name ?? 'your chief of staff'}. Messages here also show in the web app.` });
    return;
  }
  // Everyone except the linked chat is ignored.
  if (link.chatId === null || chat.id !== link.chatId) return;

  const bot = await primaryOf(link.userId);
  if (!bot) { await send(link.userId, { text: 'You don’t have a chief of staff Bot yet. Open the web app to set one up.' }); return; }
  if (start) { await send(link.userId, { text: `You’re connected to ${bot.name}. Just send a message.` }); return; }
  if (/^\/stop(?:@\w+)?$/.test(text.trim())) { interrupt(bot.id); await send(link.userId, { text: 'Stopped.' }); return; }

  const files: AttachmentRef[] = [];
  const failed: string[] = [];
  let speaker: SpeakerCheck | null = null;
  const voiceNoteId = msg.voice?.file_id as string | undefined;
  for (const f of filesOf(msg)) {
    if (f.size && f.size > MAX_DOWNLOAD) { failed.push(`${f.name} is over ${Math.round(MAX_DOWNLOAD / 1024 / 1024)} MB`); continue; }
    try {
      const data = await downloadFile(link.token, f.fileId);
      files.push(await saveSentAttachment(link.userId, bot.id, { name: f.name, mime: f.mime, data }));
      // A voice note becomes text for the Bot, and is checked against the owner's voiceprint.
      if (f.fileId === voiceNoteId) {
        const [said, check] = await Promise.all([
          transcribeAudio(new Blob([new Uint8Array(data)], { type: f.mime }), f.name, undefined, link.userId),
          (await hasProfile(link.userId)) ? checkVoice(link.userId, data, 'telegram') : Promise.resolve(null),
        ]);
        speaker = check;
        if (said) text = [text, `[Voice note, transcribed:] ${said}`].filter(Boolean).join('\n');
        else failed.push('couldn’t transcribe the voice note');
      }
    } catch (e) {
      failed.push((e as Error).message === 'too big' ? `${f.name} is too big` : `couldn’t get ${f.name}`);
    }
  }
  if (failed.length) await send(link.userId, { text: `Note: ${failed.join('; ')}.` });
  if (!text.trim() && !files.length) return;

  const replySeq = msg.reply_to_message ? (await seqForTgMessage(link.userId, bot, msg.reply_to_message.message_id)) : undefined;
  lastTelegramAt.set(link.userId, Date.now());
  await startTyping(link.userId, bot.id);
  const { hidden } = await deliverUserMessage(link.userId, bot, { text, attachments: files, replySeq, channel: 'telegram', speaker });
  if (hidden) {
    // The private details are in the vault now; take the original off Telegram too (works within 48 hours).
    const gone = await tg(link.token, 'deleteMessage', { chat_id: link.chatId, message_id: msg.message_id }).then(() => true, () => false);
    await send(link.userId, { text: `🔒 ${hidden === 1 ? 'A private detail was' : `${hidden} private details were`} saved to your vault so ${bot.name} only sees ${hidden === 1 ? 'its name' : 'their names'}.${gone ? ' Your message was deleted from this chat.' : ' Delete your message from this chat to keep it private.'}` });
  }
}

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function filesOf(msg: any): { fileId: string; name: string; mime: string; size?: number }[] {
  const out: { fileId: string; name: string; mime: string; size?: number }[] = [];
  if (Array.isArray(msg.photo) && msg.photo.length) {
    const p = msg.photo[msg.photo.length - 1]; // largest size
    out.push({ fileId: p.file_id, name: `photo_${msg.message_id}.jpg`, mime: 'image/jpeg', size: p.file_size });
  }
  if (msg.document) out.push({ fileId: msg.document.file_id, name: msg.document.file_name ?? `file_${msg.message_id}`, mime: msg.document.mime_type ?? 'application/octet-stream', size: msg.document.file_size });
  for (const [k, ext] of [['audio', 'mp3'], ['voice', 'ogg'], ['video', 'mp4'], ['video_note', 'mp4']] as const) {
    const f = msg[k];
    if (f) out.push({ fileId: f.file_id, name: f.file_name ?? `${k}_${msg.message_id}.${ext}`, mime: f.mime_type ?? (k === 'voice' ? 'audio/ogg' : k === 'audio' ? 'audio/mpeg' : 'video/mp4'), size: f.file_size });
  }
  return out;
}

/** Approvals that never become a standing rule, so Telegram offers no "Always allow" for them. */
const ONCE_ONLY = new Set([PC_SCREEN_KEY, PC_CAMERA_KEY]);

async function seqForTgMessage(userId: string, bot: any, tgMessageId: number): Promise<number | undefined> {
  const r = await db.prepare('SELECT seq FROM telegram_sent WHERE user_id=? AND bot_id=? AND generation=? AND tg_message_id=?').get(userId, bot.id, bot.generation, tgMessageId) as any;
  return r?.seq;
}

async function handleCallback(link: Link, cq: any) {
  const answer = (text?: string) => tg(link.token, 'answerCallbackQuery', { callback_query_id: cq.id, ...(text ? { text } : {}) }).catch(() => {});
  if (link.chatId === null || cq.message?.chat?.id !== link.chatId || cq.from?.id !== link.chatId) return; // not the linked chat: ignore
  const data = String(cq.data ?? '');
  const bot = await primaryOf(link.userId);
  if (!bot) return answer();

  const ap = /^ap:([\w-]+):([aAd])$/.exec(data);
  if (ap) {
    const decision = ap[2] === 'a' ? 'allow' : ap[2] === 'A' ? 'always' : 'deny';
    try { await resolveApproval(link.userId, ap[1], decision); } catch { return answer('That request is no longer open.'); }
    lastTelegramAt.set(link.userId, Date.now());
    if (decision !== 'deny') await startTyping(link.userId, bot.id);
    return answer(decision === 'deny' ? 'Denied' : 'Allowed');
  }
  const q = /^q:(\d+):(\d+):(\d+)$/.exec(data);
  if (q) {
    const [gen, seq, idx] = [Number(q[1]), Number(q[2]), Number(q[3])];
    const row = gen === bot.generation ? (await getRow(bot.id, seq)) : null;
    const card = row?.body as CardBody | undefined;
    if (card?.type !== 'card' || card.card !== 'question' || card.status !== 'pending' || !card.options[idx]) return answer('That question is no longer open.');
    lastTelegramAt.set(link.userId, Date.now());
    await startTyping(link.userId, bot.id);
    await answerQuestionCard(link.userId, bot, seq, card.options[idx]);
    return answer(card.options[idx].slice(0, 190));
  }
  return answer();
}

// ---------- typing indicator ----------

const typing = new Map<string, { botId: string; timer: NodeJS.Timeout; until: number }>();
const lastTelegramAt = new Map<string, number>();

async function startTyping(userId: string, botId: string) {
  stopTyping(userId);
  const ping = async () => {
    const t = typing.get(userId);
    if (!t || Date.now() > t.until) { stopTyping(userId); return; }
    const l = await getLink(userId);
    if (l?.chatId) void tg(l.token, 'sendChatAction', { chat_id: l.chatId, action: 'typing' }).catch(() => {});
  };
  typing.set(userId, { botId, timer: setInterval(ping, 4500), until: Date.now() + 10 * 60_000 });
  typing.get(userId)!.timer.unref?.();
  await ping();
}

function stopTyping(userId: string) {
  const t = typing.get(userId);
  if (t) clearInterval(t.timer);
  typing.delete(userId);
}

// ---------- outgoing ----------

/** Per-user send queue, so messages arrive in order. */
const queues = new Map<string, Promise<unknown>>();
function inOrder(userId: string, job: () => Promise<unknown>) {
  const next = (queues.get(userId) ?? Promise.resolve()).then(job).catch((e) => console.warn('[telegram] send failed:', (e as Error).message));
  queues.set(userId, next);
  void next.finally(() => { if (queues.get(userId) === next) queues.delete(userId); });
  return next;
}

interface Outgoing { text: string; keyboard?: { text: string; data: string }[][]; ref?: { botId: string; generation: number; seq: number } }

/** Send a message (Markdown from the Bot), split to Telegram's limit; buttons go on the last part. */
async function send(userId: string, m: Outgoing): Promise<void> {
  const link = await getLink(userId);
  if (!link?.chatId) return;
  const parts = splitForHtml(m.text);
  for (let i = 0; i < parts.length; i++) {
    const last = i === parts.length - 1;
    const markup = last && m.keyboard ? { reply_markup: { inline_keyboard: m.keyboard.map((r) => r.map((b) => ({ text: b.text, callback_data: b.data }))) } } : {};
    const html = toTelegramHtml(parts[i]);
    let sent: any;
    try {
      if (html.length > MAX_MSG) throw new TgError('sendMessage', 400, 'too long');
      sent = await withRetry(() => tg(link.token, 'sendMessage', { chat_id: link.chatId, text: html, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...markup }));
    } catch (e) {
      if ((e as TgError).code !== 400) throw e;
      // Formatting Telegram won't take: send the plain text instead.
      for (const chunk of hardSplit(parts[i], MAX_MSG)) {
        sent = await withRetry(() => tg(link.token, 'sendMessage', { chat_id: link.chatId, text: chunk, link_preview_options: { is_disabled: true }, ...(last ? markup : {}) }));
      }
    }
    if (m.ref && sent?.message_id) {
      await db.prepare('INSERT INTO telegram_sent(user_id,bot_id,generation,seq,tg_message_id,has_keyboard,created_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT DO NOTHING')
                .run(userId, m.ref.botId, m.ref.generation, m.ref.seq, sent.message_id, last && m.keyboard ? 1 : 0, now());
    }
  }
}

async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      const err = e as TgError;
      if (err.code !== 429 || i >= 3) throw e;
      await new Promise((r) => setTimeout(r, (err.retryAfter ?? 1) * 1000));
    }
  }
}

const alreadySent = async (userId: string, row: Row) =>
  !!(await db.prepare('SELECT 1 FROM telegram_sent WHERE user_id=? AND bot_id=? AND generation=? AND seq=? LIMIT 1').get(userId, row.botId, row.generation, row.seq));

/** Reserve a row so a later rewrite of it isn't sent twice (the real Telegram id replaces -seq once sent). */
const reserve = async (userId: string, row: Row) =>
  (await db.prepare('INSERT INTO telegram_sent(user_id,bot_id,generation,seq,tg_message_id,has_keyboard,created_at) VALUES (?,?,?,?,?,0,?) ON CONFLICT DO NOTHING').run(userId, row.botId, row.generation, row.seq, -row.seq, now())).changes > 0;

/** Replies to messages typed in the web app stay there; Telegram turns, check-ins and routines go to Telegram. */
function shouldMirror(userId: string) {
  const web = lastWebMessageAt.get(userId) ?? 0;
  const tgAt = lastTelegramAt.get(userId) ?? 0;
  return !(web > tgAt && Date.now() - web < WEB_ACTIVE_MS);
}

async function onEvent(userId: string, ev: ServerEvent) {
  if (ev.type !== 'rows' && ev.type !== 'live') return;
  const botId = ev.type === 'rows' ? ev.botId : ev.state.botId;
  if (ev.type === 'live') {
    const t = typing.get(userId);
    // A message still waiting in the queue keeps "typing…" on.
    if (t?.botId === botId && ((!ev.state.isRunning && !ev.state.queued) || ev.state.awaiting)) stopTyping(userId);
    return;
  }
  // Cheap filter first: only users with a linked chat, only the primary Bot.
  const link = await db.prepare('SELECT chat_id FROM telegram_links WHERE user_id=?').get(userId) as any;
  if (!link?.chat_id) return;
  const bot = await getBotRow(botId);
  if (!bot?.is_primary || bot.user_id !== userId) return;
  for (const row of ev.rows) await handleRow(userId, row);
}

async function handleRow(userId: string, row: Row) {
  const b = row.body;
  if (row.kind === 'card' && b.type === 'card') return await handleCard(userId, row, b);
  if (row.kind !== 'message' || b.type !== 'message') return;
  const m = b as MessageBody;
  if (m.role !== 'assistant' || m.streaming || !m.text.trim()) return;
  if (Date.now() - row.createdAt > FRESH_MS || !shouldMirror(userId)) return;
  if (!(await reserve(userId, row))) return;
  void inOrder(userId, () => send(userId, { text: m.text, ref: { botId: row.botId, generation: row.generation, seq: row.seq } }));
}

async function handleCard(userId: string, row: Row, c: CardBody) {
  if (c.status !== 'pending') {
    // Resolved (here or in the web app): take the buttons off the Telegram message.
    const sent = await db.prepare('SELECT tg_message_id FROM telegram_sent WHERE user_id=? AND bot_id=? AND generation=? AND seq=? AND has_keyboard=1').all(userId, row.botId, row.generation, row.seq) as any[];
    if (!sent.length) return;
    await db.prepare('UPDATE telegram_sent SET has_keyboard=0 WHERE user_id=? AND bot_id=? AND generation=? AND seq=?').run(userId, row.botId, row.generation, row.seq);
    const note = c.card === 'approval' ? ({ allowed: '✅ Allowed', always: '✅ Always allowed', denied: '🚫 Denied', expired: '⌛ Expired' } as Record<string, string>)[c.status] : c.card === 'question' ? (c.answer ? `✅ ${c.answer}` : 'Dismissed') : c.card === 'secret' ? (c.status === 'saved' ? '🔑 Saved' : 'Skipped') : null;
    void inOrder(userId, async () => {
      const l = await getLink(userId);
      if (!l?.chatId) return;
      for (const s of sent) {
        await tg(l.token, 'editMessageReplyMarkup', { chat_id: l.chatId, message_id: s.tg_message_id, reply_markup: { inline_keyboard: note ? [[{ text: note, callback_data: 'noop' }]] : [] } }).catch(() => {});
      }
    });
    return;
  }
  if (Date.now() - row.createdAt > FRESH_MS || !shouldMirror(userId) || (await alreadySent(userId, row))) return;
  const ref = { botId: row.botId, generation: row.generation, seq: row.seq };
  let out: Outgoing | null = null;
  if (c.card === 'approval') {
    out = {
      text: `**${c.title}**${c.detail ? `\n${c.detail}` : ''}`,
      keyboard: [[{ text: 'Allow', data: `ap:${c.approvalId}:a` }, ...(c.speakerGate || ONCE_ONLY.has(String(c.tool ?? '')) ? [] : [{ text: 'Always allow', data: `ap:${c.approvalId}:A` }])], [{ text: 'Deny', data: `ap:${c.approvalId}:d` }]],
      ref,
    };
  } else if (c.card === 'draft') {
    out = {
      text: `**Draft ${c.channel} to ${c.to}**${c.subject ? `\nSubject: ${c.subject}` : ''}\n\n${c.text}`,
      keyboard: [[{ text: 'Send', data: `ap:${c.approvalId}:a` }, { text: 'Discard', data: `ap:${c.approvalId}:d` }]],
      ref,
    };
  } else if (c.card === 'question') {
    const fields = c.fields ?? [];
    const choices = c.options.map((o, i) => ({ o, i })).filter(({ o }) => !isFreeTextOption(o));
    const notes: string[] = [];
    if (fields.length) notes.push(fields.map((f) => (f.placeholder ? `${f.label} (${f.placeholder})` : f.label)).join('\n'));
    if (c.options.some(isFreeTextOption)) notes.push('Reply with your own answer.');
    else if (!choices.length) notes.push('Reply with your answer.');
    out = {
      text: `❓ ${c.question}${notes.length ? `\n\n${notes.join('\n\n')}` : ''}`,
      keyboard: choices.length ? choices.map(({ o, i }) => [{ text: o.slice(0, 60), data: `q:${row.generation}:${row.seq}:${i}` }]) : undefined,
      ref,
    };
  } else if (c.card === 'secret') {
    // Keys are never collected over Telegram: the chat history there is not ours to protect.
    out = { text: `🔑 I need ${c.fields.map((f) => f.label).join(', ')} for **${c.service}**: ${c.reason}\nOpen the Crewbot app to enter it on the secure card. Please don't paste keys here.`, ref };
  } else if (c.card === 'connect') {
    out = { text: `🔌 I need access to **${c.toolkitName}**: ${c.reason}\nOpen the web app to connect it.`, ref };
  }
  if (!out || !(await reserve(userId, row))) return;
  const o = out;
  void inOrder(userId, () => send(userId, o));
}

// ---------- Markdown → Telegram HTML ----------

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Convert the Bot's Markdown to the small HTML subset Telegram accepts. Unknown syntax stays as text. */
export function toTelegramHtml(md: string): string {
  const slots: string[] = [];
  const keep = (html: string) => `\u0000${slots.push(html) - 1}\u0000`;
  let s = md.replace(/\u0000/g, '');
  s = s.replace(/```([\w+-]*)\n?([\s\S]*?)```/g, (_, lang: string, code: string) =>
    keep(`<pre>${lang ? `<code class="language-${esc(lang)}">` : '<code>'}${esc(code.replace(/\n$/, ''))}</code></pre>`));
  s = s.replace(/`([^`\n]+)`/g, (_, code: string) => keep(`<code>${esc(code)}</code>`));
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, text: string, url: string) => keep(`<a href="${esc(url).replace(/"/g, '&quot;')}">${esc(text)}</a>`));
  s = esc(s);
  s = s.replace(/^#{1,6}\s+(.+)$/gm, '<b>$1</b>');
  s = s.replace(/^(\s*)[-*+]\s+/gm, '$1• ');
  s = s.replace(/\*\*([^*\n]+?)\*\*/g, '<b>$1</b>');
  s = s.replace(/__([^_\n]+?)__/g, '<b>$1</b>');
  s = s.replace(/~~([^~\n]+?)~~/g, '<s>$1</s>');
  s = s.replace(/(^|[^\w*])\*([^*\n]+?)\*(?![\w*])/g, '$1<i>$2</i>');
  s = s.replace(/(^|[^\w])_([^_\n]+?)_(?!\w)/g, '$1<i>$2</i>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => slots[Number(i)]);
}

/** Split Markdown into parts of at most `max` chars at paragraph, line or word breaks, keeping code fences balanced. */
export function splitMarkdown(text: string, max: number): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  let reopen = '';
  while (rest.length) {
    rest = reopen + rest;
    reopen = '';
    if (rest.length <= max) { parts.push(rest); break; }
    const window = rest.slice(0, max);
    let cut = window.lastIndexOf('\n\n');
    if (cut < max * 0.5) cut = window.lastIndexOf('\n');
    if (cut < max * 0.5) cut = window.lastIndexOf(' ');
    if (cut < max * 0.5) cut = max - 8;
    let part = rest.slice(0, cut).trimEnd();
    const fences = part.match(/```[\w+-]*/g) ?? [];
    if (fences.length % 2 === 1) {
      part += '\n```';
      reopen = `${fences[fences.length - 1]}\n`;
    }
    parts.push(part);
    rest = rest.slice(cut).replace(/^\s+/, '');
  }
  return parts.length ? parts : [''];
}

/** Split Markdown so each part's HTML fits Telegram's limit; escaping (&lt; &amp; …) can make HTML much longer than the source. */
function splitForHtml(text: string, max = 3500): string[] {
  return splitMarkdown(text, max).flatMap((p) =>
    toTelegramHtml(p).length <= MAX_MSG || max <= 500 ? [p] : splitForHtml(p, Math.floor(max / 2)));
}

function hardSplit(s: string, max: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length; i += max) out.push(s.slice(i, i + max));
  return out.length ? out : [''];
}

// ---------- startup ----------

let started = false;
/** Start polling for every connected user and mirror Bot replies to Telegram. */
export async function initTelegram() {
  if (started) return;
  started = true;
  // Events are handled one at a time, in order (a reply's rows must reach Telegram in sequence).
  let handling: Promise<void> = Promise.resolve();
  hub.observe((userId, ev) => {
    handling = handling.then(() => onEvent(userId, ev)).catch((e) => console.warn('[telegram] event failed:', e?.message ?? e));
  });
  const rows = await db.prepare('SELECT user_id FROM telegram_links').all() as any[];
  for (const r of rows) startPolling(r.user_id);
  if (rows.length) console.log(`[telegram] polling for ${rows.length} user(s)`);
}

// ---------- routes: /api/telegram ----------

export const telegramApi = new Hono<AuthVars>();
telegramApi.use('*', requireUser);

telegramApi.get('/', async (c) => c.json(await viewOf(c.get('user').id)));

/** Save a bot token (checked with getMe) and start a link code for the user's own chat. */
telegramApi.put('/', async (c) => {
  const userId = c.get('user').id;
  const b = await c.req.json<{ token?: string }>().catch(() => ({} as { token?: string }));
  const token = String(b.token ?? '').trim();
  if (!/^\d{5,16}:[A-Za-z0-9_-]{30,64}$/.test(token)) return c.json({ error: 'That doesn’t look like a bot token. It looks like 123456789:ABC… and comes from @BotFather.' }, 400);
  let me: { id: number; username?: string; is_bot?: boolean };
  try {
    me = await tg(token, 'getMe');
  } catch (e) {
    const err = e as TgError;
    return c.json({ error: err.code === 401 || err.code === 404 ? 'Telegram didn’t accept that token. Copy it again from @BotFather.' : 'Couldn’t reach Telegram. Try again.' }, 400);
  }
  if (!me?.is_bot || !me.username) return c.json({ error: 'That token isn’t for a bot.' }, 400);
  const other = await db.prepare('SELECT user_id FROM telegram_links WHERE bot_tg_id=? AND user_id<>?').get(me.id, userId);
  if (other) return c.json({ error: 'That bot is already connected to another account here. Make a new bot with @BotFather.' }, 400);
  // getUpdates doesn't work while a webhook is set.
  await tg(token, 'deleteWebhook', { drop_pending_updates: false }).catch(() => {});
  const cur = await db.prepare('SELECT bot_tg_id FROM telegram_links WHERE user_id=?').get(userId) as any;
  const sameBot = cur?.bot_tg_id === me.id;
  await db.prepare(`INSERT INTO telegram_links(user_id,token_enc,bot_tg_id,bot_username,chat_id,chat_name,link_code,link_expires,update_offset,created_at,updated_at)
    VALUES (?,?,?,?,NULL,NULL,?,?,0,?,?)
    ON CONFLICT(user_id) DO UPDATE SET token_enc=excluded.token_enc, bot_tg_id=excluded.bot_tg_id, bot_username=excluded.bot_username,
      chat_id=CASE WHEN ? THEN telegram_links.chat_id ELSE NULL END, chat_name=CASE WHEN ? THEN telegram_links.chat_name ELSE NULL END,
      link_code=excluded.link_code, link_expires=excluded.link_expires,
      update_offset=CASE WHEN ? THEN telegram_links.update_offset ELSE 0 END, updated_at=excluded.updated_at`)
        .run(userId, encryptKey(token), me.id, me.username, newLinkCode(), now() + LINK_TTL_MS, now(), now(), sameBot ? 1 : 0, sameBot ? 1 : 0, sameBot ? 1 : 0);
  if (!sameBot) await db.prepare('DELETE FROM telegram_sent WHERE user_id=?').run(userId);
  if (started) startPolling(userId);
  return c.json(await viewOf(userId));
});

/** A fresh link code (to link a different Telegram account, or after the last one expired). */
telegramApi.post('/link', async (c) => {
  const userId = c.get('user').id;
  const n = (await db.prepare('UPDATE telegram_links SET link_code=?, link_expires=?, updated_at=? WHERE user_id=?').run(newLinkCode(), now() + LINK_TTL_MS, now(), userId)).changes;
  if (!n) return c.json({ error: 'Connect a bot first.' }, 400);
  if (started && !pollers.has(userId)) startPolling(userId);
  return c.json(await viewOf(userId));
});

/** Stop Telegram: forget the token and the linked chat. */
telegramApi.delete('/', async (c) => {
  const userId = c.get('user').id;
  stopPolling(userId);
  stopTyping(userId);
  await db.prepare('DELETE FROM telegram_links WHERE user_id=?').run(userId);
  await db.prepare('DELETE FROM telegram_sent WHERE user_id=?').run(userId);
  return c.json(await viewOf(userId));
});
