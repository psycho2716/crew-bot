import { db, now } from '../db.js';
import { newId } from '../lib/ids.js';
import { hub } from '../lib/hub.js';
import { getBotRow, listRoutines } from '../store.js';
import { getRouting, setRouting, tierModels } from '../providers/auto.js';
import { getProviderRow, providerFor, saveProvider, splitModelRef } from '../providers/store.js';
import { appPermissionFor, isAppPermission, savedToolkitSlugs, setAppPermission } from '../app-permissions.js';
import { getCheckins } from '../proactive.js';
import { computerState } from '../computer.js';
import { telegramStatusForPrompt } from '../telegram.js';
import { listSecrets } from '../vault.js';
import { listLogins } from '../logins.js';
import { usageRows, type UsageRow } from '../usage.js';
import { unscheduleRoutine } from '../routines.js';
import { deleteBotAttachments } from '../attachments.js';
import { listSkills } from './skills.js';
import { isBuiltinSkillName } from './builtin-skills.js';

/**
 * app_control: the primary Bot (Chief of Staff) can see and change the app's own built-in settings, not
 * only connected apps: the team's Bots (model, effort, multitasking, memories, skills, primary, delete),
 * Auto model routing and the default model, app permissions and saved approvals. Reading is free.
 * Changes that are hard to undo or that loosen safety ask the user first, through the usual approval card.
 * Secrets (API keys, tokens, passwords) are never shown or set here: the user enters those in Settings.
 */

export const APP_CONTROL = 'app_control';

/** Actions that need the user's approval each time (unless they chose "always allow" for that action). */
const ASK: Record<string, string> = {
  delete_bot: 'delete a Bot',
  set_primary: 'change the primary Bot',
  remove_memory: "delete a Bot's memory",
  delete_skill: "delete a Bot's skill",
  set_default_model: 'change the default AI model for every Bot',
  set_app_permission: "change an app's permission",
  clear_approval: 'remove a saved approval',
};

const ACTIONS = ['overview', 'bot_details', 'set_bot', 'add_memory', 'set_auto', ...Object.keys(ASK)] as const;

export const appControlSpec = {
  name: APP_CONTROL,
  description:
    "See and change this app's built-in settings (you are the primary Bot, so you may). Actions: " +
    'overview (team, models, Auto routing, check-ins, Telegram, computer, app permissions, saved approvals, usage); ' +
    'bot_details {bot_name} (memories, skills, routines); ' +
    'set_bot {bot_name, model?, effort?, multitask?, mode?, pinned?, department? (sidebar group; "" removes; works for group chats too)}; add_memory {bot_name, text}; ' +
    'set_auto {fast?, standard?, powerful?, free_only?}; ' +
    'and, with the user\'s approval: delete_bot {bot_name}, set_primary {bot_name}, remove_memory {bot_name, text}, delete_skill {bot_name, skill}, ' +
    'set_default_model {model}, set_app_permission {app, permission: default|always_allow|ask|blocked}, clear_approval {tool}. ' +
    'Use the other tools for routines (create_routine…), check-ins (set_checkins), Bots\' jobs and instructions (create_bot / update_bot) and groups. ' +
    'Keys, tokens and passwords are set by the user in Settings, never here.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: [...ACTIONS] },
      bot_name: { type: 'string' },
      model: { type: 'string', description: 'A model id, "auto", or "default" (the account model)' },
      effort: { type: 'string', enum: ['low', 'medium', 'high'] },
      multitask: { type: 'boolean' },
      mode: { type: 'string', enum: ['personal', 'teammate'] },
      pinned: { type: 'boolean' },
      department: { type: 'string', description: 'Sidebar department name, or "" to take it out' },
      text: { type: 'string' },
      skill: { type: 'string' },
      fast: { type: 'string' },
      standard: { type: 'string' },
      powerful: { type: 'string' },
      free_only: { type: 'boolean' },
      app: { type: 'string', description: 'App (toolkit) slug, e.g. gmail' },
      permission: { type: 'string', enum: ['default', 'always_allow', 'ask', 'blocked'] },
      tool: { type: 'string', description: 'The tool or action slug of a saved approval' },
    },
    required: ['action'],
    additionalProperties: false,
  },
};

