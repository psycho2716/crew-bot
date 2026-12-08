/** Emoji checks shared by the server and the web app (no server imports). */

/** One emoji (with skin tones, flags, keycaps and joined sequences), nothing else. */
const EMOJI = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Component}|‍|️|⃣)+$/u;

export function isEmoji(s: string): boolean {
  return s.length > 0 && s.length <= 16 && EMOJI.test(s) && /\p{Extended_Pictographic}|\p{Regional_Indicator}|⃣/u.test(s);
}

/** The emoji in some typed or pasted text, e.g. "🦄 " or "unicorn 🦄" → "🦄". Null if none. */
export function firstEmoji(text: string): string | null {
  const seg = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new (Intl as any).Segmenter(undefined, { granularity: 'grapheme' }) : null;
  const parts: string[] = seg ? [...seg.segment(text)].map((s: any) => s.segment) : [...text];
  return parts.find((p) => isEmoji(p)) ?? null;
}
