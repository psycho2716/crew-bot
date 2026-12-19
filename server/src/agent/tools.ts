import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { hub } from '../lib/hub.js';
import { orgo } from '../orgo.js';
import { BOX_ROOT, chromeScript, devtoolsPort, screenFor } from '../computer.js';
import { PLAYWRIGHT_TOOL_SPECS } from './playwright-tools.js';
import { runPlaywright } from '../playwright.js';
import { NEEDS_DOCTOOLS, ensureDocTools } from '../doctools.js';
import { viewImageOnComputer } from './view-image.js';
import { appendRow, getBotRow, listRoutines, toRoutine, describeCron } from '../store.js';
import { getAttachment, readAttachment, safeName } from '../attachments.js';
import { appPermissionFor, savedToolkitSlugs, toolkitKey } from '../app-permissions.js';
import { executeComposio, innerToolSlugs, isReadOnlySlug, toolkitInfo } from '../composio.js';
import { guardTelegramTool, stripTelegramFromComposioOutput } from './telegram-guard.js';
import { scheduleRoutine, unscheduleRoutine } from '../routines.js';
import { createEventRoutine, deleteEventTrigger, describeEvent, listTriggerTypes } from '../triggers.js';
import { setCheckins } from '../proactive.js';
import { childHelper, createSubagent, deleteSubagent, helperKindLabel, helperTitle, listSubagents, memoryOwnerId, noteHelperStarted, relayTarget, resourceBotId, setHelperStatus } from './subagents.js';
import { isEmoji, latestUserMessage, setBotReaction } from '../reactions.js';
import { fillSecrets, fillSecretsDeep, hideSecrets } from '../privacy.js';
import { createRoom, postToRoom } from './rooms.js';
import { listSkills } from './skills.js';
import { APP_CONTROL, appControlPolicy, appControlSpec, isPrimaryBot, runAppControl } from './app-control.js';
import { PC_CONTROL, grantScreenControl, pcControlPolicy, pcControlSpec, runPcControl } from './pc-control.js';
export { grantScreenControl };
import { COLORS, MAX_BOTS, SHAPES, botCount, createBot } from '../bots.js';
import { normalizeQuestionFields } from '../questions.js';
import type { ActivityKind, SecretField } from '../types.js';
import { Cron } from 'croner';
import { isSilenceNote, parseArgs } from './recovery.js';
import { readImageForBot } from './vision-helper.js';
import { callMcpTool, deleteMcpServer, getMcpServer, hasEnabledMcpServer, listMcpServers, mcpTools, refreshMcpTools, saveMcpServer, type McpServerInput } from '../mcp.js';
import { listSecrets, maskSecrets, reservedSecretName, secretEnvPrefix, secretName, secretValues } from '../vault.js';
import { loginForHost, loginPromptLines, loginValues, markLoginUsed, totpCode } from '../logins.js';

export interface ToolCtx {
  userId: string;
  botId: string;
  enqueueBotMessage: (fromBotId: string, toBotId: string, text: string, depth: number) => void | Promise<void>;
  depth: number;
  /** The current model takes image input. false: pictures returned by a tool are dropped before it sees them. */
  vision?: boolean;
}

export interface ToolResult {
  /** Responses API function_call_output.output: string or content array (text + images). */
  output: string | any[];
  summary?: string;
  /** End the turn after this tool (e.g. a question was asked). */
  endTurn?: boolean;
}

type Impl = (args: any, ctx: ToolCtx) => Promise<ToolResult>;

interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  activity: ActivityKind;
  label: string;
  impl: Impl;
}

export { devtoolsPort };

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });

async function shot(ctx: ToolCtx, caption: string): Promise<ToolResult> {
  const { computerId, screenId } = await screenFor(ctx.userId, ctx.botId, { exclusive: true });
  await new Promise((r) => setTimeout(r, 700));
  const s = await orgo.screenshot(computerId, screenId);
  const mime = s.mime_type ?? 'image/png';
  const url = s.image.startsWith('data:') ? s.image : `data:${mime};base64,${s.image}`;
  return {
    output: [
      { type: 'input_text', text: `${caption} Screen is ${s.width}x${s.height}px.` },
      { type: 'input_image', image_url: url, detail: 'high' },
    ],
    summary: caption,
  };
}

/** Run something on the shared computer. Screen work (exclusive) waits for its turn; shell and file work don't. */
async function onScreen<T>(ctx: ToolCtx, fn: (computerId: string, screenId: string) => Promise<T>, exclusive = true) {
  const { computerId, screenId } = await screenFor(ctx.userId, ctx.botId, { exclusive });
  return fn(computerId, screenId);
}

