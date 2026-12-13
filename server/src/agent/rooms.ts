import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { hub } from '../lib/hub.js';
import { appendRow, emitBot, getBotRow, getLive, setLive, updateRow } from '../store.js';
import type { LiveState, MessageBody } from '../types.js';
import { protectMessage } from '../privacy.js';

/**
 * Group chats ("rooms").
 * A room is a bot row with kind='room' and a members list. It never runs its own agent loop:
 * a user message is dispatched to the members who should answer (@mentioned ones, else all,
 * capped), each member runs its normal loop with the group context and replies into the room
 * with post_to_group.
 */

const MAX_RESPONDERS = 3;

/** Word characters that keep an @mention token going. A space ends @Ann, so it does not match @Anna. */
const MENTION_WORD = /[a-z0-9_]/i;

interface MentionSpan { id: string; start: number; end: number }

/**
 * @Name as its own token. An email does not count, @Ann does not match @Anna, and a longer
 * name at the same @ wins so @Ann Smith does not also wake a member named Ann.
 */
function mentionSpans(text: string, members: { id: string; name: string }[]): MentionSpan[] {
  const hay = text.toLowerCase();
  const hits: MentionSpan[] = [];
  for (const member of members) {
    const name = member.name;
    if (!name.trim()) continue;
    const needle = `@${name.toLowerCase()}`;
    let i = 0;
    while (i <= hay.length - needle.length) {
      const at = hay.indexOf(needle, i);
      if (at < 0) break;
      const prev = at > 0 ? hay[at - 1] : '';
      const next = hay[at + needle.length] ?? '';
      if (!MENTION_WORD.test(prev) && !MENTION_WORD.test(next)) hits.push({ id: member.id, start: at, end: at + needle.length });
      i = at + 1;
    }
  }
  return hits.filter((h) => !hits.some((o) => o.start === h.start && o.end > h.end));
}

/** True when `name` is @mentioned as its own token. Longer names are not considered; group dispatch uses `mentionedMembers`. */
export function mentionsName(text: string, name: string): boolean {
  return mentionSpans(text, [{ id: name, name }]).length > 0;
}

/** Members whose names are @mentioned. Member order is preserved. A shorter name does not also match when a longer one covers the same @. */
export function mentionedMembers<T extends { id: string; name: string }>(text: string, members: T[]): T[] {
  const ids = new Set(mentionSpans(text, members).map((h) => h.id));
  return members.filter((m) => ids.has(m.id));
}

/** Room columns (kind, members) are in server/migrations; kept as a no-op for callers. */
export function initRooms() {}

export const isRoom = async (botId: string) => (await db.prepare('SELECT kind FROM bots WHERE id=?').get(botId) as any)?.kind === 'room';

export async function roomMembers(roomId: string): Promise<{ id: string; name: string }[]> {
  const r = await db.prepare('SELECT members FROM bots WHERE id=?').get(roomId) as any;
  const ids: string[] = r?.members ? JSON.parse(r.members) : [];
  const out: { id: string; name: string }[] = [];
  for (const id of ids) {
    const m = await db.prepare('SELECT id, name FROM bots WHERE id=?').get(id) as any;
    if (m) out.push(m);
  }
  return out;
}

/** The department every one of these Bots is in, or null if they're in different ones (or none). */
export async function sharedDepartment(memberIds: string[]): Promise<string | null> {
  const depts = new Set<string | null>();
  for (const id of memberIds) depts.add((await db.prepare('SELECT department FROM bots WHERE id=?').get(id) as any)?.department ?? null);
  const [only] = [...depts];
  return depts.size === 1 && only ? only : null;
}

/**
 * A group chat goes in `department` when given; otherwise in its members' department when they all share one,
 * so a department's collaboration chats are listed with its Bots.
 */
export async function createRoom(userId: string, name: string, memberIds: string[], department?: string | null) {
  const id = newId('room');
  const dept = department === undefined ? await sharedDepartment(memberIds) : department;
  await db.prepare(
        `INSERT INTO bots(id,user_id,name,label,description,avatar_shape,avatar_color,kind,members,department,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,'room',?,?,?,?)`,
      ).run(id, userId, name.slice(0, 60), 'Group', `Group chat with ${memberIds.length} Bots`, 'cloud', 'gray', JSON.stringify(memberIds), dept, now(), now());
  hub.emit(userId, { type: 'roster' });
  return id;
}

/** Called instead of the agent loop when the user posts in a room. */
export async function dispatchRoomMessage(roomId: string, text: string, enqueue: (botId: string, t: any) => void) {
  const room = await db.prepare('SELECT * FROM bots WHERE id=?').get(roomId) as any;
  const members = await roomMembers(roomId);
  if (!members.length) {
    await appendRow(roomId, 'notice', { type: 'notice', text: 'This group has no Bots yet.', tone: 'warn' });
    return;
  }
  const mentioned = mentionedMembers(text, members);
  // A broadcast is capped. Everyone explicitly @mentioned is queued, even past that cap.
  const responders = mentioned.length ? mentioned : members.slice(0, MAX_RESPONDERS);
  const recent = (await db.prepare("SELECT body FROM rows WHERE bot_id=? AND generation=? AND kind='message' ORDER BY seq DESC LIMIT 12").all(roomId, room.generation) as any[])
    .reverse()
    .map((r) => {
      const b = JSON.parse(r.body);
      return `${b.from?.name ?? (b.role === 'user' ? 'User' : 'Bot')}: ${String(b.text).slice(0, 600)}`;
    })
    .join('\n');
  for (const m of responders) {
    enqueue(m.id, {
      type: 'system',
      roomId,
      text:
        `[Group chat "${room.name}"] Members: ${members.map((x) => x.name).join(', ')}. ` +
        `${mentioned.length ? 'You were @mentioned.' : 'The user addressed the whole group.'}\n` +
        `Recent group messages:\n${recent}\n\n` +
        `Reply to the group by calling post_to_group with group_name "${room.name}" (use your tools first if the request needs real work). ` +
        `Keep it short and don't repeat what other Bots already said. If you have nothing to add, call stay_silent. Do not write a normal reply.`,
    });
  }
}

