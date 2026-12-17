/**
 * Self-checks for a turn, written for small and free models, which more often:
 * - write a tool call as text (<tool_call>{…}</tool_call>, <function=name>{…}</function>, a bare JSON object)
 *   instead of calling the tool,
 * - send arguments that are almost-JSON (code fences, trailing commas, single quotes),
 * - call a tool by a slightly wrong name,
 * - stop with "Let me check that" and no tool call, or with an empty reply,
 * - repeat the same failing call.
 * Everything here is pure so it can be tested without a model.
 */

// ---------- reasoning text ----------

/** Text the user should see: no <think> blocks (closed, or still open while streaming), no tool-call markup. */
export function visibleText(text: string): string {
  let t = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
  const open = t.search(/<think>/i);
  if (open >= 0) t = t.slice(0, open);
  // A model that thinks without an opening tag ("…</think> answer"): keep what follows.
  const close = t.search(/<\/think>/i);
  if (close >= 0) t = t.slice(close + '</think>'.length);
  const call = t.search(/<tool_call>|<function=|\[TOOL_CALLS\]|<\|python_tag\|>/i);
  if (call >= 0) t = t.slice(0, call);
  return t.replace(/^\s+/, '');
}

/**
 * A reply that is only a stage note about sending nothing ("[Stay silent; no reply sent.]", "(no reply)",
 * "*stays quiet*", "NO_REPLY") instead of a stay_silent call. It must never reach the chat or another Bot.
 */
export function isSilenceNote(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 120) return false;
  if (/^(no[_ ]?reply|no[_ ]?response|silent|\(?silence\)?)\.?$/i.test(t)) return true;
  const inner = t.match(/^[\[(*_]{1,2}([^\])*_]{1,110})[\])*_]{1,2}\.?$/)?.[1];
  if (!inner) return false;
  return /\b(stay(s|ing)?|remain(s|ing)?|keep(s|ing)?)\s+(silent|quiet)\b|\bsilen(t|ce)\b|\bno (reply|response|message|update)s?\b|\bnothing (to (send|report|add|say)|sent)\b|\b(not|no) (replying|responding|sending)\b/i.test(inner);
}

/** Streaming text that may still turn into a silence note: hold it back until the reply is complete. */
export function mayBeSilenceNote(text: string): boolean {
  const t = text.trim();
  return t.length < 120 && /^([\[(*_]|no[_ ]?r|silen)/i.test(t);
}

// ---------- JSON repair ----------

/** Parse tool arguments, repairing common near-JSON. undefined when it can't be read. */
export function parseArgs(raw: string | undefined | null): Record<string, unknown> | undefined {
  const s = String(raw ?? '').trim();
  if (!s) return {};
  const tryParse = (x: string) => { try { const v = JSON.parse(x); return v && typeof v === 'object' && !Array.isArray(v) ? v : undefined; } catch { return undefined; } };
  const direct = tryParse(s);
  if (direct) return direct;
  // A JSON string holding JSON ("{\"a\":1}").
  try { const inner = JSON.parse(s); if (typeof inner === 'string') { const v = tryParse(inner); if (v) return v; } } catch { /* not a string */ }
  let t = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const first = t.indexOf('{');
  const lastBrace = t.lastIndexOf('}');
  if (first >= 0 && lastBrace > first) t = t.slice(first, lastBrace + 1);
  else if (first >= 0) t = t.slice(first) + '}';
  const fixes = [
    (x: string) => x,
    (x: string) => x.replace(/,\s*([}\]])/g, '$1'),
    (x: string) => x.replace(/,\s*([}\]])/g, '$1').replace(/([{,]\s*)([A-Za-z_][\w-]*)\s*:/g, '$1"$2":'),
    (x: string) => x.replace(/,\s*([}\]])/g, '$1').replace(/([{,]\s*)([A-Za-z_][\w-]*)\s*:/g, '$1"$2":').replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, (_m, g) => JSON.stringify(g)),
    (x: string) => x.replace(/\n/g, '\\n').replace(/\\n\s*([}\]])/g, '$1'),
  ];
  for (const f of fixes) { const v = tryParse(f(t)); if (v) return v; }
  return undefined;
}

// ---------- tool calls written as text ----------

export interface TextToolCall { name: string; arguments: string }

