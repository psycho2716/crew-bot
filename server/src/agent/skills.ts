import { db } from '../db.js';
import { getBotRow } from '../store.js';
import { words } from './memory.js';
import { BUILTIN_SKILLS, isBuiltinSkillName } from './builtin-skills.js';

/**
 * Skills in the system prompt. A few short skills are shown in full. With many or long ones, the
 * skills that match what the user is asking for are shown in full and the rest by name only (the Bot
 * reads one with use_skill), so a small model isn't buried in procedures it doesn't need right now.
 */

export const SKILL_PROMPT_CHARS = 6000;

export interface SkillRow { name: string; body: string; description: string }

/** Text of the latest few user messages in the current chat. */
export async function recentUserText(botId: string, n = 3): Promise<string> {
  const bot = await getBotRow(botId);
  if (!bot) return '';
  return (await db.prepare("SELECT body FROM rows WHERE bot_id=? AND generation=? AND kind='message' ORDER BY seq DESC LIMIT 12").all(botId, bot.generation) as any[])
    .map((r) => JSON.parse(r.body))
    .filter((b) => b.role === 'user')
    .slice(0, n)
    .map((b) => String(b.text ?? ''))
    .join(' ');
}

/** How well a skill matches the request: overlap of its name and description with the request's words. */
export function skillScore(s: Pick<SkillRow, 'name' | 'description'>, request: string): number {
  const req = words(request);
  if (!req.size) return 0;
  const name = words(s.name);
  const desc = words(s.description ?? '');
  let nameHits = 0, descHits = 0;
  for (const w of name) if (req.has(w) || [...req].some((r) => r.length > 3 && (r.startsWith(w) || w.startsWith(r)))) nameHits++;
  for (const w of desc) if (req.has(w)) descHits++;
  // One shared word ("share", "report") isn't a match: two name words, or a name word backed by the description.
  if (nameHits >= 2 || (nameHits === 1 && name.size === 1) || (nameHits === 1 && descHits >= 1)) return nameHits * 2 + descHits;
  return 0;
}

/** Skills that clearly match the request, best first. */
export function matchingSkills(skills: SkillRow[], request: string): SkillRow[] {
  return skills
    .map((s) => ({ s, score: skillScore(s, request) }))
    .filter((x) => x.score >= 2)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.s);
}

/** A Bot's skills: the built-in ones first (they replace a saved skill of the same name), then its own. */
export async function listSkills(botId: string): Promise<SkillRow[]> {
  const own = (await db.prepare('SELECT name, body, COALESCE(description, \'\') AS description FROM skills WHERE bot_id=? ORDER BY name').all(botId) as any[])
    .map((s) => ({ name: String(s.name), body: String(s.body), description: String(s.description ?? '') }))
    .filter((s) => !isBuiltinSkillName(s.name));
  return [...BUILTIN_SKILLS.map((s) => ({ ...s })), ...own];
}

/** The skills section of the system prompt, and the names of the skills that match the request. */
export async function skillsForPrompt(botId: string, request: string, budget = SKILL_PROMPT_CHARS): Promise<{ text: string; matched: string[] }> {
  const all = await listSkills(botId);
  if (!all.length) return { text: '', matched: [] };
  const matched = matchingSkills(all, request);
  const full = (s: SkillRow) => `### ${s.name}${s.description ? `\nUse when: ${s.description}` : ''}\n${s.body}`;
  const total = all.reduce((n, s) => n + s.name.length + s.body.length + s.description.length + 20, 0);
  if (total <= budget) return { text: all.map(full).join('\n\n'), matched: matched.map((s) => s.name) };

  const shown: string[] = [];
  const listed: string[] = [];
  let used = 0;
  for (const s of [...matched, ...all.filter((x) => !matched.includes(x))]) {
    const block = full(s);
    if (matched.includes(s) && used + block.length <= budget) { shown.push(block); used += block.length; }
    else listed.push(`- ${s.name}${s.description ? `: ${s.description}` : ''}`);
  }
  const text = [...shown, listed.length ? `Other skills (call use_skill with the name to read the steps before doing that task):\n${listed.join('\n')}` : ''].filter(Boolean).join('\n\n');
  return { text, matched: matched.map((s) => s.name) };
}
