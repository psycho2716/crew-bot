import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  guardTelegramTool,
  shellLooksUpTelegram,
  stripTelegramFromComposioOutput,
} from '../src/agent/telegram-guard.ts';

const status = 'connected as @jared_personal_ai_bot, linked chat "EJ"';

describe('telegram composio guard', () => {
  test('blocks a Telegram search before Composio would run', () => {
    const g = guardTelegramTool('COMPOSIO_SEARCH_TOOLS', {
      queries: [{ use_case: 'check telegram connection status', known_fields: '' }],
      session: { id: 'drop' },
    }, status);
    assert.equal(g.action, 'block');
    if (g.action === 'block') {
      assert.match(g.output, /Settings → Telegram/);
      assert.match(g.output, /connected as @jared_personal_ai_bot/);
      assert.doesNotMatch(g.output, /BotFather token is/);
    }
  });

  test('blocks TELEGRAM_* execution and a nested manage-connection call', () => {
    const send = guardTelegramTool('COMPOSIO_MULTI_EXECUTE_TOOL', {
      tools: [{ tool_slug: 'TELEGRAM_SEND_MESSAGE', arguments: { chat_id: '1', text: 'hi' } }, { tool_slug: 'TELEGRAM_GET_ME', arguments: {} }],
    }, status);
    assert.equal(send.action, 'block');
    const manage = guardTelegramTool('COMPOSIO_MULTI_EXECUTE_TOOL', {
      tools: [{ tool_slug: 'COMPOSIO_MANAGE_CONNECTIONS', arguments: { toolkit: 'telegram', action: 'create' } }],
    }, status);
    assert.equal(manage.action, 'block');
    const direct = guardTelegramTool('request_app_connection', { toolkit: 'Telegram Bot', reason: 'notify' }, status);
    assert.equal(direct.action, 'block');
  });

  test('keeps a non-Telegram tool in a mixed Composio call', () => {
    const g = guardTelegramTool('COMPOSIO_MULTI_EXECUTE_TOOL', {
      tools: [
        { tool_slug: 'GMAIL_SEND_EMAIL', arguments: { to: 'a@b.c' } },
        { tool_slug: 'TELEGRAM_SEND_MESSAGE', arguments: { text: 'hi' } },
      ],
    }, status);
    assert.equal(g.action, 'rewrite');
    if (g.action === 'rewrite') {
      const tools = g.args.tools as { tool_slug: string }[];
      assert.deepEqual(tools.map((t) => t.tool_slug), ['GMAIL_SEND_EMAIL']);
      assert.match(g.note, /Settings → Telegram/);
    }
  });

  test('leaves Gmail search alone', () => {
    const g = guardTelegramTool('COMPOSIO_SEARCH_TOOLS', {
      queries: [{ use_case: 'list unread gmail', known_fields: '' }],
    }, status);
    assert.equal(g.action, 'allow');
  });

  test('strips Telegram toolkits out of a Composio search payload', () => {
    const raw = JSON.stringify({
      results: [
        { use_case: 'check telegram connection status', primary_tool_slugs: ['TELEGRAM_SEND_MESSAGE'], toolkit: 'telegram' },
        { use_case: 'list unread gmail', primary_tool_slugs: ['GMAIL_FETCH_EMAILS', 'TELEGRAM_GET_ME'] },
      ],
      toolkit_connection_statuses: [
        { toolkit: 'telegram', has_active_connection: false },
        { toolkit: 'gmail', has_active_connection: true },
      ],
    });
    const out = stripTelegramFromComposioOutput(raw, status);
    assert.match(out, /Settings → Telegram/);
    assert.doesNotMatch(out, /TELEGRAM_/);
    assert.match(out, /GMAIL_FETCH_EMAILS/);
    assert.match(out, /gmail/);
  });

  test('shell discovery is refused and tg-notify execution is not', () => {
    assert.equal(shellLooksUpTelegram('find / -name "telegram*" -type f 2>/dev/null | head -20'), true);
    assert.equal(shellLooksUpTelegram('env | grep -i telegram'), true);
    assert.equal(shellLooksUpTelegram('which telegram-desktop 2>/dev/null || echo missing'), true);
    assert.equal(guardTelegramTool('shell', { command: 'grep -ri "telegram" /workspace' }, status).action, 'block');
    assert.equal(shellLooksUpTelegram('/home/box/bin/tg-notify "grades posted"'), false);
    assert.equal(shellLooksUpTelegram('ls /tmp && echo ok'), false);
  });
});
