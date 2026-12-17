import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Built-in Obsidian vault skill on every Bot, and the primary Bot's app_control tool. No model calls. */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crewbot-builtin-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.DATABASE_URL = 'memory://';
process.env.COMPOSIO_API_KEY = 'test';
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret';
process.env.TEAMMATES_NO_SCHEDULER = '1';

const { db, now } = await import('../src/db.js');
const { createBot } = await import('../src/bots.js');
const { initSubagents } = await import('../src/agent/subagents.js');
const { initRooms } = await import('../src/agent/rooms.js');
const { listSkills, skillsForPrompt } = await import('../src/agent/skills.js');
const { OBSIDIAN_SKILL, OBSIDIAN_VAULT } = await import('../src/agent/builtin-skills.js');
const { toolsForTurn, policyFor, toolMap } = await import('../src/agent/tools.js');
const { runAppControl } = await import('../src/agent/app-control.js');

initSubagents();
initRooms();
await db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_t', 't@example.test', 'Tess', now());
const chief = await createBot('usr_t', { name: 'Quinn', label: 'Chief of Staff', isPrimary: true });
const fern = await createBot('usr_t', { name: 'Fern', label: 'Researcher' });

test('every new Bot has the built-in Obsidian vault skill, with the vault path', async () => {
  for (const b of [chief, fern]) {
    const s = (await listSkills(b.id)).find((x) => x.name === OBSIDIAN_SKILL.name);
    assert.ok(s, `${b.name} has the skill`);
    assert.ok(s!.body.includes(OBSIDIAN_VAULT));
  }
  assert.ok(OBSIDIAN_VAULT.endsWith('/inbox/vault/shared-obsidian-vault'));
});

