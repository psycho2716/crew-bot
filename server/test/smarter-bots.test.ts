import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { announcesAction, extractTextToolCalls, isCorrection, isFailure, isFeedback, parseArgs, visibleText } from '../src/agent/recovery.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crewbot-smarter-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.DATABASE_URL = 'memory://';
process.env.COMPOSIO_API_KEY = 'test';
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret';
process.env.TEAMMATES_NO_SCHEDULER = '1';
const { classify, guessTiers } = await import('../src/providers/auto.ts');
const { matchingSkills } = await import('../src/agent/skills.ts');

const offered = new Set(['shell', 'browser_navigate', 'save_file']);

test('visibleText hides reasoning and tool-call markup', () => {
  assert.equal(visibleText('<think>plan</think>Hello'), 'Hello');
  assert.equal(visibleText('Hi <think>still thinking'), 'Hi ');
  assert.equal(visibleText('reasoning…</think>Answer'), 'Answer');
  assert.equal(visibleText('Running it.\n<tool_call>{"name":"shell"}'), 'Running it.\n');
});

test('parseArgs repairs near-JSON and rejects garbage', () => {
  assert.deepEqual(parseArgs('{"a":1}'), { a: 1 });
  assert.deepEqual(parseArgs(''), {});
  assert.deepEqual(parseArgs('```json\n{"a": 1,}\n```'), { a: 1 });
  assert.deepEqual(parseArgs("{command: 'ls -la'}"), { command: 'ls -la' });
  assert.deepEqual(parseArgs(JSON.stringify(JSON.stringify({ url: 'x' }))), { url: 'x' });
  assert.equal(parseArgs('not json at all'), undefined);
});

test('extractTextToolCalls finds tool calls written as text', () => {
  const q = extractTextToolCalls('Sure.\n<tool_call>\n{"name": "shell", "arguments": {"command": "ls"}}\n</tool_call>', offered);
  assert.deepEqual(q.calls, [{ name: 'shell', arguments: '{"command":"ls"}' }]);
  assert.equal(q.rest, 'Sure.');
  const l = extractTextToolCalls('<function=browser_navigate>{"url": "http://a.test"}</function>', offered);
  assert.equal(l.calls[0].name, 'browser_navigate');
  const bare = extractTextToolCalls('{"name": "save_file", "parameters": {"filename": "a.md", "content": "x"}}', offered);
  assert.equal(bare.calls[0].name, 'save_file');
  assert.equal(bare.rest, '');
  const fenced = extractTextToolCalls('```json\n{"name":"shell","arguments":{"command":"pwd"}}\n```', offered);
  assert.equal(fenced.calls.length, 1);
  // Not an offered tool, or ordinary JSON in an answer: left alone.
  assert.equal(extractTextToolCalls('<tool_call>{"name":"rm_rf","arguments":{}}</tool_call>', offered).calls.length, 0);
  assert.equal(extractTextToolCalls('Here is the data: {"name": "Ann", "age": 3}', offered).calls.length, 0);
});

test('announcesAction catches a reply that stops before doing the work', () => {
  assert.ok(announcesAction("Let me check the site for that."));
  assert.ok(announcesAction("Sure! I'll open the page now."));
  assert.ok(announcesAction('On it — I will run the script:'));
  assert.ok(!announcesAction('The total is 4182.'));
  assert.ok(!announcesAction('Done. Let me know if you need anything else.'));
  assert.ok(!announcesAction("I'll remind you tomorrow at 9."));
  assert.ok(!announcesAction('Should I go ahead and book it?'));
});

test('isFailure reads tool outputs', () => {
  assert.ok(isFailure('Tool error: boom'));
  assert.ok(isFailure('{"ok":false,"error":"nope"}'));
  assert.ok(isFailure('{"exit_code":2,"output":"No such file"}'));
  assert.ok(!isFailure('{"exit_code":0,"output":"fine"}'));
  assert.ok(!isFailure('{"ok":true}'));
  assert.ok(!isFailure('Saved to memory.'));
});

test('feedback and corrections are recognised', () => {
  assert.ok(isFeedback('From now on, number your lists.'));
  assert.ok(isFeedback("No, that's not what I asked"));
  assert.ok(!isFeedback('What is the weather in Paris?'));
  assert.ok(!isFeedback('never mind, skip it'));
  assert.ok(isCorrection("that's wrong, try again"));
  assert.ok(isCorrection('It still doesn\'t work'));
  assert.ok(!isCorrection('Thanks, that works'));
});

test('classify: corrections go one tier up, tool asks skip the fast tier', () => {
  assert.equal(classify({ source: 'user', text: "no that's wrong" }, 'fast').tier, 'standard');
  assert.equal(classify({ source: 'user', text: 'try again' }, 'standard').tier, 'powerful');
  assert.equal(classify({ source: 'user', text: 'save a note: buy milk' }).tier, 'standard');
  assert.equal(classify({ source: 'user', text: 'hi' }).tier, 'fast');
  assert.equal(classify({ source: 'user', text: 'what is 2+2' }).tier, 'fast');
});

test('guessTiers: Powerful is never smaller than the default, and skips dated or specialist models', () => {
  const models = ['meta/llama-3.1-405b-instruct', 'meta/codellama-70b', 'qwen/qwen2.5-coder-32b-instruct', 'nvidia/nemotron-ultra-550b', 'meta/llama-3.1-8b-instruct', 'meta/llama2-70b'];
  assert.equal(guessTiers(models, 'meta/llama-3.1-8b-instruct').powerful, 'nvidia/nemotron-ultra-550b');
  assert.equal(guessTiers(models, 'nvidia/nemotron-ultra-550b').powerful, '');
  assert.ok(!/codellama|llama2|coder/.test(guessTiers(['meta/codellama-70b', 'meta/llama2-70b', 'qwen/qwen2.5-coder-32b-instruct', 'x/model-a'], 'x/model-a').powerful));
});

test('matchingSkills picks the skill a request is about', () => {
  const skills = [
    { name: 'Weekly status note', description: 'When the user gives their weekly status', body: '…' },
    { name: 'Expense report', description: 'Monthly expenses to the finance sheet', body: '…' },
  ];
  assert.deepEqual(matchingSkills(skills, 'weekly status: shipped login').map((s) => s.name), ['Weekly status note']);
  assert.deepEqual(matchingSkills(skills, 'what time is it').map((s) => s.name), []);
});
