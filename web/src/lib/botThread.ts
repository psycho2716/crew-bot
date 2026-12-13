import type { Row } from '@shared/types';

/** "Sent to Name: body", one or more, and nothing else. */
export function sentBlocks(text: string): { name: string; body: string }[] | null {
  const parts = text.trim().split(/\n(?=Sent to [^:\n]+: )/);
  if (!parts.length) return null;
  const parsed = parts.map((part) => {
    const m = /^Sent to ([^:\n]+): ([\s\S]*)$/.exec(part.trim());
    return m ? { name: m[1].trim(), body: m[2].trim() } : null;
  });
  if (parsed.some((p) => !p)) return null;
  return parsed as { name: string; body: string }[];
}

export function sentOnly(text: string) {
  return sentBlocks(text) !== null;
}

interface Bit {
  speakerId: string;
  name: string;
  text: string;
  ts: number;
}

const MATCH_MS = 15_000;

/**
 * Messages between two bots, oldest first.
 * A send is stored twice: a "Sent to Name: body" event on the sender (ref = recipient)
 * and a message on the recipient with from.kind === 'bot'. Keep one copy of each.
 * Incoming messages with no matching event still show, so a reply that landed on the
 * sender is visible even when the other transcript is short or missing.
 */
export function threadRows(
  self: { id: string; name: string },
  other: { id: string; name: string },
  selfRows: Row[],
  otherRows: Row[],
): Row[] {
  const events: Bit[] = [];
  const incoming: Bit[] = [];

  const collect = (owner: { id: string; name: string }, peerId: string, rows: Row[]) => {
    for (const row of rows) {
      const b = row.body;
      if (b.type === 'event' && b.event === 'bot-message' && b.ref === peerId) {
        const blocks = sentBlocks(b.text);
        if (!blocks) continue;
        for (const block of blocks) {
          if (!block.body) continue;
          events.push({ speakerId: owner.id, name: owner.name, text: block.body, ts: row.createdAt });
        }
      } else if (b.type === 'message' && b.from?.kind === 'bot' && b.from.id === peerId) {
        const text = b.text.trim();
        if (!text) continue;
        incoming.push({ speakerId: b.from.id, name: b.from.name, text, ts: row.createdAt });
      }
    }
  };

  collect(self, other.id, selfRows);
  collect(other, self.id, otherRows);

  const used = new Set<number>();
  const extra: Bit[] = [];
  for (const inc of incoming) {
    let best = -1;
    let bestDt = MATCH_MS;
    for (let i = 0; i < events.length; i++) {
      if (used.has(i)) continue;
      const ev = events[i];
      if (ev.speakerId !== inc.speakerId || ev.text !== inc.text) continue;
      const dt = Math.abs(ev.ts - inc.ts);
      if (dt < bestDt) {
        bestDt = dt;
        best = i;
      }
    }
    if (best >= 0) used.add(best);
    else extra.push(inc);
  }

  const bits = [...events, ...extra].sort((a, b) => a.ts - b.ts || a.speakerId.localeCompare(b.speakerId));
  return bits.map((bit, i) => ({
    botId: bit.speakerId,
    generation: 0,
    seq: i + 1,
    updatedSeq: 0,
    kind: 'message',
    createdAt: bit.ts,
    body: {
      type: 'message',
      role: 'assistant',
      text: bit.text,
      from: { kind: 'bot', id: bit.speakerId, name: bit.name },
    },
  }));
}
