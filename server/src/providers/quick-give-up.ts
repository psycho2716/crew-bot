import OpenAI from 'openai';

/**
 * How long a Bot's turn waits for a model to start answering before it gives up on that model.
 *
 * The shared client in providers/store.ts waits 360 s and retries twice, so a model that sends nothing back
 * (a free model stuck in a queue) kept a Bot on "thinking" for up to ~15 minutes with nothing in the log.
 * Turn calls use this shorter wait and no retries instead; Auto then switches to another model.
 *
 * Only the wait for the first response counts: the OpenAI client stops its timer once the response headers
 * arrive, so a long streamed answer is not cut off.
 */
export const FIRST_RESPONSE_MS = 90_000;

type HasClient = { client: any };

/**
 * A copy of the provider whose chat.completions.create and responses.create calls give up after `ms`
 * with no retries. Everything else on the client is the original, and the original client is not changed.
 * Options the caller passes (its abort signal) are kept.
 */
export function withQuickGiveUp<T extends HasClient>(p: T, ms: number = FIRST_RESPONSE_MS): T {
  const quick = { timeout: ms, maxRetries: 0 };
  const original = p.client;
  const wrap = (resource: any) => ({ create: (body: unknown, opts?: Record<string, unknown>) => resource.create(body, { ...quick, ...opts }) });
  const client = new Proxy(original, {
    get(target, key) {
      if (key === 'chat') return { ...target.chat, completions: wrap(target.chat.completions) };
      if (key === 'responses') return wrap(target.responses);
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { ...p, client };
}

/** True when a model call failed because the model sent nothing back in time. */
export function isNoAnswer(e: unknown): boolean {
  return e instanceof OpenAI.APIConnectionTimeoutError;
}

/** What the chat shows when a Bot's model sent nothing back. */
export function noAnswerNote(model: string, ms: number = FIRST_RESPONSE_MS): string {
  return `The model ${model} didn't answer within ${Math.round(ms / 1000)} seconds, so I stopped waiting. Try again, or pick another model for this Bot.`;
}