/** Save skills (add or update by name) for a Bot. Returns the names saved. */
async function saveSkills(botId: string, list: unknown): Promise<string[]> {
  const saved: string[] = [];
  for (const sk of (Array.isArray(list) ? list : []).slice(0, 30)) {
    const name = String(sk?.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const body = String(sk?.body ?? '').trim().slice(0, 20000);
    if (!name || !body) continue;
    const description = String(sk?.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
    const cur = await db.prepare('SELECT id FROM skills WHERE bot_id=? AND lower(name)=lower(?)').get(botId, name) as any;
    if (cur) await db.prepare('UPDATE skills SET name=?, body=?, description=?, updated_at=? WHERE id=?').run(name, body, description, now(), cur.id);
    else await db.prepare('INSERT INTO skills(id,bot_id,name,body,description,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(newId('skl'), botId, name, body, description, now(), now());
    saved.push(name);
  }
  return saved;
}

async function botByName(userId: string, name: string) {
  const n = String(name ?? '').trim();
  if (!n) return null;
  // A group can share a Bot's name. Prefer the Bot so send_to_bot and updates don't hit the room.
  return await db.prepare(
      `SELECT * FROM bots WHERE user_id=? AND lower(name)=lower(?) AND COALESCE(hidden,0)=0
     ORDER BY CASE WHEN COALESCE(kind,'agent')='room' THEN 1 ELSE 0 END, created_at ASC LIMIT 1`,
    ).get(userId, n) as any;
}

/** A teammate by display name or id. Hidden helpers are not addressable here. */
async function sendTarget(userId: string, nameOrId: string) {
  const n = String(nameOrId ?? '').trim();
  if (!n) return null;
  return (await botByName(userId, n)) ?? (await db.prepare('SELECT * FROM bots WHERE user_id=? AND id=? AND COALESCE(hidden,0)=0').get(userId, n) as any);
}

/** How many bot-to-bot hops a chain may take. A direct reply still fits; the next hop does not. */
export const MAX_BOT_HOPS = 3;

export async function sendToBot(a: { bot_name?: string; message?: string }, ctx: ToolCtx): Promise<ToolResult> {
  const target = await sendTarget(ctx.userId, String(a.bot_name ?? ''));
  if (!target) {
    const team = (await db.prepare("SELECT name FROM bots WHERE user_id=? AND COALESCE(hidden,0)=0 AND COALESCE(kind,'agent')<>'room'").all(ctx.userId) as { name: string }[]).map((b) => b.name).join(', ');
    return { output: `No bot named "${a.bot_name}". Team: ${team}` };
  }
  if (target.id === ctx.botId) return { output: 'That is you.' };
  if (target.kind === 'room') return { output: `"${target.name}" is a group chat; use post_to_group instead.` };
  const child = await childHelper(ctx.botId);
  const reportingHome = !!(child && target.id === child.parent_bot_id);
  if (!reportingHome && ctx.depth >= MAX_BOT_HOPS) return { output: 'Too many hops between bots; answer the user directly instead.' };
  const message = String(a.message ?? '');
  if (!message.trim()) return { output: 'Message is empty.' };
  if (isSilenceNote(message)) return { output: 'Not sent: that is a note about staying silent, not a message. If there is nothing to send, call stay_silent.', endTurn: false };
  await ctx.enqueueBotMessage(ctx.botId, target.id, message, reportingHome ? ctx.depth : ctx.depth + 1);
  return { output: `Sent to ${target.name}. Their reply will come back to you as a message.`, summary: `Messaged ${target.name}` };
}

// ---------- never ask the user for website passwords ----------

/** A password or PIN field. On its own that's fine (DB_PASSWORD, an SMTP or app password). */
const PASSWORD_FIELD = /pass(word|wd|code|phrase)?\b|\bpin\b|PASSWORD|PASSWD/i;
/** A username or email field. */
const USER_FIELD = /user ?name|e-?mail|\blogin\b|USERNAME|EMAIL|LOGIN/i;
/** Wording about signing in to a website. */
const SIGN_IN_WORDS = /\b(sign[- ]?in|log[- ]?in|website)\b/i;

/** A website sign-in (username + password, or a password "to sign in"): that's what saved logins are for. */
export function isWebsiteSignIn(service: string, reason: string, fields: { name?: unknown; label?: unknown }[]): boolean {
  const text = (f: { name?: unknown; label?: unknown }) => `${f?.name ?? ''} ${f?.label ?? ''}`;
  if (!fields.some((f) => PASSWORD_FIELD.test(text(f)))) return false;
  return fields.some((f) => USER_FIELD.test(text(f))) || SIGN_IN_WORDS.test(`${service} ${reason}`);
}
/** A password, key or token typed into a plain question card. */
const SECRET_IN_QUESTION = /\b(pass(word|wd|code|phrase)|api[ _-]?key|secret[ _-]?key|access[ _-]?token|auth[ _-]?token|private[ _-]?key|2fa|otp|one[- ]time code|credentials?)\b/i;

/**
 * What to tell a Bot that asked the user for a website login: the logins already saved, and how to use
 * them. Website passwords are typed by fill_saved_login, never collected in the chat.
 */
async function useSavedLoginsNote(ctx: ToolCtx, what: string): Promise<string> {
  const saved = await loginPromptLines(ctx.userId, ctx.botId);
  const how = 'Open the site\'s sign-in page with open_browser, click the username field and call fill_saved_login (field "username_and_password", submit true; then "2fa_code" if asked). '
    + 'For "Sign in with Google" (or Microsoft, Apple…), click that button first: the saved login for accounts.google.com (google.com) is used on Google\'s page.';
  return saved
    ? `Not shown: ${what}. The user's website logins are already saved, and you must use them instead of asking:\n${saved}\n${how} If none of these fits the site, say which site needs a login and ask the user to add it in Settings → Website logins.`
    : `Not shown: ${what}. Website passwords are never collected in the chat. Tell the user which site needs a login and ask them to add it in Settings → Website logins, then sign in with fill_saved_login.`;
}

export const TOOLS: ToolDef[] = [
  {
    name: 'computer_screenshot',
    description: "Take a screenshot of the computer screen (a Linux desktop your team of Bots shares; you have it to yourself while you work on it). Use this before acting on the screen.",
    parameters: obj({}),
    activity: 'on_its_computer',
    label: 'Looking at the screen',
    impl: async (_a, ctx) => shot(ctx, 'Current screen.'),
  },
  {
    name: 'computer_click',
    description: 'Click at pixel coordinates on your screen. Returns a fresh screenshot.',
    parameters: obj({ x: { type: 'integer' }, y: { type: 'integer' }, button: { type: 'string', enum: ['left', 'right', 'middle'] }, double: { type: 'boolean' } }, ['x', 'y']),
    activity: 'on_its_computer',
    label: 'Clicking on screen',
    impl: async (a, ctx) => {
      await onScreen(ctx, (c, s) => orgo.click(c, s, { x: a.x, y: a.y, button: a.button ?? 'left', double: !!a.double }));
      return shot(ctx, `Clicked (${a.x}, ${a.y}).`);
    },
  },
  {
    name: 'computer_type',
    description: 'Type text into the focused element on your screen. Returns a fresh screenshot. To type a saved key or a detail the user kept private, write its name as $NAME (e.g. "$GMAIL_PASSWORD"); the real value is typed but never shown to you.',
    parameters: obj({ text: { type: 'string' } }, ['text']),
    activity: 'on_its_computer',
    label: 'Typing',
    impl: async (a, ctx) => {
      const { text, used } = fillSecrets(String(a.text), await secretValues(ctx.userId, ctx.botId));
      for (let i = 0; i < text.length; i += 1500) await onScreen(ctx, (c, s) => orgo.type(c, s, text.slice(i, i + 1500)));
      return shot(ctx, used.length ? `Typed it, with ${used.map((n) => '$' + n).join(', ')} filled in.` : `Typed ${text.length} characters.`);
    },
  },
  {
    name: 'computer_key',
    description: 'Press a key or key combination using X11 keysym names joined by "+", e.g. "Return", "ctrl+l", "ctrl+shift+t", "BackSpace", "Escape", "Page_Down".',
    parameters: obj({ keys: { type: 'string' } }, ['keys']),
    activity: 'on_its_computer',
    label: 'Pressing keys',
    impl: async (a, ctx) => {
      const keys = String(a.keys).split('+').map((k) => (k.length === 1 ? k.toLowerCase() : k)).join('+');
      await onScreen(ctx, (c, s) => orgo.key(c, s, keys));
      return shot(ctx, `Pressed ${keys}.`);
    },
  },
  {
    name: 'computer_scroll',
    description: 'Scroll the mouse wheel at a position on your screen.',
    parameters: obj({ x: { type: 'integer' }, y: { type: 'integer' }, direction: { type: 'string', enum: ['up', 'down'] }, amount: { type: 'integer' } }, ['x', 'y', 'direction']),
    activity: 'on_its_computer',
    label: 'Scrolling',
    impl: async (a, ctx) => {
      await onScreen(ctx, (c, s) => orgo.scroll(c, s, { x: a.x, y: a.y, direction: a.direction, amount: a.amount ?? 3 }));
      return shot(ctx, `Scrolled ${a.direction}.`);
    },
  },
  {
    name: 'computer_drag',
    description: 'Drag with the left mouse button from one point to another on your screen.',
    parameters: obj({ start_x: { type: 'integer' }, start_y: { type: 'integer' }, end_x: { type: 'integer' }, end_y: { type: 'integer' } }, ['start_x', 'start_y', 'end_x', 'end_y']),
    activity: 'on_its_computer',
    label: 'Dragging',
    impl: async (a, ctx) => {
      await onScreen(ctx, (c, s) => orgo.drag(c, s, a));
      return shot(ctx, 'Dragged.');
    },
  },
  {
    name: 'open_browser',
    description: 'Open a URL in a Chrome window on your screen (your own logged-in browser profile persists between uses). Returns a screenshot.',
    parameters: obj({ url: { type: 'string' } }, ['url']),
    activity: 'browsing_web',
    label: 'Browsing a site',
    impl: async (a, ctx) => {
      await onScreen(ctx, (c, s) => orgo.bash(c, s, chromeScript(ctx.botId, s, String(a.url)) + 'echo ok', 40));
      return shot(ctx, `Opened ${a.url}.`);
    },
  },
  {
    name: 'save_file',
    description: "Save a deliverable (report, notes, CSV, code, markdown) to your Library so the user can open and download it. Saved under /root/teammates/files/<your id>/ on your computer.",
    parameters: obj({ filename: { type: 'string', description: 'e.g. briefing-2026-11-09.md' }, content: { type: 'string' } }, ['filename', 'content']),
    activity: 'drafting_file',
    label: 'Saving notes',
    impl: async (a, ctx) => {
      const name = String(a.filename).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'file.txt';
      const dir = `${BOX_ROOT}/files/${await resourceBotId(ctx.botId)}`;
      try {
        await onScreen(ctx, (c) => orgo.writeFile(c, `${dir}/${name}`, Buffer.from(String(a.content), 'utf8')), false);
      } catch (e: any) {
        return { output: JSON.stringify({ ok: false, error: `Couldn't save the file: ${String(e?.message ?? e).slice(0, 300)}` }), summary: 'Save failed' };
      }
      return { output: JSON.stringify({ ok: true, path: `${dir}/${name}` }), summary: `Saved ${name}` };
    },
  },
  {
    name: 'save_skill',
    description: 'Save (or update, matched by name) one of your skills: a reusable step-by-step procedure for a task the user taught you or asked you to remember how to do. Skills are shown to you in every conversation.',
    parameters: obj({
      name: { type: 'string', description: 'Short task name, e.g. "Weekly expense report"' },
      description: { type: 'string', description: 'One line: when to use it' },
      body: { type: 'string', description: 'The procedure in markdown: numbered steps, what to check, how to know it worked' },
    }, ['name', 'body']),
    activity: 'remembering',
    label: 'Saving a skill',
    impl: async (a, ctx) => {
      const name = String(a.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
      const body = String(a.body ?? '').trim().slice(0, 20000);
      const description = String(a.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
      if (!name || !body) return { output: JSON.stringify({ ok: false, error: 'name and body are required' }), summary: 'Skill not saved' };
      const owner = await memoryOwnerId(ctx.botId);
      const cur = await db.prepare('SELECT id FROM skills WHERE bot_id=? AND lower(name)=lower(?)').get(owner, name) as any;
      if (cur) await db.prepare('UPDATE skills SET name=?, body=?, description=?, updated_at=? WHERE id=?').run(name, body, description, now(), cur.id);
      else await db.prepare('INSERT INTO skills(id,bot_id,name,body,description,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(newId('skl'), owner, name, body, description, now(), now());
      hub.emit(ctx.userId, { type: 'memories', botId: owner }); // settings reload skills on this too
      return { output: JSON.stringify({ ok: true, updated: !!cur }), summary: `${cur ? 'Updated' : 'Saved'} skill “${name}”` };
    },
  },
  {
    name: 'fill_saved_login',
    description:
      "Sign in to a website with a login the user saved for it in Settings → Website logins. You never see the username or password: " +
      "click the field first (or let the page focus it), then call this and the app types the value for you. It only types when your Chrome " +
      "(opened with open_browser) is the active window and its current page is on the saved website. field: \"username\", \"password\", " +
      "\"username_and_password\" (types the username, Tab, then the password) or \"2fa_code\" (a fresh one-time code, if the user saved a 2FA key). " +
      "Set submit to press Enter afterwards. Pass login (the label) only if the user saved more than one login for the site.",
    parameters: obj({
      field: { type: 'string', enum: ['username', 'password', 'username_and_password', '2fa_code'] },
      submit: { type: 'boolean', description: 'Press Enter after typing' },
      login: { type: 'string', description: 'Label of the saved login, when there are several for this site' },
    }, ['field']),
    activity: 'on_its_computer',
    label: 'Signing in',
    impl: async (a, ctx) => {
      const fail = (error: string) => ({ output: JSON.stringify({ ok: false, error }), summary: 'Didn’t sign in' });
      const port = devtoolsPort(ctx.botId);
      // Where is the browser, and is it the focused window? (DevTools lists the most recently active tab first.)
      const probe = await onScreen(ctx, (c, s) => {
        const display = s === 'default' ? ':99' : `:${s.replace('screen-', '')}`;
        return orgo.bash(c, s, `export DISPLAY=${display}; w=$(xdotool getactivewindow 2>/dev/null); [ -n "$w" ] && { xprop -id "$w" WM_CLASS 2>/dev/null; xdotool getwindowname "$w" 2>/dev/null; } | tr '\\n' ' '; echo '---'; curl -s -m 3 http://127.0.0.1:${port}/json/list`, 20);
      });
      const [klass, json] = String(probe.output ?? '').split('---');
      if (!/chrom/i.test(klass ?? '')) return fail('Your Chrome window isn’t the active window. Click into the sign-in form in Chrome first.');
      let tabs: any[] = [];
      try { tabs = JSON.parse((json ?? '').trim()); } catch { tabs = []; }
      const page = tabs.find((t) => t?.type === 'page' && /^https?:/.test(String(t.url ?? '')));
      if (!page) return fail('Couldn’t read the page address. Open the sign-in page with open_browser first (this restarts Chrome with what saved logins need), then try again.');
      let host = '';
      let protocol = '';
      try { const u = new URL(page.url); host = u.hostname; protocol = u.protocol; } catch { return fail('Couldn’t read the page address.'); }
      if (protocol !== 'https:' && !/^(localhost|127\.0\.0\.1)$/.test(host)) return fail(`The page isn’t using HTTPS (${host}). Saved logins are only typed on secure pages.`);
      const { login, candidates } = await loginForHost(ctx.userId, ctx.botId, host, { label: a.login ? String(a.login) : undefined });
      if (!login) {
        if (candidates.length) return fail(`No saved login named “${a.login}” for ${host}. Saved: ${candidates.map((x) => x.label || x.site).join(', ')}.`);
        return fail(`There’s no saved login for ${host}. If the user expects one, ask them to add it in Settings → Website logins (check the site address matches).`);
      }
      const field = String(a.field);
      let text: string;
      if (field === 'username') text = login.username;
      else if (field === 'password') text = login.password;
      else if (field === 'username_and_password') text = '';
      else if (field === '2fa_code') {
        if (!login.totp) return fail(`No 2FA key is saved for ${login.info.site}. Ask the user for the code (or to add the 2FA key to the saved login).`);
        text = totpCode(login.totp);
      } else return fail('Unknown field');

      await onScreen(ctx, async (c, s) => {
        if (field === 'username_and_password') {
          await orgo.type(c, s, login.username);
          await orgo.key(c, s, 'Tab');
          await orgo.type(c, s, login.password);
        } else {
          await orgo.type(c, s, text);
        }
        if (a.submit) await orgo.key(c, s, 'Return');
      });
      await markLoginUsed(login.info.id);
      const what = field === 'username_and_password' ? 'username and password' : field === '2fa_code' ? '2FA code' : field;
      return shot(ctx, `Typed the saved ${what} for ${login.info.site}${login.info.label ? ` (${login.info.label})` : ''}${a.submit ? ' and pressed Enter' : ''}.`);
    },
  },
  {
    name: 'copy_attachment_to_computer',
    description: 'Copy a file the user attached in chat onto your computer, into /root/teammates/inbox/, so you can open or process it with your other tools. Pass the id shown in the attachment note.',
    parameters: obj({ id: { type: 'string', description: 'Attachment id, e.g. att_...' } }, ['id']),
    activity: 'running_commands',
    label: 'Copying a file to the computer',
    impl: async (a, ctx) => {
      const att = await getAttachment(ctx.userId, String(a.id));
      const fileBot = await resourceBotId(ctx.botId);
      if (!att || (att.botId !== ctx.botId && att.botId !== fileBot)) return { output: JSON.stringify({ ok: false, error: 'No attachment with that id in this chat.' }), summary: 'Attachment not found' };
      const dir = `${BOX_ROOT}/inbox`;
      const name = safeName(att.name);
      let data: Buffer;
      try { data = await readAttachment(att); } catch {
        return { output: JSON.stringify({ ok: false, error: 'The uploaded file is no longer stored on the server. Ask the user to attach it again.' }), summary: 'Attachment missing' };
      }
      try {
        const { bytes } = await onScreen(ctx, (c) => orgo.writeFile(c, `${dir}/${name}`, data), false);
        return { output: JSON.stringify({ ok: true, path: `${dir}/${name}`, bytes }), summary: `Copied ${name}` };
      } catch (e: any) {
        return { output: JSON.stringify({ ok: false, error: `Couldn't copy the file: ${String(e?.message ?? e).slice(0, 300)}` }), summary: 'Copy failed' };
      }
    },
  },
  {
    name: 'shell',
    description: 'Run a bash command on your own Linux computer (as root). Use for files, scripts, CLIs and quick data work. Output is truncated to 20k characters.',
    parameters: obj({ command: { type: 'string' }, timeout_seconds: { type: 'integer' } }, ['command']),
    activity: 'running_commands',
    label: 'Running commands',
    impl: async (a, ctx) => {
      // Saved keys reach the command as $NAME variables and are masked in what comes back.
      const secrets = await secretValues(ctx.userId, ctx.botId);
      const command = String(a.command);
      const r = await onScreen(ctx, async (c, s) => {
        // Document tools install on first use on computers that predate them.
        if (NEEDS_DOCTOOLS.test(command)) {
          const tools = await ensureDocTools(c);
          if (!tools.ok) return { exit_code: 1, output: tools.message };
        }
        return orgo.bash(c, s, secretEnvPrefix(secrets) + command, Math.min(Math.max(a.timeout_seconds ?? 120, 1), 290));
      }, false);
      const out = maskSecrets(maskSecrets(r.output ?? '', secrets), await loginValues(ctx.userId, ctx.botId)).slice(-20000);
      return { output: JSON.stringify({ exit_code: r.exit_code, output: out }), summary: `exit ${r.exit_code}` };
    },
  },
  {
    name: 'view_image',
    description: 'Look at a picture on your computer yourself: a PNG/JPG/GIF/WEBP file, or one page of a PDF (give page). Use it for charts, photos, diagrams, screenshots and scanned pages in documents, where the text alone is not enough. To find the pictures in a PDF first, run `teammates-doc images FILE.pdf OUTDIR` in the shell.',
    parameters: obj({
      path: { type: 'string', description: 'Absolute path on your computer' },
      page: { type: 'integer', description: 'PDF page number, from 1 (PDFs only)' },
      question: { type: 'string', description: 'What you need to know from it, e.g. your grading criteria. Used when a vision model reads it for you.' },
    }, ['path']),
    activity: 'on_its_computer',
    label: 'Looking at a picture',
    impl: async (a, ctx) => {
      const filePath = String(a.path ?? '').trim();
      if (!filePath.startsWith('/')) return { output: JSON.stringify({ ok: false, error: 'Give the absolute path of the file on your computer.' }), summary: 'No picture' };
      const page = Number.isFinite(Number(a.page)) ? Number(a.page) : 1;
      const r = await onScreen(ctx, (c) => viewImageOnComputer(c, filePath, page), false);
      if (!r.ok) return { output: JSON.stringify({ ok: false, error: r.error }), summary: 'Could not open the picture' };
      const what = r.pages ? `Page ${page} of ${r.pages} of ${filePath}` : filePath;
      if (ctx.vision === false) {
        // This Bot's model can't see images: a model that can reads it and describes it in full.
        const read = await readImageForBot(ctx.userId, ctx.botId, r.dataUrl, typeof a.question === 'string' ? a.question : undefined);
        if (read.ok) {
          return {
            output: `${what}, read for you by ${read.model} (${read.via}) because your model can't see images. Its full description:\n\n${read.text}\n\nJudge from this description; it lists every shape, arrow and label it could see.`,
            summary: `Read by ${read.model}`,
          };
        }
        return {
          output: `${what} opened, but your model can't see images and ${read.error} Don't describe or score what you didn't see: use the OCR text (teammates-doc text, or index.json from teammates-doc images), and say plainly which items you couldn't check visually.`,
          summary: 'No model could see the picture',
        };
      }
      return {
        output: [
          { type: 'input_text', text: `${what}, shown at ${r.width}x${r.height}px. (If no picture reaches you, call view_image again with the same path: a model that can see will read it for you.)` },
          { type: 'input_image', image_url: r.dataUrl, detail: 'high' },
        ],
        summary: r.pages ? `Looked at page ${page}` : 'Looked at a picture',
      };
    },
  },
  {
    name: 'remember',
    description: 'Save a durable memory about the user, their preferences, or your job, so you remember it in future conversations.',
    parameters: obj({ text: { type: 'string' } }, ['text']),
    activity: 'remembering',
    label: 'Saving notes',
    impl: async (a, ctx) => {
      await db.prepare('INSERT INTO memories(id,bot_id,text,created_at) VALUES (?,?,?,?)').run(newId('mem'), await memoryOwnerId(ctx.botId), String(a.text), now());
      return { output: 'Saved to memory.', summary: 'Saved a memory' };
    },
  },
  {
    name: 'recall',
    description: 'Search your saved memories.',
    parameters: obj({ query: { type: 'string' } }, ['query']),
    activity: 'remembering',
    label: 'Searching memory',
    impl: async (a, ctx) => {
      const words = String(a.query).toLowerCase().split(/\W+/).filter((w) => w.length > 2);
      const all = await db.prepare('SELECT text, created_at FROM memories WHERE bot_id=? ORDER BY created_at DESC').all(await memoryOwnerId(ctx.botId)) as any[];
      const hits = all.filter((m) => !words.length || words.some((w) => m.text.toLowerCase().includes(w))).slice(0, 20);
      return { output: JSON.stringify(hits.map((h) => h.text)) };
    },
  },
  {
    name: 'create_routine',
    description: 'Create a recurring routine you will run on a schedule. `schedule` is a 5-field cron expression (minute hour day-of-month month day-of-week), e.g. "0 8 * * 1-5" for weekdays at 8:00. `prompt` is the instruction you will follow each time it runs.',
    parameters: obj({ name: { type: 'string' }, prompt: { type: 'string' }, schedule: { type: 'string' }, timezone: { type: 'string', description: 'IANA timezone, e.g. America/New_York' } }, ['name', 'prompt', 'schedule']),
    activity: 'working',
    label: 'Setting up a routine',
    impl: async (a, ctx) => {
      try { new Cron(a.schedule, { paused: true, timezone: a.timezone || 'UTC' }); } catch (e: any) { return { output: `Invalid schedule: ${e.message}` }; }
      const id = newId('rt');
      await db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES (?,?,?,?,?,?,1,?)').run(id, ctx.botId, a.name, a.prompt, a.schedule, a.timezone || 'UTC', now());
      const r = toRoutine(await db.prepare('SELECT * FROM routines WHERE id=?').get(id));
      await scheduleRoutine(r);
      await appendRow(ctx.botId, 'event', { type: 'event', event: 'routine-created', text: `Routine created: ${a.name} · ${describeCron(a.schedule)}`, ref: id });
      hub.emit(ctx.userId, { type: 'routines', botId: ctx.botId });
      return { output: JSON.stringify({ ok: true, routine: r }), summary: `Created routine ${a.name}` };
    },
  },
  {
    name: 'list_event_triggers',
    description: 'List the event triggers a connected app offers (e.g. new email, new Slack message, new GitHub PR), with each trigger\'s config fields. Use before create_event_routine.',
    parameters: obj({ toolkit: { type: 'string', description: 'Composio toolkit slug, e.g. gmail, slack, github, googlecalendar' } }, ['toolkit']),
    activity: 'connecting_service',
    label: 'Using a connected app',
    impl: async (a) => ({ output: JSON.stringify(await listTriggerTypes(String(a.toolkit).toLowerCase())) }),
  },
  {
    name: 'create_event_routine',
    description: 'Create a routine that runs whenever an event happens in a connected app (instead of on a schedule). `trigger_slug` comes from list_event_triggers; `config_json` is a JSON object string with that trigger\'s config fields (use "{}" if none). `prompt` is what you will do each time, given the event payload.',
    parameters: obj({ name: { type: 'string' }, prompt: { type: 'string' }, trigger_slug: { type: 'string' }, config_json: { type: 'string' } }, ['name', 'prompt', 'trigger_slug']),
    activity: 'working',
    label: 'Setting up a routine',
    impl: async (a, ctx) => {
      let config: Record<string, unknown> = {};
      try { config = a.config_json ? JSON.parse(a.config_json) : {}; } catch { return { output: 'config_json must be a JSON object string.' }; }
      try {
        const r = await createEventRoutine(ctx.userId, ctx.botId, { name: a.name, prompt: a.prompt, trigger_slug: a.trigger_slug, config });
        await appendRow(ctx.botId, 'event', { type: 'event', event: 'routine-created', text: `Routine created: ${a.name} · ${describeEvent(`event:${String(a.trigger_slug).toUpperCase()}`)}`, ref: r.id });
        hub.emit(ctx.userId, { type: 'routines', botId: ctx.botId });
        return { output: JSON.stringify({ ok: true, routine_id: r.id }), summary: `Created event routine ${a.name}` };
      } catch (e: any) {
        return { output: `Could not create the trigger: ${e?.message ?? e}. If the app isn't connected, call request_app_connection first.` };
      }
    },
  },
  {
    name: 'react',
    description: "React to the user's latest message with one emoji, like a person would in a chat (e.g. 👍 to a plan, ❤️ to thanks, 🎉 to good news, 😂 to a joke, 🙏 to a favour). Use it now and then when it fits, not on every message; it is not a reply, so still answer if there is something to say. Reacting again replaces your earlier reaction.",
    parameters: obj({ emoji: { type: 'string', description: 'A single emoji' } }, ['emoji']),
    activity: 'working',
    label: 'Reacting',
    impl: async (a, ctx) => {
      const emoji = String(a.emoji ?? '').trim();
      if (!isEmoji(emoji)) return { output: 'Use a single emoji, e.g. 👍.' };
      const seq = await latestUserMessage(ctx.botId);
      if (seq === null) return { output: 'There is no message from the user here to react to.' };
      const bot = await getBotRow(ctx.botId);
      if (!(await setBotReaction(ctx.botId, seq, { id: ctx.botId, name: bot?.name ?? 'Bot' }, emoji))) return { output: 'Could not react to that message.' };
      return { output: `Reacted ${emoji}.`, summary: `Reacted ${emoji}` };
    },
  },
  {
    name: 'stay_silent',
    description: 'End this turn without sending the user anything. Use during check-ins, routines or bot-to-bot exchanges when there is nothing worth telling the user. This is the only way to stay silent: never write a note such as "[Stay silent; no reply sent.]" or "(no reply)" as your reply.',
    parameters: obj({ reason: { type: 'string' } }),
    activity: 'working',
    label: 'Finishing up',
    impl: async () => ({ output: 'OK, staying silent. End your turn now without writing a reply.', endTurn: true, summary: 'Stayed silent' }),
  },
  {
    name: 'set_checkins',
    description: "Turn proactive check-ins on or off and set when they happen (only the primary Bot does check-ins). times are local 24h 'HH:MM' strings; timezone is IANA (e.g. America/Los_Angeles). Ask the user for their timezone if you don't know it.",
    parameters: obj({ enabled: { type: 'boolean' }, times: { type: 'array', items: { type: 'string' } }, timezone: { type: 'string' } }, ['enabled']),
    activity: 'working',
    label: 'Updating check-ins',
    impl: async (a, ctx) => {
      try {
        const r = await setCheckins(ctx.userId, { enabled: !!a.enabled, times: a.times, timezone: a.timezone });
        return { output: JSON.stringify({ ok: true, ...r }), summary: r.enabled ? `Check-ins at ${r.times.join(', ')} ${r.timezone}` : 'Check-ins off' };
      } catch (e: any) {
        return { output: `Could not update check-ins: ${e?.message ?? e}` };
      }
    },
  },
  {
    name: 'list_routines',
    description: 'List your routines.',
    parameters: obj({}),
    activity: 'working',
    label: 'Checking routines',
    impl: async (_a, ctx) => ({ output: JSON.stringify(await listRoutines(ctx.botId)) }),
  },
  {
    name: 'update_routine',
    description: 'Change or pause one of your routines.',
    parameters: obj({ routine_id: { type: 'string' }, name: { type: 'string' }, prompt: { type: 'string' }, schedule: { type: 'string' }, timezone: { type: 'string' }, enabled: { type: 'boolean' } }, ['routine_id']),
    activity: 'working',
    label: 'Updating a routine',
    impl: async (a, ctx) => {
      const cur = await db.prepare('SELECT * FROM routines WHERE id=? AND bot_id=?').get(a.routine_id, ctx.botId) as any;
      if (!cur) return { output: 'No such routine.' };
      const next = { ...cur, name: a.name ?? cur.name, prompt: a.prompt ?? cur.prompt, schedule: a.schedule ?? cur.schedule, timezone: a.timezone ?? cur.timezone, enabled: a.enabled === undefined ? cur.enabled : a.enabled ? 1 : 0 };
      try { new Cron(next.schedule, { paused: true, timezone: next.timezone }); } catch (e: any) { return { output: `Invalid schedule: ${e.message}` }; }
      await db.prepare('UPDATE routines SET name=?,prompt=?,schedule=?,timezone=?,enabled=? WHERE id=?').run(next.name, next.prompt, next.schedule, next.timezone, next.enabled, cur.id);
      const r = toRoutine(await db.prepare('SELECT * FROM routines WHERE id=?').get(cur.id));
      r.enabled ? (await scheduleRoutine(r)) : (await unscheduleRoutine(r.id));
      await appendRow(ctx.botId, 'event', { type: 'event', event: 'routine-updated', text: `Routine updated: ${r.name} · ${r.enabled ? r.description : 'Paused'}`, ref: r.id });
      hub.emit(ctx.userId, { type: 'routines', botId: ctx.botId });
      return { output: JSON.stringify({ ok: true, routine: r }) };
    },
  },
  {
    name: 'delete_routine',
    description: 'Delete one of your routines.',
    parameters: obj({ routine_id: { type: 'string' } }, ['routine_id']),
    activity: 'working',
    label: 'Removing a routine',
    impl: async (a, ctx) => {
      await unscheduleRoutine(a.routine_id);
      await deleteEventTrigger(a.routine_id);
      await db.prepare('DELETE FROM routines WHERE id=? AND bot_id=?').run(a.routine_id, ctx.botId);
      hub.emit(ctx.userId, { type: 'routines', botId: ctx.botId });
      return { output: 'Deleted.' };
    },
  },
  {
    name: 'create_task',
    description: 'Track a piece of work the user asked for as a task (use one per request when asked for several things at once).',
    parameters: obj({ title: { type: 'string' } }, ['title']),
    activity: 'working',
    label: 'Making a task',
    impl: async (a, ctx) => {
      const id = newId('task');
      await db.prepare("INSERT INTO tasks(id,bot_id,title,state,created_at,updated_at) VALUES (?,?,?,'working',?,?)").run(id, ctx.botId, a.title, now(), now());
      hub.emit(ctx.userId, { type: 'tasks', botId: ctx.botId });
      return { output: JSON.stringify({ task_id: id }) };
    },
  },
  {
    name: 'update_task',
    description: 'Update a task: state is working, needs_input, or done.',
    parameters: obj({ task_id: { type: 'string' }, state: { type: 'string', enum: ['working', 'needs_input', 'done'] }, note: { type: 'string' } }, ['task_id', 'state']),
    activity: 'working',
    label: 'Updating a task',
    impl: async (a, ctx) => {
      await db.prepare('UPDATE tasks SET state=?, note=COALESCE(?, note), updated_at=? WHERE id=? AND bot_id=?').run(a.state, a.note ?? null, now(), a.task_id, ctx.botId);
      hub.emit(ctx.userId, { type: 'tasks', botId: ctx.botId });
      return { output: 'Updated.' };
    },
  },
  {
    name: 'send_to_bot',
    description: "Send a message to another Bot on the user's team (by name or id) to delegate work or ask a question. Their reply will arrive later as a new message to you. Do not use this for a group chat.",
    parameters: obj({ bot_name: { type: 'string' }, message: { type: 'string' } }, ['bot_name', 'message']),
    activity: 'messaging_named',
    label: 'Messaging a Bot',
    impl: async (a, ctx) => await sendToBot(a, ctx),
  },
  {
    name: 'spawn_subagent',
    description: 'Start a temporary helper for one separable part of the task you are already doing, so you can both work at once (for example you upload an approved report while the helper fixes a different file). It is not a new Bot and it does not appear in the sidebar. It uses this account\'s connected apps and files, messages the result back to you, and is removed when it finishes, fails, or is stopped. Use send_to_bot instead when another Bot\'s job is the right owner of the work. Do not use this for a single short step. If you already have 4 helpers, do that part yourself.',
    parameters: obj({ goal: { type: 'string', description: 'Self-contained part of your current task, with everything the helper needs' }, label: { type: 'string', description: 'Short name, e.g. "WFH signatory"' } }, ['goal']),
    activity: 'messaging_named',
    label: 'Starting a helper',
    impl: async (a, ctx) => {
      if ((await childHelper(ctx.botId))) return { output: 'Subagents cannot start more subagents. Do this part yourself.' };
      try {
        const sub = await createSubagent(ctx.botId, String(a.goal), a.label);
        await noteHelperStarted(ctx.botId, sub);
        await ctx.enqueueBotMessage(ctx.botId, sub.id, String(a.goal), ctx.depth);
        return { output: JSON.stringify({ ok: true, subagent_id: sub.id, name: sub.name, note: 'Temporary helper. It reports back to you in this chat, then it is removed. Keep working on the rest of the task.' }), summary: `Started ${sub.name}` };
      } catch (e: any) {
        const msg = String(e?.message ?? e);
        return { output: msg.includes('yourself') ? msg : `${msg} Do this part yourself.` };
      }
    },
  },
  {
    name: 'list_subagents',
    description: 'List your subagents with their status and latest message.',
    parameters: obj({}),
    activity: 'working',
    label: 'Checking on helpers',
    impl: async (_a, ctx) => ({ output: JSON.stringify(await listSubagents(ctx.botId)) }),
  },
  {
    name: 'message_subagent',
    description: 'Send a follow-up instruction to one of your subagents.',
    parameters: obj({ subagent_id: { type: 'string' }, message: { type: 'string' } }, ['subagent_id', 'message']),
    activity: 'messaging_named',
    label: 'Checking with a helper',
    impl: async (a, ctx) => {
      const sub = await db.prepare('SELECT id FROM bots WHERE id=? AND parent_bot_id=?').get(a.subagent_id, ctx.botId) as any;
      if (!sub) return { output: 'No such subagent.' };
      await ctx.enqueueBotMessage(ctx.botId, sub.id, String(a.message), ctx.depth);
      return { output: 'Sent.' };
    },
  },
  {
    name: 'stop_subagent',
    description: 'Stop and remove one of your subagents (do this once you have its result).',
    parameters: obj({ subagent_id: { type: 'string' } }, ['subagent_id']),
    activity: 'working',
    label: 'Wrapping up a helper',
    impl: async (a, ctx) => {
      const id = String(a.subagent_id);
      const helper = await childHelper(id);
      if (!helper || helper.parent_bot_id !== ctx.botId) return { output: 'No such subagent.' };
      const { interrupt } = await import('./loop.js');
      interrupt(id);
      await setHelperStatus(helper, `${helperKindLabel(helper)} stopped: ${helperTitle(helper)}`);
      return { output: (await deleteSubagent(ctx.botId, id)) ? 'Stopped and removed.' : 'No such subagent.' };
    },
  },
  {
    name: 'create_group',
    description: "Create a group chat between the user and several Bots on the team (by name). It appears in the user's sidebar; when the user posts there, the relevant Bots answer.",
    parameters: obj({ name: { type: 'string' }, bot_names: { type: 'array', items: { type: 'string' } } }, ['name', 'bot_names']),
    activity: 'working',
    label: 'Setting up a group',
    impl: async (a, ctx) => {
      const ids: string[] = [];
      const missing: string[] = [];
      for (const n of (a.bot_names ?? []) as string[]) {
        const b = await botByName(ctx.userId, n);
        if (b && b.kind !== 'room') ids.push(b.id); else missing.push(n);
      }
      if (ids.length < 2) return { output: `A group needs at least 2 Bots. Not found: ${missing.join(', ') || 'none'}.` };
      const id = await createRoom(ctx.userId, String(a.name), [...new Set(ids)]);
      await appendRow(id, 'event', { type: 'event', event: 'bot-message', text: `Group created with ${(a.bot_names as string[]).filter((n) => !missing.includes(n)).join(', ')}` });
      return { output: JSON.stringify({ ok: true, group_id: id, missing }), summary: `Created group ${a.name}` };
    },
  },
  {
    name: 'create_bot',
    description: "Create a new Bot on the user's team: its own chat in the sidebar, job, instructions and skills. Use it when the user asks you to make a Bot (or agrees to one you suggested). Ask about anything important you don't know first (what it should do, what it must never do). Give it one clear job. Its instructions are its standing orders: write them in the second person (\"You…\"), with its goals, how to work, its tone, and anti-jobs (what it must never do).",
    parameters: obj({
      name: { type: 'string', description: 'Short first name, e.g. "Fern"' },
      job: { type: 'string', description: 'Its job title in a few words, e.g. "Facebook Page Manager"' },
      description: { type: 'string', description: 'One or two sentences the user sees: what it does' },
      instructions: { type: 'string', description: 'Its standing instructions (markdown)' },
      skills: {
        type: 'array',
        description: 'Optional step-by-step procedures it should know from the start',
        items: obj({ name: { type: 'string' }, description: { type: 'string' }, body: { type: 'string' } }, ['name', 'body']),
      },
      avatar_shape: { type: 'string', enum: SHAPES, description: 'Optional look' },
      avatar_color: { type: 'string', enum: COLORS, description: 'Optional colour' },
      intro_message: { type: 'string', description: 'Optional first message the new Bot posts in its chat to greet the user (written as the new Bot)' },
    }, ['name', 'job', 'instructions']),
    activity: 'working',
    label: 'Creating a Bot',
    impl: async (a, ctx) => {
      const name = String(a.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
      if (!name) return { output: JSON.stringify({ ok: false, error: 'name is required' }) };
      if ((await botByName(ctx.userId, name))) return { output: JSON.stringify({ ok: false, error: `There is already a Bot called ${name}. Pick another name, or use update_bot to change it.` }) };
      if ((await botCount(ctx.userId)) >= MAX_BOTS) return { output: JSON.stringify({ ok: false, error: `The team already has ${MAX_BOTS} Bots, the most allowed. Ask the user to remove one first.` }) };
      const job = String(a.job ?? '').trim().slice(0, 80);
      const description = String(a.description ?? '').trim().slice(0, 500);
      const bot = await createBot(ctx.userId, {
              name, label: job, description,
              instructions: String(a.instructions ?? '').trim().slice(0, 20000),
              avatarShape: a.avatar_shape, avatarColor: a.avatar_color,
            });
      const skills = await saveSkills(bot.id, a.skills);
      const creator = await getBotName(ctx.botId);
      await appendRow(bot.id, 'event', { type: 'event', event: 'bot-message', text: `Created by ${creator}` });
      const intro = String(a.intro_message ?? '').trim().slice(0, 2000);
      if (intro) await appendRow(bot.id, 'message', { type: 'message', role: 'assistant', text: intro });
      await appendRow(ctx.botId, 'card', { type: 'card', card: 'bot', action: 'created', botId: bot.id, name: bot.name, label: job, description, skills, status: 'done' });
      hub.emit(ctx.userId, { type: 'roster' });
      return { output: JSON.stringify({ ok: true, bot_id: bot.id, name: bot.name, skills_saved: skills.length }), summary: `Created ${bot.name}` };
    },
  },
  {
    name: 'update_bot',
    description: "Change another Bot on the team (found by name): its name, job, description or instructions, or add/update its skills. Use it when the user asks to change how a Bot works. Can't change you or group chats.",
    parameters: obj({
      bot_name: { type: 'string' },
      new_name: { type: 'string' },
      job: { type: 'string' },
      description: { type: 'string' },
      instructions: { type: 'string', description: 'Replaces its instructions entirely: include everything it should keep' },
      skills: { type: 'array', description: 'Skills to add or update (matched by name)', items: obj({ name: { type: 'string' }, description: { type: 'string' }, body: { type: 'string' } }, ['name', 'body']) },
    }, ['bot_name']),
    activity: 'working',
    label: 'Updating a Bot',
    impl: async (a, ctx) => {
      const b = await botByName(ctx.userId, String(a.bot_name ?? ''));
      if (!b || b.kind === 'room') return { output: JSON.stringify({ ok: false, error: `No Bot called ${a.bot_name}.` }) };
      if (b.id === ctx.botId) return { output: JSON.stringify({ ok: false, error: "You can't change yourself with update_bot." }) };
      const changed: string[] = [];
      const set = async (col: string, v: unknown, max: number, label: string) => {
        if (v === undefined || v === null) return;
        const val = String(v).trim().slice(0, max);
        if (col === 'name' && !val) return;
        await db.prepare(`UPDATE bots SET ${col}=?, updated_at=? WHERE id=?`).run(val, now(), b.id);
        changed.push(label);
      };
      if (a.new_name !== undefined) {
        const nn = String(a.new_name).replace(/\s+/g, ' ').trim();
        const clash = nn && (await botByName(ctx.userId, nn));
        if (clash && clash.id !== b.id) return { output: JSON.stringify({ ok: false, error: `There is already a Bot called ${nn}.` }) };
      }
      await set('name', a.new_name, 60, 'name');
      await set('label', a.job, 80, 'job');
      await set('description', a.description, 500, 'description');
      await set('instructions', a.instructions, 20000, 'instructions');
      const skills = await saveSkills(b.id, a.skills);
      if (skills.length) changed.push(`${skills.length} skill${skills.length === 1 ? '' : 's'}`);
      if (!changed.length) return { output: JSON.stringify({ ok: false, error: 'Nothing to change.' }) };
      const fresh = (await botByName(ctx.userId, String(a.new_name ?? '').trim() || b.name)) ?? b;
      await appendRow(b.id, 'event', { type: 'event', event: 'bot-message', text: `${await getBotName(ctx.botId)} changed this Bot's ${changed.join(', ')}` });
      await appendRow(ctx.botId, 'card', { type: 'card', card: 'bot', action: 'updated', botId: b.id, name: fresh.name, label: fresh.label ?? '', description: fresh.description ?? '', changed, skills, status: 'done' });
      hub.emit(ctx.userId, { type: 'roster' });
      if (skills.length) hub.emit(ctx.userId, { type: 'memories', botId: b.id });
      return { output: JSON.stringify({ ok: true, changed }), summary: `Updated ${fresh.name}` };
    },
  },
  {
    name: 'list_bots',
    description: "List the Bots on the user's team with their jobs, descriptions and skills, e.g. before creating one, to avoid duplicating a job.",
    parameters: obj({}, []),
    activity: 'working',
    label: 'Looking at the team',
    impl: async (_a, ctx) => {
      const bots = await db.prepare("SELECT id, name, label, description, is_primary FROM bots WHERE user_id=? AND COALESCE(kind,'agent')<>'room' AND COALESCE(hidden,0)=0 ORDER BY is_primary DESC, created_at").all(ctx.userId) as any[];
      const out = await Promise.all(bots.map(async (b) => ({
        name: b.name, job: b.label || undefined, description: b.description || undefined, primary: !!b.is_primary || undefined, you: b.id === ctx.botId || undefined,
        skills: (await db.prepare('SELECT name FROM skills WHERE bot_id=? ORDER BY name').all(b.id) as any[]).map((s) => s.name),
      })));
      return { output: JSON.stringify({ bots: out, limit: MAX_BOTS }) };
    },
  },
  {
    name: 'post_to_group',
    description: 'Post a message into a group chat you are a member of.',
    parameters: obj({ group_name: { type: 'string' }, text: { type: 'string' } }, ['group_name', 'text']),
    activity: 'messaging_named',
    label: 'Posting to the group',
    impl: async (a, ctx) => {
      const out = await postToRoom(ctx.botId, String(a.group_name), String(a.text));
      return { output: out, summary: `Posted to ${a.group_name}`, endTurn: out === 'Posted to the group.' };
    },
  },
  {
    name: 'ask_user',
    description: 'Ask the user a question on a card before continuing. Use options for choices. Use fields when they should type an answer (a name, a detail, or their own words instead of "Something else"). Ends your turn; their answer arrives as their next message.',
    parameters: obj({
      question: { type: 'string' },
      options: { type: 'array', items: { type: 'string' }, description: 'Lettered choices, up to 6.' },
      fields: {
        type: 'array',
        description: 'Text inputs on the card, up to 4. Use these instead of a choice named "Something else".',
        items: obj({ label: { type: 'string' }, placeholder: { type: 'string' } }, ['label']),
      },
    }, ['question']),
    activity: 'waiting_for_you',
    label: 'Waiting on you',
    impl: async (a, ctx) => {
      const options = (Array.isArray(a.options) ? a.options : []).map((o: unknown) => String(o).replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 6);
      const fields = normalizeQuestionFields(a.fields);
      if (!options.length && !fields.length) return { output: 'ask_user needs at least one option or one text field.' };
      // A question card shows what is typed in plain text: never use it for passwords, keys or codes.
      const asked = `${a.question ?? ''} ${fields.map((f) => `${f.label} ${f.placeholder ?? ''}`).join(' ')}`;
      if (fields.length && SECRET_IN_QUESTION.test(asked)) {
        return { output: `${await useSavedLoginsNote(ctx, 'ask_user can\'t ask for passwords, keys or codes')} For an API key or token that isn't saved, use request_secret.` };
      }
      // "Is Report Drafter done?" is a question for Report Drafter, not the user.
      const about = await askingUserAboutBot(ctx, String(a.question ?? ''), options);
      if (about) {
        return {
          output: `Don't ask the user this: it is about ${about}'s work, and ${about} knows. Ask ${about} with send_to_bot (if you haven't already), then end your turn with one short line to the user saying you're waiting on ${about}. Their reply comes to you as a new message, and you continue from there. Ask the user only for decisions that are theirs or for information only they have.`,
          summary: `Ask ${about} instead`,
        };
      }
      const dest = await relayTarget(ctx.botId);
      await appendRow(dest.botId, 'card', {
                type: 'card', card: 'question', question: String(a.question ?? ''), options, status: 'pending',
                ...(fields.length ? { fields } : {}),
                ...(dest.forBotId ? { forBotId: dest.forBotId } : {}),
              });
      return { output: 'Question shown to the user. Stop here and wait for their answer.', endTurn: true };
    },
  },
  {
    name: 'request_secret',
    description: 'Ask the user for API keys, tokens or passwords on a secure card (for example to set up an MCP server, a CLI or an API you are configuring). '
      + 'The user types them into the card; they go straight to the encrypted key vault and you never see them. Never ask for a key in the chat or in ask_user fields. '
      + 'Ends your turn. When saved, each key is set as $NAME in every shell command: configure the tool with it (an env var, or a config file written with printf \'%s\' "$NAME" > file), and never print it. '
      + 'Check the keys you already have first (listed in your instructions).',
    parameters: obj({
      service: { type: 'string', description: 'What the keys are for, e.g. "Brave Search API".' },
      reason: { type: 'string', description: 'One sentence on what you will do with them.' },
      fields: {
        type: 'array',
        description: 'The keys to ask for, 1 to 4.',
        items: obj({
          name: { type: 'string', description: 'Environment-variable name you will use, e.g. BRAVE_API_KEY.' },
          label: { type: 'string', description: 'What the user sees, e.g. "API key".' },
          placeholder: { type: 'string', description: 'Optional: the format, e.g. "sk-..." (never a real value).' },
          optional: { type: 'boolean' },
        }, ['name', 'label']),
      },
      help_url: { type: 'string', description: 'Optional https link to the page where the user gets the key.' },
      shared: { type: 'boolean', description: 'Offer it to all the user\'s Bots (default: only you).' },
    }, ['service', 'reason', 'fields']),
    activity: 'waiting_for_you',
    label: 'Waiting on you',
    impl: async (a, ctx) => {
      const service = String(a.service ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
      const reason = String(a.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
      if (!service || !reason) return { output: 'request_secret needs a service and a reason.' };
      const raw = (Array.isArray(a.fields) ? a.fields : []).slice(0, 4);
      if (!raw.length) return { output: 'request_secret needs at least one field.' };
      // Key cards are for API keys and tokens. A website's username and password go in Website logins.
      if (isWebsiteSignIn(service, reason, raw)) {
        return { output: await useSavedLoginsNote(ctx, 'request_secret is for API keys and tokens, not website usernames or passwords') };
      }
      const existing = new Map((await listSecrets(ctx.userId, ctx.botId)).map((s) => [s.name, s.hint]));
      const fields: SecretField[] = [];
      for (const f of raw) {
        const name = secretName(String(f?.name ?? ''));
        const bad = reservedSecretName(name);
        if (bad) return { output: `Can't use that name: ${bad}.` };
        if (fields.some((x) => x.name === name)) continue;
        const label = String(f?.label ?? '').replace(/\s+/g, ' ').trim().slice(0, 60) || name;
        const placeholder = String(f?.placeholder ?? '').trim().slice(0, 60);
        fields.push({ name, label, ...(placeholder ? { placeholder } : {}), ...(f?.optional ? { optional: true } : {}), ...(existing.has(name) ? { replaces: existing.get(name) } : {}) });
      }
      const helpUrl = /^https:\/\/[^\s]+$/i.test(String(a.help_url ?? '')) ? String(a.help_url).slice(0, 300) : undefined;
      const dest = await relayTarget(ctx.botId);
      await appendRow(dest.botId, 'card', {
        type: 'card', card: 'secret', service, reason, fields, shared: a.shared === true, status: 'pending',
        ...(helpUrl ? { helpUrl } : {}),
        ...(dest.forBotId ? { forBotId: dest.forBotId } : {}),
      });
      return { output: `Asked the user for ${fields.map((f) => '$' + f.name).join(', ')} on a secure card. Stop here; you will be told when they are saved.`, endTurn: true };
    },
  },
  {
    name: 'request_app_connection',
    description: 'Ask the user to connect an app (e.g. gmail, googlecalendar, slack, github, notion, linear) so you can use it. Use the Composio toolkit slug. Do not use this for Telegram: Telegram is built in (Settings → Telegram), not a Composio toolkit.',
    parameters: obj({ toolkit: { type: 'string' }, reason: { type: 'string' } }, ['toolkit', 'reason']),
    activity: 'connecting_service',
    label: 'Using a connected app',
    impl: async (a, ctx) => {
      const slug = String(a.toolkit).toLowerCase().replace(/[\s_-]+/g, '');
      if (slug === 'telegram' || slug === 'telegrambot') {
        return { output: 'Telegram is not a Composio toolkit. The user connects it in Settings → Telegram with a BotFather token, then links their chat. Use the Telegram status in your instructions; do not search the computer or Composio for it.' };
      }
      const info = await toolkitInfo(String(a.toolkit).toLowerCase());
      if (!info) return { output: `Unknown toolkit "${a.toolkit}". Use COMPOSIO_SEARCH_TOOLS to find the right toolkit slug.` };
      const dest = await relayTarget(ctx.botId);
      await appendRow(dest.botId, 'card', { type: 'card', card: 'connect', toolkit: info.slug, toolkitName: info.name, logo: info.logo, reason: a.reason, status: 'pending', ...(dest.forBotId ? { forBotId: dest.forBotId } : {}) });
      return { output: `Asked the user to connect ${info.name}. Stop here; you'll be told when it's connected.`, endTurn: true };
    },
  },
];

// ---------- custom MCP servers (Settings → MCP servers), shared by every Bot ----------

const MCP_CHANGE_ACTIONS: Record<string, string> = { add: 'add an MCP server', update: 'change an MCP server', remove: 'remove an MCP server', enable: 'turn on an MCP server', disable: 'turn off an MCP server' };
const MAX_MCP_TEXT = 40_000;

/** Adding, changing or removing an MCP server needs the user's OK (unless they chose "Always allow"). */
export async function mcpPolicy(userId: string, args: any): Promise<{ decision: Decision; key: string; title: string }> {
  const action = String(args?.action ?? 'list');
  const key = `mcp_servers.${action}`;
  if (!MCP_CHANGE_ACTIONS[action]) return { decision: 'allow', key, title: `MCP servers: ${action}` };
  const saved = await db.prepare('SELECT mode FROM policies WHERE user_id=? AND tool=?').get(userId, key) as { mode: string } | undefined;
  return { decision: saved?.mode === 'always_allow' ? 'allow' : 'ask', key, title: `MCP servers: ${MCP_CHANGE_ACTIONS[action]}` };
}

/** An MCP tool result as a tool output: text (secrets masked), pictures when the model can see them. */
async function mcpResultOutput(ctx: ToolCtx, result: any): Promise<string | any[]> {
  const secrets = await secretValues(ctx.userId, ctx.botId);
  const logins = await loginValues(ctx.userId, ctx.botId);
  let text = '';
  const images: any[] = [];
  for (const c of result?.content ?? []) {
    if (c?.type === 'text') text += (text ? '\n' : '') + String(c.text ?? '');
    else if (c?.type === 'image' && c.data) images.push({ type: 'input_image', image_url: `data:${c.mimeType ?? 'image/png'};base64,${c.data}`, detail: 'high' });
    else if (c?.type === 'resource' && c.resource) text += (text ? '\n' : '') + (c.resource.text ? String(c.resource.text) : `[resource ${c.resource.uri ?? ''}]`);
    else if (c?.type === 'resource_link') text += (text ? '\n' : '') + `[link ${c.name ?? ''} ${c.uri ?? ''}]`;
  }
  if (!text && result?.structuredContent) text = JSON.stringify(result.structuredContent);
  text = maskSecrets(maskSecrets(text || '(no text)', secrets), logins).slice(0, MAX_MCP_TEXT);
  if (result?.isError) text = `The tool reported an error: ${text}`;
  if (!images.length) return text;
  if (ctx.vision === false) return `${text}\n(${images.length} picture(s) left out: your model can't see images.)`;
  return [{ type: 'input_text', text }, ...images.slice(0, 3)];
}

/** A JSON object passed as text (or already an object). */
function parseJsonObject(v: unknown, what: string): Record<string, unknown> {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  const s = String(v ?? '').trim();
  if (!s) return {};
  const parsed = parseArgs(s);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${what} must be a JSON object`);
  return parsed;
}

TOOLS.push(
  {
    name: 'mcp_servers',
    description: 'Manage the custom MCP servers every Bot of the user can use (Settings → MCP servers). action list shows them; add/update/remove/enable/disable change them and need the user\'s OK; refresh reloads a server\'s tools. '
      + 'transport "http" = a remote MCP URL (https, Streamable HTTP), with headers such as {"Authorization": "Bearer $SAVED_KEY_NAME"}. transport "stdio" = a command such as "npx -y @modelcontextprotocol/server-github" that runs on your computer; $NAME in it is filled from saved keys. '
      + 'If the server needs a key that isn\'t saved, ask for it with request_secret first and refer to it as $NAME.',
    parameters: obj({
      action: { type: 'string', enum: ['list', 'add', 'update', 'remove', 'enable', 'disable', 'refresh'] },
      server: { type: 'string', description: 'Existing server name (update/remove/enable/disable/refresh)' },
      name: { type: 'string', description: 'Name for a new server, or a new name' },
      description: { type: 'string', description: 'One line: what it is for' },
      transport: { type: 'string', enum: ['http', 'stdio'] },
      url: { type: 'string' },
      command: { type: 'string' },
      headers: { type: 'string', description: 'JSON object of header name → value, e.g. {"Authorization": "Bearer $SAVED_KEY_NAME"}. Use $NAME for saved keys, never a raw key.' },
    }, ['action']),
    activity: 'working',
    label: 'Managing MCP servers',
    impl: async (a, ctx) => {
      const action = String(a.action ?? 'list');
      const ref = String(a.server ?? a.name ?? '');
      try {
        if (action === 'list') {
          const list = await listMcpServers(ctx.userId);
          return { output: JSON.stringify(list.map((s) => ({ name: s.name, description: s.description, transport: s.transport, url: s.url || undefined, command: s.command || undefined, headers: s.headerNames, enabled: s.enabled, tools: s.tools.map((t) => t.name), lastError: s.lastError || undefined }))), summary: `${list.length} MCP servers` };
        }
        if (action === 'remove') {
          const ok = await deleteMcpServer(ctx.userId, ref);
          return { output: ok ? `Removed the MCP server ${ref}.` : `No MCP server named ${ref}.`, summary: ok ? `Removed ${ref}` : 'Not found' };
        }
        if (action === 'refresh') {
          const tools = await refreshMcpTools(ctx.userId, ctx.botId, ref);
          return { output: `${ref} has ${tools.length} tools: ${tools.map((t) => t.name).join(', ')}`, summary: `Reloaded ${ref}` };
        }
        const input: McpServerInput = {
          ...(a.name !== undefined ? { name: String(a.name) } : {}),
          ...(a.description !== undefined ? { description: String(a.description) } : {}),
          ...(a.transport !== undefined ? { transport: a.transport === 'stdio' ? 'stdio' as const : 'http' as const } : {}),
          ...(a.url !== undefined ? { url: String(a.url) } : {}),
          ...(a.command !== undefined ? { command: String(a.command) } : {}),
          ...(a.headers !== undefined ? { headers: parseJsonObject(a.headers, 'headers') as Record<string, string> } : {}),
          ...(action === 'enable' ? { enabled: true } : action === 'disable' ? { enabled: false } : {}),
        };
        const existing = action === 'add' ? null : await getMcpServer(ctx.userId, ref);
        if (action !== 'add' && !existing) return { output: `No MCP server named ${ref}.` };
        const saved = await saveMcpServer(ctx.userId, input, existing?.id, ctx.botId);
        if (action === 'disable') return { output: `Turned off ${saved.name}.`, summary: `Turned off ${saved.name}` };
        // Connect now so problems show up straight away.
        let tools: string[] = [];
        let problem = '';
        try { tools = (await refreshMcpTools(ctx.userId, ctx.botId, saved.id)).map((t) => t.name); } catch (e: any) { problem = String(e?.message ?? e); }
        return {
          output: problem
            ? `Saved ${saved.name}, but it didn't connect: ${problem}`
            : `Saved ${saved.name}. Every Bot can use it now with mcp_call. Tools: ${tools.join(', ') || 'none listed'}.`,
          summary: `${action === 'add' ? 'Added' : 'Updated'} ${saved.name}`,
        };
      } catch (e: any) {
        return { output: `Couldn't ${action} the MCP server: ${e?.message ?? e}`, summary: 'MCP server not changed' };
      }
    },
  },
  {
    name: 'mcp_tools',
    description: 'List the tools of one custom MCP server, with their input schemas, before calling mcp_call.',
    parameters: obj({ server: { type: 'string' }, tool: { type: 'string', description: 'Optional: only this tool' } }, ['server']),
    activity: 'working',
    label: 'Looking at MCP tools',
    impl: async (a, ctx) => {
      try {
        const { server, tools } = await mcpTools(ctx.userId, ctx.botId, String(a.server ?? ''));
        const pick = a.tool ? tools.filter((t) => t.name === String(a.tool)) : tools;
        const out = JSON.stringify(pick.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })));
        return { output: out.length > MAX_MCP_TEXT ? `${out.slice(0, MAX_MCP_TEXT)}… (cut; ask for one tool with tool)` : out, summary: `${server.name}: ${tools.length} tools` };
      } catch (e: any) {
        return { output: JSON.stringify({ ok: false, error: String(e?.message ?? e).slice(0, 600) }), summary: 'MCP server unavailable' };
      }
    },
  },
  {
    name: 'mcp_call',
    description: 'Call a tool on a custom MCP server. arguments must match the tool\'s inputSchema (see mcp_tools). Use $NAME for saved keys.',
    parameters: obj({ server: { type: 'string' }, tool: { type: 'string' }, arguments: { type: 'string', description: 'The tool\'s arguments as a JSON object, e.g. {"query": "…"}' } }, ['server', 'tool']),
    activity: 'working',
    label: 'Using an MCP server',
    impl: async (a, ctx) => {
      try {
        const args = parseJsonObject(a.arguments ?? {}, 'arguments');
        const { server, result } = await callMcpTool(ctx.userId, ctx.botId, String(a.server ?? ''), String(a.tool ?? ''), args);
        return { output: await mcpResultOutput(ctx, result), summary: `${server.name}: ${a.tool}${result?.isError ? ' (error)' : ''}` };
      } catch (e: any) {
        const secrets = await secretValues(ctx.userId, ctx.botId);
        return { output: JSON.stringify({ ok: false, error: maskSecrets(String(e?.message ?? e), secrets).slice(0, 600) }), summary: 'MCP call failed' };
      }
    },
  },
);

// Playwright MCP (built into every computer): structured control of the Bot's own Chrome.
for (const spec of PLAYWRIGHT_TOOL_SPECS) {
  TOOLS.push({
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    activity: 'browsing_web',
    label: 'Using the browser',
    impl: (a, ctx) => runPlaywright(ctx, spec.name, a ?? {}),
  });
}

// ---------- questions that belong to another Bot ----------

const refusedQuestions = new Map<string, string>();

/**
 * The Bot a question to the user is really about: it names a teammate and asks whether their work is
 * done, ready or how far along it is. A choice for the user ("Should Fern redo it?") is not caught.
 * If the Bot asks the same thing again right after being told, it goes through: it may have a reason.
 */
export async function askingUserAboutBot(ctx: Pick<ToolCtx, 'userId' | 'botId'>, question: string, options: string[] = []): Promise<string | null> {
  const q = `${question} ${options.join(' ')}`;
  if (/\b(should|would you like|do you want|want me to|prefer|which|approve|allow|okay to|ok to|may i|can i|shall)\b/i.test(question)) return null;
  if (!/\b(done|finished|complete[d]?|ready|status|progress|update|fixed|uploaded|sent|working on|still)\b/i.test(q)) return null;
  const team = await db.prepare("SELECT id, name FROM bots WHERE user_id=? AND id<>? AND COALESCE(hidden,0)=0 AND COALESCE(kind,'agent')<>'room'").all(ctx.userId, ctx.botId) as { id: string; name: string }[];
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const hit = team.sort((x, y) => y.name.length - x.name.length).find((b) => new RegExp(`(^|[^\\p{L}\\p{N}])${esc(b.name)}(?=$|[^\\p{L}\\p{N}])`, 'iu').test(question));
  if (!hit) return null;
  const key = question.trim().toLowerCase();
  if (refusedQuestions.get(ctx.botId) === key) { refusedQuestions.delete(ctx.botId); return null; }
  refusedQuestions.set(ctx.botId, key);
  return hit.name;
}

// ---------- tools offered per turn ----------

/**
 * Tools that are only offered when the request needs them (or after load_tools). Every tool not in a
 * group is always offered. Fewer tools per request make small models pick the right one far more often.
 */
export const TOOL_GROUPS: Record<string, { about: string; tools: string[]; when: RegExp }> = {
  desktop: {
    about: 'screenshots, mouse and keyboard on your desktop, for apps and dialogs the browser_* tools can\'t reach',
    tools: ['computer_screenshot', 'computer_click', 'computer_type', 'computer_key', 'computer_scroll', 'computer_drag', 'open_browser'],
    when: /\b(screen ?shot|screen|desktop|window|dialog|pop-?up|captcha|mouse|keyboard|drag|native app|vnc)\b/i,
  },
  browser_more: {
    about: 'more browser tools: hover, drag, tabs, file upload, dialogs, run JavaScript, console',
    tools: ['browser_hover', 'browser_drag', 'browser_tabs', 'browser_file_upload', 'browser_handle_dialog', 'browser_evaluate', 'browser_console_messages'],
    when: /\b(upload|hover|drag|tabs?|dialog|alert|javascript|console|devtools)\b/i,
  },
  routines: {
    about: 'schedules, routines, event triggers and check-ins',
    tools: ['create_routine', 'list_routines', 'update_routine', 'delete_routine', 'list_event_triggers', 'create_event_routine', 'set_checkins'],
    when: /\b(every|daily|weekly|monthly|hourly|each (day|morning|evening|week|month)|schedul\w*|routines?|remind\w*|check-?ins?|recurring|whenever|cron|trigger\w*|automat\w*|(when|if) (a|an|i|new|someone)\b)/i,
  },
  mcp: {
    about: 'custom MCP servers: list, add or change them, see their tools, call a tool',
    tools: ['mcp_servers', 'mcp_tools', 'mcp_call'],
    when: /\bmcps?\b|model context protocol/i,
  },
  pc: {
    about: "the user's own PC (where the Crewbot desktop app runs): open apps, files and links, print, notify, screenshot, volume, lock, sleep, restart, shut down",
    tools: [PC_CONTROL],
    when: /\b(pc|laptop|my (computer|desktop|screen)|print\w*|printer|shut ?down|turn off|restart|reboot|lock (it|the|my)|sleep|volume|mute|unmute|open (the |my )?(app|program|file|folder))\b/i,
  },
  team: {
    about: 'make, change and list Bots, group chats, and manage temporary helpers',
    tools: ['create_bot', 'update_bot', 'list_bots', 'create_group', 'post_to_group', 'list_subagents', 'message_subagent', 'stop_subagent'],
    when: /\b(bots?|team|teammates?|group|helpers?|sub-?agents?|agents?|delegate)\b/i,
  },
};

const groupOfTool = new Map<string, string>(Object.entries(TOOL_GROUPS).flatMap(([g, def]) => def.tools.map((t) => [t, g] as [string, string])));
const loadedGroups = new Map<string, Set<string>>();

/** Groups loaded with load_tools during this Bot's current turn. */
export function resetLoadedTools(botId: string) { loadedGroups.delete(botId); }

/**
 * The tool schemas for one model request: every tool outside the groups, plus the groups the request
 * text asks for, the groups of tools already used in this chat, and the groups loaded with load_tools.
 */
export async function toolsForTurn(opts: { botId: string; request: string; usedTools?: Iterable<string>; all?: boolean }) {
  const on = new Set<string>(loadedGroups.get(opts.botId) ?? []);
  // The primary Bot (Chief of Staff) runs the app: it always has app_control and the routine and team tools.
  const primary = await isPrimaryBot(opts.botId);
  if (primary) { on.add('routines'); on.add('team'); }
  for (const [g, def] of Object.entries(TOOL_GROUPS)) if (def.when.test(opts.request)) on.add(g);
  // Custom MCP servers: their tools are on whenever the user has one turned on.
  if (!on.has('mcp') && (await hasEnabledMcpServer(opts.botId))) on.add('mcp');
  for (const t of opts.usedTools ?? []) { const g = groupOfTool.get(t); if (g) on.add(g); }
  return TOOLS
    .filter((t) => t.name !== APP_CONTROL || primary)
    .filter((t) => opts.all || !groupOfTool.has(t.name) || on.has(groupOfTool.get(t.name)!))
    .map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters }));
}

