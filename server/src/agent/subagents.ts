import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { hub } from '../lib/hub.js';
import { appendRow, emitBot, getLive, updateRow } from '../store.js';
import { unscheduleRoutine } from '../routines.js';
import { BOX_ROOT } from '../computer.js';
import type { CardBody } from '../types.js';

/**
 * Subagents.
 * A subagent is a hidden child bot: same owner and look as its parent, its own context,
 * hidden from the sidebar. It receives its goal as a bot-to-bot message, reports back to
 * the parent with send_to_bot, and is removed when that run finishes, fails, or is stopped.
 * Multitask forks (a new user message while the parent is busy) use the same shape.
 */

const MULTITASK_MARK = 'The user sent this while you were busy';

/**
 * A temporary chat from the desktop's Call Crewbot bar (typed requests): a hidden child Bot that is the parent
 * Bot in a fresh conversation. It is not a helper: it answers the user itself, keeps its own cards, isn't
 * removed when a run ends and doesn't report back. It lasts while the bar is open (see summon-chat.ts).
 */
export const SUMMON_CHAT_LABEL = 'Call Crewbot chat';
export const isSummonChat = (b: { hidden?: unknown; parent_bot_id?: unknown; label?: unknown } | null | undefined) =>
  !!b && !!Number(b.hidden) && !!b.parent_bot_id && b.label === SUMMON_CHAT_LABEL;
const NOT_SUMMON_CHAT = `COALESCE(label,'')<>'${SUMMON_CHAT_LABEL}'`;
const HELPER_CAP = 4;

/** Columns for helpers (parent_bot_id, hidden, multitask) are in server/migrations; kept as a no-op for callers. */
export function initSubagents() {}
const helpersReady = () => true;

export async function createSubagent(parentId: string, goal: string, label?: string) {
  const p = await db.prepare('SELECT * FROM bots WHERE id=?').get(parentId) as any;
  if (!p) throw new Error('parent not found');
  const active = (await db.prepare(`SELECT COUNT(*) n FROM bots WHERE parent_bot_id=? AND hidden=1 AND ${NOT_SUMMON_CHAT}`).get(parentId) as any).n;
  if (active >= HELPER_CAP) throw new Error(`You already have ${HELPER_CAP} temporary helpers. Do this part yourself.`);
  const id = newId('sub');
  const name = `${p.name} · ${(label || goal).replace(/\s+/g, ' ').trim().slice(0, 32)}`;
  const instructions =
    `You are a temporary helper for ${p.name}, not a separate Bot. One goal:\n${goal}\n\n` +
    `Use the same connected apps and saved keys as ${p.name}. You never see secret values: write $NAME and it is filled in for you. ` +
    `Files for this task are in ${BOX_ROOT}/files/${parentId} (save_file writes there).\n` +
    `When you finish or get blocked, call send_to_bot with bot_name "${p.name}" and a concise result, then stop. ` +
    `Do not message the user directly. Do not call spawn_subagent or create_bot.` +
    (p.instructions ? `\n\nYour parent's standing instructions:\n${p.instructions}` : '');
  await db.prepare(
        `INSERT INTO bots(id,user_id,name,label,description,instructions,avatar_shape,avatar_color,mode,is_primary,effort,parent_bot_id,hidden,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,0,?,?,1,?,?)`,
      ).run(id, p.user_id, name, 'Subagent', `Subagent of ${p.name}`, instructions, p.avatar_shape, p.avatar_color, p.mode, p.effort, parentId, now(), now());
  return { id, name, parentName: p.name as string, userId: p.user_id as string };
}

/** One short line in the parent chat. Later status updates replace this same row. */
export async function noteHelperStarted(parentId: string, sub: { id: string; name: string }) {
  await appendRow(parentId, 'event', { type: 'event', event: 'subagent-started', text: `Temporary helper started: ${helperTitle(sub)}`, ref: sub.id });
}

/** This bot plus its parent when it is a hidden helper. Self first, parent second. */
export async function resourceBotIds(botId: string): Promise<string[]> {
  if (!helpersReady()) return [botId];
  const row = await db.prepare('SELECT parent_bot_id FROM bots WHERE id=? AND COALESCE(hidden,0)=1').get(botId) as { parent_bot_id?: string | null } | undefined;
  const parent = row?.parent_bot_id;
  if (parent && parent !== botId) return [botId, parent];
  return [botId];
}

/** Where a Bot's memories and skills live: a Call Crewbot chat saves to its parent, so what it learns is kept. */
export async function memoryOwnerId(botId: string): Promise<string> {
  const b = await db.prepare('SELECT hidden, parent_bot_id, label FROM bots WHERE id=?').get(botId) as any;
  return isSummonChat(b) ? String(b.parent_bot_id) : botId;
}

/** Whose apps, files, and keys a turn should use. Helpers use the parent. */
export async function resourceBotId(botId: string): Promise<string> {
  const ids = await resourceBotIds(botId);
  return ids.length === 2 ? ids[1] : botId;
}

