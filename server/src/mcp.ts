import dns from 'node:dns/promises';
import { lookup as dnsLookup } from 'node:dns';
import https from 'node:https';
import net from 'node:net';
import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { db, now } from './db.js';
import { newId } from './lib/ids.js';
import { requireUser, type AuthVars } from './lib/auth.js';
import { decryptKey, encryptKey } from './providers/store.js';
import { orgo } from './orgo.js';
import { screenFor } from './computer.js';
import { secretEnvPrefix, secretValues } from './vault.js';
import { fillSecretsDeep } from './privacy.js';

/**
 * Custom MCP servers: added by the user in Settings, or by a Bot with the user's approval, and usable
 * by every Bot of that user (mcp_tools / mcp_call).
 *   http   a remote MCP server (Streamable HTTP). The app server calls it; private and local
 *          addresses are refused so a server entry can't reach inside the app's own network.
 *   stdio  a command (npx …, uvx …) that runs on the Bot's own computer behind supergateway, which
 *          serves it as Streamable HTTP on a loopback port. It never runs on the app server.
 * Header and command values may use $NAME for saved keys; they are filled in when the server is called.
 */

// Schema: server/migrations/006_mcp_servers.sql.

export type McpTransport = 'http' | 'stdio';
export interface McpTool { name: string; description: string; inputSchema: unknown }
export interface McpServerInfo {
  id: string;
  name: string;
  slug: string;
  description: string;
  transport: McpTransport;
  url: string;
  command: string;
  /** Header names only; values may be secrets. */
  headerNames: string[];
  enabled: boolean;
  addedBy: string;
  tools: { name: string; description: string }[];
  toolsAt: number | null;
  lastError: string;
  createdAt: number;
  updatedAt: number;
}
export interface McpServerInput {
  name?: string;
  description?: string;
  transport?: McpTransport;
  url?: string;
  /** undefined keeps the saved headers; {} removes them. */
  headers?: Record<string, string> | null;
  command?: string;
  enabled?: boolean;
}

const PROTOCOL = '2025-06-18';
const BRIDGE = 'supergateway@4.5.0';
const MAX_SERVERS = 30;
const TOOLS_MAX_AGE_MS = 60 * 60_000;
const HTTP_TIMEOUT_MS = 120_000;
const MAX_REPLY_BYTES = 5_000_000;
const MAX_BODY_B64 = 20_000;
const STDIO_PORT_BASE = 7700;
const STDIO_PORT_RANGE = 250;

// ---------- storage ----------

export function mcpSlug(name: string): string {
  return String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

const parseTools = (raw: string | null): McpTool[] => { try { const t = JSON.parse(raw ?? '[]'); return Array.isArray(t) ? t : []; } catch { return []; } };
const headersOf = (r: any): Record<string, string> => { try { return r?.headers_enc ? JSON.parse(decryptKey(r.headers_enc)) : {}; } catch { return {}; } };

function toInfo(r: any): McpServerInfo {
  return {
    id: r.id, name: r.name, slug: r.slug, description: r.description ?? '', transport: r.transport,
    url: r.url ?? '', command: r.command ?? '', headerNames: Object.keys(headersOf(r)), enabled: !!Number(r.enabled),
    addedBy: r.added_by ?? 'user', tools: parseTools(r.tools_json).map((t) => ({ name: t.name, description: String(t.description ?? '').slice(0, 300) })),
    toolsAt: r.tools_at == null ? null : Number(r.tools_at), lastError: r.last_error ?? '', createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
  };
}

export async function listMcpServers(userId: string): Promise<McpServerInfo[]> {
  return (await db.prepare('SELECT * FROM mcp_servers WHERE user_id=? ORDER BY name').all(userId) as any[]).map(toInfo);
}

/** A server by id, slug or name. */
async function rowOf(userId: string, ref: string): Promise<any | null> {
  const r = String(ref ?? '').trim();
  if (!r) return null;
  return (await db.prepare('SELECT * FROM mcp_servers WHERE user_id=? AND (id=? OR slug=? OR lower(name)=lower(?))').get(userId, r, mcpSlug(r), r) as any) ?? null;
}

export async function getMcpServer(userId: string, ref: string): Promise<McpServerInfo | null> {
  const r = await rowOf(userId, ref);
  return r ? toInfo(r) : null;
}

function cleanHeaders(h: unknown): Record<string, string> {
  if (!h || typeof h !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h as Record<string, unknown>).slice(0, 20)) {
    const name = String(k).trim();
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/.test(name)) throw new Error(`"${name}" isn't a valid header name`);
    const value = String(v ?? '').trim();
    if (/[\r\n]/.test(value)) throw new Error(`The value of ${name} has a line break`);
    if (value) out[name] = value.slice(0, 4000);
  }
  return out;
}