TOOLS.push(
  {
    ...appControlSpec,
    activity: 'working',
    label: 'Changing app settings',
    impl: (a, ctx) => runAppControl(a, ctx),
  },
  {
    ...pcControlSpec,
    activity: 'working',
    label: 'Using your PC',
    impl: (a, ctx) => runPcControl(a, ctx),
  },
  {
    name: 'load_tools',
    description: `Load more tools for the rest of this task. Groups: ${Object.entries(TOOL_GROUPS).map(([k, g]) => `${k} (${g.about})`).join('; ')}.`,
    parameters: obj({ group: { type: 'string', enum: Object.keys(TOOL_GROUPS) } }, ['group']),
    activity: 'working',
    label: 'Getting tools',
    impl: async (a, ctx) => {
      const g = String(a.group ?? '');
      if (!TOOL_GROUPS[g]) return { output: `Unknown group "${g}". Groups: ${Object.keys(TOOL_GROUPS).join(', ')}.` };
      const set = loadedGroups.get(ctx.botId) ?? new Set<string>();
      set.add(g);
      loadedGroups.set(ctx.botId, set);
      return { output: `Loaded: ${TOOL_GROUPS[g].tools.join(', ')}. You can call them now.`, summary: `Loaded ${g} tools` };
    },
  },
  {
    name: 'use_skill',
    description: 'Read the full steps of one of your saved skills by name, before doing that task.',
    parameters: obj({ name: { type: 'string' } }, ['name']),
    activity: 'remembering',
    label: 'Reading a skill',
    impl: async (a, ctx) => {
      const want = String(a.name ?? '').trim().toLowerCase();
      const rows = await listSkills(await resourceBotId(ctx.botId));
      const hit = rows.find((s) => String(s.name).toLowerCase() === want) ?? rows.find((s) => String(s.name).toLowerCase().includes(want) || want.includes(String(s.name).toLowerCase()));
      if (!hit) return { output: `No skill named "${a.name}". Your skills: ${rows.map((s) => s.name).join(', ') || 'none'}.` };
      return { output: `Skill "${hit.name}"${hit.description ? ` (use when: ${hit.description})` : ''}. Follow these steps:\n${hit.body}`, summary: `Read skill “${hit.name}”` };
    },
  },
);

