import type { ResolvedProvider } from './store.js';
import { recordUsage } from '../usage.js';

/**
 * Bots keep their history as Responses API items (messages, function_call, function_call_output,
 * plus provider-specific items like reasoning and compaction). This file turns that history into
 * whatever the active provider accepts, and turns Chat Completions output back into Responses items,
 * so a Bot keeps its history when the user switches providers.
 */

const NO_VISION = '[image omitted: the selected model can’t read images]';

/** Item types every Responses provider understands. Anything else is provider-specific. */
const PORTABLE = new Set(['message', 'function_call', 'function_call_output']);
const isPortable = (it: any) => !it?.type || PORTABLE.has(it.type);

/** Source tag on provider-specific items, so they're only replayed to the provider that made them. */
export const SRC = '_src';
export const srcOf = (p: ResolvedProvider) => (p.isXai ? 'xai' : `${p.preset}:${p.baseURL}`);

/** Tag provider-specific output items before they're stored. */
export function tagOutput(items: any[], p: ResolvedProvider): any[] {
  const src = srcOf(p);
  return items.map((it) => (isPortable(it) ? it : { ...it, [SRC]: src }));
}

function stripImages(content: any[]): any[] {
  return content.map((c) => (c?.type === 'input_image' ? { type: 'input_text', text: NO_VISION } : c));
}

/** History for a Responses API provider: drop other providers' private items and our tags. */
export function toResponsesInput(items: any[], p: ResolvedProvider): any[] {
  const src = srcOf(p);
  const out: any[] = [];
  for (const it of items) {
    if (!isPortable(it)) {
      // Untagged private items are from before providers were configurable, which was always xAI.
      if ((it[SRC] ?? 'xai') !== src) continue;
      const { [SRC]: _drop, ...rest } = it;
      out.push(rest);
      continue;
    }
    if (!p.vision) {
      if (it.type === 'function_call_output' && Array.isArray(it.output)) { out.push({ ...it, output: stripImages(it.output) }); continue; }
      if (it.role === 'user' && Array.isArray(it.content)) { out.push({ ...it, content: stripImages(it.content) }); continue; }
    }
    out.push(it);
  }
  return out;
}

// ---------- Chat Completions ----------

const textOfParts = (parts: any[]) => parts.map((c) => (typeof c === 'string' ? c : c?.text ?? '')).filter(Boolean).join('\n');

/** Responses content parts -> chat content (a plain string when there are no images). */
function chatContent(content: any, vision: boolean): any {
  if (!Array.isArray(content)) return String(content ?? '');
  const parts: any[] = [];
  for (const c of content) {
    if (c?.type === 'input_image' || c?.type === 'image_url') {
      const url = typeof c.image_url === 'string' ? c.image_url : c.image_url?.url;
      if (vision && url) parts.push({ type: 'image_url', image_url: { url } });
      else parts.push({ type: 'text', text: NO_VISION });
    } else {
      const text = typeof c === 'string' ? c : c?.text ?? c?.refusal ?? '';
      if (text) parts.push({ type: 'text', text });
    }
  }
  return parts.every((x) => x.type === 'text') ? parts.map((x) => x.text).join('\n') : parts;
}

/** Responses history -> chat messages. Consecutive function calls become one assistant message with tool_calls. */
export function toChatMessages(items: any[], vision: boolean): any[] {
  const msgs: any[] = [];
  let assistant: { role: 'assistant'; content: string | null; tool_calls?: any[] } | null = null;
  let pendingImages: any[] = [];
  const flushAssistant = () => {
    if (assistant) msgs.push(assistant);
    assistant = null;
  };
  const flushImages = () => {
    if (!pendingImages.length) return;
    msgs.push({ role: 'user', content: [{ type: 'text', text: 'Images returned by the tool calls above:' }, ...pendingImages] });
    pendingImages = [];
  };

  for (const it of items) {
    if (!isPortable(it)) continue; // reasoning, compaction, search calls: provider-private
    if (it.type === 'function_call') {
      flushImages();
      if (!assistant) assistant = { role: 'assistant', content: null };
      (assistant.tool_calls ??= []).push({ id: it.call_id, type: 'function', function: { name: it.name, arguments: it.arguments || '{}' } });
      continue;
    }
    if (it.type === 'function_call_output') {
      flushAssistant();
      let text: string;
      if (Array.isArray(it.output)) {
        text = textOfParts(it.output.filter((c: any) => c?.type !== 'input_image')) || '(see image)';
        for (const c of it.output) {
          if (c?.type !== 'input_image') continue;
          if (vision) pendingImages.push({ type: 'image_url', image_url: { url: c.image_url } });
          else text += `\n${NO_VISION}`;
        }
      } else text = String(it.output ?? '');
      msgs.push({ role: 'tool', tool_call_id: it.call_id, content: text });
      continue;
    }
    // Role-based message.
    flushImages();
    const role = it.role;
    if (role === 'assistant') {
      flushAssistant();
      const t = chatContent(it.content, false);
      assistant = { role: 'assistant', content: typeof t === 'string' ? t : textOfParts(t) };
    } else if (role === 'system' || role === 'developer') {
      flushAssistant();
      const content = typeof it.content === 'string' ? it.content : textOfParts(it.content ?? []);
      // Many chat templates and APIs (Mistral, Qwen, some vLLM/NIM models) reject a system message that
      // isn't first. Fold later ones into the leading system message instead.
      if (msgs.length && msgs.some((m) => m.role !== 'system')) {
        const head = msgs[0]?.role === 'system' ? msgs[0] : null;
        if (head) head.content = `${head.content}\n\n${content}`;
        else msgs.unshift({ role: 'system', content });
      } else msgs.push({ role: 'system', content });
    } else {
      flushAssistant();
      msgs.push({ role: 'user', content: chatContent(it.content, vision) });
    }
  }
  flushAssistant();
  flushImages();
  return msgs;
}

