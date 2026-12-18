import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';

/** One bubble's worth of a Bot reply: a run of prose, or a single table. */
export interface MdSegment {
  kind: 'prose' | 'table';
  text: string;
}

const parser = unified().use(remarkParse).use(remarkGfm);

/**
 * Split a reply into bubbles the way chat apps lay out long answers: consecutive prose blocks
 * stay together, and each top-level table gets a bubble of its own. Text that can't be
 * located in the source falls back to a single prose bubble.
 */
export function splitMarkdown(text: string): MdSegment[] {
  if (!text.includes('|')) return [{ kind: 'prose', text }];
  let tree: ReturnType<typeof parser.parse>;
  try { tree = parser.parse(text); } catch { return [{ kind: 'prose', text }]; }
  const segments: MdSegment[] = [];
  let proseStart: number | null = null;
  let proseEnd = 0;
  const flushProse = () => {
    if (proseStart === null) return;
    const chunk = text.slice(proseStart, proseEnd).trim();
    if (chunk) segments.push({ kind: 'prose', text: chunk });
    proseStart = null;
  };
  for (const node of tree.children) {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return [{ kind: 'prose', text }];
    if (node.type === 'table') {
      flushProse();
      segments.push({ kind: 'table', text: text.slice(start, end) });
    } else {
      if (proseStart === null) proseStart = start;
      proseEnd = end;
    }
  }
  flushProse();
  return segments.length ? segments : [{ kind: 'prose', text }];
}

/**
 * Models write math as \( … \) and \[ … \] as often as with dollar signs. Turn those into the
 * $$ … $$ form the math plugin reads (single $ stays plain text, so prices like $5 are safe).
 * Code spans and fenced code are left alone.
 */
export function normalizeMath(text: string): string {
  if (!text.includes('\\(') && !text.includes('\\[')) return text;
  return text
    .split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g)
    .map((part, i) => (i % 2 === 1 ? part : part
      .replace(/\\\[([\s\S]+?)\\\]/g, (_m, body: string) => `\n$$\n${body.trim()}\n$$\n`)
      .replace(/\\\(([\s\S]+?)\\\)/g, (_m, body: string) => `$$${body.trim()}$$`)))
    .join('');
}
