/** A typed answer on a question card, separate from the lettered choices. */
export interface QuestionField {
  label: string;
  placeholder?: string;
}

/** Choices that mean "let the user type", not a finished answer. */
const FREE_TEXT = /^(something else|other|custom|type your own|your own answer|none of these|none of the above)\b/i;

export function isFreeTextOption(option: string): boolean {
  return FREE_TEXT.test(option.trim());
}

/** Keep at most four labeled fields. Empty labels are dropped. */
export function normalizeQuestionFields(raw: unknown): QuestionField[] {
  if (!Array.isArray(raw)) return [];
  const out: QuestionField[] = [];
  for (const item of raw) {
    const rec: { label?: unknown; placeholder?: unknown } = item && typeof item === 'object'
      ? item as { label?: unknown; placeholder?: unknown }
      : { label: item };
    const label = String(rec.label ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!label) continue;
    const placeholder = String(rec.placeholder ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    out.push(placeholder ? { label, placeholder } : { label });
    if (out.length >= 4) break;
  }
  return out;
}