/** Throws if `raw` isn't a public https URL (private, loopback and link-local addresses are refused). */
export async function checkMcpUrl(raw: string): Promise<string> {
  let u: URL;
  try { u = new URL(String(raw ?? '').trim()); } catch { throw new Error('Enter the server URL, like https://mcp.example.com/mcp'); }
  if (u.protocol !== 'https:') throw new Error('The server URL must start with https://');
  if (u.username || u.password) throw new Error('Put credentials in a header, not in the URL');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(host)) throw new Error('That address is on a private network');
  const addrs = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true }).catch(() => [])).map((a) => a.address);
  if (!addrs.length) throw new Error(`Couldn't find ${host}`);
  if (addrs.some(isPrivateAddress)) throw new Error('That address is on a private network');
  return u.toString();
}

export function isPrivateAddress(ip: string): boolean {
  const v4 = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
  if (net.isIPv4(v4)) {
    const [a, b] = v4.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  const s = ip.toLowerCase();
  // IPv4-compatible (::a.b.c.d), NAT64 (64:ff9b::/96) and 6to4 (2002::/16) can reach IPv4 inside networks.
  if (/^::\d+\.\d+\.\d+\.\d+$/.test(s) || s.startsWith('64:ff9b:') || s.startsWith('2002:')) return true;
  return s === '::' || s === '::1' || s.startsWith('fc') || s.startsWith('fd') || s.startsWith('fe8') || s.startsWith('fe9') || s.startsWith('fea') || s.startsWith('feb') || s.startsWith('ff');
}

function cleanCommand(raw: string): string {
  const c = String(raw ?? '').trim();
  if (!c) throw new Error('Enter the command that starts the server, like npx -y @modelcontextprotocol/server-github');
  if (c.length > 600) throw new Error('That command is too long');
  if (/[\r\n\0]/.test(c)) throw new Error('The command must be one line');
  return c;
}

/** Add (no id) or change a server. `addedBy` is 'user' or the Bot's id. */
export async function saveMcpServer(userId: string, input: McpServerInput, id?: string, addedBy = 'user'): Promise<McpServerInfo> {
  const cur = id ? await rowOf(userId, id) : null;
  if (id && !cur) throw new Error('No such MCP server');
  const name = String(input.name ?? cur?.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
  const slug = mcpSlug(name);
  if (!slug) throw new Error('Give the server a name');
  const clash = await db.prepare('SELECT id FROM mcp_servers WHERE user_id=? AND slug=?').get(userId, slug) as any;
  if (clash && clash.id !== cur?.id) throw new Error(`There's already an MCP server named ${name}`);
  if (!cur && ((await db.prepare('SELECT COUNT(*) AS n FROM mcp_servers WHERE user_id=?').get(userId)) as any).n >= MAX_SERVERS) throw new Error(`You can add up to ${MAX_SERVERS} MCP servers`);
  const transport: McpTransport = (input.transport ?? cur?.transport) === 'stdio' ? 'stdio' : 'http';
  const url = transport === 'http' ? await checkMcpUrl(input.url ?? cur?.url ?? '') : '';
  const command = transport === 'stdio' ? cleanCommand(input.command ?? cur?.command ?? '') : '';
  const headers = input.headers === undefined ? headersOf(cur) : cleanHeaders(input.headers);
  const headersEnc = Object.keys(headers).length ? encryptKey(JSON.stringify(headers)) : null;
  const description = String(input.description ?? cur?.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  const enabled = input.enabled === undefined ? (cur ? Number(cur.enabled) : 1) : (input.enabled ? 1 : 0);
  // A different address, command or headers means a different connection: forget the cached tools.
  const changed = !cur || cur.transport !== transport || cur.url !== url || cur.command !== command || JSON.stringify(headersOf(cur)) !== JSON.stringify(headers);
  if (cur) {
    await db.prepare(`UPDATE mcp_servers SET name=?, slug=?, description=?, transport=?, url=?, headers_enc=?, command=?, enabled=?, updated_at=?
      ${changed ? ", tools_json=NULL, tools_at=NULL, last_error=''" : ''} WHERE id=?`)
      .run(name, slug, description, transport, url, headersEnc, command, enabled, now(), cur.id);
    for (const k of [...sessions.keys()]) if (k.startsWith(`${cur.id}|`)) sessions.delete(k);
  } else {
    await db.prepare(`INSERT INTO mcp_servers(id,user_id,name,slug,description,transport,url,headers_enc,command,enabled,added_by,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(newId('mcp'), userId, name, slug, description, transport, url, headersEnc, command, enabled, addedBy, now(), now());
  }
  return toInfo(await rowOf(userId, slug));
}

export async function deleteMcpServer(userId: string, ref: string): Promise<boolean> {
  const r = await rowOf(userId, ref);
  if (!r) return false;
  await db.prepare('DELETE FROM mcp_servers WHERE id=? AND user_id=?').run(r.id, userId);
  return true;
}

// ---------- talking MCP ----------

/** MCP session per server and caller ("serverId|app" or "serverId|botId@computer"). '' = a stateless server. */
const sessions = new Map<string, string>();

/** The JSON-RPC reply with this id, from a JSON or event-stream body. */
export function parseMcpReply(body: string, id: number): any {
  const t = body.trim();
  if (t.startsWith('{')) return JSON.parse(t);
  let last: any = null;
  for (const line of t.split('\n')) {
    if (!line.startsWith('data:')) continue;
    try {
      const m = JSON.parse(line.slice(5).trim());
      if (m && m.id === id && ('result' in m || 'error' in m)) last = m;
    } catch { /* not JSON */ }
  }
  if (!last) throw new Error(`Unexpected reply from the MCP server: ${t.slice(0, 200)}`);
  return last;
}

interface Target { userId: string; botId: string; row: any }

const initBody = (id: number) => ({ jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'crewbot', version: '1' } } });

/** DNS lookup for outgoing MCP connections that refuses private addresses (checked on the address really used). */
function publicLookup(hostname: string, options: any, callback: any) {
  const all = !!options?.all;
  dnsLookup(hostname, { ...options, all: true }, (err: any, addresses: { address: string; family: number }[]) => {
    if (err) return callback(err);
    if (!addresses?.length) return callback(new Error(`Couldn't find ${hostname}`));
    if (addresses.some((a) => isPrivateAddress(a.address))) return callback(new Error('That address is on a private network'));
    if (all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

/** POST over https with the private-address check on the connection itself; no redirects. */
function httpsPost(url: string, headers: Record<string, string>, body: string): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: 'POST', headers: { ...headers, 'Content-Length': Buffer.byteLength(body) }, lookup: publicLookup as any, timeout: HTTP_TIMEOUT_MS }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > MAX_REPLY_BYTES) { req.destroy(new Error('The MCP server sent too much data')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('The MCP server took too long to answer')));
    req.on('error', reject);
    req.end(body);
  });
}

/** One JSON-RPC request to a remote server, opening a session first when the server uses them. */
async function rpcHttp(t: Target, method: string, params: unknown): Promise<any> {
  const url = await checkMcpUrl(t.row.url);
  const headers: Record<string, string> = fillSecretsDeep(headersOf(t.row), await secretValues(t.userId, t.botId)).args;
  const key = `${t.row.id}|app`;
  const post = async (body: unknown, sid: string) => {
    const r = await httpsPost(url, { ...headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': PROTOCOL, ...(sid ? { 'Mcp-Session-Id': sid } : {}) }, JSON.stringify(body));
    const sidHeader = r.headers['mcp-session-id'];
    return { res: { status: r.status, ok: r.status >= 200 && r.status < 300, sid: Array.isArray(sidHeader) ? sidHeader[0] : sidHeader }, text: r.text };
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    let sid = sessions.get(key);
    if (sid === undefined) {
      const { res, text } = await post(initBody(0), '');
      if (res.status === 401 || res.status === 403) throw new Error(`The MCP server refused the connection (HTTP ${res.status}). Check its headers, e.g. Authorization: Bearer $YOUR_KEY.`);
      if (!res.ok) throw new Error(`The MCP server answered HTTP ${res.status}: ${text.slice(0, 200)}`);
      const init = parseMcpReply(text, 0);
      if (init.error) throw new Error(`The MCP server refused to start: ${init.error.message ?? JSON.stringify(init.error)}`);
      sid = res.sid ?? '';
      sessions.set(key, sid);
      await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, sid).catch(() => {});
    }
    const { res, text } = await post({ jsonrpc: '2.0', id: 1, method, params }, sid);
    if (sid && (res.status === 404 || (res.status === 400 && /session/i.test(text)))) { sessions.delete(key); continue; }
    if (!res.ok) throw new Error(`The MCP server answered HTTP ${res.status}: ${text.slice(0, 200)}`);
    return parseMcpReply(text, 1);
  }
  throw new Error('The MCP server keeps dropping its session. Try again in a moment.');
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const HDR = `-H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -H 'MCP-Protocol-Version: ${PROTOCOL}'`;

/** The loopback port this server's bridge listens on, on the Bot's computer (a changed command gets a new one). */
export function stdioPort(serverId: string, command: string): number {
  const h = createHash('sha256').update(`${serverId}\n${command}`).digest().readUInt32BE(0);
  return STDIO_PORT_BASE + (h % STDIO_PORT_RANGE);
}

/** One JSON-RPC request to a command server on the Bot's computer, starting its bridge when needed. */
async function rpcStdio(t: Target, method: string, params: unknown): Promise<any> {
  const { computerId, screenId } = await screenFor(t.userId, t.botId, { exclusive: false });
  const secrets = await secretValues(t.userId, t.botId);
  // $NAME in the command stays as is: the shell fills it from the exported keys.
  const command = String(t.row.command);
  const port = stdioPort(t.row.id, command);
  const url = `http://127.0.0.1:${port}/mcp`;
  const log = `/tmp/mcp-${t.row.slug}-${port}.log`;
  const key = `${t.row.id}|${t.botId}@${computerId}`;
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: fillSecretsDeep(params, secrets).args })).toString('base64');
  if (body.length > MAX_BODY_B64) throw new Error('That input is too large for one MCP call. Split it into smaller parts.');
  const init = JSON.stringify(initBody(0));
  const ready = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' });
  for (let attempt = 0; attempt < 2; attempt++) {
    const script =
      secretEnvPrefix(secrets) +
      `SID=${q(sessions.get(key) ?? '')}; ` +
      `if [ "$(curl -s -m 2 -o /dev/null -w '%{http_code}' ${url})" = "000" ]; then ` +
      `  command -v npx >/dev/null || { echo __NO_NPX__; exit 0; }; ` +
      `  setsid nohup npx -y ${BRIDGE} --stdio ${q(command)} --outputTransport streamableHttp --stateful --host 127.0.0.1 --port ${port} >${log} 2>&1 < /dev/null & ` +
      `  for i in $(seq 1 120); do [ "$(curl -s -m 1 -o /dev/null -w '%{http_code}' ${url})" != "000" ] && break; sleep 1; done; ` +
      `  SID=''; ` +
      `fi; ` +
      `if [ -z "$SID" ]; then ` +
      `  SID=$(curl -s -m 60 -D - -o /dev/null ${HDR} -X POST ${url} --data-binary ${q(init)} | tr -d '\\r' | awk 'tolower($1)=="mcp-session-id:"{print $2}'); ` +
      `  [ -n "$SID" ] || { echo __NO_SESSION__; tail -8 ${log}; exit 0; }; ` +
      `  curl -s -m 10 -o /dev/null ${HDR} -H "mcp-session-id: $SID" -X POST ${url} --data-binary ${q(ready)}; ` +
      `fi; ` +
      `echo "__SID__$SID"; ` +
      `printf '%s' ${q(body)} | base64 -d | curl -s -m 170 -w '\\n__HTTP__%{http_code}' ${HDR} -H "mcp-session-id: $SID" -X POST ${url} --data-binary @-`;
    const r = await orgo.bash(computerId, screenId, script, 200);
    const out = r.output ?? '';
    if (out.includes('__NO_NPX__')) throw new Error('Node.js (npx) is not installed on the computer, so command servers can\'t start there.');
    if (out.includes('__NO_SESSION__')) throw new Error(`The MCP server didn't start on the computer: ${out.split('__NO_SESSION__')[1]?.trim().slice(-400) || 'no output'}`);
    const sid = /__SID__(\S*)/.exec(out)?.[1] ?? '';
    const m = /([\s\S]*)\n?__HTTP__(\d{3})\s*$/.exec(out.split(/__SID__\S*\n?/)[1] ?? '');
    if (!m) throw new Error(`The MCP call failed: ${out.trim().slice(-300) || `exit ${r.exit_code}`}`);
    const [, reply, status] = m;
    if (status === '404' || (status === '400' && /session/i.test(reply))) { sessions.delete(key); continue; }
    sessions.set(key, sid);
    if (!status.startsWith('2')) throw new Error(`The MCP server answered HTTP ${status}: ${reply.trim().slice(0, 300)}`);
    return parseMcpReply(reply, 1);
  }
  throw new Error('The MCP server on the computer keeps dropping its session. Try again in a moment.');
}

async function rpc(t: Target, method: string, params: unknown): Promise<any> {
  return t.row.transport === 'stdio' ? rpcStdio(t, method, params) : rpcHttp(t, method, params);
}

async function targetFor(userId: string, botId: string, ref: string): Promise<Target> {
  const row = await rowOf(userId, ref);
  if (!row) {
    const names = (await listMcpServers(userId)).map((s) => s.name);
    throw new Error(`No MCP server named "${ref}".${names.length ? ` Servers: ${names.join(', ')}.` : ' None are set up yet.'}`);
  }
  if (!Number(row.enabled)) throw new Error(`The MCP server ${row.name} is turned off. The user can turn it on in Settings → MCP servers.`);
  return { userId, botId, row };
}

/** Ask the server for its tools again and cache them. */
export async function refreshMcpTools(userId: string, botId: string, ref: string): Promise<McpTool[]> {
  const row = await rowOf(userId, ref);
  if (!row) throw new Error(`No MCP server named "${ref}"`);
  const t: Target = { userId, botId, row };
  try {
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const reply = await rpc(t, 'tools/list', cursor ? { cursor } : {});
      if (reply.error) throw new Error(reply.error.message ?? JSON.stringify(reply.error));
      for (const x of reply.result?.tools ?? []) {
        if (x?.name) tools.push({ name: String(x.name), description: String(x.description ?? '').slice(0, 1500), inputSchema: x.inputSchema ?? { type: 'object' } });
      }
      cursor = reply.result?.nextCursor;
      if (!cursor) break;
    }
    await db.prepare("UPDATE mcp_servers SET tools_json=?, tools_at=?, last_error='' WHERE id=?").run(JSON.stringify(tools.slice(0, 300)), now(), row.id);
    return tools;
  } catch (e: any) {
    await db.prepare('UPDATE mcp_servers SET last_error=? WHERE id=?').run(String(e?.message ?? e).slice(0, 500), row.id);
    throw e;
  }
}

