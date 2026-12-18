import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Spending guard for paid models: limits, reservations, per-request caps and recorded costs. */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crewbot-budget-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.DATABASE_URL = 'memory://';
process.env.COMPOSIO_API_KEY = 'test';
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret';
process.env.TEAMMATES_NO_SCHEDULER = '1';

const { db, now } = await import('../src/db.js');
const store = await import('../src/providers/store.js');
const { withModel, setRouting } = await import('../src/providers/auto.js');
const budget = await import('../src/providers/budget.js');

const userId = 'usr_budget';
await db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, 'budget@test.local', 'Tester', now());
// ".invalid" never resolves, so listing models fails fast and nothing counts as free by its host.
await store.saveProvider(userId, { preset: 'custom', baseURL: 'https://main.invalid/v1', api: 'chat', model: 'main-model', vision: false, apiKey: 'main-test-key' });
await store.saveExtraProvider(userId, { name: 'Paid', preset: 'custom', baseURL: 'https://paid.invalid/v1', api: 'chat', vision: false, apiKey: 'paid-test-key' });
const base = await store.providerFor(userId);
const paid = await withModel(base, 'paid::big-model');

const addCost = (usd: number) => db.prepare('INSERT INTO usage_events(user_id,bot_id,kind,provider,model,input_tokens,output_tokens,cost_usd,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
  .run(userId, null, 'chat', 'paid', 'paid::big-model', 0, 0, usd, now());

test('without limits nothing is blocked, even a model with no known price', async () => {
  const hold = await budget.reserveCall(userId, 'bot1', paid, 1000);
  assert.equal(hold.id, null);
  assert.equal(hold.cost.free, false);
});

test('with limits on, a paid model with no price is not used', async () => {
  await budget.setLimits(userId, { enforced: true, dailyUsd: 1, monthlyUsd: 10, perTurnUsd: 0.5 });
  await assert.rejects(budget.reserveCall(userId, 'bot1', paid, 1000), (e: any) => budget.isBudgetBlocked(e) && /no known price/.test(e.reason));
});

test('a priced model is held while running, and concurrent calls cannot pass the daily limit together', async () => {
  await budget.setOwnPrice(userId, 'paid::big-model', 10, 30); // 8k output tokens est. = $0.24 + input
  budget.startTurn('botA'); budget.startTurn('botB'); budget.startTurn('botC'); budget.startTurn('botD');
  const a = await budget.reserveCall(userId, 'botA', paid, 2000); // ~$0.26 each
  const b = await budget.reserveCall(userId, 'botB', paid, 2000);
  const c = await budget.reserveCall(userId, 'botC', paid, 2000);
  assert.ok(a.id && b.id && c.id);
  assert.ok((await budget.spending(userId)).reserved > 0.7);
  await assert.rejects(budget.reserveCall(userId, 'botD', paid, 2000), (e: any) => budget.isBudgetBlocked(e) && /24 hours/.test(e.reason));
  budget.releaseCall(a); budget.releaseCall(b); budget.releaseCall(c);
  assert.equal((await budget.spending(userId)).reserved, 0);
});

test('the real cost is charged to the request, and the per-request limit stops further paid calls', async () => {
  budget.startTurn('botE');
  const h = await budget.reserveCall(userId, 'botE', paid, 1000);
  const cost = budget.chargeCall(h, 'botE', 20_000, 5_000); // 0.2 + 0.15
  budget.releaseCall(h);
  assert.ok(Math.abs(cost - 0.35) < 1e-9);
  await assert.rejects(budget.reserveCall(userId, 'botE', paid, 1000), (e: any) => budget.isBudgetBlocked(e) && /request/.test(e.reason));
  budget.startTurn('botE'); // a new request starts from zero
  budget.releaseCall(await budget.reserveCall(userId, 'botE', paid, 1000));
});

test('recorded costs count toward the daily and monthly limits', async () => {
  await addCost(0.9);
  const s = await budget.spending(userId);
  assert.ok(Math.abs(s.last24h - 0.9) < 1e-9 && Math.abs(s.thisMonth - 0.9) < 1e-9);
  budget.startTurn('botF');
  await assert.rejects(budget.reserveCall(userId, 'botF', paid, 1000), (e: any) => budget.isBudgetBlocked(e) && /24 hours/.test(e.reason));
});

test('a model marked free is never blocked, even with a $0 limit', async () => {
  await budget.setLimits(userId, { enforced: true, dailyUsd: 0, monthlyUsd: 0, perTurnUsd: 0 });
  await setRouting(userId, { freeList: ['paid::big-model'] });
  const h = await budget.reserveCall(userId, 'botG', paid, 100_000);
  assert.equal(h.cost.free, true);
  assert.equal(budget.chargeCall(h, 'botG', 1e6, 1e6), 0);
  await setRouting(userId, { freeList: null });
});

test('limits and prices are validated', async () => {
  await assert.rejects(budget.setOwnPrice(userId, '', 1, 1));
  await assert.rejects(budget.setOwnPrice(userId, 'x', 1, -1 as any));
  await budget.setOwnPrice(userId, 'paid::big-model', null);
  assert.deepEqual(await budget.listOwnPrices(userId), []);
  assert.equal(budget.costOf({ inputPerM: 2, outputPerM: 6 }, 1e6, 1e6), 8);
});
