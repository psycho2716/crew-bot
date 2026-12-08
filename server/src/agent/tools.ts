import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { hub } from '../lib/hub.js';
import { orgo } from '../orgo.js';
import { BOX_ROOT, chromeProfilePattern, screenFor } from '../computer.js';
import { appendRow, getBotRow, listRoutines, toRoutine, describeCron } from '../store.js';
import { getAttachment, readAttachment, safeName } from '../attachments.js';
import { executeComposio, innerToolSlugs, isReadOnlySlug, toolkitInfo } from '../composio.js';
import { scheduleRoutine, unscheduleRoutine } from '../routines.js';
import { createEventRoutine, deleteEventTrigger, describeEvent, listTriggerTypes } from '../triggers.js';
import { setCheckins } from '../proactive.js';
import { createSubagent, deleteSubagent, listSubagents } from './subagents.js';
import { isEmoji, latestUserMessage, setBotReaction } from '../reactions.js';
import { fillSecrets, fillSecretsDeep, hideSecrets } from '../privacy.js';
import { createRoom, postToRoom } from './rooms.js';
import { COLORS, MAX_BOTS, SHAPES, botCount, createBot } from '../bots.js';
import type { ActivityKind } from '../types.js';
import { Cron } from 'croner';
import { maskSecrets, secretEnvPrefix, secretValues } from '../vault.js';
import { loginForHost, loginValues, markLoginUsed, totpCode } from '../logins.js';

