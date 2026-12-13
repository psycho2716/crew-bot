import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crewbot-app-perm-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.DATABASE_URL = 'memory://';
process.env.COMPOSIO_API_KEY = 'test';
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret';
process.env.TEAMMATES_NO_SCHEDULER = '1';

const { db, now } = await import('../src/db.js');
const { appPermissionFor, setAppPermission } = await import('../src/app-permissions.js');
const { policyFor } = await import('../src/agent/tools.js');
const { api } = await import('../src/routes.js');
const { token } = await import('../src/lib/ids.js');

const userId = 'usr_app_perm';
await db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, 'perm@test.local', 'Tester', now());

const write = 'GOOGLEDRIVE_CREATE_FILE';
const read = 'GOOGLEDRIVE_LIST_FILES';

describe('app permissions', { concurrency: false }, () => {
  test('default asks before writes and allows reads', async () => {
    assert.equal((await policyFor(userId, write, {})).decision, 'ask');
    assert.equal((await policyFor(userId, read, {})).decision, 'allow');
  });

  test('always allow lets writes through, except an explicit per-tool block', async () => {
    await setAppPermission(userId, 'googledrive', 'always_allow');
    assert.equal((await policyFor(userId, write, {})).decision, 'allow');
    assert.equal((await policyFor(userId, read, {})).decision, 'allow');
    await db.prepare("INSERT INTO policies(user_id,tool,mode) VALUES (?,?, 'blocked')").run(userId, write);
    assert.equal((await policyFor(userId, write, {})).decision, 'block');
    await db.prepare('DELETE FROM policies WHERE user_id=? AND tool=?').run(userId, write);
  });

  test('ask every time requires approval even for reads', async () => {
    await setAppPermission(userId, 'googledrive', 'ask');
    await db.prepare("INSERT INTO policies(user_id,tool,mode) VALUES (?,?, 'always_allow')").run(userId, write);
    assert.equal((await policyFor(userId, read, {})).decision, 'ask');
    assert.equal((await policyFor(userId, write, {})).decision, 'ask');
    await db.prepare('DELETE FROM policies WHERE user_id=? AND tool=?').run(userId, write);
  });

  test('blocked stops every operation on that app', async () => {
    await setAppPermission(userId, 'googledrive', 'blocked');
    assert.equal((await policyFor(userId, read, {})).decision, 'block');
    assert.equal((await policyFor(userId, write, {})).decision, 'block');
    const batch = await policyFor(userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: read }, { tool_slug: 'GMAIL_SEND_EMAIL' }] });
    assert.equal(batch.decision, 'block');
    assert.equal(batch.toolkit, 'googledrive');
  });

  test('clearing the app permission restores the per-tool fallback', async () => {
    await setAppPermission(userId, 'googledrive', 'default');
    assert.equal(await db.prepare('SELECT mode FROM app_policies WHERE user_id=? AND toolkit=?').get(userId, 'googledrive'), undefined);
    assert.equal((await policyFor(userId, write, {})).decision, 'ask');
    assert.equal((await policyFor(userId, read, {})).decision, 'allow');
    const other = await policyFor(userId, 'GMAIL_SEND_EMAIL', {});
    assert.equal(other.decision, 'ask');
    assert.equal(other.toolkit, 'gmail');
  });

  test('a saved row is scoped to that user and that toolkit', async () => {
    const otherId = 'usr_app_perm_other';
    await db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(otherId, 'other-perm@test.local', 'Other', now());
    await setAppPermission(userId, 'googledrive', 'always_allow');
    await setAppPermission(otherId, 'googledrive', 'blocked');
    assert.equal((await policyFor(userId, write, {})).decision, 'allow');
    assert.equal((await policyFor(otherId, write, {})).decision, 'block');
    assert.equal((await policyFor(userId, 'GMAIL_SEND_EMAIL', {})).decision, 'ask');
    await setAppPermission(userId, 'googledrive', 'default');
    await setAppPermission(otherId, 'googledrive', 'default');
  });

  test('blocked wins over a read-only fallback and a per-tool always allow', async () => {
    await setAppPermission(userId, 'googledrive', 'blocked');
    await db.prepare("INSERT INTO policies(user_id,tool,mode) VALUES (?,?, 'always_allow')").run(userId, read);
    assert.equal((await policyFor(userId, read, {})).decision, 'block');
    await db.prepare('DELETE FROM policies WHERE user_id=? AND tool=?').run(userId, read);
    await setAppPermission(userId, 'googledrive', 'default');
  });

  test('ask overrides a per-tool always allow on a read', async () => {
    await setAppPermission(userId, 'googledrive', 'ask');
    await db.prepare("INSERT INTO policies(user_id,tool,mode) VALUES (?,?, 'always_allow')").run(userId, read);
    assert.equal((await policyFor(userId, read, {})).decision, 'ask');
    await db.prepare('DELETE FROM policies WHERE user_id=? AND tool=?').run(userId, read);
    await setAppPermission(userId, 'googledrive', 'default');
  });

  test('an underscored toolkit slug matches the whole prefix, not the first segment', async () => {
    await setAppPermission(userId, '  Google_Maps ', 'blocked');
    const readMap = await policyFor(userId, 'GOOGLE_MAPS_GET_DIRECTION', {});
    assert.equal(readMap.decision, 'block');
    assert.equal(readMap.toolkit, 'google_maps');
    assert.equal(readMap.title, 'Google maps: get direction');
    assert.equal((await policyFor(userId, 'GOOGLEDRIVE_CREATE_FILE', {})).decision, 'ask');
    await setAppPermission(userId, 'google_maps', 'always_allow');
    await db.prepare("INSERT INTO policies(user_id,tool,mode) VALUES (?,?, 'blocked')").run(userId, 'GOOGLE_MAPS_GEOCODE_ADDRESS');
    assert.equal((await policyFor(userId, 'GOOGLE_MAPS_GEOCODE_ADDRESS', {})).decision, 'block');
    assert.equal((await policyFor(userId, 'GOOGLE_MAPS_GET_DIRECTION', {})).decision, 'allow');
    await db.prepare('DELETE FROM policies WHERE user_id=? AND tool=?').run(userId, 'GOOGLE_MAPS_GEOCODE_ADDRESS');
    await setAppPermission(userId, 'google', 'always_allow');
    await setAppPermission(userId, 'google_maps', 'default');
    const leaked = await policyFor(userId, 'GOOGLE_MAPS_GEOCODE_ADDRESS', {});
    assert.equal(leaked.toolkit, 'google_maps');
    assert.equal(leaked.decision, 'ask');
    await setAppPermission(userId, 'google', 'default');
  });

  test('a policy inserted without the helper still matches on the next check', async () => {
    await db.prepare("INSERT INTO app_policies(user_id,toolkit,mode) VALUES (?,?, 'blocked')").run(userId, 'one_drive');
    const pol = await policyFor(userId, 'ONE_DRIVE_LIST_FILES', {});
    assert.equal(pol.decision, 'block');
    assert.equal(pol.toolkit, 'one_drive');
    await setAppPermission(userId, 'one_drive', 'default');
    assert.equal((await policyFor(userId, 'ONE_DRIVE_LIST_FILES', {})).decision, 'allow');
  });

  test('a batch asks when any app asks, and blocks when any app is blocked', async () => {
    await setAppPermission(userId, 'gmail', 'always_allow');
    await setAppPermission(userId, 'googledrive', 'ask');
    const ask = await policyFor(userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL' }, { tool_slug: read }] });
    assert.equal(ask.decision, 'ask');
    assert.equal(ask.toolkit, 'googledrive');
    await setAppPermission(userId, 'googledrive', 'blocked');
    const blocked = await policyFor(userId, 'COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: 'GMAIL_SEND_EMAIL' }, { tool_slug: read }] });
    assert.equal(blocked.decision, 'block');
    assert.equal(blocked.toolkit, 'googledrive');
    await setAppPermission(userId, 'gmail', 'default');
    await setAppPermission(userId, 'googledrive', 'default');
  });

  test('PUT /apps/:slug/permission saves, clears, and rejects a bad slug or mode', async () => {
    const session = token();
    await db.prepare('INSERT INTO auth_sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)').run(session, userId, now(), now() + 3_600_000);
    const headers = { cookie: `teammates_session=${session}`, 'content-type': 'application/json' };
    const put = (slug: string, body: unknown) => api.request(`/apps/${encodeURIComponent(slug)}/permission`, {
      method: 'PUT',
      headers,
      body: JSON.stringify(body),
    });

    const anon = await api.request('/apps/gmail/permission', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ permission: 'blocked' }) });
    assert.equal(anon.status, 401);

    for (const slug of ['not a slug', '../gmail', 'gmail/extra', `${'a'.repeat(65)}`, 'gmail!']) {
      const bad = await put(slug, { permission: 'blocked' });
      assert.equal(bad.status, 400, slug);
      assert.deepEqual(await bad.json(), { error: 'Bad app' });
    }

    const badMode = await put('gmail', { permission: 'allow' });
    assert.equal(badMode.status, 400);
    assert.deepEqual(await badMode.json(), { error: 'Bad permission' });

    const junk = await api.request('/apps/gmail/permission', { method: 'PUT', headers, body: 'not-json' });
    assert.equal(junk.status, 400);

    const saved = await put('GMAIL', { permission: 'always_allow' });
    assert.equal(saved.status, 200);
    assert.deepEqual(await saved.json(), { ok: true, slug: 'gmail', permission: 'always_allow' });
    assert.equal((await appPermissionFor(userId, 'gmail')), 'always_allow');
    assert.equal((await policyFor(userId, 'GMAIL_SEND_EMAIL', {})).decision, 'allow');

    const cleared = await put('gmail', { permission: 'default' });
    assert.equal(cleared.status, 200);
    assert.deepEqual(await cleared.json(), { ok: true, slug: 'gmail', permission: 'default' });
    assert.equal(await db.prepare('SELECT mode FROM app_policies WHERE user_id=? AND toolkit=?').get(userId, 'gmail'), undefined);
    assert.equal((await policyFor(userId, 'GMAIL_SEND_EMAIL', {})).decision, 'ask');
  });
});
