import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Custom MCP servers: storage and validation, reply parsing, and the approval rule for Bots. */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crewbot-mcp-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.DATABASE_URL = 'memory://';
process.env.COMPOSIO_API_KEY = 'test';
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret';
process.env.TEAMMATES_NO_SCHEDULER = '1';

const { db, now } = await import('../src/db.js');
const mcp = await import('../src/mcp.js');
const { policyFor, toolMap } = await import('../src/agent/tools.js');
const { createBot } = await import('../src/bots.js');

const userId = 'usr_mcp';
await db.prepare('INSERT INTO users(id,email,name,created_at) VALUES (?,?,?,?)').run(userId, 'mcp@test.local', 'Tester', now());
const bot = await createBot(userId, { name: 'Ada', isPrimary: true });
// A public address written as an IP, so no DNS lookup is needed.
const PUBLIC_URL = 'https://8.8.8.8/mcp';

test('a remote server must be a public https address', async () => {
  await assert.rejects(mcp.saveMcpServer(userId, { name: 'Plain', transport: 'http', url: 'http://8.8.8.8/mcp' }), /https/);
  for (const url of ['https://127.0.0.1/mcp', 'https://10.0.0.5/mcp', 'https://169.254.169.254/latest', 'https://[::1]/mcp', 'https://localhost/mcp', 'https://db.internal/mcp']) {
    await assert.rejects(mcp.saveMcpServer(userId, { name: 'Inside', transport: 'http', url }), /private network|Couldn't find/, url);
  }
  await assert.rejects(mcp.saveMcpServer(userId, { name: 'Creds', transport: 'http', url: 'https://user:pw@8.8.8.8/mcp' }), /header/);
  assert.ok(mcp.isPrivateAddress('192.168.1.4') && mcp.isPrivateAddress('::ffff:10.1.2.3') && mcp.isPrivateAddress('fd00::1'));
  assert.ok(!mcp.isPrivateAddress('8.8.8.8') && !mcp.isPrivateAddress('2606:4700::1111'));
});

test('servers are saved with encrypted headers, unique names, and only header names shown', async () => {
  const s = await mcp.saveMcpServer(userId, { name: 'Brave Search', description: 'Web search', transport: 'http', url: PUBLIC_URL, headers: { Authorization: 'Bearer $BRAVE_KEY', 'X-Raw': 'raw-token-123456' } });
  assert.equal(s.slug, 'brave-search');
  assert.deepEqual(s.headerNames.sort(), ['Authorization', 'X-Raw']);
  assert.ok(!JSON.stringify(s).includes('raw-token-123456'));
  const raw = await db.prepare('SELECT headers_enc FROM mcp_servers WHERE id=?').get(s.id) as any;
  assert.ok(!String(raw.headers_enc).includes('raw-token-123456'), 'encrypted at rest');
  await assert.rejects(mcp.saveMcpServer(userId, { name: 'brave search', transport: 'http', url: PUBLIC_URL }), /already/);

  // Leaving headers out keeps them; changing the URL forgets the cached tools.
  await db.prepare('UPDATE mcp_servers SET tools_json=?, tools_at=? WHERE id=?').run(JSON.stringify([{ name: 'search', description: 'x', inputSchema: {} }]), now(), s.id);
  const same = await mcp.saveMcpServer(userId, { description: 'Search the web' }, s.id);
  assert.equal(same.tools.length, 1);
  assert.equal(same.headerNames.length, 2);
  const moved = await mcp.saveMcpServer(userId, { url: 'https://8.8.4.4/mcp' }, s.id);
  assert.equal(moved.tools.length, 0);
  assert.equal(moved.headerNames.length, 2);
});

test('a command server needs one line and keeps its command', async () => {
  await assert.rejects(mcp.saveMcpServer(userId, { name: 'Empty', transport: 'stdio', command: '' }), /command/);
  await assert.rejects(mcp.saveMcpServer(userId, { name: 'Two', transport: 'stdio', command: 'npx a\nrm -rf /' }), /one line/);
  const s = await mcp.saveMcpServer(userId, { name: 'GitHub', transport: 'stdio', command: 'GITHUB_PERSONAL_ACCESS_TOKEN=$GITHUB_TOKEN npx -y @modelcontextprotocol/server-github' });
  assert.equal(s.transport, 'stdio');
  assert.equal(s.url, '');
  const p = mcp.stdioPort(s.id, s.command);
  assert.equal(p, mcp.stdioPort(s.id, s.command));
  assert.ok(p >= 7700 && p < 7950);
  assert.notEqual(p, mcp.stdioPort(s.id, `${s.command} --other`), 'a changed command gets its own bridge');
});

test('MCP replies are read from JSON or an event stream', () => {
  assert.deepEqual(mcp.parseMcpReply('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}', 1).result, { ok: true });
  const sse = 'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\nevent: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[{"name":"a"}]}}\n\n';
  assert.equal(mcp.parseMcpReply(sse, 1).result.tools[0].name, 'a');
  assert.throws(() => mcp.parseMcpReply('data: {"jsonrpc":"2.0","id":7,"result":{}}', 1), /Unexpected/);
});

test('the prompt lists enabled servers and their tools; turned-off ones are left out', async () => {
  const lines = await mcp.mcpPromptLines(userId);
  assert.match(lines, /Brave Search: Search the web \[remote\]/);
  assert.match(lines, /GitHub \[runs on your computer\] — call mcp_tools/);
  const gh = await mcp.getMcpServer(userId, 'github');
  await mcp.saveMcpServer(userId, { enabled: false }, gh!.id);
  assert.doesNotMatch(await mcp.mcpPromptLines(userId), /GitHub/);
});

test('a Bot can list servers freely, but adding or changing one asks the user first', async () => {
  assert.equal((await policyFor(userId, 'mcp_servers', { action: 'list' })).decision, 'allow');
  for (const action of ['add', 'update', 'remove', 'enable', 'disable']) {
    assert.equal((await policyFor(userId, 'mcp_servers', { action })).decision, 'ask', action);
  }
  await db.prepare('INSERT INTO policies(user_id,tool,mode) VALUES (?,?,?)').run(userId, 'mcp_servers.add', 'always_allow');
  assert.equal((await policyFor(userId, 'mcp_servers', { action: 'add' })).decision, 'allow', '"Always allow" is respected');
  const res = await toolMap.get('mcp_servers')!.impl({ action: 'list' }, { userId, botId: bot.id, depth: 0, enqueueBotMessage: async () => {} } as any);
  const list = JSON.parse(String(res.output));
  assert.ok(list.some((s: any) => s.name === 'Brave Search' && s.headers.includes('Authorization') && !JSON.stringify(s).includes('raw-token')));
});

test('a turned-off or unknown server is refused with a clear message', async () => {
  await assert.rejects(mcp.callMcpTool(userId, bot.id, 'GitHub', 'list_issues', {}), /turned off/);
  await assert.rejects(mcp.callMcpTool(userId, bot.id, 'Nope', 'x', {}), /No MCP server named "Nope"/);
});