export interface ToolCtx {
  userId: string;
  botId: string;
  enqueueBotMessage: (fromBotId: string, toBotId: string, text: string, depth: number) => void;
  depth: number;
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

/** Local DevTools port for a Bot's Chrome (inside its own computer only), used to read the page address. */
export function devtoolsPort(botId: string): number {
  let h = 0;
  for (const ch of botId) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return 9300 + (h % 600);
}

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
function saveSkills(botId: string, list: unknown): string[] {
  const saved: string[] = [];
  for (const sk of (Array.isArray(list) ? list : []).slice(0, 30)) {
    const name = String(sk?.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const body = String(sk?.body ?? '').trim().slice(0, 20000);
    if (!name || !body) continue;
    const description = String(sk?.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
    const cur = db.prepare('SELECT id FROM skills WHERE bot_id=? AND lower(name)=lower(?)').get(botId, name) as any;
    if (cur) db.prepare('UPDATE skills SET name=?, body=?, description=?, updated_at=? WHERE id=?').run(name, body, description, now(), cur.id);
    else db.prepare('INSERT INTO skills(id,bot_id,name,body,description,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(newId('skl'), botId, name, body, description, now(), now());
    saved.push(name);
  }
  return saved;
}

function botByName(userId: string, name: string) {
  return db.prepare('SELECT * FROM bots WHERE user_id=? AND lower(name)=lower(?)').get(userId, name.trim()) as any;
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
      const { text, used } = fillSecrets(String(a.text), secretValues(ctx.userId, ctx.botId));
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
      const url = String(a.url).replace(/'/g, '%27');
      await onScreen(ctx, (c, s) => {
        const display = s === 'default' ? ':99' : `:${s.replace('screen-', '')}`;
        const port = devtoolsPort(ctx.botId);
        // Reuse the bot's running Chrome if present (opens a new tab), else start one detached. A Chrome
        // started without the local DevTools port (which saved logins use to check the page's address)
        // is restarted with it; the profile, and so every signed-in session, is kept.
        return orgo.bash(
          c,
          s,
          // The profile path is assembled in a variable ("profile""s") so this shell's own command line never
          // matches the pkill pattern below; otherwise pkill would kill this script before Chrome restarts.
          `export DISPLAY=${display}; P="${BOX_ROOT}/profile""s/${ctx.botId}"; mkdir -p "$P"; ` +
            `if pgrep -f "${chromeProfilePattern(ctx.botId)}" >/dev/null && ! curl -s -m 2 http://127.0.0.1:${port}/json/version >/dev/null; then pkill -f "${chromeProfilePattern(ctx.botId)}"; sleep 1.5; fi; ` +
            `pgrep -f "${chromeProfilePattern(ctx.botId)}" >/dev/null || rm -f "$P"/Singleton*; ` +
            `setsid nohup google-chrome --no-sandbox --no-first-run --no-default-browser-check --disable-dev-shm-usage --password-store=basic ` +
            `--remote-debugging-address=127.0.0.1 --remote-debugging-port=${port} ` +
            `--user-data-dir="$P" --start-maximized '${url}' >/tmp/chrome-${ctx.botId}.log 2>&1 < /dev/null & sleep 4; echo ok`,
          40,
        );
      });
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
      const dir = `${BOX_ROOT}/files/${ctx.botId}`;
      const b64 = Buffer.from(String(a.content), 'utf8').toString('base64');
      // Chunk the base64 so very large files don't exceed a single command's size.
      await onScreen(ctx, async (c, s) => {
        await orgo.bash(c, s, `mkdir -p ${dir} && : > ${dir}/${name}.b64`, 30);
        for (let i = 0; i < b64.length; i += 60000) await orgo.bash(c, s, `printf '%s' '${b64.slice(i, i + 60000)}' >> ${dir}/${name}.b64`, 30);
        return orgo.bash(c, s, `base64 -d ${dir}/${name}.b64 > ${dir}/${name} && rm ${dir}/${name}.b64 && wc -c ${dir}/${name}`, 30);
      }, false);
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
      const cur = db.prepare('SELECT id FROM skills WHERE bot_id=? AND lower(name)=lower(?)').get(ctx.botId, name) as any;
      if (cur) db.prepare('UPDATE skills SET name=?, body=?, description=?, updated_at=? WHERE id=?').run(name, body, description, now(), cur.id);
      else db.prepare('INSERT INTO skills(id,bot_id,name,body,description,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(newId('skl'), ctx.botId, name, body, description, now(), now());
      hub.emit(ctx.userId, { type: 'memories', botId: ctx.botId }); // settings reload skills on this too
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
      const { login, candidates } = loginForHost(ctx.userId, ctx.botId, host, { label: a.login ? String(a.login) : undefined });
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
      markLoginUsed(login.info.id);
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
      const att = getAttachment(ctx.userId, String(a.id));
      if (!att || att.botId !== ctx.botId) return { output: JSON.stringify({ ok: false, error: 'No attachment with that id in this chat.' }), summary: 'Attachment not found' };
      const dir = `${BOX_ROOT}/inbox`;
      const name = safeName(att.name);
      const b64 = readAttachment(att).toString('base64');
      await onScreen(ctx, async (c, s) => {
        await orgo.bash(c, s, `mkdir -p ${dir} && : > '${dir}/${name}.b64'`, 30);
        for (let i = 0; i < b64.length; i += 60000) await orgo.bash(c, s, `printf '%s' '${b64.slice(i, i + 60000)}' >> '${dir}/${name}.b64'`, 30);
        return orgo.bash(c, s, `base64 -d '${dir}/${name}.b64' > '${dir}/${name}' && rm '${dir}/${name}.b64'`, 60);
      }, false);
      return { output: JSON.stringify({ ok: true, path: `${dir}/${name}`, bytes: att.size }), summary: `Copied ${name}` };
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
      const secrets = secretValues(ctx.userId, ctx.botId);
      const r = await onScreen(ctx, (c, s) => orgo.bash(c, s, secretEnvPrefix(secrets) + String(a.command), Math.min(Math.max(a.timeout_seconds ?? 120, 1), 290)), false);
      const out = maskSecrets(maskSecrets(r.output ?? '', secrets), loginValues(ctx.userId, ctx.botId)).slice(-20000);
      return { output: JSON.stringify({ exit_code: r.exit_code, output: out }), summary: `exit ${r.exit_code}` };
    },
  },
  {
    name: 'remember',
    description: 'Save a durable memory about the user, their preferences, or your job, so you remember it in future conversations.',
    parameters: obj({ text: { type: 'string' } }, ['text']),
    activity: 'remembering',
    label: 'Saving notes',
    impl: async (a, ctx) => {
      db.prepare('INSERT INTO memories(id,bot_id,text,created_at) VALUES (?,?,?,?)').run(newId('mem'), ctx.botId, String(a.text), now());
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
      const all = db.prepare('SELECT text, created_at FROM memories WHERE bot_id=? ORDER BY created_at DESC').all(ctx.botId) as any[];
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
      db.prepare('INSERT INTO routines(id,bot_id,name,prompt,schedule,timezone,enabled,created_at) VALUES (?,?,?,?,?,?,1,?)').run(id, ctx.botId, a.name, a.prompt, a.schedule, a.timezone || 'UTC', now());
      const r = toRoutine(db.prepare('SELECT * FROM routines WHERE id=?').get(id));
      scheduleRoutine(r);
      appendRow(ctx.botId, 'event', { type: 'event', event: 'routine-created', text: `Routine created: ${a.name} · ${describeCron(a.schedule)}`, ref: id });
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
        appendRow(ctx.botId, 'event', { type: 'event', event: 'routine-created', text: `Routine created: ${a.name} · ${describeEvent(`event:${String(a.trigger_slug).toUpperCase()}`)}`, ref: r.id });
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
      const seq = latestUserMessage(ctx.botId);
      if (seq === null) return { output: 'There is no message from the user here to react to.' };
      const bot = getBotRow(ctx.botId);
      if (!setBotReaction(ctx.botId, seq, { id: ctx.botId, name: bot?.name ?? 'Bot' }, emoji)) return { output: 'Could not react to that message.' };
      return { output: `Reacted ${emoji}.`, summary: `Reacted ${emoji}` };
    },
  },
  {
    name: 'stay_silent',
    description: 'End this turn without sending the user anything. Use during check-ins, routines or bot-to-bot exchanges when there is nothing worth telling the user.',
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
        const r = setCheckins(ctx.userId, { enabled: !!a.enabled, times: a.times, timezone: a.timezone });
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
    impl: async (_a, ctx) => ({ output: JSON.stringify(listRoutines(ctx.botId)) }),
  },
  {
    name: 'update_routine',
    description: 'Change or pause one of your routines.',
    parameters: obj({ routine_id: { type: 'string' }, name: { type: 'string' }, prompt: { type: 'string' }, schedule: { type: 'string' }, timezone: { type: 'string' }, enabled: { type: 'boolean' } }, ['routine_id']),
    activity: 'working',
    label: 'Updating a routine',
    impl: async (a, ctx) => {
      const cur = db.prepare('SELECT * FROM routines WHERE id=? AND bot_id=?').get(a.routine_id, ctx.botId) as any;
      if (!cur) return { output: 'No such routine.' };
      const next = { ...cur, name: a.name ?? cur.name, prompt: a.prompt ?? cur.prompt, schedule: a.schedule ?? cur.schedule, timezone: a.timezone ?? cur.timezone, enabled: a.enabled === undefined ? cur.enabled : a.enabled ? 1 : 0 };
      try { new Cron(next.schedule, { paused: true, timezone: next.timezone }); } catch (e: any) { return { output: `Invalid schedule: ${e.message}` }; }
      db.prepare('UPDATE routines SET name=?,prompt=?,schedule=?,timezone=?,enabled=? WHERE id=?').run(next.name, next.prompt, next.schedule, next.timezone, next.enabled, cur.id);
      const r = toRoutine(db.prepare('SELECT * FROM routines WHERE id=?').get(cur.id));
      r.enabled ? scheduleRoutine(r) : unscheduleRoutine(r.id);
      appendRow(ctx.botId, 'event', { type: 'event', event: 'routine-updated', text: `Routine updated: ${r.name} · ${r.enabled ? r.description : 'Paused'}`, ref: r.id });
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
      unscheduleRoutine(a.routine_id);
      await deleteEventTrigger(a.routine_id);
      db.prepare('DELETE FROM routines WHERE id=? AND bot_id=?').run(a.routine_id, ctx.botId);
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
      db.prepare("INSERT INTO tasks(id,bot_id,title,state,created_at,updated_at) VALUES (?,?,?,'working',?,?)").run(id, ctx.botId, a.title, now(), now());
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
      db.prepare('UPDATE tasks SET state=?, note=COALESCE(?, note), updated_at=? WHERE id=? AND bot_id=?').run(a.state, a.note ?? null, now(), a.task_id, ctx.botId);
      hub.emit(ctx.userId, { type: 'tasks', botId: ctx.botId });
      return { output: 'Updated.' };
    },
  },
  {
    name: 'send_to_bot',
    description: "Send a message to another Bot on the user's team (by name) to delegate work or ask a question. Their reply will arrive later as a new message to you.",
    parameters: obj({ bot_name: { type: 'string' }, message: { type: 'string' } }, ['bot_name', 'message']),
    activity: 'messaging_named',
    label: 'Messaging a Bot',
    impl: async (a, ctx) => {
      const target = botByName(ctx.userId, a.bot_name);
      if (!target) return { output: `No bot named "${a.bot_name}". Team: ${(db.prepare('SELECT name FROM bots WHERE user_id=?').all(ctx.userId) as any[]).map((b) => b.name).join(', ')}` };
      if (target.id === ctx.botId) return { output: 'That is you.' };
      if (target.kind === 'room') return { output: `"${target.name}" is a group chat; use post_to_group instead.` };
      if (ctx.depth >= 3) return { output: 'Too many hops between bots; answer the user directly instead.' };
      ctx.enqueueBotMessage(ctx.botId, target.id, String(a.message), ctx.depth + 1);
      return { output: `Sent to ${target.name}. Their reply will come back to you as a message.`, summary: `Messaged ${target.name}` };
    },
  },
  {
    name: 'spawn_subagent',
    description: 'Start a subagent: a helper copy of you with its own context (it shares the team\'s computer screen, taking turns), to work on one goal in parallel (e.g. research one company each). It reports back to you as a message when done. Max 4 at a time.',
    parameters: obj({ goal: { type: 'string', description: 'Self-contained task with everything the subagent needs to know' }, label: { type: 'string', description: 'Short name, e.g. "Acme research"' } }, ['goal']),
    activity: 'messaging_named',
    label: 'Starting a helper',
    impl: async (a, ctx) => {
      if (ctx.depth >= 2) return { output: 'Subagents cannot start more subagents. Do the work yourself.' };
      try {
        const sub = createSubagent(ctx.botId, String(a.goal), a.label);
        ctx.enqueueBotMessage(ctx.botId, sub.id, String(a.goal), ctx.depth + 1);
        return { output: JSON.stringify({ ok: true, subagent_id: sub.id, name: sub.name, note: 'It will report back to you as a message. Continue with other work or end your turn.' }), summary: `Started ${sub.name}` };
      } catch (e: any) {
        return { output: String(e?.message ?? e) };
      }
    },
  },
  {
    name: 'list_subagents',
    description: 'List your subagents with their status and latest message.',
    parameters: obj({}),
    activity: 'working',
    label: 'Checking on helpers',
    impl: async (_a, ctx) => ({ output: JSON.stringify(listSubagents(ctx.botId)) }),
  },
  {
    name: 'message_subagent',
    description: 'Send a follow-up instruction to one of your subagents.',
    parameters: obj({ subagent_id: { type: 'string' }, message: { type: 'string' } }, ['subagent_id', 'message']),
    activity: 'messaging_named',
    label: 'Checking with a helper',
    impl: async (a, ctx) => {
      const sub = db.prepare('SELECT id FROM bots WHERE id=? AND parent_bot_id=?').get(a.subagent_id, ctx.botId) as any;
      if (!sub) return { output: 'No such subagent.' };
      ctx.enqueueBotMessage(ctx.botId, sub.id, String(a.message), ctx.depth + 1);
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
      const { interrupt } = await import('./loop.js');
      interrupt(String(a.subagent_id));
      return { output: deleteSubagent(ctx.botId, String(a.subagent_id)) ? 'Stopped and removed.' : 'No such subagent.' };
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
        const b = botByName(ctx.userId, n);
        if (b && b.kind !== 'room') ids.push(b.id); else missing.push(n);
      }
      if (ids.length < 2) return { output: `A group needs at least 2 Bots. Not found: ${missing.join(', ') || 'none'}.` };
      const id = createRoom(ctx.userId, String(a.name), [...new Set(ids)]);
      appendRow(id, 'event', { type: 'event', event: 'bot-message', text: `Group created with ${(a.bot_names as string[]).filter((n) => !missing.includes(n)).join(', ')}` });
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
      if (botByName(ctx.userId, name)) return { output: JSON.stringify({ ok: false, error: `There is already a Bot called ${name}. Pick another name, or use update_bot to change it.` }) };
      if (botCount(ctx.userId) >= MAX_BOTS) return { output: JSON.stringify({ ok: false, error: `The team already has ${MAX_BOTS} Bots, the most allowed. Ask the user to remove one first.` }) };
      const job = String(a.job ?? '').trim().slice(0, 80);
      const description = String(a.description ?? '').trim().slice(0, 500);
      const bot = createBot(ctx.userId, {
        name, label: job, description,
        instructions: String(a.instructions ?? '').trim().slice(0, 20000),
        avatarShape: a.avatar_shape, avatarColor: a.avatar_color,
      });
      const skills = saveSkills(bot.id, a.skills);
      const creator = getBotName(ctx.botId);
      appendRow(bot.id, 'event', { type: 'event', event: 'bot-message', text: `Created by ${creator}` });
      const intro = String(a.intro_message ?? '').trim().slice(0, 2000);
      if (intro) appendRow(bot.id, 'message', { type: 'message', role: 'assistant', text: intro });
      appendRow(ctx.botId, 'card', { type: 'card', card: 'bot', action: 'created', botId: bot.id, name: bot.name, label: job, description, skills, status: 'done' });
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
      const b = botByName(ctx.userId, String(a.bot_name ?? ''));
      if (!b || b.kind === 'room') return { output: JSON.stringify({ ok: false, error: `No Bot called ${a.bot_name}.` }) };
      if (b.id === ctx.botId) return { output: JSON.stringify({ ok: false, error: "You can't change yourself with update_bot." }) };
      const changed: string[] = [];
      const set = (col: string, v: unknown, max: number, label: string) => {
        if (v === undefined || v === null) return;
        const val = String(v).trim().slice(0, max);
        if (col === 'name' && !val) return;
        db.prepare(`UPDATE bots SET ${col}=?, updated_at=? WHERE id=?`).run(val, now(), b.id);
        changed.push(label);
      };
      if (a.new_name !== undefined) {
        const nn = String(a.new_name).replace(/\s+/g, ' ').trim();
        const clash = nn && botByName(ctx.userId, nn);
        if (clash && clash.id !== b.id) return { output: JSON.stringify({ ok: false, error: `There is already a Bot called ${nn}.` }) };
      }
      set('name', a.new_name, 60, 'name');
      set('label', a.job, 80, 'job');
      set('description', a.description, 500, 'description');
      set('instructions', a.instructions, 20000, 'instructions');
      const skills = saveSkills(b.id, a.skills);
      if (skills.length) changed.push(`${skills.length} skill${skills.length === 1 ? '' : 's'}`);
      if (!changed.length) return { output: JSON.stringify({ ok: false, error: 'Nothing to change.' }) };
      const fresh = botByName(ctx.userId, String(a.new_name ?? '').trim() || b.name) ?? b;
      appendRow(b.id, 'event', { type: 'event', event: 'bot-message', text: `${getBotName(ctx.botId)} changed this Bot's ${changed.join(', ')}` });
      appendRow(ctx.botId, 'card', { type: 'card', card: 'bot', action: 'updated', botId: b.id, name: fresh.name, label: fresh.label ?? '', description: fresh.description ?? '', changed, skills, status: 'done' });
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
      const bots = db.prepare("SELECT id, name, label, description, is_primary FROM bots WHERE user_id=? AND COALESCE(kind,'agent')<>'room' AND COALESCE(hidden,0)=0 ORDER BY is_primary DESC, created_at").all(ctx.userId) as any[];
      const out = bots.map((b) => ({
        name: b.name, job: b.label || undefined, description: b.description || undefined, primary: !!b.is_primary || undefined, you: b.id === ctx.botId || undefined,
        skills: (db.prepare('SELECT name FROM skills WHERE bot_id=? ORDER BY name').all(b.id) as any[]).map((s) => s.name),
      }));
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
      const out = postToRoom(ctx.botId, String(a.group_name), String(a.text));
      return { output: out, summary: `Posted to ${a.group_name}`, endTurn: out === 'Posted to the group.' };
    },
  },
  {
    name: 'ask_user',
    description: 'Ask the user a multiple-choice question when you need a decision before continuing. Ends your turn; their answer arrives as their next message.',
    parameters: obj({ question: { type: 'string' }, options: { type: 'array', items: { type: 'string' } } }, ['question', 'options']),
    activity: 'waiting_for_you',
    label: 'Waiting on you',
    impl: async (a, ctx) => {
      appendRow(ctx.botId, 'card', { type: 'card', card: 'question', question: a.question, options: (a.options ?? []).slice(0, 6), status: 'pending' });
      return { output: 'Question shown to the user. Stop here and wait for their answer.', endTurn: true };
    },
  },
  {
    name: 'request_app_connection',
    description: 'Ask the user to connect an app (e.g. gmail, googlecalendar, slack, github, notion, linear) so you can use it. Use the Composio toolkit slug.',
    parameters: obj({ toolkit: { type: 'string' }, reason: { type: 'string' } }, ['toolkit', 'reason']),
    activity: 'connecting_service',
    label: 'Using a connected app',
    impl: async (a, ctx) => {
      const info = await toolkitInfo(String(a.toolkit).toLowerCase());
      if (!info) return { output: `Unknown toolkit "${a.toolkit}". Use COMPOSIO_SEARCH_TOOLS to find the right toolkit slug.` };
      appendRow(ctx.botId, 'card', { type: 'card', card: 'connect', toolkit: info.slug, toolkitName: info.name, logo: info.logo, reason: a.reason, status: 'pending' });
      return { output: `Asked the user to connect ${info.name}. Stop here; you'll be told when it's connected.`, endTurn: true };
    },
  },
];

export const toolMap = new Map(TOOLS.map((t) => [t.name, t]));

export function functionSchemas() {
  return TOOLS.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters }));
}

