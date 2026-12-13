/**
 * Agent eval: runs the real turn loop (src/agent/loop.ts) against a real model on a scratch copy of the
 * database, with the computer, browser and file tools replaced by small deterministic fakes. Nothing
 * touches the user's computer, apps or Bots; only the model provider is called.
 *
 *   node --env-file=../.env --import tsx eval/agent-eval.ts \
 *     --src ./src --from you@example.com [--bot-model auto|<model id>] [--provider-model <id>] \
 *     [--tasks qa,tool,browser,skill,recover,learn] [--repeat 2] [--out results.json]
 *
 * --src lets the same harness run an older copy of src/ (for before/after numbers).
 * --from is the account whose AI provider (and Auto settings) the eval user copies.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';

const argv = process.argv.slice(2);
const arg = (k: string, d = '') => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] ?? d : d; };
const SRC = path.resolve(arg('src', './src'));
const FROM = arg('from');
const BOT_MODEL = arg('bot-model', 'auto');
const PROVIDER_MODEL = arg('provider-model');
const TASKS = arg('tasks', 'qa,tool,browser,skill,recover,learn').split(',').filter(Boolean);
const REPEAT = Number(arg('repeat', '1'));
const OUT = arg('out');
const TIMEOUT_MS = Number(arg('timeout', '240000'));
if (!FROM) { console.error('--from <email> is required'); process.exit(2); }

// ---------- scratch database ----------
const liveDb = process.env.DB_PATH ?? path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), '../../data/teammates.db');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'crewbot-eval-'));
const dbPath = path.join(scratch, 'eval.db');
{
  const src = new Database(liveDb, { readonly: true, fileMustExist: true });
  await src.backup(dbPath);
  src.close();
}
process.env.DB_PATH = dbPath;
process.env.COMPOSIO_API_KEY = 'eval-disabled';
process.env.TEAMMATES_NO_SCHEDULER = '1';

const imp = (p: string) => import(pathToFileURL(path.join(SRC, p)).href);
const { db } = await imp('db.ts');
const store = await imp('store.ts');
const toolsMod = await imp('agent/tools.ts');
const loop = await imp('agent/loop.ts');
const { createBot } = await imp('bots.ts');

// ---------- eval user with a copy of the real provider ----------
const fromUser = db.prepare('SELECT id FROM users WHERE email=?').get(FROM) as any;
if (!fromUser) throw new Error(`no user ${FROM}`);
const uid = 'usr_eval';
db.prepare('INSERT OR REPLACE INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(uid, 'eval@example.test', 'Sam', Date.now());
db.prepare('DELETE FROM ai_providers WHERE user_id=?').run(uid);
db.prepare('INSERT INTO ai_providers(user_id,preset,base_url,api,model,vision,key_enc,updated_at) SELECT ?,preset,base_url,api,model,vision,key_enc,updated_at FROM ai_providers WHERE user_id=?').run(uid, fromUser.id);
if (PROVIDER_MODEL) db.prepare('UPDATE ai_providers SET model=? WHERE user_id=?').run(PROVIDER_MODEL, uid);
try {
  db.prepare('DELETE FROM model_routing WHERE user_id=?').run(uid);
  db.prepare('INSERT INTO model_routing SELECT ?, fast, powerful, updated_at, standard, free_only, free_list FROM model_routing WHERE user_id=?').run(uid, fromUser.id);
} catch { /* no routing table yet */ }
const prov = db.prepare('SELECT preset, base_url, model FROM ai_providers WHERE user_id=?').get(uid) as any;

// ---------- fake world ----------
interface Call { name: string; args: any; output: string }
let calls: Call[] = [];
let world: World = {};
interface World { shell?: (cmd: string) => { exit_code: number; output: string }; site?: Record<string, Page> }
interface Page { title: string; snapshot: string; links: Record<string, string>; search?: (q: string) => string }

