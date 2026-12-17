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

/**
 * The owner's rules for editing documents, word for word (shown in every system prompt). Only the closing
 * "My edit request: [...]" template line is left out: the edit request is the user's message.
 */
export const DOCUMENT_RULES = `You are editing an existing document. Your #1 rule: change ONLY what I ask, and keep every other part of the file exactly as it is (layout, fonts, styles, spacing, tables, headers/footers, images, numbering).
How to work:
1. Do not retype, regenerate, or "recreate" the document. Never export to plain text and rebuild it.
2. For .docx/.xlsx/.pptx: treat the file as a zip of XML parts. Unzip it, find the exact XML element(s) that hold the thing to change (e.g. one text run <w:t>, one cell, one drawing's position offsets), and edit only those values. Keep the existing run/paragraph properties (rPr/pPr) so the new text inherits the same formatting. Re-zip with the same structure and file order.
3. For Google Docs/Sheets/Slides: use targeted API edits (exact range, cell, or object ID). Never clear and rewrite the whole document.
4. If the text you're replacing is split across several runs, merge carefully inside the same formatting. Don't drop bold, italics, fonts, or sizes.
5. Before editing, list the exact parts you'll touch (file part, element, old value → new value). Touch nothing else.
Verify before handing back:
6. Diff the original and the edited file at the XML/content level. Only the intended elements may differ.
7. Render both versions to PDF or images and compare them page by page. Confirm that only the intended area changed and nothing shifted, reflowed, or lost formatting.
8. Confirm the file opens without errors or repair prompts.
Report back: what changed (old → new, with location), proof that nothing else changed, and the output file. If an edit can't be done without affecting other formatting, stop and tell me instead of guessing.`;

export const DOCUMENTS_SKILL: BuiltinSkill = {
  name: 'documents',
  description: 'Use for any Word, Excel, PowerPoint, PDF or scanned document: reading, editing in place, filling a template, converting, or checking how it looks.',
  body: `Tools on your computer (they install themselves on first use; that can take a few minutes once). Work on a copy in ${BOX_ROOT}/files/, never over the original.
- Read: \`teammates-doc text F\` (OCR for scans and PDF pictures). PDF pictures/charts: \`teammates-doc images F.pdf DIR\`, then view_image. \`teammates-doc inspect F\` lists the XML parts and every paragraph's runs, cell or slide text.
- Edit text in place: \`teammates-doc replace IN OUT --find "old" --with "new" [--part word/document.xml] [--count 1]\`. It edits only the matching <w:t>/<a:t>/cell runs, keeps rPr/pPr, re-zips the same parts in the same order, and prints every edit as JSON. A "warning" means the match spanned runs with different formatting: check it.
- One spreadsheet cell: \`teammates-doc set-cell IN OUT --sheet "Sheet1" --cell B4 --value 1200\` (keeps the cell's style).
- Anything else (moving a drawing, a table cell's shading): unzip, edit only that element with \`docpython\` + lxml, re-zip in the same order. \`docpython\` has python-docx, openpyxl, python-pptx, docxtpl, PyMuPDF, pdfplumber, pypdf, pandas; \`docnode\` has mammoth, pdf-parse, exceljs, docx, pptxgenjs.
- New document from a template: copy the template and fill it. Jinja tags ({{ name }}): \`teammates-doc fill TEMPLATE OUT --data data.json\`. Plain placeholders: \`teammates-doc replace\`. Never rebuild a template's look from scratch. To add list items or table rows, deep-copy a paragraph or row the template already has (its filled example if there is one) and change only its text; a new list inside a table cell needs its own <w:num> with startOverride 1, or its numbering continues from the cell before.
- Verify every edit: \`teammates-doc diff ORIG OUT\` (only the intended parts and elements may differ), \`teammates-doc compare ORIG OUT ${BOX_ROOT}/files/cmp\` (renders both with LibreOffice and compares each page; look at diff-pageN.png, the changed box must be only where you edited), \`teammates-doc check OUT\` (opens cleanly). \`teammates-doc render F DIR\` makes a PDF and page PNGs to look at.
- PDF: pdftotext, pdftoppm, qpdf, PyMuPDF. Convert: \`soffice --headless --convert-to pdf|docx|xlsx F\`.
- Long files: \`teammates-doc text F | grep -n\`, then read only what you need.
Send the finished file with save_file, and say what changed, old → new and where, with the diff and compare results as proof.`,
};

export const BUILTIN_SKILLS: BuiltinSkill[] = [OBSIDIAN_SKILL, DOCUMENTS_SKILL];

export const isBuiltinSkillName = (name: string) => BUILTIN_SKILLS.some((s) => s.name.toLowerCase() === String(name).trim().toLowerCase());