/** Responses tool definitions -> chat tools. Built-in tools (web_search, x_search) are dropped. */
export function toChatTools(tools: any[]): any[] {
  return tools
    .filter((t) => t?.type === 'function')
    .map((t) => (t.function ? t : { type: 'function', function: { name: t.name, description: t.description ?? '', parameters: t.parameters ?? { type: 'object', properties: {} } } }));
}

export interface ChatStreamResult {
  output: any[];
  inputTokens?: number;
  outputTokens?: number;
}

/** Stream a chat completion, reporting text as it arrives, and return Responses-style output items. */
export async function streamChat(
  p: ResolvedProvider,
  messages: any[],
  tools: any[],
  signal: AbortSignal,
  onText: (delta: string) => void,
): Promise<ChatStreamResult> {
  const body: any = { model: p.model, messages, stream: true, stream_options: { include_usage: true } };
  if (tools.length) body.tools = tools;
  const stream: any = await p.client.chat.completions.create(body, { signal });

  let text = '';
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  const calls = new Map<number, { id: string; name: string; arguments: string }>();
  for await (const chunk of stream as AsyncIterable<any>) {
    if (chunk?.error) throw new Error(chunk.error.message ?? 'model error');
    if (chunk?.usage?.prompt_tokens) inputTokens = chunk.usage.prompt_tokens;
    if (chunk?.usage?.completion_tokens) outputTokens = chunk.usage.completion_tokens;
    const delta = chunk?.choices?.[0]?.delta;
    if (!delta) continue;
    if (typeof delta.content === 'string' && delta.content) {
      text += delta.content;
      onText(delta.content);
    }
    for (const tc of delta.tool_calls ?? []) {
      const i = tc.index ?? calls.size;
      const cur = calls.get(i) ?? { id: '', name: '', arguments: '' };
      if (tc.id) cur.id = tc.id;
      if (tc.function?.name) cur.name += tc.function.name;
      if (tc.function?.arguments) cur.arguments += tc.function.arguments;
      calls.set(i, cur);
    }
  }

  const output: any[] = [];
  if (text.trim()) output.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
  for (const [i, c] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
    if (!c.name) continue;
    output.push({ type: 'function_call', call_id: c.id || `call_${Date.now().toString(36)}_${i}`, name: c.name, arguments: c.arguments || '{}' });
  }
  return { output, inputTokens, outputTokens };
}

// ---------- one-shot text (summaries, memory extraction) ----------

/** Ask the provider for plain text. Used for summaries and memory extraction. */
export async function completeText(p: ResolvedProvider, system: string, user: string, opts: { json?: { name: string; schema: any }; meter?: { userId?: string; botId?: string }; timeoutMs?: number } = {}): Promise<string> {
  const reqOpts = opts.timeoutMs ? { timeout: opts.timeoutMs, maxRetries: 0 } : undefined;
  const meter = async (u: any, inKey: string, outKey: string) => {
    if (opts.meter) await recordUsage({ ...opts.meter, kind: 'background', provider: p.preset, model: p.model, inputTokens: u?.[inKey], outputTokens: u?.[outKey] });
  };
  if (p.api === 'responses') {
    const body: any = { model: p.model, input: [{ role: 'system', content: system }, { role: 'user', content: user }], store: false };
    if (p.isXai || p.preset === 'openai') body.reasoning = { effort: 'low' };
    if (opts.json) body.text = { format: { type: 'json_schema', name: opts.json.name, schema: opts.json.schema, strict: true } };
    const res: any = await p.client.responses.create(body, reqOpts);
    await meter(res.usage, 'input_tokens', 'output_tokens');
    return String(res.output_text ?? '').trim();
  }
  const sys = opts.json ? `${system}\n\nReply with only a JSON object that matches this JSON schema, no other text:\n${JSON.stringify(opts.json.schema)}` : system;
  const res: any = await p.client.chat.completions.create({ model: p.model, messages: [{ role: 'system', content: sys }, { role: 'user', content: user }] }, reqOpts);
  await meter(res.usage, 'prompt_tokens', 'completion_tokens');
  let out = String(res.choices?.[0]?.message?.content ?? '').trim();
  // Reasoning models on some hosts put their thinking inline.
  out = out.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  if (opts.json) {
    const m = out.match(/\{[\s\S]*\}/);
    out = m ? m[0] : out;
  }
  return out;
}