export async function postToRoom(fromBotId: string, roomName: string, text: string) {
  const from = await db.prepare('SELECT id, user_id, name FROM bots WHERE id=?').get(fromBotId) as any;
  const room = await db.prepare("SELECT * FROM bots WHERE user_id=? AND kind='room' AND lower(name)=lower(?)").get(from.user_id, roomName.trim()) as any;
  if (!room) return `No group named "${roomName}".`;
  const members: string[] = room.members ? JSON.parse(room.members) : [];
  if (!members.includes(fromBotId)) return `You're not a member of "${room.name}".`;
  const { text: safe, hidden } = await protectMessage(from.user_id, null, text);
  const fromRef = { kind: 'bot' as const, id: from.id, name: from.name };
  const draft = claimRoomDraft(fromBotId, room.id);
  if (draft !== null) {
    await updateRow(room.id, draft, { type: 'message', role: 'assistant', text: safe, streaming: false, from: fromRef, ...(hidden.length ? { hidden } : {}) });
    await emitBot(room.id);
    return 'Posted to the group.';
  }
  await appendRow(room.id, 'message', { type: 'message', role: 'assistant', text: safe, from: fromRef, ...(hidden.length ? { hidden } : {}) });
  await db.prepare('UPDATE bots SET unread = unread + 1 WHERE id=?').run(room.id);
  await emitBot(room.id);
  return 'Posted to the group.';
}

// ---------- a member's turn, shown inside the group ----------

interface RoomTurn {
  roomId: string;
  name: string;
  /** Assistant row streaming into the group. Null until the first words. */
  seq: number | null;
  announced: boolean;
}

const roomTurns = new Map<string, RoomTurn>();

/** The member is answering this group. Its working state and reply show in the group, not only on its own chat. */
export async function beginRoomTurn(botId: string, roomId: string) {
  const bot = await getBotRow(botId);
  roomTurns.set(botId, { roomId, name: bot?.name ?? 'Bot', seq: null, announced: false });
}

export function botsSpeakingIn(roomId: string): string[] {
  return [...roomTurns.entries()].filter(([, t]) => t.roomId === roomId).map(([id]) => id);
}

/** Copy the member's live status onto the group so the open group shows who is working. */
export async function relayRoomLive(botId: string) {
  const turn = roomTurns.get(botId);
  if (!turn) return;
  const member = getLive(botId);
  const roomLive: LiveState = { ...member, botId: turn.roomId, actorBotId: botId };
  await setLive(turn.roomId, roomLive);
}

/**
 * Write the member's reply into the group as it streams.
 * Returns true when this turn belongs to a group, so the caller must not also write it on the member.
 */
type MirrorExtra = Pick<MessageBody, 'citations'>;

export async function mirrorAssistant(botId: string, text: string, streaming: boolean, extra?: MirrorExtra): Promise<boolean> {
  const turn = roomTurns.get(botId);
  if (!turn) return false;
  if (!text.trim() && turn.seq === null && streaming) return true;
  const body: MessageBody = {
    type: 'message', role: 'assistant', text, streaming,
    from: { kind: 'bot', id: botId, name: turn.name },
    ...extra,
  };
  if (turn.seq === null) {
    if (!text.trim() && !streaming) return true;
    turn.seq = (await appendRow(turn.roomId, 'message', body)).seq;
  } else await updateRow(turn.roomId, turn.seq, body);
  if (!streaming) {
    if (text.trim() && !turn.announced) {
      await db.prepare('UPDATE bots SET unread = unread + 1 WHERE id=?').run(turn.roomId);
      turn.announced = true;
      await emitBot(turn.roomId);
    }
    turn.seq = null;
  }
  return true;
}

/** The in-progress group row for this member, if they are posting into that same group. */
export function claimRoomDraft(botId: string, roomId: string): number | null {
  const turn = roomTurns.get(botId);
  if (!turn || turn.roomId !== roomId || turn.seq === null) return null;
  const seq = turn.seq;
  turn.seq = null;
  turn.announced = true;
  return seq;
}

/** Drop the group working state when this member's turn ends. Another member still speaking keeps the indicator. */
export async function endRoomTurn(botId: string) {
  const turn = roomTurns.get(botId);
  if (!turn) return;
  roomTurns.delete(botId);
  const other = [...roomTurns.entries()].find(([, t]) => t.roomId === turn.roomId);
  if (other) {
    await relayRoomLive(other[0]);
    return;
  }
  await setLive(turn.roomId, { isRunning: false, activity: null, awaiting: null, startedAt: null, actorBotId: null });
}