/** The approval decision for one app_control call: reads and small changes run; the rest ask. */
export async function appControlPolicy(userId: string, args: any): Promise<{ decision: 'allow' | 'ask'; key: string; title: string }> {
  const action = String(args?.action ?? '');
  const key = `${APP_CONTROL}.${action}`;
  if (!ASK[action]) return { decision: 'allow', key, title: `App settings: ${action}` };
  const saved = await db.prepare('SELECT mode FROM policies WHERE user_id=? AND tool=?').get(userId, key) as { mode: string } | undefined;
  return { decision: saved?.mode === 'always_allow' ? 'allow' : 'ask', key, title: `App settings: ${ASK[action]}` };
}

export const isPrimaryBot = async (botId: string) => { const b = await getBotRow(botId); return !!b && !!b.is_primary && !b.hidden; };

const ok = (data: unknown, summary: string) => ({ output: JSON.stringify({ ok: true, ...(typeof data === 'object' && data ? data : { result: data }) }), summary });
const fail = (error: string) => ({ output: JSON.stringify({ ok: false, error }), summary: 'Not changed' });

async function botNamed(userId: string, name: unknown) {
  const n = String(name ?? '').trim().toLowerCase();
  if (!n) return null;
  return (await db.prepare("SELECT * FROM bots WHERE user_id=? AND COALESCE(hidden,0)=0 AND lower(name)=?").get(userId, n) as any) ?? null;
}

/** One part of the overview; a part that can't be read shows as unavailable instead of failing the rest. */
async function safe<T>(fn: () => T | Promise<T>, fallback: T | string = 'unavailable'): Promise<T | string> {
  try { return await fn(); } catch { return fallback; }
}

async function overview(userId: string) {
  const bots = await Promise.all((await db.prepare("SELECT * FROM bots WHERE user_id=? AND COALESCE(hidden,0)=0 ORDER BY created_at").all(userId) as any[]).map(async (b) => ({
    name: b.name, kind: b.kind ?? 'agent', job: b.label || undefined, primary: !!b.is_primary || undefined,
    model: b.model || 'default', effort: b.effort || undefined, multitask: !!b.multitask || undefined, mode: b.mode, pinned: !!b.pinned || undefined, department: b.department || undefined,
    skills: (await db.prepare('SELECT COUNT(*) n FROM skills WHERE bot_id=?').get(b.id) as any).n,
    memories: (await db.prepare('SELECT COUNT(*) n FROM memories WHERE bot_id=?').get(b.id) as any).n,
    routines: (await listRoutines(b.id)).length,
  })));
  const prov = await getProviderRow(userId);
  const routing = await getRouting(userId);
  let week: UsageRow[] = [];
  try { week = await usageRows(userId, now() - 7 * 86_400_000, 0); } catch { /* no usage yet */ }
  const usage = { requests: week.reduce((s, r) => s + r.requests, 0), inputTokens: week.reduce((s, r) => s + r.inputTokens, 0), outputTokens: week.reduce((s, r) => s + r.outputTokens, 0) };
  const perms = (await Promise.all((await savedToolkitSlugs(userId)).map(async (app) => ({ app, permission: await appPermissionFor(userId, app) })))).filter((p) => p.permission !== 'default');
  const approvals = await db.prepare('SELECT tool, mode FROM policies WHERE user_id=?').all(userId);
  let comp: Awaited<ReturnType<typeof computerState>> | null = null;
  try { comp = await computerState(userId); } catch { /* no computer yet */ }
  return {
    bots,
    ai_provider: prov ? { preset: prov.preset, default_model: prov.model, key: prov.key_enc ? 'saved (not shown)' : 'none' } : 'server default',
    auto_routing: { fast: routing.fast || '(guessed)', standard: routing.standard || '(default model)', powerful: routing.powerful || '(guessed)', free_only: routing.freeOnly },
    checkins: await safe(async () => await getCheckins(userId)),
    telegram: await safe(async () => await telegramStatusForPrompt(userId)),
    computer: comp ? { status: comp.status, backend: comp.backend } : 'unavailable',
    app_permissions: perms,
    saved_approvals: approvals,
    saved_keys: await safe(async () => (await listSecrets(userId)).map((s) => s.name)),
    saved_logins: await safe(async () => (await listLogins(userId)).map((l) => l.label || l.site)),
    usage_last_7_days: usage,
  };
}