// ---------- approvals policy ----------

export type Decision = 'allow' | 'ask' | 'block';

/** Composio meta tools that only discover tools. Others (remote workbench/bash, proxy calls) can run any action. */
const DISCOVERY_META_TOOLS = new Set(['COMPOSIO_SEARCH_TOOLS', 'COMPOSIO_GET_TOOL_SCHEMAS']);

export function policyFor(userId: string, toolName: string, args: any): { decision: Decision; key: string; toolkit?: string; title: string } {
  if (toolMap.has(toolName) || DISCOVERY_META_TOOLS.has(toolName)) return { decision: 'allow', key: toolName, title: toolName };
  let slugs = innerToolSlugs(toolName, args);
  // Fail closed: a meta tool we can't see inside (or a batch we can't parse) is gated under its own name.
  if (!slugs.length) slugs = [toolName];
  let decision: Decision = 'allow';
  let key = slugs[0];
  for (const slug of slugs) {
    const p = db.prepare('SELECT mode FROM policies WHERE user_id=? AND tool=?').get(userId, slug) as any;
    const mode = p?.mode ?? (isReadOnlySlug(slug) ? 'always_allow' : 'needs_approval');
    if (mode === 'blocked') return { decision: 'block', key: slug, title: humanizeSlug(slug) };
    if (mode === 'needs_approval') { decision = 'ask'; key = slug; }
  }
  return { decision, key, toolkit: key.split('_')[0].toLowerCase(), title: humanizeSlug(key) };
}