test("a Bot's own (imported) copy of the vault skill is replaced by the built-in one", async () => {
  await db.prepare('INSERT INTO skills(id,bot_id,name,body,description,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
        .run('skl_old', fern.id, 'shared-obsidian-vault', 'Vault path: /workspace/shared-obsidian-vault', 'old', now(), now());
  const copies = (await listSkills(fern.id)).filter((x) => x.name === 'shared-obsidian-vault');
  assert.equal(copies.length, 1);
  assert.ok(!copies[0].body.includes('/workspace/shared-obsidian-vault'));
  assert.ok((await skillsForPrompt(fern.id, 'add this decision to the vault')).matched.includes('shared-obsidian-vault'));
  assert.ok(!(await skillsForPrompt(fern.id, 'share this doc with Ann')).matched.includes('shared-obsidian-vault'));
});

test('the built-in documents skill and the document rules reach every Bot', async () => {
  const { DOCUMENTS_SKILL, DOCUMENT_RULES } = await import('../src/agent/builtin-skills.js');
  const { systemPrompt } = await import('../src/agent/prompt.js');
  const { SKILL_PROMPT_CHARS } = await import('../src/agent/skills.js');
  // A Bot with no saved skills sees both built-ins in full.
  const plain = await skillsForPrompt(chief.id, 'hello');
  assert.ok(plain.text.includes(OBSIDIAN_SKILL.body.slice(0, 80)));
  assert.ok(plain.text.includes(DOCUMENTS_SKILL.body.slice(0, 80)));
  const total = [OBSIDIAN_SKILL, DOCUMENTS_SKILL].reduce((n, s) => n + s.name.length + s.body.length + s.description.length + 20, 0);
  assert.ok(total <= SKILL_PROMPT_CHARS, `built-in skills fit the skill budget (${total})`);
  assert.ok((await skillsForPrompt(chief.id, 'edit this word document and keep the formatting')).matched.includes('documents'));
  const prompt = await systemPrompt('usr_t', fern.id);
  assert.ok(prompt.includes(DOCUMENT_RULES));
  assert.ok(!prompt.includes('My edit request'));
});

test('only the primary Bot gets app_control, and it always has routine and team tools', async () => {
  const names = async (botId: string) => (await toolsForTurn({ botId, request: 'hello' })).map((t) => t.name);
  const chiefTools = await names(chief.id);
  const fernTools = await names(fern.id);
  assert.ok(chiefTools.includes('app_control'));
  assert.ok(chiefTools.includes('create_routine'));
  assert.ok(chiefTools.includes('create_bot'));
  assert.ok(!fernTools.includes('app_control'));
  assert.ok(!fernTools.includes('create_routine'));
});

test('app_control: reads run, risky changes ask, and "always allow" is respected', async () => {
  assert.equal((await policyFor('usr_t', 'app_control', { action: 'overview' })).decision, 'allow');
  assert.equal((await policyFor('usr_t', 'app_control', { action: 'set_bot' })).decision, 'allow');
  assert.equal((await policyFor('usr_t', 'app_control', { action: 'delete_bot' })).decision, 'ask');
  assert.equal((await policyFor('usr_t', 'app_control', { action: 'set_app_permission' })).decision, 'ask');
  await db.prepare("INSERT INTO policies(user_id,tool,mode) VALUES (?,?,'always_allow')").run('usr_t', 'app_control.delete_skill');
  assert.equal((await policyFor('usr_t', 'app_control', { action: 'delete_skill' })).decision, 'allow');
  assert.ok(toolMap.has('app_control'));
});

test('app_control changes built-in settings, only for the primary Bot', async () => {
  const ctx = { userId: 'usr_t', botId: chief.id };
  const parse = (r: { output: string }) => JSON.parse(r.output);
  assert.equal(parse(await runAppControl({ action: 'overview' }, { userId: 'usr_t', botId: fern.id })).ok, false);
  const ov = parse(await runAppControl({ action: 'overview' }, ctx));
  assert.equal(ov.ok, true);
  assert.deepEqual(ov.bots.map((b: any) => b.name).sort(), ['Fern', 'Quinn']);
  assert.ok(!JSON.stringify(ov).includes('key_enc'));
  assert.equal(parse(await runAppControl({ action: 'set_bot', bot_name: 'fern', model: 'auto', multitask: true, effort: 'high' }, ctx)).ok, true);
  const f = await db.prepare('SELECT model, multitask, effort FROM bots WHERE id=?').get(fern.id) as any;
  assert.deepEqual([f.model, f.multitask, f.effort], ['auto', 1, 'high']);
  assert.equal(parse(await runAppControl({ action: 'add_memory', bot_name: 'Fern', text: 'Cites sources as links.' }, ctx)).ok, true);
  assert.equal(parse(await runAppControl({ action: 'remove_memory', bot_name: 'Fern', text: 'cites sources' }, ctx)).ok, true);
  assert.equal(parse(await runAppControl({ action: 'delete_skill', bot_name: 'Fern', skill: 'shared-obsidian-vault' }, ctx)).ok, false);
  assert.equal(parse(await runAppControl({ action: 'set_app_permission', app: 'gmail', permission: 'ask' }, ctx)).ok, true);
  assert.equal(parse(await runAppControl({ action: 'set_auto', powerful: 'big-model', free_only: true }, ctx)).ok, true);
  assert.equal(parse(await runAppControl({ action: 'delete_bot', bot_name: 'Quinn' }, ctx)).ok, false);
  assert.equal(parse(await runAppControl({ action: 'delete_bot', bot_name: 'Fern' }, ctx)).ok, true);
  assert.equal(await db.prepare('SELECT 1 FROM bots WHERE id=?').get(fern.id), undefined);
});

test('a status question about another Bot is sent back to that Bot, a decision is not', async () => {
  const { askingUserAboutBot } = await import('../src/agent/tools.js');
  await createBot('usr_t', { name: 'Report Drafter', label: 'Drafts reports' });
  const ctx = { userId: 'usr_t', botId: chief.id };
  const q = "Report Drafter's signatory fix on WFH-REPORT-SHEET-DECEMBER.docx — are they done?";
  assert.equal((await askingUserAboutBot(ctx, q, ['Fix done - ready for upload', 'Fix needed - still working on it'])), 'Report Drafter');
  assert.equal((await askingUserAboutBot(ctx, q, [])), null, 'asked again right after: let it through');
  assert.equal((await askingUserAboutBot(ctx, 'Should Report Drafter redo the December report?', ['Yes', 'No'])), null);
  assert.equal((await askingUserAboutBot(ctx, 'Is the upload done?', ['Yes', 'No'])), null, 'no Bot named');
});

test('chatter while a Bot is busy waits for it instead of starting a helper', async () => {
  const { isFollowUpChatter } = await import('../src/messages.js');
  for (const t of ['Hello!', 'thanks', 'Then complete it', 'go ahead', 'Is it done?', 'any update?', 'ok']) assert.ok(isFollowUpChatter(t), t);
  for (const t of ['research the other thing', 'ask me first', 'Draft the January report', 'what is the weather in Manila?']) assert.ok(!isFollowUpChatter(t), t);
});

test("a Bot's Chrome starts without the on-device AI model and with a capped cache", async () => {
  const { chromeScript, CHROME_FLAGS } = await import('../src/computer.js');
  for (const s of [chromeScript('bot_x', 'default'), chromeScript('bot_x', 'default', 'https://example.com')]) {
    assert.ok(s.includes(CHROME_FLAGS));
    assert.ok(s.includes('OptGuideOnDeviceModel'));
    assert.ok(s.includes('GenAILocalFoundationalModelSettings'));
    // Cleanup only runs on the launch path, before Chrome starts.
    assert.ok(s.indexOf('rm -rf "$P/OptGuideOnDeviceModel"') < s.indexOf('setsid nohup google-chrome'));
  }
});

test('departments: Bots and group chats can be grouped, and a new group chat joins its members\' department', async () => {
  const { createRoom } = await import('../src/agent/rooms.js');
  const { cleanDepartment } = await import('../src/routes.js');
  const { getBot } = await import('../src/store.js');
  const ctx = { userId: 'usr_t', botId: chief.id };
  const a = await createBot('usr_t', { name: 'Quiz Publisher', label: 'Publishes quizzes' });
  const b = await createBot('usr_t', { name: 'Quiz Assigner', label: 'Assigns quizzes' });
  for (const n of ['Quiz Publisher', 'Quiz Assigner']) {
    assert.equal(JSON.parse((await runAppControl({ action: 'set_bot', bot_name: n, department: '  Quiz   Workers ' }, ctx)).output).ok, true);
  }
  assert.equal((await getBot(a.id))!.department, 'Quiz Workers');
  const room = await createRoom('usr_t', 'Quiz team', [a.id, b.id]);
  assert.equal((await getBot(room))!.department, 'Quiz Workers');
  const mixed = await createRoom('usr_t', 'Mixed', [a.id, chief.id]);
  assert.equal((await getBot(mixed))!.department, null);
  assert.equal(JSON.parse((await runAppControl({ action: 'set_bot', bot_name: 'Mixed', department: 'Quiz Workers' }, ctx)).output).ok, true);
  assert.equal(JSON.parse((await runAppControl({ action: 'set_bot', bot_name: 'Mixed', model: 'auto' }, ctx)).output).ok, false);
  assert.equal(cleanDepartment(''), null);
  assert.equal(cleanDepartment('x'.repeat(41)), undefined);
});