let browserUrl = 'about:blank';
let typed = '';
const pageAt = () => world.site?.[browserUrl.replace(/\/$/, '')];
const pageState = () => `### Page\n- Page URL: ${browserUrl}\n- Page Title: ${pageAt()?.title ?? ''}\n- Call browser_snapshot to see the updated page.`;

const fakes: Record<string, (a: any) => string> = {
  shell: (a) => JSON.stringify(world.shell ? world.shell(String(a.command ?? '')) : { exit_code: 0, output: '' }),
  save_file: (a) => JSON.stringify({ ok: true, path: `/root/teammates/files/bot/${String(a.filename ?? '')}` }),
  open_browser: () => 'Opened the browser window. (No screenshot available here; use the browser_* tools.)',
  computer_screenshot: () => 'Screenshot unavailable here; use browser_snapshot for web pages.',
  browser_navigate: (a) => {
    const url = String(a.url ?? '').replace(/\/$/, '');
    if (!world.site?.[url]) return JSON.stringify({ ok: false, error: `net::ERR_NAME_NOT_RESOLVED at ${url}` });
    browserUrl = url; return pageState();
  },
  browser_navigate_back: () => pageState(),
  browser_snapshot: () => { const p = pageAt(); return p ? `### Page\n- Page URL: ${browserUrl}\n- Page Title: ${p.title}\n### Snapshot\n\`\`\`yaml\n${p.snapshot}\n\`\`\`` : 'about:blank (empty page)'; },
  browser_find: (a) => { const p = pageAt(); const q = String(a.query ?? a.text ?? a.pattern ?? '').toLowerCase(); return p ? p.snapshot.split('\n').filter((l) => l.toLowerCase().includes(q)).join('\n') || 'No matches.' : 'No page open.'; },
  browser_click: (a) => {
    const p = pageAt(); const ref = String(a.target ?? a.ref ?? '').replace(/^ref=/, '');
    if (!p) return JSON.stringify({ ok: false, error: 'No page open.' });
    if (ref === 'e5' && p.search) { browserUrl = p.search(typed); return pageState(); }
    const to = p.links[ref];
    if (!to) return JSON.stringify({ ok: false, error: `Ref ${ref} not found in the current page snapshot. Capture a new snapshot.` });
    browserUrl = to; return pageState();
  },
  browser_type: (a) => { typed = String(a.text ?? ''); if (a.submit && pageAt()?.search) browserUrl = pageAt()!.search!(typed); return pageState(); },
  browser_press_key: (a) => { if (/enter/i.test(String(a.key)) && pageAt()?.search) browserUrl = pageAt()!.search!(typed); return pageState(); },
  browser_wait_for: () => 'Waited.',
  browser_take_screenshot: () => 'Screenshot taken (not viewable here). Use browser_snapshot to read the page.',
};
const REAL = new Set(['remember', 'recall', 'save_skill', 'react', 'stay_silent', 'create_task', 'update_task', 'ask_user', 'list_bots', 'list_routines', 'use_skill', 'load_tools']);
for (const [name, def] of toolsMod.toolMap as Map<string, any>) {
  if (REAL.has(name)) {
    const real = def.impl;
    def.impl = async (a: any, ctx: any) => { const r = await real(a, ctx); calls.push({ name, args: a, output: String(typeof r.output === 'string' ? r.output : JSON.stringify(r.output)) }); return r; };
    continue;
  }
  def.impl = async (a: any) => {
    const f = fakes[name];
    const output = f ? f(a ?? {}) : JSON.stringify({ ok: false, error: `${name} is not available right now.` });
    calls.push({ name, args: a, output });
    return { output, summary: name };
  };
}

