import { Hono } from 'hono';
import { db, now } from './db.js';
import { hub } from './lib/hub.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { appendRow } from './store.js';
import { roomMembers } from './agent/rooms.js';

/** /api/rooms: group chat membership. A room is a bot row with kind='room'. */
export const roomsApi = new Hono<AuthVars>();
roomsApi.use('*', requireUser);

const ownRoom = async (userId: string, id: string) =>
  await db.prepare("SELECT * FROM bots WHERE id=? AND user_id=? AND kind='room'").get(id, userId) as any;

/** The ids in this list that are the user's own visible Bots (not group chats). */
async function ownTeamBots(userId: string, ids: string[] | undefined): Promise<string[]> {
  const out: string[] = [];
  for (const id of ids ?? []) {
    if (await db.prepare("SELECT 1 FROM bots WHERE id=? AND user_id=? AND COALESCE(kind,'agent')<>'room' AND COALESCE(hidden,0)=0").get(id, userId)) out.push(id);
  }
  return out;
}

roomsApi.get('/:id/members', async (c) => {
  const room = await ownRoom(c.get('user').id, c.req.param('id'));
  if (!room) return c.json({ error: 'not found' }, 404);
  const members = await Promise.all((await roomMembers(room.id)).map(async (m) => {
    const b = await db.prepare('SELECT id, name, label, avatar_shape, avatar_color FROM bots WHERE id=?').get(m.id) as any;
    return { id: b.id, name: b.name, label: b.label, avatarShape: b.avatar_shape, avatarColor: b.avatar_color };
  }));
  return c.json({ members });
});

/** Create a group from the UI: { name, botIds[], department? }. */
roomsApi.post('/', async (c) => {
  const user = c.get('user');
  const { name, botIds, department } = await c.req.json<{ name: string; botIds: string[]; department?: string | null }>();
  const valid = await ownTeamBots(user.id, botIds);
  if (!name?.trim() || valid.length < 2) return c.json({ error: 'A group needs a name and at least 2 Bots.' }, 400);
  const { createRoom } = await import('./agent/rooms.js');
  const { cleanDepartment } = await import('./routes.js');
  const dept = department === undefined ? undefined : cleanDepartment(department);
  if (dept === undefined && department !== undefined) return c.json({ error: 'Department names are up to 40 characters' }, 400);
  const id = await createRoom(user.id, name.trim(), [...new Set(valid)], dept);
  return c.json({ id });
});

roomsApi.put('/:id/members', async (c) => {
  const user = c.get('user');
  const room = await ownRoom(user.id, c.req.param('id'));
  if (!room) return c.json({ error: 'not found' }, 404);
  const { botIds } = await c.req.json<{ botIds: string[] }>();
  const before = new Set((await roomMembers(room.id)).map((m) => m.id));
  const next = [...new Set(await ownTeamBots(user.id, botIds))];
  await db.prepare('UPDATE bots SET members=?, description=?, updated_at=? WHERE id=?').run(JSON.stringify(next), `Group chat with ${next.length} Bots`, now(), room.id);
  const name = async (id: string) => (await db.prepare('SELECT name FROM bots WHERE id=?').get(id) as any)?.name ?? id;
  const added = await Promise.all(next.filter((id) => !before.has(id)).map(name));
  const removed = await Promise.all([...before].filter((id) => !next.includes(id)).map(name));
  if (added.length || removed.length) {
    await appendRow(room.id, 'event', { type: 'event', event: 'bot-message', text: [added.length ? `${added.join(', ')} joined` : '', removed.length ? `${removed.join(', ')} left` : ''].filter(Boolean).join(' · ') });
  }
  hub.emit(user.id, { type: 'roster' });
  return c.json({ ok: true, members: next });
});