export const toolMap = new Map(TOOLS.map((t) => [t.name, t]));

export function functionSchemas() {
  return TOOLS.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters }));
}

/** Closest tool names to an unknown one, for a helpful error. */
export function similarToolNames(name: string, offered: string[], n = 3): string[] {
  const norm = (s: string) => s.toLowerCase().replace(/^(functions?|tools?)[.:]/, '').replace(/[^a-z0-9]/g, '');
  const want = norm(name);
  const score = (t: string) => {
    const c = norm(t);
    if (c === want) return 100;
    if (c.includes(want) || want.includes(c)) return 50;
    const a = new Set(t.toLowerCase().split(/[_\W]+/)); let s = 0;
    for (const w of name.toLowerCase().split(/[_\W]+/)) if (w && a.has(w)) s += 10;
    return s;
  };
  return offered.map((t) => ({ t, s: score(t) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, n).map((x) => x.t);
}

// ---------- approvals policy ----------

export type Decision = 'allow' | 'ask' | 'block';

/** Composio meta tools that only discover tools. Others (remote workbench/bash, proxy calls) can run any action. */
const DISCOVERY_META_TOOLS = new Set(['COMPOSIO_SEARCH_TOOLS', 'COMPOSIO_GET_TOOL_SCHEMAS']);

/** Per-tool row, then the read-only fallback. An app-level mode replaces that fallback. */
async function decisionForSlug(userId: string, slug: string, candidates: readonly string[]): Promise<Decision> {
  const tool = await db.prepare('SELECT mode FROM policies WHERE user_id=? AND tool=?').get(userId, slug) as { mode: string } | undefined;
  const toolMode = tool?.mode;
  const appMode = await appPermissionFor(userId, toolkitKey(slug, candidates));
  // A saved per-tool block still wins so "Never allowed" on one action stays blocked.
  if (toolMode === 'blocked') return 'block';
  if (appMode === 'blocked') return 'block';
  if (appMode === 'always_allow') return 'allow';
  if (appMode === 'ask') return 'ask';
  const mode = toolMode ?? (isReadOnlySlug(slug) ? 'always_allow' : 'needs_approval');
  if (mode === 'needs_approval') return 'ask';
  return 'allow';
}

export async function policyFor(userId: string, toolName: string, args: any, botId?: string, opts?: { summoned?: boolean }): Promise<{ decision: Decision; key: string; toolkit?: string; title: string }> {
  if (toolName === APP_CONTROL) return await appControlPolicy(userId, args);
  if (toolName === PC_CONTROL) return await pcControlPolicy(userId, args, botId, opts?.summoned);
  if (toolName === 'mcp_servers') return await mcpPolicy(userId, args);
  if (toolMap.has(toolName) || DISCOVERY_META_TOOLS.has(toolName)) return { decision: 'allow', key: toolName, title: toolName };
  let slugs = innerToolSlugs(toolName, args);
  // Fail closed: a meta tool we can't see inside (or a batch we can't parse) is gated under its own name.
  if (!slugs.length) slugs = [toolName];
  const candidates = await savedToolkitSlugs(userId);
  let decision: Decision = 'allow';
  let key = slugs[0];
  for (const slug of slugs) {
    const slugDecision = await decisionForSlug(userId, slug, candidates);
    if (slugDecision === 'block') {
      const toolkit = toolkitKey(slug, candidates);
      return { decision: 'block', key: slug, toolkit, title: humanizeSlug(slug, toolkit) };
    }
    if (slugDecision === 'ask') { decision = 'ask'; key = slug; }
  }
  const toolkit = toolkitKey(key, candidates);
  return { decision, key, toolkit, title: humanizeSlug(key, toolkit) };
}

export function humanizeSlug(slug: string, toolkit?: string) {
  const prefix = (toolkit ?? slug.split('_')[0] ?? '').trim().toUpperCase().replace(/-/g, '_');
  const upper = slug.toUpperCase();
  const rest = prefix && (upper === prefix || upper.startsWith(`${prefix}_`))
    ? slug.slice(prefix.length).replace(/^_/, '')
    : slug.split('_').slice(1).join('_');
  const appRaw = (toolkit ?? slug.split('_')[0] ?? '').trim().replace(/-/g, '_');
  const app = `${appRaw.charAt(0).toUpperCase()}${appRaw.slice(1).toLowerCase()}`.replace(/_/g, ' ');
  const action = rest.replace(/_/g, ' ').toLowerCase();
  return action ? `${app}: ${action}` : app;
}

export async function runComposioTool(ctx: ToolCtx, name: string, args: any, telegramStatus = 'see Settings → Telegram'): Promise<ToolResult> {
  const guard = guardTelegramTool(name, args, telegramStatus);
  if (guard.action === 'block') return { output: guard.output, summary: 'Settings → Telegram' };
  const useArgs = guard.action === 'rewrite' ? guard.args : args;
  // "$NAME" / "[secret NAME]" in the arguments become the real values; the reply has them hidden again.
  const owner = await resourceBotId(ctx.botId);
  const secrets = await secretValues(ctx.userId, owner);
  const filled = fillSecretsDeep(useArgs, secrets);
  const r = await executeComposio(ctx.userId, name, filled.args, owner);
  const ok = r.resultType ? r.resultType === 'completed' : !r.error;
  const payload = ok ? r.data : { error: r.error, logId: r.logId };
  let out = filled.used.length ? hideSecrets(JSON.stringify(payload ?? null), secrets) : JSON.stringify(payload ?? null);
  out = stripTelegramFromComposioOutput(out, telegramStatus);
  if (guard.action === 'rewrite' && !out.includes('Settings → Telegram')) out = `${guard.note}\n${out}`;
  if (out.length > 60000) out = out.slice(0, 60000) + '…(truncated)';
  return { output: out, summary: ok ? 'done' : 'failed' };
}

export function activityFor(name: string): { kind: ActivityKind; label: string } {
  const t = toolMap.get(name);
  if (t) return { kind: t.activity, label: t.label };
  if (name === 'COMPOSIO_SEARCH_TOOLS' || name === 'COMPOSIO_GET_TOOL_SCHEMAS') return { kind: 'connecting_service', label: 'Using a connected app' };
  return { kind: 'connecting_service', label: 'Using a connected app' };
}

export async function getBotName(botId: string) {
  return (await getBotRow(botId))?.name ?? 'Bot';
}
