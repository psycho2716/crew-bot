import { Hono } from 'hono';
import { db, now } from './db.js';
import { requireUser, type AuthVars } from './lib/auth.js';

/**
 * Usage: every model call (tokens in and out) and every tool action a Bot takes, so the user can see
 * what they used per week in Settings → Usage. Tokens are as the provider reported them; providers that
 * don't report usage add a request with 0 tokens.
 */

// Schema: server/migrations.

/** chat: a Bot's reply turn. background: summaries and memory upkeep. tool: one tool action. */
export type UsageKind = 'chat' | 'background' | 'tool';

const userOfBot = async (botId: string) => (await db.prepare('SELECT user_id FROM bots WHERE id=?').get(botId) as any)?.user_id as string | undefined;

export async function recordUsage(e: { userId?: string; botId?: string; kind: UsageKind; provider?: string; model?: string; inputTokens?: number; outputTokens?: number; costUsd?: number }) {
  try {
    const userId = e.userId ?? (e.botId ? (await userOfBot(e.botId)) : undefined);
    if (!userId) return;
    const n = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);
    const cost = Number.isFinite(Number(e.costUsd)) && Number(e.costUsd) > 0 ? Number(e.costUsd) : 0;
    await db.prepare('INSERT INTO usage_events(user_id,bot_id,kind,provider,model,input_tokens,output_tokens,cost_usd,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
            .run(userId, e.botId ?? null, e.kind, String(e.provider ?? '').slice(0, 60), String(e.model ?? '').slice(0, 120), n(e.inputTokens), n(e.outputTokens), cost, now());
  } catch (err) {
    // Usage is bookkeeping; never fail a Bot's turn over it.
    console.warn('[usage] record failed', (err as Error).message);
  }
}

export interface UsageRow {
  /** Local calendar day, YYYY-MM-DD, in the timezone offset the client sent. */
  day: string;
  botId: string | null;
  kind: UsageKind;
  model: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
}

/** Daily totals per Bot, kind and model since `from`. `tzOffsetMin` is JavaScript's getTimezoneOffset(). */
export async function usageRows(userId: string, from: number, tzOffsetMin: number): Promise<UsageRow[]> {
  const shift = -tzOffsetMin * 60_000;
  return (await db.prepare(`
    SELECT to_char(to_timestamp((created_at + ?) / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, bot_id, kind, model,
           COUNT(*) AS requests, SUM(input_tokens) AS input, SUM(output_tokens) AS output
    FROM usage_events WHERE user_id=? AND created_at >= ?
    GROUP BY day, bot_id, kind, model ORDER BY day`).all(shift, userId, from) as any[])
    .map((r) => ({ day: r.day, botId: r.bot_id, kind: r.kind, model: r.model, requests: r.requests, inputTokens: r.input ?? 0, outputTokens: r.output ?? 0 }));
}

// Old rows are only needed for the history the page shows.
const KEEP_MS = 400 * 24 * 3600_000;
setInterval(async () => { await db.prepare('DELETE FROM usage_events WHERE created_at < ?').run(now() - KEEP_MS); }, 24 * 3600_000).unref();

// ---------- routes: /api/usage ----------

export const usageApi = new Hono<AuthVars>();
usageApi.use('*', requireUser);

usageApi.get('/', async (c) => {
  const weeks = Math.min(Math.max(Number(c.req.query('weeks')) || 12, 1), 52);
  const tz = Math.min(Math.max(Number(c.req.query('tzOffset')) || 0, -840), 840);
  // One extra week so the first (partial) week shown is complete.
  const from = now() - (weeks + 1) * 7 * 24 * 3600_000;
  return c.json({ rows: await usageRows(c.get('user').id, from, tz) });
});
