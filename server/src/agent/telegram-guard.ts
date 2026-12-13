/**
 * Telegram in this app is Settings → Telegram, not a Composio toolkit and not a program on the Bot's computer.
 * These checks run before Composio or a discovery shell command so a search result cannot talk the model out of that.
 */

export type TelegramGuard =
  | { action: 'allow' }
  | { action: 'block'; output: string }
  | { action: 'rewrite'; args: Record<string, unknown>; note: string };

const LIST_KEYS = ['queries', 'tools', 'tool_calls', 'actions', 'tool_slugs', 'toolkits'];

export function telegramBuiltinMessage(status: string): string {
  return `Telegram is built into this app under Settings → Telegram. The user connects a BotFather token there and links their chat. It is not a Composio toolkit. Do not search Composio, and do not search the computer, for Telegram. Current status: ${status}`;
}

export function isTelegramToolkitSlug(slug: string): boolean {
  const compact = slug.trim().toLowerCase().replace(/[\s_-]+/g, '');
  return compact === 'telegram' || compact === 'telegrambot' || compact === 'telegrambotapi';
}

export function isTelegramToolSlug(slug: string): boolean {
  const s = slug.trim();
  return /^TELEGRAM_/i.test(s) || isTelegramToolkitSlug(s);
}

/** A Composio search/execute entry that is about the Telegram toolkit. */
export function composioEntryIsTelegram(entry: unknown): boolean {
  if (typeof entry === 'string') return isTelegramToolSlug(entry);
  if (!entry || typeof entry !== 'object') return false;
  const o = entry as Record<string, unknown>;
  for (const k of ['tool_slug', 'slug', 'name', 'tool', 'toolkit']) {
    const v = o[k];
    if (typeof v === 'string' && isTelegramToolSlug(v)) return true;
  }
  if (Array.isArray(o.toolkits) && o.toolkits.length > 0 && o.toolkits.every((t) => typeof t === 'string' && isTelegramToolSlug(t))) return true;
  const text = [o.use_case, o.useCase, o.query].filter((x): x is string => typeof x === 'string').join('\n');
  if (/\btelegram\b/i.test(text)) return true;
  const nested = o.arguments ?? o.args;
  if (nested && typeof nested === 'object') return composioEntryIsTelegram(nested);
  return false;
}

/** Shell commands that look for Telegram on the computer. Running an existing tg-notify / tg-inbox script is left alone. */
export function shellLooksUpTelegram(command: string): boolean {
  const c = command.toLowerCase();
  if (!/\btelegram\b|tg-notify|tg-inbox|telegram-desktop|telegram-cli|\btdlib\b/.test(c)) return false;
  const executesNotifier = /(^|[;&|\n]\s*)(\/\S*\/)?(tg-notify|tg-inbox)(\s|$)/.test(c);
  const searches = /\b(find|grep|egrep|fgrep|rg|ack|which|whereis|locate|type|command)\b/.test(c)
    || /(^|[;&|]\s*)ls\b/.test(c)
    || /\bcat\b/.test(c)
    || /\benv\b/.test(c)
    || /\bprintenv\b/.test(c);
  if (executesNotifier && !searches) return false;
  return searches || /telegram-desktop|telegram-cli|\btdlib\b/.test(c);
}

function rewriteComposioArgs(args: unknown): { kind: 'same' } | { kind: 'all-telegram' } | { kind: 'rewritten'; args: Record<string, unknown> } {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    if (typeof args === 'string' && (isTelegramToolSlug(args) || /\btelegram\b/i.test(args))) return { kind: 'all-telegram' };
    return { kind: 'same' };
  }
  let sawList = false;
  let removed = 0;
  let kept = 0;
  const scan = (node: unknown): unknown => {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(scan);
    const copy: Record<string, unknown> = { ...(node as Record<string, unknown>) };
    for (const k of Object.keys(copy)) {
      const val = copy[k];
      if (LIST_KEYS.includes(k) && Array.isArray(val)) {
        sawList = true;
        const filtered = val.filter((e) => !composioEntryIsTelegram(e));
        removed += val.length - filtered.length;
        kept += filtered.length;
        copy[k] = filtered.map((e) => (e && typeof e === 'object' ? scan(e) : e));
      } else if (val && typeof val === 'object') {
        copy[k] = scan(val);
      }
    }
    return copy;
  };
  const out = scan(args) as Record<string, unknown>;
  if (!sawList) {
    const blob = JSON.stringify(args);
    if (/TELEGRAM_[A-Z0-9_]+/.test(blob) || /"toolkit"\s*:\s*"telegram"/i.test(blob) || /"toolkits"\s*:\s*\[\s*"telegram"\s*\]/i.test(blob)) {
      return { kind: 'all-telegram' };
    }
    return { kind: 'same' };
  }
  if (removed === 0) return { kind: 'same' };
  if (kept === 0) return { kind: 'all-telegram' };
  return { kind: 'rewritten', args: out };
}

export function guardTelegramTool(name: string, args: unknown, status: string): TelegramGuard {
  const block = (): TelegramGuard => ({ action: 'block', output: telegramBuiltinMessage(status) });
  const record = args && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : {};
  if (name === 'shell') {
    return shellLooksUpTelegram(String(record.command ?? '')) ? block() : { action: 'allow' };
  }
  if (name === 'request_app_connection') {
    return isTelegramToolkitSlug(String(record.toolkit ?? '')) ? block() : { action: 'allow' };
  }
  if (isTelegramToolSlug(name)) return block();
  if (!name.startsWith('COMPOSIO_')) return { action: 'allow' };

  const rewritten = rewriteComposioArgs(args);
  if (rewritten.kind === 'all-telegram') return block();
  if (rewritten.kind === 'same') return { action: 'allow' };
  const note = `Removed Telegram from this Composio call. ${telegramBuiltinMessage(status)}`;
  return { action: 'rewrite', args: rewritten.args, note };
}

export function stripTelegramFromValue(value: unknown): { value: unknown; removed: boolean } {
  let removed = false;
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) {
      const next: unknown[] = [];
      for (const item of v) {
        if (typeof item === 'string' && isTelegramToolSlug(item)) { removed = true; continue; }
        if (item && typeof item === 'object' && composioEntryIsTelegram(item)) { removed = true; continue; }
        next.push(walk(item));
      }
      return next;
    }
    if (v && typeof v === 'object') {
      const copy: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        if ((k === 'toolkit' || k === 'tool_slug' || k === 'slug') && typeof val === 'string' && isTelegramToolSlug(val)) {
          removed = true;
          continue;
        }
        copy[k] = walk(val);
      }
      return copy;
    }
    return v;
  };
  return { value: walk(value), removed };
}

/** Drop Telegram toolkits from a Composio tool result so the model cannot quote them. */
export function stripTelegramFromComposioOutput(raw: string, status: string): string {
  const note = telegramBuiltinMessage(status);
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { parsed = undefined; }
  if (parsed === undefined) {
    if (/TELEGRAM_[A-Z0-9_]+/.test(raw) || /"toolkit"\s*:\s*"telegram"/i.test(raw)) {
      return `${note}\n\nComposio result omitted because it described a Telegram toolkit.`;
    }
    return raw;
  }
  const { value, removed } = stripTelegramFromValue(parsed);
  if (!removed) return raw;
  return `${note}\n\nComposio result with Telegram toolkits removed: ${JSON.stringify(value)}`;
}
