import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { orgo } from './orgo.js';
import { BOX_ROOT, chromeScript, devtoolsPort, screenFor } from './computer.js';
import { fillSecretsDeep } from './privacy.js';
import { maskSecrets, secretValues } from './vault.js';
import { loginValues } from './logins.js';

/**
 * Playwright MCP, built into every computer. Each Bot gets its own Playwright MCP server inside the computer,
 * attached over the local DevTools port to the Bot's own (visible, signed-in) Chrome, so the user watches the
 * work on screen. The server speaks MCP's streamable HTTP on a loopback port; we reach it with curl through the
 * computer's shell, which works the same for local Docker and Orgo cloud computers.
 */

/** Pinned; keep in step with the Dockerfile and regenerate agent/playwright-tools.ts when bumping. */
export const PLAYWRIGHT_MCP_VERSION = '0.0.86';
const INSTALLER = fileURLToPath(new URL('../../docker/desktop/playwright.sh', import.meta.url));
const MAX_BODY = 20_000; // base64 chars; keeps the shell command well under the Windows command-line limit
const MAX_TEXT = 40_000;

interface Ctx { userId: string; botId: string }

const mcpPort = (botId: string) => devtoolsPort(botId) + 1000;
/** MCP session per Bot and computer. Dropped when the Playwright server restarts. */
const sessions = new Map<string, string>();
/** Installs in progress, per computer. */
const installing = new Map<string, Promise<void>>();

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

const HDR = `-H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream'`;

function script(botId: string, screen: string, sid: string, body: string): string {
  const port = devtoolsPort(botId);
  const mport = mcpPort(botId);
  const url = `http://127.0.0.1:${mport}/mcp`;
  const out = `/tmp/pw-${botId}`;
  const init = JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'crewbot', version: '1' } } });
  const ready = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return (
    chromeScript(botId, screen) +
    `SID=${q(sid)}; ` +
    // Start this Bot's Playwright server if it isn't answering (installing Playwright first if needed).
    `if [ "$(curl -s -m 2 -o /dev/null -w '%{http_code}' ${url})" = "000" ]; then ` +
    `  playwright-mcp --version 2>/dev/null | grep -q ${q(PLAYWRIGHT_MCP_VERSION)} || { echo __NEED_INSTALL__; exit 0; }; ` +
    `  mkdir -p ${out}; cd ${BOX_ROOT}; ` +
    `  setsid nohup playwright-mcp --cdp-endpoint http://127.0.0.1:${port} --host 127.0.0.1 --port ${mport} --shared-browser-context --output-dir ${out} >${out}.log 2>&1 < /dev/null & ` +
    `  for i in $(seq 1 40); do [ "$(curl -s -m 1 -o /dev/null -w '%{http_code}' ${url})" != "000" ] && break; sleep 0.5; done; ` +
    `  SID=''; ` +
    `fi; ` +
    // New MCP session when needed.
    `if [ -z "$SID" ]; then ` +
    `  SID=$(curl -s -m 30 -D - -o /dev/null ${HDR} -X POST ${url} --data-binary ${q(init)} | tr -d '\\r' | awk 'tolower($1)=="mcp-session-id:"{print $2}'); ` +
    `  [ -n "$SID" ] || { echo __NO_SESSION__; tail -5 ${out}.log; exit 0; }; ` +
    `  curl -s -m 10 -o /dev/null ${HDR} -H "mcp-session-id: $SID" -X POST ${url} --data-binary ${q(ready)}; ` +
    `fi; ` +
    `echo "__SID__$SID"; ` +
    `printf '%s' ${q(body)} | base64 -d | curl -s -m 170 -w '\\n__HTTP__%{http_code}' ${HDR} -H "mcp-session-id: $SID" -X POST ${url} --data-binary @-`
  );
}

async function install(computerId: string) {
  let p = installing.get(computerId);
  if (!p) {
    p = (async () => {
      const path = '/tmp/teammates-playwright-install.sh';
      await orgo.writeFile(computerId, path, fs.readFileSync(INSTALLER));
      const r = await orgo.bash(computerId, undefined, `bash ${path} ${PLAYWRIGHT_MCP_VERSION}`, 280);
      if (r.exit_code !== 0) throw new Error(`Couldn't set up Playwright on the computer: ${(r.output ?? '').trim().slice(-400)}`);
    })().finally(() => installing.delete(computerId));
    installing.set(computerId, p);
  }
  return p;
}

