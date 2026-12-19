import { db, now } from './db.js';
import { hub } from './lib/hub.js';
import type { Bot, LiveState, Row, RowBody, RowKind, Routine, Task } from './types.js';
import { Cron } from 'croner';

// ---------- bots ----------

export async function toBot(r: any): Promise<Bot> {
  const last = await db
      .prepare("SELECT body, created_at FROM rows WHERE bot_id=? AND generation=? AND kind IN ('message','card','event') ORDER BY seq DESC LIMIT 1")
      .get(r.id, r.generation) as any;
  let lastPreview: string | null = null;
  if (last) {
    const b = JSON.parse(last.body) as RowBody;
    lastPreview =
      b.type === 'message' ? b.text : b.type === 'card' ? (b.card === 'approval' ? `Waiting for you: ${b.title}` : b.card === 'question' ? b.question : b.card === 'connect' ? `Connect ${b.toolkitName}` : b.card === 'secret' ? `Keys for ${b.service}` : b.card === 'bot' ? b.name : 'Draft') : b.type === 'event' ? b.text : null;
  }
  return {
    id: r.id,
    name: r.name,
    label: r.label,
    description: r.description,
    instructions: r.instructions,
    avatarShape: r.avatar_shape,
    avatarColor: r.avatar_color,
    mode: r.mode,
    isPrimary: !!r.is_primary,
    kind: r.kind === 'room' ? 'room' : 'agent',
    pinned: !!r.pinned,
    effort: r.effort,
    model: r.model ?? null,
    voiceEngine: r.voice_engine === 'gemini' || r.voice_engine === 'browser' ? r.voice_engine : 'xai',
    geminiVoice: r.gemini_voice ?? 'Kore',
    voice: r.voice ?? 'luna',
    voiceSpeed: r.voice_speed ?? 1,
    voiceLanguage: r.voice_language ?? 'auto',
    multitask: !!r.multitask,
    department: r.department || null,
    generation: r.generation,
    unread: r.unread,
    lastPreview: lastPreview ? lastPreview.slice(0, 140) : null,
    lastActivityAt: last?.created_at ?? r.updated_at,
    createdAt: r.created_at,
  };
}

export const getBotRow = async (id: string) => await db.prepare('SELECT * FROM bots WHERE id=?').get(id) as any;
export const getBot = async (id: string) => {
  const r = await getBotRow(id);
  return r ? (await toBot(r)) : null;
};
export const listBots = async (userId: string) =>
  Promise.all((await db.prepare('SELECT * FROM bots WHERE user_id=? AND COALESCE(hidden,0)=0 ORDER BY is_primary DESC, created_at ASC').all(userId) as any[]).map(toBot));

export async function emitBot(botId: string) {
  const r = await getBotRow(botId);
  if (!r) return;
  // Helpers are children of the bot that spawned them, not chats of their own.
  if (r.hidden || r.parent_bot_id) {
    hub.emit(r.user_id, { type: 'bot-removed', botId });
    return;
  }
  hub.emit(r.user_id, { type: 'bot', bot: await toBot(r) });
}

// ---------- rows ----------

function toRow(r: any): Row {
  return { botId: r.bot_id, generation: r.generation, seq: r.seq, updatedSeq: r.updated_seq, kind: r.kind, body: JSON.parse(r.body), createdAt: r.created_at };
}

/** Append a new row. Returns its seq. */
export async function appendRow(botId: string, kind: RowKind, body: RowBody): Promise<Row> {
  // One statement: taking the seq and the rev and inserting the row can't interleave with another append.
  const t = now();
  const r = await db.prepare(`WITH b AS (
      UPDATE bots SET next_seq = next_seq + 1, rev = rev + 1, updated_at = ? WHERE id = ?
      RETURNING user_id, generation, next_seq - 1 AS seq, rev)
    INSERT INTO rows(bot_id,generation,seq,updated_seq,kind,body,created_at)
      SELECT ?, generation, seq, rev, ?, ?, ? FROM b
    RETURNING generation, seq, updated_seq, (SELECT user_id FROM b) AS user_id`)
      .get(t, botId, botId, kind, JSON.stringify(body), t) as any;
  if (!r) throw new Error(`Bot not found: ${botId}`);
  const row = { botId, generation: r.generation, seq: r.seq, updatedSeq: r.updated_seq, kind, body, createdAt: t } as Row;
  hub.emit(r.user_id, { type: 'rows', botId, generation: row.generation, rows: [row] });
  return row;
}

/** Rewrite an existing row's body (e.g. streaming text, card status). */
export async function updateRow(botId: string, seq: number, body: RowBody): Promise<Row | null> {
  // One statement (streaming calls this often): the rev only moves when the row exists.
  const r = await db.prepare(`WITH target AS (
      SELECT r.bot_id FROM rows r JOIN bots b ON b.id = r.bot_id AND r.generation = b.generation
      WHERE r.bot_id = ? AND r.seq = ?),
    b AS (UPDATE bots SET rev = rev + 1, updated_at = ? WHERE id IN (SELECT bot_id FROM target) RETURNING user_id, generation, rev)
    UPDATE rows SET body = ?, updated_seq = b.rev FROM b
    WHERE rows.bot_id = ? AND rows.generation = b.generation AND rows.seq = ?
    RETURNING rows.*, b.user_id AS owner_id`)
      .get(botId, seq, now(), JSON.stringify(body), botId, seq) as any;
  if (!r) return null;
  const row = { ...toRow(r), body } as Row;
  hub.emit(r.owner_id, { type: 'rows', botId, generation: row.generation, rows: [row] });
  return row;
}

export async function getRow(botId: string, seq: number): Promise<Row | null> {
  const b = await getBotRow(botId);
  const r = await db.prepare('SELECT * FROM rows WHERE bot_id=? AND generation=? AND seq=?').get(botId, b.generation, seq);
  return r ? toRow(r) : null;
}