/** Tool calls a model wrote into its reply text, for tools it was offered. `rest` is the text without them. */
export function extractTextToolCalls(text: string, offered: Set<string>): { calls: TextToolCall[]; rest: string } {
  const calls: TextToolCall[] = [];
  let rest = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
  const take = (name: unknown, args: unknown): boolean => {
    const n = String(name ?? '').replace(/^functions?[.:]/, '').trim();
    if (!offered.has(n)) return false;
    const a = typeof args === 'string' ? (parseArgs(args) ?? {}) : (args && typeof args === 'object' ? args : {});
    calls.push({ name: n, arguments: JSON.stringify(a) });
    return true;
  };
  const fromObject = (o: any): boolean => {
    if (!o || typeof o !== 'object') return false;
    if (Array.isArray(o)) return o.map(fromObject).some(Boolean);
    if (o.function && typeof o.function === 'object') return take(o.function.name, o.function.arguments ?? o.function.parameters);
    return take(o.name ?? o.tool ?? o.tool_name, o.arguments ?? o.parameters ?? o.args ?? o.input);
  };
  const parseLoose = (s: string): any => {
    try { return JSON.parse(s); } catch { /* fall through */ }
    return parseArgs(s);
  };

  // <tool_call>{…}</tool_call> (Qwen, Hermes) — the closing tag is sometimes missing.
  rest = rest.replace(/<tool_call>\s*([\s\S]*?)\s*(?:<\/tool_call>|$)/gi, (m, body) => (fromObject(parseLoose(body)) ? '' : m));
  // <function=name>{…}</function> (Llama 3.x)
  rest = rest.replace(/<function=([\w.-]+)>\s*([\s\S]*?)\s*(?:<\/function>|$)/gi, (m, name, body) => (take(name, body || '{}') ? '' : m));
  // [TOOL_CALLS] [{…}] (Mistral)
  rest = rest.replace(/\[TOOL_CALLS\]\s*(\[[\s\S]*\]|\{[\s\S]*\})/g, (m, body) => (fromObject(parseLoose(body)) ? '' : m));
  // <|python_tag|>{…}
  rest = rest.replace(/<\|python_tag\|>\s*(\{[\s\S]*\})/g, (m, body) => (fromObject(parseLoose(body)) ? '' : m));
  // A fenced or bare JSON object that is only a tool call.
  if (!calls.length) {
    const fenced = rest.match(/```(?:json|tool_call)?\s*(\{[\s\S]*?\})\s*```/);
    const body = fenced ? fenced[1] : /^\s*\{[\s\S]*\}\s*$/.test(rest) ? rest.trim() : '';
    if (body) {
      const o = parseLoose(body);
      if (o && (o.name || o.function) && (o.arguments !== undefined || o.parameters !== undefined || o.function) && fromObject(o)) {
        rest = fenced ? rest.replace(fenced[0], '') : '';
      }
    }
  }
  return { calls, rest: rest.trim() };
}

// ---------- reply checks ----------

/**
 * A reply that announces work instead of doing it: "Let me check…", "I'll open the site now.", "Next, I will…".
 * Only the end of the reply matters; a finished answer that says "I'll keep an eye on it" is fine when it's
 * long, so short replies are what count.
 */
export function announcesAction(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 600) return false;
  if (/\?\s*$/.test(t)) return false; // a question to the user
  const tail = t.split(/(?<=[.!:\n])\s+/).slice(-2).join(' ');
  return /\b(let me|i'?ll|i will|i'm going to|i am going to|going to|next,? i|now i'?ll|first,? i'?ll|one moment|give me a (sec|second|moment)|working on it|on it)\b[^.?!]*(\.|:|…|!)?\s*$/i.test(tail)
    && !/\b(let me know|i'?ll (be here|wait|remind|keep an eye|follow up|get back|check back|let you know|ping you|send you|message you)|if you('d)? (like|want)|whenever you|anything else|tomorrow|tonight|next (week|time|month)|later)\b/i.test(tail);
}

/** Did this tool output report a failure? */
export function isFailure(output: unknown): boolean {
  const s = typeof output === 'string' ? output : Array.isArray(output) ? output.map((c: any) => c?.text ?? '').join('\n') : '';
  if (!s) return false;
  if (/^Tool error:/i.test(s) || /^Your arguments for /.test(s) || /^There is no tool named /.test(s)) return true;
  if (/^\{/.test(s.trim())) {
    try {
      const v = JSON.parse(s);
      if (v && typeof v === 'object') {
        if (v.ok === false || (v.error && !v.data)) return true;
        if (typeof v.exit_code === 'number' && v.exit_code !== 0) return true;
        if (v.successful === false) return true;
      }
    } catch { /* not JSON */ }
  }
  return /^(Error|Failed)\b/i.test(s.trim());
}

/** A message that teaches the Bot something to keep: a correction or a standing rule. */
export function isFeedback(text: string): boolean {
  const t = text.toLowerCase();
  return /\b(from now on|going forward|in (the )?future|next time|every time|always|never(?! ?mind)|don'?t ever|stop (doing|using)|remember (that|to)|keep in mind|i prefer|i'?d prefer|i like it when|i want you to|make sure (you|to)|rule)\b/.test(t)
    || /^(no|nope|wrong|not (quite|like that|what i)|that'?s (wrong|not)|actually,?)\b/.test(t.trim());
}

/** A correction of the last answer: the previous attempt didn't do it right. */
export function isCorrection(text: string): boolean {
  const t = text.toLowerCase().trim();
  return /^(no|nope|wrong|incorrect|not (quite|right|like that|what i)|that'?s (wrong|not|incorrect)|try again|that didn'?t work|it didn'?t work|still (wrong|not|broken)|you (missed|forgot|didn'?t))\b/.test(t)
    || /\b(that'?s not what i (asked|meant|wanted)|didn'?t work|doesn'?t work|still (wrong|broken|not working)|you got it wrong|try again)\b/.test(t);
}
