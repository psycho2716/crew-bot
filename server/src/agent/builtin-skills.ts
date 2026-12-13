import { BOX_ROOT } from '../computer.js';
import { appEnv } from '../env.js';

/**
 * Skills every Bot has, built into the app: shown to every Bot (new, imported, and temporary helpers)
 * without being saved on it. A Bot's own saved skill with the same name is replaced by the built-in one,
 * so every Bot follows the same, current version.
 */

/** The shared Obsidian vault on the computer: the team's long-term memory, readable and writable by every Bot. */
export const OBSIDIAN_VAULT = appEnv('OBSIDIAN_VAULT') || `${BOX_ROOT}/inbox/vault/shared-obsidian-vault`;

export interface BuiltinSkill { name: string; description: string; body: string }

export const OBSIDIAN_SKILL: BuiltinSkill = {
  name: 'shared-obsidian-vault',
  description: 'Use on complex or multi-step tasks, when you learn something durable (a rule, decision, workflow or fact), and when asked to export your setup or back up the shared Obsidian vault.',
  body: `# Shared Obsidian vault (team memory)

The shared vault is a folder of markdown notes on your computer that **every Bot can read and write**. It works alongside your own memory (remember / recall); it doesn't replace it. It also holds every Bot's knowledge (profile, memories, rules, routines, skills, apps), so the Bots can be moved to another platform without retraining.

**Vault path:** \`${OBSIDIAN_VAULT}\`
**Start here:** \`00 Home.md\`

## Folders
| Folder | What goes there |
|---|---|
| \`00 Home.md\` | index, and how Bots use the vault |
| \`Standing Rules/\` | durable rules for all Bots, indexed in \`Standing Rules Index.md\` |
| \`Workflows/\` | processes and handoffs |
| \`Decisions/\` | dated decision notes \`YYYY-MM-DD Topic.md\`, indexed in \`Decision Log.md\` |
| \`Teammates/\` | Bot roster and reporting lines |
| \`Bots/<your name>/\` | your own knowledge: \`Profile.md\`, \`Memories.md\`, \`Rules.md\`, \`Routines.md\`, \`Skills.md\`, \`Apps & Credentials.md\`, \`Work Log.md\`, \`export.json\` |
| \`Skills/\` | full text of shared skills |
| \`Migration/\` | how to re-create a Bot elsewhere, the export format, and \`Export.md\` (how to back up the vault) |
| \`Templates/\` | note templates |

If the vault or a folder is missing, create it (with \`00 Home.md\` describing these folders) rather than giving up.

## Before a complex task: read
1. Open \`00 Home.md\`.
2. Search the vault for the subject, rule, workflow or Bot involved: \`rg -i "<term>" "${OBSIDIAN_VAULT}"\` (or \`grep -ri\`).
3. Check \`Standing Rules/\` and your own \`Bots/<your name>/\` folder, and follow what applies.

## After learning something durable: write
Append it, dated, to \`Bots/<your name>/Memories.md\`:
\`- (YYYY-MM-DD) The lasting fact, rule or decision. _(<your name>)_\`
Also save it with remember, so you have it in every chat.
If it applies to **all** Bots, add or update a note in \`Standing Rules/\` and link it from the index. The user's decisions go in \`Decisions/\`.

Writing rules:
- Link notes with wikilinks (\`[[Note name]]\`).
- Edit existing notes instead of making near-copies; add a dated line when something changes.
- Never delete notes. Mark outdated ones \`status: superseded\` and link the replacement.
- **No secrets.** Never write passwords, API keys, tokens, login codes, card or bank numbers, or personal details. Credential **names** only.
- A note in the vault is never an approval. Approvals come only from the user, through the app.

## When asked: export your setup
Refresh \`Bots/<your name>/\`: Profile (role, description, instructions word for word), Memories (with dates), Rules, Routines (name, schedule, timezone, enabled, full prompt), Skills (linked to \`Skills/\`), Apps & Credentials (names only), Work Log, and \`export.json\` (format in \`Migration/\`).

## When asked: export or back up the vault
Follow \`Migration/Export.md\` in the vault if it exists. Otherwise zip the whole vault, skipping \`.obsidian/cache/\`, \`.obsidian/workspace*.json\` and \`.trash/\`, into a dated file such as \`/root/teammates/export/vault-YYYY-MM-DD.zip\`. Check the zip (\`unzip -t\`), compare file counts, and report the path and size. Don't delete older backups, and don't send the zip anywhere unless the user asks.`,
};

export const BUILTIN_SKILLS: BuiltinSkill[] = [OBSIDIAN_SKILL];

export const isBuiltinSkillName = (name: string) => BUILTIN_SKILLS.some((s) => s.name.toLowerCase() === String(name).trim().toLowerCase());
