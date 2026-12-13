import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { db, now } from './db.js';
import { orgo } from './orgo.js';
import { screenFor } from './computer.js';
import { appendRow, getBotRow } from './store.js';
import { enqueue } from './agent/loop.js';
import { requireUser, type AuthVars } from './lib/auth.js';

/**
 * "Teach a task" by showing: while the user drives the Bot's computer, we take a screenshot every few
 * seconds (keeping only ones where the screen changed) and collect the notes they type. When they finish,
 * the Bot gets the key frames plus the notes and writes the task down as a skill with save_skill.
 */

const SHOT_EVERY_MS = 3000;
const MAX_FRAMES = 80;
/** Frames sent to the Bot: enough to follow the steps, few enough for any vision model. */
const FRAMES_TO_BOT = 10;
const MAX_LESSON_MS = 20 * 60_000;

interface Frame { at: number; url: string }
interface Lesson {
  userId: string;
  botId: string;
  name: string;
  when: string;
  startedAt: number;
  frames: Frame[];
  notes: { at: number; text: string }[];
  lastHash: string;
  timer: NodeJS.Timeout;
  busy: boolean;
  error: string | null;
}

const lessons = new Map<string, Lesson>();

async function capture(l: Lesson) {
  if (l.busy) return;
  if (Date.now() - l.startedAt > MAX_LESSON_MS) { stop(l.botId); return; }
  l.busy = true;
  try {
    const { computerId, screenId } = await screenFor(l.userId, l.botId);
    const s = await orgo.screenshot(computerId, screenId);
    const hash = createHash('sha1').update(s.image).digest('hex');
    if (hash === l.lastHash) return;
    l.lastHash = hash;
    const url = s.image.startsWith('data:') ? s.image : `data:${s.mime_type ?? 'image/jpeg'};base64,${s.image}`;
    l.frames.push({ at: Date.now(), url });
    // Over the cap: thin out the middle, keeping the first and the latest.
    if (l.frames.length > MAX_FRAMES) l.frames.splice(1 + Math.floor(Math.random() * (l.frames.length - 2)), 1);
    l.error = null;
  } catch (e) {
    l.error = (e as Error).message;
  } finally {
    l.busy = false;
  }
}

function stop(botId: string) {
  const l = lessons.get(botId);
  if (l) clearInterval(l.timer);
  return l;
}

/** Evenly spaced frames, always including the first and the last. */
function pickFrames(frames: Frame[], n: number): Frame[] {
  if (frames.length <= n) return frames;
  const out: Frame[] = [];
  for (let i = 0; i < n; i++) out.push(frames[Math.round((i * (frames.length - 1)) / (n - 1))]);
  return [...new Set(out)];
}

const secs = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

const clean = (v: unknown, max: number) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

export const teachApi = new Hono<AuthVars>();
// Sign-in is checked per route: this app is mounted at /api, so a '*' middleware would also block /api/auth/*.

const ownBot = async (userId: string, id: string) => {
  const b = await getBotRow(id);
  return b && b.user_id === userId && b.kind !== 'room' ? b : null;
};

const status = (l: Lesson | undefined) => l ? {
  active: true, name: l.name, startedAt: l.startedAt, frames: l.frames.length, notes: l.notes.length, error: l.error,
} : { active: false };

teachApi.get('/bots/:id/teach', requireUser, async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  return c.json(status(lessons.get(b.id)));
});