export function humanizeSlug(slug: string) {
  const parts = slug.split('_');
  const app = parts.shift() ?? '';
  return `${app.charAt(0) + app.slice(1).toLowerCase()}: ${parts.join(' ').toLowerCase()}`;
}

export async function runComposioTool(ctx: ToolCtx, name: string, args: any): Promise<ToolResult> {
  // "$NAME" / "[secret NAME]" in the arguments become the real values; the reply has them hidden again.
  const secrets = secretValues(ctx.userId, ctx.botId);
  const filled = fillSecretsDeep(args, secrets);
  const r = await executeComposio(ctx.userId, name, filled.args, ctx.botId);
  const ok = r.resultType ? r.resultType === 'completed' : !r.error;
  const payload = ok ? r.data : { error: r.error, logId: r.logId };
  let out = filled.used.length ? hideSecrets(JSON.stringify(payload ?? null), secrets) : JSON.stringify(payload ?? null);
  if (out.length > 60000) out = out.slice(0, 60000) + '…(truncated)';
  return { output: out, summary: ok ? 'done' : 'failed' };
}

export function activityFor(name: string): { kind: ActivityKind; label: string } {
  const t = toolMap.get(name);
  if (t) return { kind: t.activity, label: t.label };
  if (name === 'COMPOSIO_SEARCH_TOOLS' || name === 'COMPOSIO_GET_TOOL_SCHEMAS') return { kind: 'connecting_service', label: 'Using a connected app' };
  return { kind: 'connecting_service', label: 'Using a connected app' };
}

export function getBotName(botId: string) {
  return getBotRow(botId)?.name ?? 'Bot';
}
