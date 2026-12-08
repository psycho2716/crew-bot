import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { db, now } from './db.js';
import { newId } from './lib/ids.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import type { AttachmentRef } from './types.js';

/** Files the user attaches to chat messages. Stored on the server; Bots read them or copy them to their computer. */

export const MAX_FILE_BYTES = 15 * 1024 * 1024;
export const MAX_FILES_PER_MESSAGE = 10;
/** Text files up to this size are pasted straight into the Bot's prompt. */
const INLINE_TEXT_BYTES = 60_000;
/** Images up to this size are shown to the Bot (if its model can see images). */
const INLINE_IMAGE_BYTES = 5 * 1024 * 1024;

const ROOT = process.env.TEAMMATES_ATTACHMENTS_DIR ?? fileURLToPath(new URL('../../data/attachments', import.meta.url));

db.exec(`
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  sent INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS attachments_bot ON attachments(bot_id, created_at);
`);

const TEXT_MIME = /^(text\/|application\/(json|xml|x-yaml|yaml|javascript|typescript|sql|csv|x-sh|toml|x-ndjson))/;
const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|jsonl|ndjson|xml|ya?ml|toml|ini|cfg|conf|log|html?|css|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|c|h|cpp|hpp|cs|php|sh|bash|zsh|ps1|sql|env\.example|svg)$/i;
const IMAGE_MIME = /^image\/(png|jpe?g|gif|webp)$/;

export const isTextFile = (name: string, mime: string) => TEXT_MIME.test(mime) || TEXT_EXT.test(name);
export const isImageFile = (mime: string) => IMAGE_MIME.test(mime);

export function safeName(name: string) {
  const base = name.split(/[\\/]/).pop() ?? 'file';
  const clean = base.replace(/[^\w.\- ()[\]]+/g, '_').replace(/^\.+/, '').trim().slice(0, 120);
  return clean || 'file';
}

const pathOf = (a: { id: string; bot_id?: string; botId?: string }) => join(ROOT, a.bot_id ?? a.botId ?? 'x', a.id);

function toRef(r: any): AttachmentRef {
  return { id: r.id, name: r.name, mime: r.mime, size: r.size };
}

export function getAttachment(userId: string, id: string): (AttachmentRef & { botId: string }) | undefined {
  const r = db.prepare('SELECT * FROM attachments WHERE id=? AND user_id=?').get(id, userId) as any;
  return r ? { ...toRef(r), botId: r.bot_id } : undefined;
}

export function readAttachment(a: { id: string; botId: string }): Buffer {
  return readFileSync(pathOf(a));
}

/** Attachments for a message: must be the user's own, uploaded to this Bot, not already sent. Marks them sent. */
export function claimAttachments(userId: string, botId: string, ids: unknown): AttachmentRef[] {
  if (!Array.isArray(ids)) return [];
  const out: AttachmentRef[] = [];
  for (const id of ids.slice(0, MAX_FILES_PER_MESSAGE)) {
    if (typeof id !== 'string') continue;
    const r = db.prepare('SELECT * FROM attachments WHERE id=? AND user_id=? AND bot_id=? AND sent=0').get(id, userId, botId) as any;
    if (!r) continue;
    db.prepare('UPDATE attachments SET sent=1 WHERE id=?').run(id);
    out.push(toRef(r));
  }
  return out;
}

/** Content parts for the Bot: a note listing the files, small text files inline, images as images. */
export function attachmentParts(botId: string, refs: AttachmentRef[]): any[] {
  if (!refs.length) return [];
  const parts: any[] = [];
  const lines: string[] = [];
  for (const a of refs) {
    const kb = a.size < 1024 ? `${a.size} B` : a.size < 1024 * 1024 ? `${Math.round(a.size / 1024)} KB` : `${(a.size / 1024 / 1024).toFixed(1)} MB`;
    lines.push(`- ${a.name} (${a.mime || 'unknown type'}, ${kb}) id=${a.id}`);
  }
  parts.push({
    type: 'input_text',
    text: `[The user attached ${refs.length === 1 ? 'a file' : `${refs.length} files`}:]\n${lines.join('\n')}\n` +
      `Text files and images are included below when small enough. To work on any file with your tools, call copy_attachment_to_computer with its id; it lands in /root/teammates/inbox/.`,
  });
  for (const a of refs) {
    let buf: Buffer;
    try { buf = readAttachment({ id: a.id, botId }); } catch { continue; }
    if (isImageFile(a.mime) && a.size <= INLINE_IMAGE_BYTES) {
      parts.push({ type: 'input_text', text: `[Image: ${a.name}]` });
      parts.push({ type: 'input_image', image_url: `data:${a.mime};base64,${buf.toString('base64')}`, detail: 'auto' });
    } else if (isTextFile(a.name, a.mime) && a.size <= INLINE_TEXT_BYTES) {
      parts.push({ type: 'input_text', text: `[File: ${a.name}]\n\`\`\`\n${buf.toString('utf8')}\n\`\`\`` });
    }
  }
  return parts;
}

