/**
 * Automatic task tracking. A Bot's Tasks tab used to list only tasks the model created itself with
 * create_task, which most models rarely call, so real work never showed up there. Now the loop
 * records a task whenever a turn started by the user (or by another Bot asking for work) begins
 * using tools, and settles it when the turn ends: done, or waiting on the user when it pauses for an
 * approval or a question. A turn where the model tracks its own work with create_task is left alone.
 */
import { db, now } from '../db.js';
import { hub } from '../lib/hub.js';
import { newId } from '../lib/ids.js';

/** Tools that don't count as work on their own: chatter, bookkeeping, looking things up in memory. */
const NOT_WORK = new Set(['react', 'stay_silent', 'load_tools', 'ask_user', 'request_secret', 'recall', 'remember', 'create_task', 'update_task', 'use_skill', 'list_bots', 'list_routines', 'list_subagents', 'list_event_triggers']);

export const isWorkBatch = (names: string[]) => names.some((n) => !NOT_WORK.has(n));

const TITLE_MAX = 90;

/** A short task title from the request: no notes in [brackets], no quotes, first sentence or line. */
export function taskTitle(request: string): string {
  const text = request
    .replace(/^\s*(\[[^\]]*\]\s*)+/g, '') // leading notes like "[Voice call: …]" or "[Replying to …]"
    .split('\n').filter((l) => !l.trim().startsWith('>')).join('\n') // quoted reply lines
    .replace(/\[secret [A-Z0-9_]+\]/g, '(private)')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return 'Task';
  const first = text.match(/^(.{12,}?[.!?])(\s|$)/)?.[1] ?? text;
  return first.length > TITLE_MAX ? `${first.slice(0, TITLE_MAX - 1).trimEnd()}…` : first;
}

/** Automatic task ids start with this, so a restart can tell them from tasks the model made itself. */
const AUTO_TASK_PREFIX = 'atask';

/** At startup: a turn cut off by a restart or deploy never settled its automatic task. Don't leave it "working". */
export async function closeInterruptedAutoTasks(): Promise<number> {
  const r = await db.prepare("UPDATE tasks SET state='needs_input', note='Interrupted by a server restart. Ask again if it still needs doing.', updated_at=? WHERE state='working' AND id LIKE ?").run(now(), `${AUTO_TASK_PREFIX}%`);
  return Number((r as { changes?: number })?.changes ?? 0);
}

/** A reply to a Bot that is waiting on the user continues that task instead of starting a new one. */
const CONTINUE_WITHIN_MS = 6 * 60 * 60_000;

/** A reply to the Bot's question or card, rather than a new request: short, an answer note, or a saved-keys note. */
export function looksLikeReply(text: string): boolean {
  const t = text.trim();
  return /^\[(Answer to|The user saved|The user skipped)/.test(t) || t.length <= 80;
}

export async function startAutoTask(userId: string, botId: string, request: string, opts: { reply?: boolean } = {}): Promise<string> {
  const t = now();
  const waiting = !opts.reply ? undefined : await db.prepare("SELECT id FROM tasks WHERE bot_id=? AND state='needs_input' AND id LIKE ? AND updated_at>? ORDER BY updated_at DESC LIMIT 1")
    .get(botId, `${AUTO_TASK_PREFIX}%`, t - CONTINUE_WITHIN_MS) as { id: string } | undefined;
  if (waiting) {
    await db.prepare("UPDATE tasks SET state='working', note='', updated_at=? WHERE id=?").run(t, waiting.id);
    hub.emit(userId, { type: 'tasks', botId });
    return waiting.id;
  }
  const id = newId(AUTO_TASK_PREFIX);
  await db.prepare("INSERT INTO tasks(id,bot_id,title,state,created_at,updated_at) VALUES (?,?,?,'working',?,?)").run(id, botId, taskTitle(request), t, t);
  hub.emit(userId, { type: 'tasks', botId });
  return id;
}

/**
 * A request whose turn failed before any task was made (say, the model call itself failed): list it as
 * failed, so the user sees it in Tasks and can try it again.
 */
export async function recordFailedTask(userId: string, botId: string, request: string, error: string): Promise<string> {
  const t = now();
  const id = newId(AUTO_TASK_PREFIX);
  await db.prepare("INSERT INTO tasks(id,bot_id,title,state,note,created_at,updated_at) VALUES (?,?,?,'failed',?,?,?)")
    .run(id, botId, taskTitle(request), error.replace(/\s+/g, ' ').trim().slice(0, 200), t, t);
  hub.emit(userId, { type: 'tasks', botId });
  return id;
}

export async function settleAutoTask(userId: string, botId: string, taskId: string, state: 'working' | 'needs_input' | 'failed' | 'done', note?: string) {
  const clipped = note ? note.replace(/\s+/g, ' ').trim().slice(0, 200) : null;
  await db.prepare('UPDATE tasks SET state=?, note=COALESCE(?, note), updated_at=? WHERE id=? AND bot_id=?').run(state, clipped || null, now(), taskId, botId);
  hub.emit(userId, { type: 'tasks', botId });
}

/**
 * The user answered the approval a Bot's turn was waiting on: its automatic task is back at work from that moment,
 * not only when the resumed turn ends (it showed "Waiting for your approval" while the Bot carried on).
 */
export async function resumeWaitingTask(userId: string, botId: string, approved: boolean) {
  const row = await db.prepare('SELECT state FROM pending_turns WHERE bot_id=?').get(botId) as { state: string } | undefined;
  if (!row) return;
  let taskId: unknown;
  try { taskId = (JSON.parse(row.state) as { autoTaskId?: unknown }).autoTaskId; } catch { return; }
  if (typeof taskId !== 'string' || !taskId) return;
  await settleAutoTask(userId, botId, taskId, 'working', approved ? 'Approved, working on it' : 'Declined, finding another way');
}

/** Drop an automatic task once the model started tracking the same work itself. */
export async function dropAutoTask(userId: string, botId: string, taskId: string) {
  await db.prepare('DELETE FROM tasks WHERE id=? AND bot_id=?').run(taskId, botId);
  hub.emit(userId, { type: 'tasks', botId });
}