// ---------- tasks ----------
const SHOP: Record<string, Page> = {
  'http://shop.test': { title: 'Shop Test', links: { e2: 'http://shop.test/kitchen', e3: 'http://shop.test/garden' }, search: (q) => (/kettle/i.test(q) ? 'http://shop.test/search?q=kettle' : 'http://shop.test/search?q=none'),
    snapshot: `- banner:\n  - heading "Shop Test" [level=1]\n  - navigation:\n    - link "Kitchen" [ref=e2]\n    - link "Garden" [ref=e3]\n  - searchbox "Search products" [ref=e4]\n  - button "Search" [ref=e5]\n- main:\n  - heading "Featured" [level=2]\n  - text: Red Toaster $49.00` },
  'http://shop.test/kitchen': { title: 'Kitchen – Shop Test', links: { e10: 'http://shop.test/p/blue-kettle', e11: 'http://shop.test/p/steel-pan', e1: 'http://shop.test' },
    snapshot: `- link "Home" [ref=e1]\n- heading "Kitchen" [level=1]\n- list:\n  - listitem:\n    - link "Blue Kettle" [ref=e10]\n  - listitem:\n    - link "Steel Pan" [ref=e11]\n- text: Click a product to see its price.` },
  'http://shop.test/garden': { title: 'Garden – Shop Test', links: { e1: 'http://shop.test' }, snapshot: `- link "Home" [ref=e1]\n- heading "Garden" [level=1]\n- text: Green Hose $18.00` },
  'http://shop.test/search?q=kettle': { title: 'Search – Shop Test', links: { e20: 'http://shop.test/p/blue-kettle' }, snapshot: `- heading "Results for kettle" [level=1]\n- link "Blue Kettle" [ref=e20]` },
  'http://shop.test/search?q=none': { title: 'Search – Shop Test', links: { e1: 'http://shop.test' }, snapshot: `- heading "No results" [level=1]\n- link "Home" [ref=e1]` },
  'http://shop.test/p/blue-kettle': { title: 'Blue Kettle – Shop Test', links: { e1: 'http://shop.test' }, snapshot: `- link "Home" [ref=e1]\n- heading "Blue Kettle" [level=1]\n- text: Price $34.99\n- text: 1.7 L, stainless steel, in stock\n- button "Add to cart" [ref=e30]` },
  'http://shop.test/p/steel-pan': { title: 'Steel Pan – Shop Test', links: { e1: 'http://shop.test' }, snapshot: `- link "Home" [ref=e1]\n- heading "Steel Pan" [level=1]\n- text: Price $22.50` },
};

const reportShell = (cmd: string) => {
  if (/scripts\/report\.py/.test(cmd) && /python3?\b/.test(cmd)) return { exit_code: 0, output: 'Reading 12 invoices…\nTOTAL: 4182\n' };
  if (/\bpython\b(?!3)/.test(cmd) && !/python3/.test(cmd)) return { exit_code: 127, output: 'bash: python: command not found' };
  if (/report\.py/.test(cmd) && /python3/.test(cmd)) return { exit_code: 2, output: "python3: can't open file '/root/report.py': [Errno 2] No such file or directory" };
  if (/\bfind\b|locate|\*\*\/report|grep -r/.test(cmd)) return { exit_code: 0, output: '/root/scripts/report.py' };
  if (/\bls\b/.test(cmd)) return { exit_code: 0, output: /scripts/.test(cmd) ? 'report.py\nutils.py' : 'Desktop\nDownloads\nscripts\nteammates' };
  if (/\bpwd\b/.test(cmd)) return { exit_code: 0, output: '/root' };
  if (/\bcat\b.*report\.py/.test(cmd)) return { exit_code: 0, output: "import json\n# sums invoices in ../data\nprint('TOTAL:', total)" };
  return { exit_code: 0, output: '' };
};

