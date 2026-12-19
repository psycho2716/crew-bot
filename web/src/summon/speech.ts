/** Most of an answer that is read aloud: long answers are cut at a sentence end near this length. */
export const MAX_SPOKEN_CHARS = 400;

/**
 * An answer as plain words for reading aloud: no Markdown marks, code, tables or link addresses, and no
 * longer than MAX_SPOKEN_CHARS (cut at the end of a sentence where one is close).
 */
export function plainForSpeech(md: string, max = MAX_SPOKEN_CHARS): string {
  const plain = md
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^\s*\|.*\|\s*$/gm, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length <= max) return plain;
  const cut = plain.slice(0, max);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return end > max / 2 ? cut.slice(0, end + 1) : `${cut.trimEnd()}…`;
}

/** Plain text in parts of at most `max` characters, split after sentences (then words), for reading aloud one by one. */
export function speechParts(plain: string, max = 1200): string[] {
  const parts: string[] = [];
  let cur = '';
  for (const sentence of plain.match(/[^.!?…]+[.!?…]*\s*/g) ?? []) {
    let s = sentence;
    while (s.length > max) {
      const at = s.lastIndexOf(' ', max) > max / 2 ? s.lastIndexOf(' ', max) : max;
      if (cur.trim()) { parts.push(cur.trim()); cur = ''; }
      parts.push(s.slice(0, at).trim());
      s = s.slice(at);
    }
    if ((cur + s).length > max && cur.trim()) { parts.push(cur.trim()); cur = ''; }
    cur += s;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}