/** Store a file that arrived some other way (e.g. a Telegram photo), already claimed for a message. */
export function saveSentAttachment(userId: string, botId: string, file: { name: string; mime: string; data: Buffer }): AttachmentRef {
  if (file.data.length > MAX_FILE_BYTES) throw new Error(`${file.name} is over ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
  const id = newId('att');
  const name = safeName(file.name);
  const mime = (file.mime || 'application/octet-stream').slice(0, 100);
  const p = pathOf({ id, bot_id: botId });
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, file.data);
  db.prepare('INSERT INTO attachments(id,user_id,bot_id,name,mime,size,sent,created_at) VALUES (?,?,?,?,?,?,1,?)').run(id, userId, botId, name, mime, file.data.length, now());
  return { id, name, mime, size: file.data.length };
}

export function deleteBotAttachments(botId: string) {
  try { rmSync(join(ROOT, botId), { recursive: true, force: true }); } catch { /* ignore */ }
}

/** Unsent uploads older than a day are dropped (the user attached then removed them, or closed the tab). */
function sweep() {
  const old = db.prepare('SELECT id, bot_id FROM attachments WHERE sent=0 AND created_at < ?').all(now() - 24 * 3600_000) as any[];
  for (const r of old) {
    try { rmSync(pathOf(r), { force: true }); } catch { /* ignore */ }
    db.prepare('DELETE FROM attachments WHERE id=?').run(r.id);
  }
}
setInterval(sweep, 3600_000).unref();

// ---------- routes (mounted at /api, behind requireUser) ----------

export const attachmentsApi = new Hono<AuthVars>();
// Sign-in is checked per route: this app is mounted at /api, so a '*' middleware would also block /api/auth/*.

const ownBotId = (userId: string, botId: string) =>
  (db.prepare('SELECT id FROM bots WHERE id=? AND user_id=?').get(botId, userId) as any)?.id as string | undefined;

attachmentsApi.post('/bots/:id/attachments', requireUser, async (c) => {
  const user = c.get('user');
  const botId = ownBotId(user.id, c.req.param('id'));
  if (!botId) return c.json({ error: 'not found' }, 404);
  const len = Number(c.req.header('content-length') ?? 0);
  if (len > MAX_FILE_BYTES + 64 * 1024) return c.json({ error: `Files can be up to ${MAX_FILE_BYTES / 1024 / 1024} MB.` }, 413);
  const form = await c.req.formData().catch(() => null);
  const file = form?.get('file');
  if (!file || typeof file === 'string') return c.json({ error: 'No file' }, 400);
  if (file.size > MAX_FILE_BYTES) return c.json({ error: `${file.name} is over ${MAX_FILE_BYTES / 1024 / 1024} MB.` }, 413);
  if (file.size === 0) return c.json({ error: `${file.name} is empty.` }, 400);
  const id = newId('att');
  const name = safeName(file.name);
  const mime = (file.type || 'application/octet-stream').slice(0, 100);
  const p = pathOf({ id, bot_id: botId });
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, Buffer.from(await file.arrayBuffer()));
  db.prepare('INSERT INTO attachments(id,user_id,bot_id,name,mime,size,sent,created_at) VALUES (?,?,?,?,?,?,0,?)').run(id, user.id, botId, name, mime, file.size, now());
  return c.json({ attachment: { id, name, mime, size: file.size } satisfies AttachmentRef });
});

/** Remove an upload the user took back before sending. */
attachmentsApi.delete('/attachments/:id', requireUser, (c) => {
  const user = c.get('user');
  const r = db.prepare('SELECT id, bot_id FROM attachments WHERE id=? AND user_id=? AND sent=0').get(c.req.param('id'), user.id) as any;
  if (!r) return c.json({ ok: true });
  try { rmSync(pathOf(r), { force: true }); } catch { /* ignore */ }
  db.prepare('DELETE FROM attachments WHERE id=?').run(r.id);
  return c.json({ ok: true });
});

attachmentsApi.get('/attachments/:id', requireUser, (c) => {
  const user = c.get('user');
  const a = getAttachment(user.id, c.req.param('id'));
  if (!a || !existsSync(pathOf(a))) return c.json({ error: 'not found' }, 404);
  const inline = isImageFile(a.mime) && c.req.query('download') === undefined;
  c.header('Content-Type', inline ? a.mime : 'application/octet-stream');
  c.header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(a.name)}`);
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Content-Security-Policy', "default-src 'none'; img-src 'self'; sandbox");
  c.header('Cache-Control', 'private, max-age=3600');
  return c.body(new Uint8Array(readAttachment(a)));
});
