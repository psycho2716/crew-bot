/**
 * Who is waiting on whom between Bots. When one Bot hands another a task (send_to_bot), the handoff stays
 * open until the other Bot messages back. The app uses that to:
 *  - mark the answer as a reply, so the waiting Bot carries on with the work instead of treating it as an FYI;
 *  - send a Bot's final answer back by itself when it finishes (or fails) without messaging back;
 *  - tell a Bot, when the user asks, that it is still waiting and whether the other Bot is working right now.
 * Kept in memory: a server restart forgets open handoffs, which only means no automatic report for those.
 */

export interface Handoff {
  from: string;
  to: string;
  /** The start of what was asked, to remind the waiting Bot what the reply is for. */
  ask: string;
  since: number;
}

const OPEN_FOR_MS = 12 * 3600_000;
const open = new Map<string, Handoff>();
const key = (from: string, to: string) => `${from}>${to}`;

function fresh(h: Handoff | undefined): Handoff | undefined {
  if (h && Date.now() - h.since > OPEN_FOR_MS) { open.delete(key(h.from, h.to)); return undefined; }
  return h;
}

/**
 * Whether a message asks the other Bot for something (a question, a request, a task), as opposed to a
 * status report or an FYI ("Routine check complete, nothing new"), which needs no answer.
 */
export function asksForSomething(text: string): boolean {
  if (text.includes('?')) return true;
  if (/\b(please|pls|can you|could you|would you|need you to|i need|we need|let me know|get back to me|report back|confirm (when|once|that|if)|your turn)\b/i.test(text)) return true;
  return /(^|[.!:;\n]\s*)(handle|do|make|fix|upload|send|check|verify|draft|prepare|create|update|review|find|look|run|add|remove|delete|write|post|share|move|copy|rename|download|open|start|finish|complete|redo|retry|grade|file|reply)\b/i.test(text);
}

/**
 * Record a message from one Bot to another. A message to a Bot that is waiting on the sender is the reply
 * and closes that handoff (returned); a message that asks for something opens one (or refreshes it).
 */
export function noteBotMessage(from: string, to: string, text: string): { reply: Handoff | null } {
  const waiting = fresh(open.get(key(to, from)));
  if (waiting) {
    open.delete(key(to, from));
    return { reply: waiting };
  }
  if (!asksForSomething(text)) return { reply: null };
  open.set(key(from, to), { from, to, ask: text.replace(/\s+/g, ' ').trim().slice(0, 200), since: Date.now() });
  return { reply: null };
}

/** True while `from` is still waiting for `to` to answer. */
export const isWaiting = (from: string, to: string) => !!fresh(open.get(key(from, to)));

/** The handoffs a Bot is waiting on, oldest first. */
export function waitingOn(from: string): Handoff[] {
  return [...open.values()].filter((h) => h.from === from && fresh(h)).sort((a, b) => a.since - b.since);
}

/** Forget a Bot's handoffs both ways (it was deleted). */
export function dropHandoffs(botId: string) {
  for (const [k, h] of open) if (h.from === botId || h.to === botId) open.delete(k);
}

export function clearHandoffsForTest() { open.clear(); }

const ago = (ms: number) => {
  const m = Math.round(ms / 60_000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
};

/** A note for the waiting Bot's turn: what it handed off, to whom, and whether they are working on it now. */
export async function waitingNote(from: string, nameOf: (id: string) => string | null | Promise<string | null>, busy: (id: string) => boolean): Promise<string | null> {
  const list = waitingOn(from);
  if (!list.length) return null;
  const names = await Promise.all(list.map((h) => nameOf(h.to)));
  const lines = list.map((h, i) => `- ${names[i] ?? 'a teammate'}: asked ${ago(Date.now() - h.since)} ("${h.ask.slice(0, 120)}"), ${busy(h.to) ? 'working on it right now' : 'not working on it right now'}`);
  return (
    `You handed work to other Bots and are waiting for their answers:\n${lines.join('\n')}\n` +
    `Their answers come to you automatically. If the user asks about that work, tell them who has it and whether it's in progress. ` +
    `Don't redo a teammate's task while it is working on it. If one isn't working and hasn't answered, ask it with send_to_bot.`
  );
}
