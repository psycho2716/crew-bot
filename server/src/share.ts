import { db, now } from './db.js';
import { token as newToken, newId } from './lib/ids.js';
import { hub } from './lib/hub.js';
import { MAX_BOTS, botCount, createBot } from './bots.js';
import { scrubSecrets } from './importer.js';

/**
 * Sharing a Bot: its owner makes a link, and anyone signed in who opens it can add their own copy.
 * A copy takes the Bot's look, role, instructions, voice and effort settings and its skills.
 * It never takes chats, files, memories, keys, logins, connected apps or the model choice, and
 * anything in the instructions or skills that looks like a secret value is removed on the way.
 */

export interface SharedBotPreview {
  name: string;
  label: string;
  description: string;
  avatarShape: string;
  avatarColor: string;
  skills: { name: string; description: string }[];
}

/** Bots that can be shared: the owner's own, visible, non-group Bots. */
async function shareableBot(userId: string, botId: string): Promise<any | null> {
  const b: any = await db.prepare("SELECT * FROM bots WHERE id=? AND user_id=? AND COALESCE(kind,'bot')<>'room' AND COALESCE(hidden,0)=0").get(botId, userId);
  return b ?? null;
}

export async function shareToken(userId: string, botId: string): Promise<string | null> {
  const row: any = await db.prepare('SELECT token FROM bot_shares WHERE bot_id=? AND user_id=?').get(botId, userId);
  return row?.token ?? null;
}

/** Turn sharing on for a Bot, keeping its link if it already has one. Null when the Bot can't be shared. */
export async function shareBot(userId: string, botId: string): Promise<string | null> {
  if (!(await shareableBot(userId, botId))) return null;
  const existing = await shareToken(userId, botId);
  if (existing) return existing;
  const t = newToken();
  await db.prepare('INSERT INTO bot_shares(token,user_id,bot_id,created_at) VALUES (?,?,?,?)').run(t, userId, botId, now());
  return t;
}

export async function unshareBot(userId: string, botId: string): Promise<void> {
  await db.prepare('DELETE FROM bot_shares WHERE bot_id=? AND user_id=?').run(botId, userId);
}

async function sharedBotRow(token: string): Promise<any | null> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
  const b: any = await db.prepare(
    "SELECT b.* FROM bot_shares s JOIN bots b ON b.id=s.bot_id WHERE s.token=? AND COALESCE(b.hidden,0)=0",
  ).get(token);
  return b ?? null;
}

async function skillsOf(botId: string): Promise<{ name: string; description: string; body: string }[]> {
  return await db.prepare('SELECT name, description, body FROM skills WHERE bot_id=? ORDER BY created_at').all(botId) as any[];
}

/** What a share link shows before the Bot is added. No instructions or skill text: those arrive only with the copy. */
export async function sharedBotPreview(token: string): Promise<SharedBotPreview | null> {
  const b = await sharedBotRow(token);
  if (!b) return null;
  const skills = await skillsOf(b.id);
  return {
    name: b.name, label: b.label, description: b.description,
    avatarShape: b.avatar_shape, avatarColor: b.avatar_color,
    skills: skills.map((s) => ({ name: s.name, description: s.description })),
  };
}

export type AddSharedResult = { ok: true; botId: string } | { ok: false; status: 404 | 409; error: string };

/** Add a copy of a shared Bot to this user's Bots. */
export async function addSharedBot(userId: string, token: string): Promise<AddSharedResult> {
  const b = await sharedBotRow(token);
  if (!b) return { ok: false, status: 404, error: 'This share link no longer works. Ask for a new one.' };
  if ((await botCount(userId)) >= MAX_BOTS) return { ok: false, status: 409, error: `You already have ${MAX_BOTS} Bots, the most an account can have. Remove one first.` };
  const clean = (s: string) => scrubSecrets(s ?? '').text;
  const bot = await createBot(userId, {
    name: b.name, label: b.label, description: clean(b.description), instructions: clean(b.instructions),
    avatarShape: b.avatar_shape, avatarColor: b.avatar_color, mode: b.mode,
  });
  await db.prepare(
    'UPDATE bots SET effort=?, voice=?, voice_speed=?, voice_language=?, voice_engine=?, gemini_voice=?, updated_at=? WHERE id=?',
  ).run(b.effort, b.voice, b.voice_speed, b.voice_language, b.voice_engine === 'gemini' ? 'xai' : b.voice_engine, b.gemini_voice, now(), bot.id);
  const ins = db.prepare('INSERT INTO skills(id,bot_id,name,body,description,created_at,updated_at) VALUES (?,?,?,?,?,?,?)');
  for (const s of await skillsOf(b.id)) await ins.run(newId('skl'), bot.id, s.name, clean(s.body), clean(s.description), now(), now());
  hub.emit(userId, { type: 'roster' });
  return { ok: true, botId: bot.id };
}
