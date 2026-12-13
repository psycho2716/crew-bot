/** Same boundary the server uses: @Name is its own token, so an email does not count and @Ann does not match @Anna. */
const WORD = /[a-z0-9_]/i;

export interface MentionSpan {
  /** Index of `@`. */
  start: number;
  /** Index just after the bot name. */
  end: number;
}

export interface MentionHit<T> extends MentionSpan {
  bot: T;
}

/**
 * Completed `@Name` tokens, using the server's rule: longer name at the same `@` wins,
 * and the character after the name must not continue the token. The matched text is
 * `text.slice(start, end)` so the sent string stays the visible name.
 */
export function mentionHits<T extends { id: string; name: string }>(text: string, bots: T[]): MentionHit<T>[] {
  const hay = text.toLowerCase();
  const found: MentionHit<T>[] = [];
  for (const bot of bots) {
    const name = bot.name;
    if (!name.trim()) continue;
    const needle = `@${name.toLowerCase()}`;
    let i = 0;
    while (i <= hay.length - needle.length) {
      const at = hay.indexOf(needle, i);
      if (at < 0) break;
      const prev = at > 0 ? hay[at - 1] : '';
      const next = hay[at + needle.length] ?? '';
      if (!WORD.test(prev) && !WORD.test(next)) found.push({ bot, start: at, end: at + needle.length });
      i = at + 1;
    }
  }
  const best = new Map<number, MentionHit<T>>();
  for (const hit of found) {
    const cur = best.get(hit.start);
    if (!cur || hit.end > cur.end) best.set(hit.start, hit);
  }
  const chosen: MentionHit<T>[] = [];
  for (const hit of [...best.values()].sort((a, b) => a.start - b.start || b.end - a.end)) {
    const prev = chosen[chosen.length - 1];
    if (prev && hit.start < prev.end) continue;
    chosen.push(hit);
  }
  return chosen;
}

/**
 * Hits that are finished tokens. The one the caret is still inside stays plain text so typing
 * and the suggestion list keep working; accepting a suggestion moves the caret past it.
 */
export function settledMentionHits<T extends { id: string; name: string }>(text: string, caret: number, bots: T[]): MentionHit<T>[] {
  const hits = mentionHits(text, bots);
  const active = activeMention(text, caret);
  if (!active) return hits;
  return hits.filter((hit) => hit.start !== active.at || caret > hit.end);
}

/** Range to remove when Backspace/Delete hits a completed mention. A single trailing space goes with it. */
export function mentionEditRange(
  text: string,
  selStart: number,
  selEnd: number,
  hits: MentionSpan[],
  key: 'Backspace' | 'Delete',
): MentionSpan | null {
  if (!hits.length) return null;
  if (selStart !== selEnd) {
    let start = selStart;
    let end = selEnd;
    let grew = false;
    for (const hit of hits) {
      if (end <= hit.start || start >= hit.end) continue;
      if (start > hit.start) { start = hit.start; grew = true; }
      if (end < hit.end) { end = hit.end; grew = true; }
    }
    return grew ? { start, end } : null;
  }
  const pos = selStart;
  if (key === 'Backspace') {
    const inside = hits.find((hit) => pos > hit.start && pos <= hit.end);
    const afterSpace = hits.find((hit) => pos === hit.end + 1 && text[hit.end] === ' ');
    const hit = inside ?? afterSpace;
    if (!hit) return null;
    const end = pos === hit.end + 1 ? pos : (text[hit.end] === ' ' ? hit.end + 1 : hit.end);
    return { start: hit.start, end };
  }
  const hit = hits.find((h) => pos >= h.start && pos < h.end);
  if (!hit) return null;
  return { start: hit.start, end: text[hit.end] === ' ' ? hit.end + 1 : hit.end };
}

/** Jump the caret to the edge of a completed mention so arrows don't stop inside the chip. */
export function mentionArrowDest(
  text: string,
  pos: number,
  hits: MentionSpan[],
  key: 'ArrowLeft' | 'ArrowRight',
): number | null {
  if (key === 'ArrowLeft') {
    const hit = hits.find((h) => {
      const tail = text[h.end] === ' ' ? h.end + 1 : h.end;
      return pos > h.start && pos <= tail;
    });
    return hit ? hit.start : null;
  }
  const hit = hits.find((h) => pos >= h.start && pos < h.end);
  if (!hit) return null;
  return text[hit.end] === ' ' ? hit.end + 1 : hit.end;
}

export interface MentionQuery {
  /** Index of `@` in the composer text. */
  at: number;
  /** Text after that `@`, up to the caret. Empty means "show every candidate". */
  query: string;
}

/** The @mention the caret is inside, if the @ starts a token. */
export function activeMention(text: string, caret: number): MentionQuery | null {
  const end = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, end);
  const at = before.lastIndexOf('@');
  if (at < 0) return null;
  const prev = at > 0 ? before[at - 1] : '';
  if (WORD.test(prev)) return null;
  const query = before.slice(at + 1);
  if (/[\r\n]/.test(query)) return null;
  return { at, query };
}

/** Case-insensitive prefix of the bot's exact name. An empty query keeps the full list. */
export function filterMentionNames<T extends { name: string }>(candidates: T[], query: string): T[] {
  const q = query.toLowerCase();
  if (!q) return candidates;
  return candidates.filter((c) => c.name.toLowerCase().startsWith(q));
}

/**
 * Replace the in-progress @token with `@${name}` and a boundary the server will honor.
 * Letters still typed after the caret are part of that token (so `@An|na` becomes `@Ann`).
 */
export function applyMention(text: string, at: number, caret: number, name: string): { text: string; caret: number } {
  let end = Math.max(at + 1, Math.min(caret, text.length));
  while (end < text.length && WORD.test(text[end] ?? '')) end += 1;
  const next = text.slice(end);
  const token = `@${name}`;
  const spacer = next.length === 0 || WORD.test(next[0] ?? '') ? ' ' : '';
  const out = text.slice(0, at) + token + spacer + next;
  return { text: out, caret: at + token.length + spacer.length };
}