/** Parse the JSON-RPC reply out of a JSON or event-stream body. */
function parseReply(body: string): any {
  const t = body.trim();
  if (t.startsWith('{')) return JSON.parse(t);
  let last: any = null;
  for (const line of t.split('\n')) {
    if (!line.startsWith('data:')) continue;
    try {
      const m = JSON.parse(line.slice(5).trim());
      if (m && ('result' in m || 'error' in m)) last = m;
    } catch { /* partial line */ }
  }
  if (!last) throw new Error(`Unexpected reply from Playwright: ${t.slice(0, 300)}`);
  return last;
}

export async function callPlaywright(ctx: Ctx, computerId: string, screenId: string, name: string, args: Record<string, unknown>) {
  const key = `${ctx.botId}@${computerId}`;
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })).toString('base64');
  if (body.length > MAX_BODY) throw new Error('That input is too large for one browser action. Split it into smaller parts.');
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await orgo.bash(computerId, screenId, script(ctx.botId, screenId, sessions.get(key) ?? '', body), 200);
    const out = r.output ?? '';
    if (out.includes('__NEED_INSTALL__')) { await install(computerId); continue; }
    if (out.includes('__NO_SESSION__')) throw new Error(`Playwright didn't start on the computer. ${out.split('__NO_SESSION__')[1]?.trim().slice(-300) ?? ''}`);
    const sid = /__SID__(\S*)/.exec(out)?.[1] ?? '';
    const m = /([\s\S]*)\n?__HTTP__(\d{3})\s*$/.exec(out.split(/__SID__\S*\n?/)[1] ?? '');
    if (!m) throw new Error(`Playwright call failed: ${out.trim().slice(-300) || `exit ${r.exit_code}`}`);
    const [, reply, status] = m;
    // Session lost (Playwright server restarted): start a new one and retry.
    if (status === '404' || (status === '400' && /session/i.test(reply))) { sessions.delete(key); continue; }
    sessions.set(key, sid);
    if (!status.startsWith('2')) throw new Error(`Playwright returned HTTP ${status}: ${reply.trim().slice(0, 300)}`);
    return parseReply(reply);
  }
  throw new Error('Playwright is not responding on the computer. Try again in a moment.');
}

/** Run one Playwright MCP tool for a Bot, on its screen, and turn the reply into a tool result. */
export async function runPlaywright(ctx: Ctx, name: string, rawArgs: Record<string, unknown>) {
  const secrets = await secretValues(ctx.userId, ctx.botId);
  const { args } = fillSecretsDeep(rawArgs, secrets);
  const logins = await loginValues(ctx.userId, ctx.botId);
  const hide = (s: string) => maskSecrets(maskSecrets(s, secrets), logins);
  let reply: any;
  try {
    const { computerId, screenId } = await screenFor(ctx.userId, ctx.botId, { exclusive: true });
    reply = await callPlaywright(ctx, computerId, screenId, name, args);
  } catch (e: any) {
    return { output: JSON.stringify({ ok: false, error: hide(String(e?.message ?? e)).slice(0, 600) }), summary: 'Browser action failed' };
  }
  if (reply.error) return { output: JSON.stringify({ ok: false, error: hide(String(reply.error.message ?? reply.error)).slice(0, 600) }), summary: 'Browser action failed' };

  const parts: any[] = [];
  let text = '';
  for (const c of reply.result?.content ?? []) {
    if (c.type === 'text') text += (text ? '\n' : '') + c.text;
    else if (c.type === 'image' && c.data) parts.push({ type: 'input_image', image_url: `data:${c.mimeType ?? 'image/png'};base64,${c.data}`, detail: 'high' });
  }
  // Actions save the page snapshot to a file in the computer; point the Bot at browser_snapshot instead.
  text = text.replace(/^- \[Snapshot\]\([^)]*\)\s*$/gm, '- Call browser_snapshot to see the updated page.');
  // The echoed Playwright code only costs tokens; the page state below it is what matters.
  text = text.replace(/### Ran Playwright code\s*```[a-z]*\n[\s\S]*?```\s*/g, '');
  text = hide(text.trim());
  if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT)}\n… (truncated; use browser_find or browser_snapshot with a target or depth to see a part of the page)`;
  const failed = !!reply.result?.isError;
  const summary = failed ? 'Browser action failed' : name.replace(/^browser_/, '').replace(/_/g, ' ');
  if (!parts.length) return { output: text || (failed ? 'Failed.' : 'Done.'), summary };
  return { output: [{ type: 'input_text', text: text || 'Done.' }, ...parts], summary };
}