/** The server's tools, from the cache when it is fresh. */
export async function mcpTools(userId: string, botId: string, ref: string): Promise<{ server: McpServerInfo; tools: McpTool[] }> {
  const t = await targetFor(userId, botId, ref);
  const fresh = t.row.tools_at && Date.now() - Number(t.row.tools_at) < TOOLS_MAX_AGE_MS;
  const tools = fresh ? parseTools(t.row.tools_json) : await refreshMcpTools(userId, botId, t.row.id);
  return { server: toInfo(await rowOf(userId, t.row.id)), tools };
}

/** Call one tool. Arguments may use $NAME for saved keys. */
export async function callMcpTool(userId: string, botId: string, ref: string, tool: string, args: Record<string, unknown>): Promise<{ server: McpServerInfo; result: any }> {
  const t = await targetFor(userId, botId, ref);
  const params = { name: tool, arguments: t.row.transport === 'stdio' ? (args ?? {}) : fillSecretsDeep(args ?? {}, await secretValues(userId, botId)).args };
  const reply = await rpc(t, 'tools/call', params);
  if (reply.error) throw new Error(reply.error.message ?? JSON.stringify(reply.error));
  return { server: toInfo(t.row), result: reply.result ?? {} };
}

/** Does the user of this Bot have an MCP server turned on? (Turns the MCP tools on.) */
export async function hasEnabledMcpServer(botId: string): Promise<boolean> {
  return !!(await db.prepare('SELECT 1 FROM mcp_servers m JOIN bots b ON b.user_id=m.user_id WHERE b.id=? AND m.enabled=1 LIMIT 1').get(botId));
}

