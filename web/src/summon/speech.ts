/** Most of an answer that is read aloud: long answers are cut at a sentence end near this length. */
export const MAX_SPOKEN_CHARS = 400;

/**
 * An answer as plain words for reading aloud: no Markdown marks, code, tables or link addresses, and no
 * longer than MAX_SPOKEN_CHARS (cut at the end of a sentence where one is close).
 */
export function plainForSpeech(md: string): string {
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
  if (plain.length <= MAX_SPOKEN_CHARS) return plain;
  const cut = plain.slice(0, MAX_SPOKEN_CHARS);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return end > MAX_SPOKEN_CHARS / 2 ? cut.slice(0, end + 1) : `${cut.trimEnd()}…`;
}