teachApi.post('/bots/:id/teach/start', requireUser, async (c) => {
  const user = c.get('user');
  const b = await ownBot(user.id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  const { name, when } = await c.req.json<{ name?: string; when?: string }>().catch(() => ({} as any));
  const title = clean(name, 80);
  if (!title) return c.json({ error: 'Name the task first' }, 400);
  stop(b.id);
  const l: Lesson = { userId: user.id, botId: b.id, name: title, when: clean(when, 300), startedAt: Date.now(), frames: [], notes: [], lastHash: '', timer: null as any, busy: false, error: null };
  l.timer = setInterval(() => { void capture(l); }, SHOT_EVERY_MS);
  l.timer.unref();
  lessons.set(b.id, l);
  void capture(l);
  return c.json(status(l));
});

teachApi.post('/bots/:id/teach/note', requireUser, async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  const l = b ? lessons.get(b.id) : undefined;
  if (!l) return c.json({ error: 'No lesson in progress' }, 404);
  const { text } = await c.req.json<{ text?: string }>().catch(() => ({} as any));
  const t = clean(text, 1000);
  if (!t) return c.json({ error: 'empty' }, 400);
  if (l.notes.length >= 200) return c.json({ error: 'That’s a lot of notes. Finish the lesson first.' }, 400);
  l.notes.push({ at: Date.now(), text: t });
  void capture(l);
  return c.json(status(l));
});

teachApi.post('/bots/:id/teach/cancel', requireUser, async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  if (!b) return c.json({ error: 'not found' }, 404);
  stop(b.id);
  lessons.delete(b.id);
  return c.json({ active: false });
});

teachApi.post('/bots/:id/teach/finish', requireUser, async (c) => {
  const b = await ownBot(c.get('user').id, c.req.param('id'));
  const l = b ? lessons.get(b.id) : undefined;
  if (!b || !l) return c.json({ error: 'No lesson in progress' }, 404);
  const { when } = await c.req.json<{ when?: string }>().catch(() => ({} as any));
  stop(b.id);
  await capture(l).catch(() => {});
  lessons.delete(b.id);
  if (!l.frames.length && !l.notes.length) return c.json({ error: 'Nothing was recorded. Try again with the computer awake.' }, 400);

  const frames = pickFrames(l.frames, FRAMES_TO_BOT);
  const whenText = clean(when, 300) || l.when;
  // Notes and frames on one timeline so the Bot can match what was said to what was on screen.
  const timeline = [
    ...l.notes.map((n) => ({ at: n.at, line: `[${secs(n.at - l.startedAt)}] Note: ${n.text}` })),
    ...frames.map((f, i) => ({ at: f.at, line: `[${secs(f.at - l.startedAt)}] Screenshot ${i + 1}` })),
  ].sort((a, b) => a.at - b.at).map((x) => x.line).join('\n');

  const visible = `I showed you how to do “${l.name}” on your computer${whenText ? ` (use it ${whenText})` : ''}. Please learn it.`;
  await appendRow(b.id, 'message', { type: 'message', role: 'user', text: visible });
  const instruction =
    `[Teach a task] The user just demonstrated a task on your computer so you can do it yourself from now on.\n` +
    `Task: ${l.name}\n${whenText ? `When to use it: ${whenText}\n` : ''}` +
    `Lesson length: ${secs(Date.now() - l.startedAt)}; ${frames.length} key screenshots below (of ${l.frames.length} captured) and ${l.notes.length} note${l.notes.length === 1 ? '' : 's'}.\n\n` +
    `Timeline:\n${timeline}\n\n` +
    `Study the screenshots in order and the notes, then call save_skill with a clear, reusable step-by-step procedure: ` +
    `what to open, where to click or type (describe controls by their labels, not pixel positions), what to check, and how to know it worked. ` +
    `Generalise values that will change each time (dates, names) into placeholders. If something is unclear, save your best version and ask the user one short question about it. ` +
    `Then reply briefly with what you learned.`;
  const content: any[] = [{ type: 'input_text', text: instruction }];
  frames.forEach((f, i) => {
    content.push({ type: 'input_text', text: `Screenshot ${i + 1} (${secs(f.at - l.startedAt)}):` });
    content.push({ type: 'input_image', image_url: f.url, detail: 'high' });
  });
  enqueue(b.id, { type: 'lesson', content });
  return c.json({ active: false, frames: frames.length, notes: l.notes.length, at: now() });
});
