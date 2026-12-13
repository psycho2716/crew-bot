import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SignJWT, exportJWK, generateKeyPair, createLocalJWKSet } from 'jose';

/** Supabase sign-in: tokens are checked, linked to existing accounts by email, and new sign-ups follow ALLOWED_EMAILS. */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crewbot-supa-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.DATABASE_URL = 'memory://';
process.env.COMPOSIO_API_KEY = 'test';
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret';
process.env.TEAMMATES_NO_SCHEDULER = '1';
process.env.SUPABASE_URL = 'https://proj.supabase.test/';
process.env.SUPABASE_ANON_KEY = 'anon';
process.env.ALLOWED_EMAILS = 'owner@example.test,@team.test';

const { db, now } = await import('../src/db.js');
const { setSupabaseKeysForTests } = await import('../src/lib/supabase-auth.js');
const { api } = await import('../src/routes.js');
const { Hono } = await import('hono');

const { desktopAuthApi } = await import('../src/desktop-auth.js');
const app = new Hono();
app.route('/api/auth/desktop', desktopAuthApi);
app.route('/api', api);

const { publicKey, privateKey } = await generateKeyPair('ES256');
setSupabaseKeysForTests(createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), alg: 'ES256', kid: 'k1' }] }));

const token = (claims: Record<string, unknown>, opts: { iss?: string; exp?: string } = {}) =>
  new SignJWT({ role: 'authenticated', amr: [{ method: 'otp' }], ...claims })
    .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
    .setIssuer(opts.iss ?? 'https://proj.supabase.test/auth/v1')
    .setAudience('authenticated')
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? '5m')
    .sign(privateKey);

const signIn = async (t: string) => app.request('/api/auth/supabase', { method: 'POST', headers: { Authorization: `Bearer ${t}` } });

await db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run('usr_existing', 'Owner@Example.test', 'Owner', now());

test('/auth/me tells the app how to reach Supabase', async () => {
  const r = await (await app.request('/api/auth/me')).json() as any;
  assert.deepEqual(r.supabase, { url: 'https://proj.supabase.test', anonKey: 'anon' });
});

test('an existing account is linked by email and keeps its id', async () => {
  const res = await signIn(await token({ sub: 'sb-1', email: 'owner@example.test' }));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('set-cookie') ?? '', /teammates_session=/);
  const u = await db.prepare('SELECT id, supabase_uid FROM users WHERE id=?').get('usr_existing') as any;
  assert.equal(u.supabase_uid, 'sb-1');
  // Signing in again finds the account by its Supabase id.
  assert.equal((await signIn(await token({ sub: 'sb-1', email: 'owner@example.test' }))).status, 200);
});

test('a different Supabase user with the same email cannot take over a linked account', async () => {
  assert.equal((await signIn(await token({ sub: 'sb-other', email: 'owner@example.test' }))).status, 403);
});

test('new sign-ups follow ALLOWED_EMAILS, and an allowed one gets a Chief of Staff', async () => {
  assert.equal((await signIn(await token({ sub: 'sb-2', email: 'stranger@gmail.test' }))).status, 403);
  assert.equal(await db.prepare('SELECT 1 FROM users WHERE email=?').get('stranger@gmail.test'), undefined);
  assert.equal((await signIn(await token({ sub: 'sb-3', email: 'new@team.test' }))).status, 200);
  const u = await db.prepare('SELECT id FROM users WHERE email=?').get('new@team.test') as any;
  const bot = await db.prepare('SELECT name, is_primary FROM bots WHERE user_id=?').get(u.id) as any;
  assert.equal(bot.is_primary, 1);
});

test('bad tokens are refused', async () => {
  assert.equal((await signIn(await token({ sub: 'sb-1', email: 'owner@example.test' }, { iss: 'https://evil.test/auth/v1' }))).status, 401);
  assert.equal((await signIn(await token({ sub: 'sb-1', email: 'owner@example.test' }, { exp: '-1m' }))).status, 401);
  assert.equal((await signIn(await token({ sub: 'sb-1', email: 'owner@example.test', amr: [{ method: 'password' }] }))).status, 401);
  assert.equal((await signIn(await token({ sub: 'sb-4', email: 'owner@example.test', is_anonymous: true }))).status, 401);
  assert.equal((await signIn('not-a-jwt')).status, 401);
});

test('the Composio return page is reachable without a session', async () => {
  const res = await app.request('/api/apps/callback?slug=gmail');
  assert.notEqual(res.status, 401);
  assert.equal((await app.request('/api/bots')).status, 401);
});

test('desktop sign-in: the browser approves, only the app holding the secret gets a session', async () => {
  const post = (p: string, body: unknown, cookie?: string) => app.request(`/api/auth/desktop/${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
  const start = await (await post('start', { device: 'Eric<script>PC' })).json() as any;
  assert.match(start.url, /\?desktop=/);
  assert.equal((await post('claim', { code: start.code, secret: start.secret })).status, 202);
  assert.equal((await post('approve', { code: start.code })).status, 401, 'approving needs a signed-in browser');
  const signin = await signIn(await token({ sub: 'sb-1', email: 'owner@example.test' }));
  const cookie = (signin.headers.get('set-cookie') ?? '').split(';')[0];
  const pending = await (await app.request(`/api/auth/desktop/pending/${start.code}`, { headers: { cookie } })).json() as any;
  assert.equal(pending.device, 'EricscriptPC');
  assert.equal((await post('approve', { code: start.code }, cookie)).status, 200);
  assert.equal((await post('claim', { code: start.code, secret: 'wrong' })).status, 410);
  const claimed = await (await post('claim', { code: start.code, secret: start.secret })).json() as any;
  assert.equal(claimed.cookie.name, 'teammates_session');
  const me = await (await app.request('/api/auth/me', { headers: { cookie: `teammates_session=${claimed.cookie.value}` } })).json() as any;
  assert.equal(me.user.id, 'usr_existing');
  assert.equal((await post('claim', { code: start.code, secret: start.secret })).status, 410, 'a code works once');
});