export async function listSubagents(parentId: string) {
  return Promise.all((await db.prepare(`SELECT id, name, created_at FROM bots WHERE parent_bot_id=? AND hidden=1 AND ${NOT_SUMMON_CHAT} ORDER BY created_at`).all(parentId) as any[]).map(async (s) => {
    const last = await db.prepare("SELECT body FROM rows WHERE bot_id=? AND kind='message' ORDER BY seq DESC LIMIT 1").get(s.id) as any;
    const live = getLive(s.id);
    return {
      id: s.id,
      name: s.name,
      running: live.isRunning,
      activity: live.activity?.kind ?? null,
      lastMessage: last ? String(JSON.parse(last.body).text ?? '').slice(0, 300) : null,
      startedAt: s.created_at,
    };
  }));
}

export async function deleteSubagent(parentId: string, subId: string) {
  const s = await db.prepare('SELECT user_id FROM bots WHERE id=? AND parent_bot_id=?').get(subId, parentId) as any;
  if (!s) return false;
  for (const r of await db.prepare('SELECT id FROM routines WHERE bot_id=?').all(subId) as { id: string }[]) await unscheduleRoutine(r.id);
  await db.prepare('DELETE FROM routines WHERE bot_id=?').run(subId);
  await db.prepare('DELETE FROM screens WHERE bot_id=?').run(subId);
  await db.prepare('DELETE FROM rows WHERE bot_id=?').run(subId);
  await db.prepare('DELETE FROM llm_items WHERE bot_id=?').run(subId);
  await db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(subId);
  await db.prepare('DELETE FROM approvals WHERE bot_id=?').run(subId);
  await db.prepare('DELETE FROM tasks WHERE bot_id=?').run(subId);
  await db.prepare('DELETE FROM memories WHERE bot_id=?').run(subId);
  await db.prepare('DELETE FROM skills WHERE bot_id=?').run(subId);
  await db.prepare('DELETE FROM bots WHERE id=?').run(subId);
  hub.emit(s.user_id, { type: 'bot-removed', botId: subId });
  return true;
}

/** Any hidden child: a multitask fork or a temporary helper from spawn_subagent. A Call Crewbot chat is not one. */
export async function childHelper(botId: string) {
  if (!helpersReady()) return null;
  const b = await db.prepare('SELECT * FROM bots WHERE id=?').get(botId) as any;
  if (!b?.parent_bot_id || !b.hidden || isSummonChat(b)) return null;
  return b;
}

/** A new user message that was forked because the parent was busy. */
export async function multitaskHelper(botId: string) {
  const b = await childHelper(botId);
  if (!b || !String(b.instructions ?? '').includes(MULTITASK_MARK)) return null;
  return b;
}

export function helperKindLabel(bot: { instructions?: string }) {
  return String(bot.instructions ?? '').includes(MULTITASK_MARK) ? 'Parallel helper' : 'Temporary helper';
}

export function helperTitle(bot: { name: string }) {
  const short = bot.name.split(' · ').slice(1).join(' · ').trim();
  return short || bot.name;
}

export async function helperOf(parentId: string, childId: string) {
  if (!helpersReady()) return false;
  return !!(await db.prepare('SELECT 1 FROM bots WHERE id=? AND parent_bot_id=? AND COALESCE(hidden,0)=1').get(childId, parentId));
}

/** Where a card the user must see should be written. Helpers have no sidebar row, so it goes on the parent. */
export async function relayTarget(botId: string): Promise<{ botId: string; forBotId?: string }> {
  const helper = await childHelper(botId);
  if (!helper) return { botId };
  return { botId: helper.parent_bot_id as string, forBotId: botId };
}

function pendingCard(body: any) {
  return body?.type === 'card' && body.status === 'pending' && (body.card === 'question' || body.card === 'connect' || body.card === 'approval' || body.card === 'secret');
}

export async function helperWaiting(bot: { id: string; parent_bot_id: string }) {
  if ((await db.prepare('SELECT 1 FROM pending_turns WHERE bot_id=?').get(bot.id))) return true;
  const own = await db.prepare("SELECT body FROM rows WHERE bot_id=? AND kind='card' ORDER BY seq DESC LIMIT 8").all(bot.id) as { body: string }[];
  if (own.some((r) => pendingCard(JSON.parse(r.body)))) return true;
  const parent = await db.prepare("SELECT body FROM rows WHERE bot_id=? AND kind='card' ORDER BY seq DESC LIMIT 30").all(bot.parent_bot_id) as { body: string }[];
  return parent.some((r) => {
    const body = JSON.parse(r.body);
    return body?.forBotId === bot.id && body.status === 'pending';
  });
}

