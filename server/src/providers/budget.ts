import crypto from 'node:crypto';
import { db, now } from '../db.js';
import { freeModels, freeWhy, getRouting, guessTiers, listModelInfo, withModel } from './auto.js';
import type { ResolvedProvider } from './store.js';

/**
 * Spending guard for paid models. Every model call in a Bot's turn asks reserveCall() first: free models
 * always pass; a paid model passes only while the owner's limits (per request, per 24 hours, per calendar
 * month) leave room for its estimated cost. The estimate is held as a reservation until the call ends, so
 * Bots running at the same time can't all slip under a limit together. After the call, chargeCall() works
 * out the real cost from the tokens used, and that is what usage_events records.
 *
 * With no limits saved (or limits switched off) nothing is blocked, but costs are still recorded.
 * Reservations live in this process's memory: the app runs as one server process.
 */

// Schema: server/migrations (spend_limits, model_prices, usage_events.cost_usd).

export interface Price { inputPerM: number; outputPerM: number; source: 'yours' | 'provider' | 'built-in' }
export type ModelCost = { free: true; why: string } | { free: false; price: Price | null };

/** Prices for well-known models, US dollars per million tokens, used when the provider's list has none. */
const BUILT_IN: { match: RegExp; inputPerM: number; outputPerM: number }[] = [
  { match: /^(x-ai\/)?grok-4\.7($|-)/i, inputPerM: 2, outputPerM: 6 },
];

/** Room left for the answer when estimating a call: reasoning tokens are billed as output too. */
const EST_OUTPUT_TOKENS = 8_000;
const DAY_MS = 24 * 3600_000;

const refOf = (p: ResolvedProvider) => p.ref ?? p.model;

/** What the provider's current model costs: free (and why), or its price (null = unknown). */
export async function modelCost(userId: string, p: ResolvedProvider): Promise<ModelCost> {
  const why = await freeWhy(userId, p);
  if (why) return { free: true, why };
  const own = await db.prepare('SELECT input_per_m, output_per_m FROM model_prices WHERE user_id=? AND model=?').get(userId, refOf(p)) as any;
  if (own) return { free: false, price: { inputPerM: Number(own.input_per_m), outputPerM: Number(own.output_per_m), source: 'yours' } };
  try {
    const listed = (await listModelInfo(userId, p)).prices[p.model];
    if (listed) return { free: false, price: { ...listed, source: 'provider' } };
  } catch { /* provider can't list models */ }
  const known = BUILT_IN.find((b) => b.match.test(p.model));
  return { free: false, price: known ? { inputPerM: known.inputPerM, outputPerM: known.outputPerM, source: 'built-in' } : null };
}

export const costOf = (price: Pick<Price, 'inputPerM' | 'outputPerM'>, inputTokens: number, outputTokens: number) =>
  (Math.max(0, inputTokens) * price.inputPerM + Math.max(0, outputTokens) * price.outputPerM) / 1e6;

// ---------- limits ----------

export interface Limits { enforced: boolean; dailyUsd: number | null; monthlyUsd: number | null; perTurnUsd: number | null }

const num = (v: unknown): number | null => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) || Number(v) < 0 ? null : Number(v));

export async function getLimits(userId: string): Promise<Limits> {
  const r = await db.prepare('SELECT enforced, daily_usd, monthly_usd, per_turn_usd FROM spend_limits WHERE user_id=?').get(userId) as any;
  if (!r) return { enforced: false, dailyUsd: null, monthlyUsd: null, perTurnUsd: null };
  return { enforced: !!r.enforced, dailyUsd: num(r.daily_usd), monthlyUsd: num(r.monthly_usd), perTurnUsd: num(r.per_turn_usd) };
}

export async function setLimits(userId: string, l: Limits): Promise<void> {
  await db.prepare(`INSERT INTO spend_limits(user_id, enforced, daily_usd, monthly_usd, per_turn_usd, updated_at) VALUES (?,?,?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET enforced=excluded.enforced, daily_usd=excluded.daily_usd, monthly_usd=excluded.monthly_usd, per_turn_usd=excluded.per_turn_usd, updated_at=excluded.updated_at`)
          .run(userId, l.enforced ? 1 : 0, num(l.dailyUsd), num(l.monthlyUsd), num(l.perTurnUsd), now());
}

const monthStart = (t: number) => { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); };

async function spentSince(userId: string, since: number): Promise<number> {
  const r = await db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS s FROM usage_events WHERE user_id=? AND created_at>=?').get(userId, since) as any;
  return Number(r?.s ?? 0);
}

export interface Spend { last24h: number; thisMonth: number; reserved: number }
export async function spending(userId: string): Promise<Spend> {
  const t = now();
  return { last24h: await spentSince(userId, t - DAY_MS), thisMonth: await spentSince(userId, monthStart(t)), reserved: reservedTotal(userId) };
}

// ---------- reservations and per-request spend ----------

const reservations = new Map<string, Map<string, number>>();
const turnSpend = new Map<string, number>();

const reservedTotal = (userId: string) => [...(reservations.get(userId)?.values() ?? [])].reduce((a, b) => a + b, 0);

/** Start counting a new request's paid spend for this Bot (the per-request limit). */
export function startTurn(botId: string): void { turnSpend.set(botId, 0); }
export const turnSpent = (botId: string) => turnSpend.get(botId) ?? 0;