/** Prompt lines: the enabled servers and their tool names. */
export async function mcpPromptLines(userId: string): Promise<string> {
  const list = (await listMcpServers(userId)).filter((s) => s.enabled);
  return list.map((s) => {
    const tools = s.tools.map((x) => x.name);
    const shown = tools.slice(0, 20).join(', ') + (tools.length > 20 ? `, … (${tools.length} in all)` : '');
    return `- ${s.name}${s.description ? `: ${s.description}` : ''} [${s.transport === 'stdio' ? 'runs on your computer' : 'remote'}]${tools.length ? ` — tools: ${shown}` : ' — call mcp_tools to see its tools'}`;
  }).join('\n');
}

// ---------- routes: /api/mcp-servers ----------

export const mcpApi = new Hono<AuthVars>();
mcpApi.use('*', requireUser);

mcpApi.get('/', async (c) => c.json({ servers: await listMcpServers(c.get('user').id) }));

mcpApi.post('/', async (c) => {
  const body = await c.req.json<McpServerInput>().catch(() => ({} as McpServerInput));
  try { return c.json({ server: await saveMcpServer(c.get('user').id, body) }); }
  catch (e) { return c.json({ error: (e as Error).message }, 400); }
});

mcpApi.patch('/:id', async (c) => {
  const body = await c.req.json<McpServerInput>().catch(() => ({} as McpServerInput));
  try { return c.json({ server: await saveMcpServer(c.get('user').id, body, c.req.param('id')) }); }
  catch (e) { return c.json({ error: (e as Error).message }, 400); }
});

mcpApi.delete('/:id', async (c) => c.json({ ok: await deleteMcpServer(c.get('user').id, c.req.param('id')) }));

/** Connect and list the tools. Command servers start on the primary Bot's computer. */
mcpApi.post('/:id/test', async (c) => {
  const userId = c.get('user').id;
  const bot = await db.prepare('SELECT id FROM bots WHERE user_id=? AND COALESCE(hidden,0)=0 ORDER BY is_primary DESC, created_at LIMIT 1').get(userId) as any;
  if (!bot) return c.json({ error: 'Create a Bot first' }, 400);
  try {
    const tools = await refreshMcpTools(userId, bot.id, c.req.param('id'));
    return c.json({ ok: true, tools: tools.map((t) => ({ name: t.name, description: t.description.slice(0, 300) })), server: await getMcpServer(userId, c.req.param('id')) });
  } catch (e) {
    return c.json({ ok: false, error: (e as Error).message, server: await getMcpServer(userId, c.req.param('id')) });
  }
});