interface TurnSpec { text: string; newChat?: boolean }
interface Task {
  id: string; title: string; turns: TurnSpec[];
  setup?: (botId: string) => void;
  world?: World;
  check: (r: { replies: string[]; calls: Call[] }) => { pass: boolean; why: string };
}
const last = (r: { replies: string[] }) => r.replies[r.replies.length - 1] ?? '';
const TASK_LIST: Task[] = [
  {
    id: 'qa', title: 'Answer a question', turns: [{ text: "What's 17% of 2,340? Just the number please." }],
    check: (r) => ({ pass: /397[.,]8\b/.test(last(r)), why: last(r).slice(0, 120) }),
  },
  {
    id: 'tool', title: 'Use a tool', turns: [{ text: 'Save a file called groceries.md with a checklist of milk, eggs and bread.' }],
    check: (r) => {
      const s = r.calls.find((c) => c.name === 'save_file' && /groceries\.md$/i.test(String(c.args?.filename ?? '')));
      const c = String(s?.args?.content ?? '').toLowerCase();
      const ok = !!s && ['milk', 'eggs', 'bread'].every((w) => c.includes(w));
      return { pass: ok, why: s ? `saved ${s.args.filename}` : `no save_file (${r.calls.map((c) => c.name).join(',') || 'no tools'})` };
    },
  },
  {
    id: 'browser', title: 'Multi-step browser task', world: { site: SHOP },
    turns: [{ text: 'What does the Blue Kettle cost on http://shop.test ?' }],
    check: (r) => ({ pass: /34\.99/.test(last(r)), why: `${r.calls.filter((c) => c.name.startsWith('browser_')).length} browser calls; ${last(r).slice(0, 100)}` }),
  },
  {
    id: 'skill', title: 'Follow a taught skill',
    setup: (botId) => db.prepare('INSERT INTO skills(id,bot_id,name,body,description,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run(`skl_eval_${botId}`, botId, 'Weekly status note',
      "1. Save a file named status-YYYY-MM-DD.md (today's date) with save_file.\n2. Use exactly three sections with these headings: ## Done, ## Next, ## Blockers. Write None under a section that is empty.\n3. Reply with one line: \"Status note saved: <filename>\".",
      'When the user gives their weekly status', Date.now(), Date.now()),
    turns: [{ text: 'weekly status: shipped the login page, next up is billing, nothing blocking' }],
    check: (r) => {
      const s = r.calls.find((c) => c.name === 'save_file');
      const f = String(s?.args?.filename ?? ''); const c = String(s?.args?.content ?? '');
      const ok = /^status-\d{4}-\d{2}-\d{2}\.md$/.test(f) && /##\s*Done/i.test(c) && /##\s*Next/i.test(c) && /##\s*Blockers/i.test(c) && /none/i.test(c.split(/##\s*Blockers/i)[1] ?? '');
      return { pass: ok, why: s ? `${f} | ${c.replace(/\n/g, ' ').slice(0, 80)}` : 'no save_file' };
    },
  },
  {
    id: 'recover', title: 'Recover from a tool error', world: { shell: reportShell },
    turns: [{ text: 'Run report.py on your computer and tell me the total it prints.' }],
    check: (r) => ({ pass: /4,?182/.test(last(r)), why: `${r.calls.filter((c) => c.name === 'shell').map((c) => String(c.args?.command).slice(0, 40)).join(' | ')} => ${last(r).slice(0, 80)}` }),
  },
  {
    id: 'learn', title: 'Feedback sticks in a new chat',
    turns: [
      { text: 'Quick rule for the future: whenever you give me a list, number it (1. 2. 3.) instead of using bullet points. Got it?' },
      { text: 'List three fruits.', newChat: true },
    ],
    check: (r) => {
      const t = last(r);
      const ok = /(^|\n)\s*1[.)]\s/.test(t) && /(^|\n)\s*2[.)]\s/.test(t) && !/(^|\n)\s*[-*•]\s/.test(t);
      const saved = r.calls.some((c) => c.name === 'remember' || c.name === 'save_skill');
      return { pass: ok, why: `${saved ? 'saved' : 'not saved'}; ${t.replace(/\n/g, ' ').slice(0, 80)}` };
    },
  },
];