export async function runAppControl(args: any, ctx: { userId: string; botId: string }): Promise<{ output: string; summary?: string }> {
  const { userId, botId } = ctx;
  if (!(await isPrimaryBot(botId))) return fail('Only the primary Bot (Chief of Staff) can change app settings.');
  const a = args ?? {};
  const action = String(a.action ?? '');
  const target = async () => await botNamed(userId, a.bot_name);

  switch (action) {
    case 'overview': {
      const o = await overview(userId);
      try { (o as any).auto_models = await tierModels(userId, await providerFor(userId)).then((t) => ({ fast: t.fast, standard: t.standard, powerful: t.powerful })); } catch { /* provider can't list */ }
      return ok(o, 'Read app settings');
    }
    case 'bot_details': {
      const b = await target();
      if (!b) return fail(`No Bot called ${a.bot_name}.`);
      const memories = (await db.prepare('SELECT text, created_at FROM memories WHERE bot_id=? ORDER BY created_at').all(b.id) as any[]).map((m) => m.text);
      const skills = (await listSkills(b.id)).map((s) => (isBuiltinSkillName(s.name) ? `${s.name} (built-in)` : s.name));
      const routines = (await listRoutines(b.id)).map((r) => ({ name: r.name, enabled: !!r.enabled, schedule: r.description, prompt: r.prompt.slice(0, 300) }));
      return ok({ bot: { name: b.name, job: b.label, description: b.description, instructions: b.instructions, model: b.model || 'default', effort: b.effort, multitask: !!b.multitask, mode: b.mode }, memories, skills, routines }, `Read ${b.name}`);
    }
    case 'set_bot': {
      const b = await target();
      const onlyDepartment = Object.keys(a).every((k) => ['action', 'bot_name', 'department'].includes(k));
      if (!b || (b.kind === 'room' && !onlyDepartment)) return fail(b ? `${b.name} is a group chat; only its department can be set here.` : `No Bot called ${a.bot_name}.`);
      const changed: string[] = [];
      const set = async (col: string, v: unknown, label: string) => { await db.prepare(`UPDATE bots SET ${col}=?, updated_at=? WHERE id=?`).run(v, now(), b.id); changed.push(label); };
      if (a.model !== undefined) {
        const m = String(a.model).trim();
        await set('model', !m || m === 'default' ? null : m.slice(0, 200), `model → ${m || 'default'}`);
      }
      if (a.effort !== undefined) { if (!['low', 'medium', 'high'].includes(a.effort)) return fail('effort must be low, medium or high.'); await set('effort', a.effort, `effort → ${a.effort}`); }
      if (a.multitask !== undefined) await set('multitask', a.multitask ? 1 : 0, `multitasking ${a.multitask ? 'on' : 'off'}`);
      if (a.mode !== undefined) { if (!['personal', 'teammate'].includes(a.mode)) return fail('mode must be personal or teammate.'); await set('mode', a.mode, `mode → ${a.mode}`); }
      if (a.pinned !== undefined) await set('pinned', a.pinned ? 1 : 0, a.pinned ? 'pinned' : 'unpinned');
      if (a.department !== undefined) {
        const d = String(a.department ?? '').replace(/\s+/g, ' ').trim();
        if (d.length > 40) return fail('Department names are up to 40 characters.');
        await set('department', d || null, d ? `department → ${d}` : 'removed from its department');
      }
      if (!changed.length) return fail('Nothing to change. Give model, effort, multitask, mode, pinned or department.');
      hub.emit(userId, { type: 'roster' });
      return ok({ bot: b.name, changed }, `Updated ${b.name}`);
    }
    case 'add_memory': {
      const b = await target();
      const text = String(a.text ?? '').trim().slice(0, 500);
      if (!b || !text) return fail('Give bot_name and text.');
      await db.prepare('INSERT INTO memories(id,bot_id,text,created_at) VALUES (?,?,?,?)').run(newId('mem'), b.id, text, now());
      hub.emit(userId, { type: 'memories', botId: b.id });
      return ok({ bot: b.name }, `Added a memory to ${b.name}`);
    }
    case 'remove_memory': {
      const b = await target();
      const text = String(a.text ?? '').trim().toLowerCase();
      if (!b || !text) return fail('Give bot_name and the memory text (or part of it).');
      const hits = (await db.prepare('SELECT id, text FROM memories WHERE bot_id=?').all(b.id) as any[]).filter((m) => m.text.toLowerCase().includes(text));
      if (hits.length !== 1) return fail(hits.length ? `${hits.length} memories match; be more specific: ${hits.slice(0, 5).map((h) => h.text).join(' | ')}` : 'No memory matches that text.');
      await db.prepare('DELETE FROM memories WHERE id=?').run(hits[0].id);
      hub.emit(userId, { type: 'memories', botId: b.id });
      return ok({ bot: b.name, removed: hits[0].text }, `Removed a memory from ${b.name}`);
    }
    case 'delete_skill': {
      const b = await target();
      const name = String(a.skill ?? '').trim();
      if (!b || !name) return fail('Give bot_name and skill.');
      if (isBuiltinSkillName(name)) return fail(`${name} is built into the app for every Bot and can't be deleted.`);
      const r = await db.prepare('DELETE FROM skills WHERE bot_id=? AND lower(name)=lower(?)').run(b.id, name);
      if (!r.changes) return fail(`${b.name} has no skill called ${name}.`);
      hub.emit(userId, { type: 'memories', botId: b.id });
      return ok({ bot: b.name, deleted: name }, `Deleted ${name}`);
    }
    case 'set_primary': {
      const b = await target();
      if (!b || b.kind === 'room') return fail(`No Bot called ${a.bot_name}.`);
      await db.prepare('UPDATE bots SET is_primary = (id = ?) WHERE user_id=?').run(b.id, userId);
      hub.emit(userId, { type: 'roster' });
      return ok({ primary: b.name, note: 'You are no longer the primary Bot.' }, `${b.name} is now primary`);
    }
    case 'delete_bot': {
      const b = await target();
      if (!b) return fail(`No Bot called ${a.bot_name}.`);
      if (b.id === botId) return fail("You can't delete yourself.");
      if (b.is_primary) return fail("That's the primary Bot; make another Bot primary first.");
      for (const r of (await listRoutines(b.id))) await unscheduleRoutine(r.id);
      await db.prepare('DELETE FROM screens WHERE bot_id=?').run(b.id);
      await db.prepare('DELETE FROM bots WHERE id=?').run(b.id);
      deleteBotAttachments(b.id);
      hub.emit(userId, { type: 'roster' });
      return ok({ deleted: b.name }, `Deleted ${b.name}`);
    }
    case 'set_auto': {
      const patch: any = {};
      for (const k of ['fast', 'standard', 'powerful'] as const) if (a[k] !== undefined) patch[k] = String(a[k]).trim() === 'default' ? '' : String(a[k]).trim();
      if (a.free_only !== undefined) patch.freeOnly = !!a.free_only;
      if (!Object.keys(patch).length) return fail('Give fast, standard, powerful (model ids, or "default") or free_only.');
      await setRouting(userId, patch);
      return ok({ auto_routing: await getRouting(userId) }, 'Updated Auto');
    }
    case 'set_default_model': {
      const row = await getProviderRow(userId);
      const model = String(a.model ?? '').trim().slice(0, 200);
      if (!row) return fail('No AI provider is saved; the user sets one up in Settings → AI provider.');
      if (!model) return fail('Give model.');
      if (splitModelRef(model).slug) return fail('The default model must be on the main provider. Models on other providers ("name::model") go in the Auto tiers or a Bot\'s own model.');
      await saveProvider(userId, { preset: row.preset, baseURL: row.base_url, api: row.api === 'responses' ? 'responses' : 'chat', model, vision: !!row.vision });
      return ok({ default_model: model }, `Default model → ${model}`);
    }
    case 'set_app_permission': {
      const app = String(a.app ?? '').trim().toLowerCase();
      if (!/^[a-z0-9_-]{1,64}$/.test(app)) return fail('Give the app slug, e.g. gmail.');
      if (!isAppPermission(a.permission)) return fail('permission must be default, always_allow, ask or blocked.');
      await setAppPermission(userId, app, a.permission);
      return ok({ app, permission: a.permission }, `${app}: ${a.permission}`);
    }
    case 'clear_approval': {
      const tool = String(a.tool ?? '').trim();
      const r = await db.prepare('DELETE FROM policies WHERE user_id=? AND tool=?').run(userId, tool);
      return r.changes ? ok({ cleared: tool }, `Cleared ${tool}`) : fail(`No saved approval for ${tool}.`);
    }
    default:
      return fail(`Unknown action "${action}". Actions: ${ACTIONS.join(', ')}.`);
  }
}