/** Thrown when a paid model may not be used for this call. `reason` is for the user. */
export class BudgetBlocked extends Error {
  readonly budgetBlocked = true;
  constructor(readonly reason: string) { super(reason); }
}
export const isBudgetBlocked = (e: any): e is BudgetBlocked => !!e?.budgetBlocked;

export interface Hold { userId: string; id: string | null; cost: ModelCost }

const usd = (n: number) => `$${n < 1 ? n.toFixed(2) : n.toFixed(2).replace(/\.00$/, '')}`;

/**
 * Before a model call: let it through, holding its estimated cost, or throw BudgetBlocked. Free models and
 * accounts without limits are never blocked. `inputTokens` is an estimate of what is being sent.
 */
export async function reserveCall(userId: string, botId: string, p: ResolvedProvider, inputTokens: number): Promise<Hold> {
  const cost = await modelCost(userId, p);
  if (cost.free) return { userId, id: null, cost };
  const limits = await getLimits(userId);
  if (!limits.enforced) return { userId, id: null, cost };
  const model = refOf(p);
  if (!cost.price) throw new BudgetBlocked(`${model} has no known price, so it isn't used while spending limits are on. Add its price in Settings → AI provider → Spending limits.`);
  const est = costOf(cost.price, inputTokens, EST_OUTPUT_TOKENS);
  if (limits.perTurnUsd !== null && turnSpent(botId) + est > limits.perTurnUsd) {
    throw new BudgetBlocked(`This request reached its ${usd(limits.perTurnUsd)} limit for paid models.`);
  }
  const s = await spending(userId);
  if (limits.dailyUsd !== null && s.last24h + s.reserved + est > limits.dailyUsd) {
    throw new BudgetBlocked(`Paid models reached the ${usd(limits.dailyUsd)} limit for 24 hours (${usd(s.last24h)} spent).`);
  }
  if (limits.monthlyUsd !== null && s.thisMonth + s.reserved + est > limits.monthlyUsd) {
    throw new BudgetBlocked(`Paid models reached the ${usd(limits.monthlyUsd)} monthly limit (${usd(s.thisMonth)} spent).`);
  }
  const id = crypto.randomUUID();
  const mine = reservations.get(userId) ?? new Map<string, number>();
  mine.set(id, est);
  reservations.set(userId, mine);
  return { userId, id, cost };
}

/** After the call (or when it failed): let go of the held estimate. */
export function releaseCall(hold: Hold | null | undefined): void {
  if (!hold?.id) return;
  const mine = reservations.get(hold.userId);
  mine?.delete(hold.id);
  if (mine && !mine.size) reservations.delete(hold.userId);
}

/** The real cost of a finished call, added to this request's spend. 0 for free models and unknown prices. */
export function chargeCall(hold: Hold | null | undefined, botId: string, inputTokens: unknown, outputTokens: unknown): number {
  if (!hold || hold.cost.free || !hold.cost.price) return 0;
  const n = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
  const usdNow = costOf(hold.cost.price, n(inputTokens), n(outputTokens));
  turnSpend.set(botId, turnSpent(botId) + usdNow);
  return usdNow;
}

/** A rough token count for what is about to be sent: about 4 characters per token. */
export function estimateTokens(...parts: unknown[]): number {
  let chars = 0;
  for (const p of parts) { try { chars += JSON.stringify(p)?.length ?? 0; } catch { /* not serialisable */ } }
  return Math.ceil(chars / 4);
}

/**
 * A free model to carry on with when a paid one is blocked: the Standard choice when it is free, else the
 * account default when free, else the strongest-looking free model. null when there is no free model.
 */
export async function freeFallback(userId: string, base: ResolvedProvider): Promise<ResolvedProvider | null> {
  const pool = (await freeModels(userId, base).catch(() => null))?.models ?? [];
  if (!pool.length) return null;
  const routing = await getRouting(userId);
  const pick = pool.includes(routing.standard) ? routing.standard
    : pool.includes(base.model) ? base.model
    : guessTiers(pool, base.model).powerful || pool[0];
  return await withModel(base, pick);
}

// ---------- prices the owner types ----------

export async function listOwnPrices(userId: string): Promise<{ model: string; inputPerM: number; outputPerM: number }[]> {
  const rows = await db.prepare('SELECT model, input_per_m, output_per_m FROM model_prices WHERE user_id=? ORDER BY model').all(userId) as any[];
  return rows.map((r) => ({ model: r.model, inputPerM: Number(r.input_per_m), outputPerM: Number(r.output_per_m) }));
}

export async function setOwnPrice(userId: string, model: string, inputPerM: number | null, outputPerM?: number | null): Promise<void> {
  const m = String(model ?? '').trim().slice(0, 200);
  if (!m) throw new Error('Give the model');
  if (inputPerM === null) { await db.prepare('DELETE FROM model_prices WHERE user_id=? AND model=?').run(userId, m); return; }
  const i = num(inputPerM), o = num(outputPerM);
  if (i === null || o === null) throw new Error('Prices must be numbers of dollars per million tokens, 0 or more');
  await db.prepare(`INSERT INTO model_prices(user_id, model, input_per_m, output_per_m, updated_at) VALUES (?,?,?,?,?)
    ON CONFLICT(user_id, model) DO UPDATE SET input_per_m=excluded.input_per_m, output_per_m=excluded.output_per_m, updated_at=excluded.updated_at`)
          .run(userId, m, i, o, now());
}