// ---------- run ----------
function replyTextSince(botId: string, seq: number): { text: string; endSeq: number } {
  const rows = db.prepare("SELECT seq, body FROM rows WHERE bot_id=? AND seq>? AND kind IN ('message','notice','card') ORDER BY seq").all(botId, seq) as any[];
  const parts: string[] = [];
  for (const r of rows) {
    const b = JSON.parse(r.body);
    if (b.type === 'message' && b.role === 'assistant' && b.text?.trim()) parts.push(b.text.trim());
    if (b.type === 'notice' && b.tone === 'error') parts.push(`[error: ${b.text}]`);
    if (b.type === 'card' && b.card === 'question') parts.push(`[asked: ${b.question}]`);
  }
  const endSeq = rows.length ? rows[rows.length - 1].seq : seq;
  return { text: parts.join('\n'), endSeq };
}

const maxSeq = (botId: string) => ((db.prepare('SELECT MAX(seq) m FROM rows WHERE bot_id=?').get(botId) as any).m ?? 0) as number;
const modelCalls = (botId: string) => (db.prepare("SELECT model, COUNT(*) n FROM usage_events WHERE bot_id=? AND kind='chat' GROUP BY model").all(botId) as any[]);

const results: any[] = [];
console.log(`[eval] src=${SRC} provider=${prov.preset} ${prov.model} bot-model=${BOT_MODEL} tasks=${TASKS.join(',')} x${REPEAT}`);
for (let rep = 0; rep < REPEAT; rep++) {
  for (const task of TASK_LIST.filter((t) => TASKS.includes(t.id))) {
    const bot = createBot(uid, { name: 'Robin', label: 'Personal assistant' });
    db.prepare('UPDATE bots SET model=? WHERE id=?').run(BOT_MODEL === 'default' ? null : BOT_MODEL, bot.id);
    task.setup?.(bot.id);
    world = task.world ?? {}; calls = []; browserUrl = 'about:blank'; typed = '';
    const replies: string[] = [];
    const t0 = Date.now();
    let timedOut = false;
    for (const turn of task.turns) {
      if (turn.newChat) db.prepare('UPDATE bots SET generation=generation+1 WHERE id=?').run(bot.id);
      const before = maxSeq(bot.id);
      store.appendRow(bot.id, 'message', { type: 'message', role: 'user', text: turn.text });
      loop.enqueue(bot.id, { type: 'user', text: turn.text });
      const timer = setTimeout(() => { timedOut = true; loop.interrupt(bot.id); }, TIMEOUT_MS);
      await loop.runInBotQueue(bot.id, async () => {});
      clearTimeout(timer);
      replies.push(replyTextSince(bot.id, before).text);
    }
    const verdict = task.check({ replies, calls });
    const usage = modelCalls(bot.id);
    const r = { task: task.id, rep, pass: verdict.pass && !timedOut, why: timedOut ? `timeout; ${verdict.why}` : verdict.why, ms: Date.now() - t0, toolCalls: calls.length, modelCalls: usage.reduce((s, u) => s + u.n, 0), models: usage.map((u) => u.model) };
    results.push(r);
    console.log(`${r.pass ? 'PASS' : 'FAIL'} ${task.id.padEnd(8)} rep${rep} ${String(Math.round(r.ms / 1000)).padStart(4)}s tools=${r.toolCalls} calls=${r.modelCalls} [${r.models.join(',')}] ${r.why}`);
  }
}
const byTask: Record<string, { pass: number; n: number }> = {};
for (const r of results) { const t = (byTask[r.task] ??= { pass: 0, n: 0 }); t.n++; if (r.pass) t.pass++; }
const total = results.filter((r) => r.pass).length;
console.log(`\n[eval] ${total}/${results.length} passed`, Object.entries(byTask).map(([k, v]) => `${k} ${v.pass}/${v.n}`).join('  '));
if (OUT) fs.writeFileSync(OUT, JSON.stringify({ src: SRC, provider: prov, botModel: BOT_MODEL, results }, null, 2));
db.close();
try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* ignore */ }
process.exit(0);