export async function listRows(botId: string, opts: { beforeSeq?: number; limit?: number; afterRev?: number } = {}): Promise<Row[]> {
  const b = await getBotRow(botId);
  if (!b) return [];
  if (opts.afterRev !== undefined) {
    return (await db.prepare('SELECT * FROM rows WHERE bot_id=? AND generation=? AND updated_seq>? ORDER BY seq ASC').all(botId, b.generation, opts.afterRev) as any[]).map(toRow);
  }
  const limit = Math.min(opts.limit ?? 200, 500);
  const rows = (opts.beforeSeq
    ? (await db.prepare('SELECT * FROM rows WHERE bot_id=? AND generation=? AND seq<? ORDER BY seq DESC LIMIT ?').all(botId, b.generation, opts.beforeSeq, limit))
    : (await db.prepare('SELECT * FROM rows WHERE bot_id=? AND generation=? ORDER BY seq DESC LIMIT ?').all(botId, b.generation, limit))) as any[];
  return rows.reverse().map(toRow);
}

export async function clearConversation(botId: string) {
  const b = await getBotRow(botId);
  await db.prepare('UPDATE bots SET generation = generation + 1, next_seq = 1 WHERE id=?').run(botId);
  await db.prepare('DELETE FROM pending_turns WHERE bot_id=?').run(botId);
  hub.emit(b.user_id, { type: 'cleared', botId, generation: b.generation + 1 });
}

// ---------- LLM history (Responses API input items) ----------

export async function loadHistory(botId: string): Promise<any[]> {
  const b = await getBotRow(botId);
  return (await db.prepare('SELECT item FROM llm_items WHERE bot_id=? AND generation=? ORDER BY idx ASC').all(botId, b.generation) as any[]).map((r) => JSON.parse(r.item));
}

export async function appendHistory(botId: string, items: any[]) {
  if (!items.length) return;
  const b = await getBotRow(botId);
  const start = ((await db.prepare('SELECT MAX(idx) m FROM llm_items WHERE bot_id=? AND generation=?').get(botId, b.generation) as any).m ?? -1) + 1;
  // One multi-row insert instead of a statement per item.
  const values = items.map(() => '(?,?,?,?)').join(',');
  await db.prepare(`INSERT INTO llm_items(bot_id,generation,idx,item) VALUES ${values}`)
        .run(...items.flatMap((it, i) => [botId, b.generation, start + i, JSON.stringify(it)]));
}

// ---------- live state ----------

const live = new Map<string, LiveState>();

export function getLive(botId: string): LiveState {
  return live.get(botId) ?? { botId, isRunning: false, activity: null, awaiting: null, startedAt: null };
}

export async function setLive(botId: string, patch: Partial<LiveState>) {
  const next = { ...getLive(botId), ...patch, botId };
  live.set(botId, next);
  const b = await getBotRow(botId);
  // Send the latest state, not this patch's: another update may have landed while the Bot was looked up.
  if (b) hub.emit(b.user_id, { type: 'live', state: getLive(botId) });
}

export const allLive = async (userId: string) => (await listBots(userId)).map((b) => getLive(b.id));

// ---------- routines / tasks ----------

export function describeCron(expr: string): string {
  const p = expr.trim().split(/\s+/);
  if (p.length !== 5) return expr;
  const [m, h, dom, mon, dow] = p;
  const time = /^\d+$/.test(m) && /^\d+$/.test(h) ? new Date(2000, 0, 1, +h, +m).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) : null;
  if (time && dom === '*' && mon === '*' && dow === '*') return `Every day at ${time}`;
  if (time && dom === '*' && mon === '*' && dow === '1-5') return `Weekdays at ${time}`;
  if (time && dom === '*' && mon === '*' && /^[0-6]$/.test(dow)) return `Every ${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][+dow]} at ${time}`;
  if (m === '0' && h === '*') return 'Every hour';
  if (/^\*\/\d+$/.test(m) && h === '*' && dom === '*' && mon === '*' && dow === '*') return `Every ${m.slice(2)} minutes`;
  if (m === '0' && /^\*\/\d+$/.test(h) && dom === '*' && mon === '*' && dow === '*') return `Every ${h.slice(2)} hours`;
  return expr;
}

function describeEventSlug(schedule: string) {
  const words = schedule.slice(6).split('_');
  const app = words.shift() ?? '';
  return `When ${app.charAt(0) + app.slice(1).toLowerCase()}: ${words.join(' ').toLowerCase()}`;
}

export function toRoutine(r: any): Routine {
  let nextRunAt: number | null = null;
  try {
    nextRunAt = r.enabled ? new Cron(r.schedule, { timezone: r.timezone, paused: true }).nextRun()?.getTime() ?? null : null;
  } catch { /* invalid cron */ }
  return {
    id: r.id, botId: r.bot_id, name: r.name, prompt: r.prompt, schedule: r.schedule, timezone: r.timezone,
    enabled: !!r.enabled, nextRunAt, lastRunAt: r.last_run_at, description: r.schedule.startsWith('event:') ? describeEventSlug(r.schedule) : describeCron(r.schedule),
  };
}

export const listRoutines = async (botId: string) => (await db.prepare('SELECT * FROM routines WHERE bot_id=? ORDER BY created_at').all(botId) as any[]).map(toRoutine);

export const toTask = (r: any): Task => ({ id: r.id, botId: r.bot_id, title: r.title, state: r.state, note: r.note, updatedAt: r.updated_at });
export const listTasks = async (botId: string) => (await db.prepare('SELECT * FROM tasks WHERE bot_id=? ORDER BY updated_at DESC').all(botId) as any[]).map(toTask);