/** Keep the parent's "Parallel helper…" event in step with this helper. */
export async function setHelperStatus(bot: { id: string; parent_bot_id: string }, text: string) {
  const rows = await db.prepare("SELECT seq, body FROM rows WHERE bot_id=? AND kind='event' ORDER BY seq DESC LIMIT 40").all(bot.parent_bot_id) as { seq: number; body: string }[];
  for (const r of rows) {
    const body = JSON.parse(r.body);
    if (body?.type === 'event' && body.event === 'subagent-started' && body.ref === bot.id) {
      if (body.text === text) return;
      await updateRow(bot.parent_bot_id, r.seq, { ...body, text });
      await emitBot(bot.parent_bot_id);
      return;
    }
  }
}

export async function parentHeardFrom(parentId: string, subId: string) {
  const rows = await db.prepare("SELECT body FROM rows WHERE bot_id=? AND kind='message' ORDER BY seq DESC LIMIT 40").all(parentId) as { body: string }[];
  return rows.some((r) => JSON.parse(r.body)?.from?.id === subId);
}

export async function helperResultText(subId: string): Promise<string | null> {
  const messages = await db.prepare("SELECT body FROM rows WHERE bot_id=? AND kind='message' ORDER BY seq DESC LIMIT 12").all(subId) as { body: string }[];
  for (const r of messages) {
    const body = JSON.parse(r.body);
    if (body?.role === 'assistant' && !body.streaming && String(body.text ?? '').trim()) return String(body.text).trim().slice(0, 8000);
  }
  const helper = await childHelper(subId);
  if (helper) {
    const heard = await db.prepare("SELECT body FROM rows WHERE bot_id=? AND kind='message' ORDER BY seq DESC LIMIT 40").all(helper.parent_bot_id) as { body: string }[];
    for (const r of heard) {
      const body = JSON.parse(r.body);
      if (body?.from?.id === subId && String(body.text ?? '').trim()) return String(body.text).trim().slice(0, 8000);
    }
  }
  const notice = await db.prepare("SELECT body FROM rows WHERE bot_id=? AND kind='notice' ORDER BY seq DESC LIMIT 1").get(subId) as { body: string } | undefined;
  if (!notice) return null;
  const body = JSON.parse(notice.body);
  const text = String(body?.text ?? '').trim();
  return text ? text.slice(0, 8000) : null;
}

function finishLine(helper: { name: string; instructions?: string }, stopped: boolean, result: string | null) {
  const kind = helperKindLabel(helper);
  const title = helperTitle(helper);
  if (stopped) return `${kind} stopped: ${title}`;
  const snippet = (result ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
  return snippet ? `${kind} finished: ${title} — ${snippet}` : `${kind} finished: ${title}`;
}

/**
 * A finished helper reports on the parent (unless send_to_bot already did) and is removed.
 * `post` is the send_to_bot path. A helper still waiting on the user stays.
 */
export async function settleHelper(botId: string, opts: { stopped: boolean; post: (parentId: string, text: string) => void | Promise<void> }): Promise<'absent' | 'waiting' | 'removed'> {
  const helper = await childHelper(botId);
  if (!helper) return 'absent';
  if ((await helperWaiting(helper))) {
    await setHelperStatus(helper, `${helperKindLabel(helper)} waiting for you: ${helperTitle(helper)}`);
    return 'waiting';
  }
  const text = await helperResultText(botId);
  if (!opts.stopped && text && !(await parentHeardFrom(helper.parent_bot_id, botId))) await opts.post(helper.parent_bot_id, text);
  await setHelperStatus(helper, finishLine(helper, opts.stopped, text));
  await deleteSubagent(helper.parent_bot_id, botId);
  return 'removed';
}

/** Multitask-only settle. Temporary helpers use settleHelper. */
export async function settleMultitaskHelper(botId: string, opts: { stopped: boolean; post: (parentId: string, text: string) => void | Promise<void> }): Promise<'absent' | 'waiting' | 'removed'> {
  if (!(await multitaskHelper(botId))) return 'absent';
  return await settleHelper(botId, opts);
}

/** Startup only: helpers whose run already ended should not linger as bots. Does not start a turn. */
export async function reapIdleMultitaskHelpers() {
  const ids = await db.prepare('SELECT id FROM bots WHERE COALESCE(hidden,0)=1 AND parent_bot_id IS NOT NULL').all() as { id: string }[];
  for (const r of ids) {
    const helper = await childHelper(r.id);
    if (!helper || (await helperWaiting(helper))) continue;
    const text = await helperResultText(r.id);
    await settleHelper(r.id, {
            stopped: !text,
            post: async (parentId, result) => {
              await appendRow(parentId, 'message', { type: 'message', role: 'user', text: result, from: { kind: 'bot', id: r.id, name: helper.name } });
            },
          });
  }
}

/** Copy a card onto the parent chat so the user can act without opening the helper. */
export async function mirrorCardToParent(botId: string, body: CardBody) {
  const helper = await childHelper(botId);
  if (!helper || body.type !== 'card') return;
  await appendRow(helper.parent_bot_id, 'card', body);
}
