import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Dictation falls back to Gemini when xAI transcription fails or has no key. No real network calls. */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crewbot-stt-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.DATABASE_URL = 'memory://';
process.env.COMPOSIO_API_KEY = 'test';
process.env.SESSION_SECRET = 'test-secret-test-secret-test-secret';
process.env.TEAMMATES_NO_SCHEDULER = '1';
process.env.XAI_API_KEY = 'bad-key';
process.env.GEMINI_API_KEY = 'gem-key';

const voice = await import('../src/voice.ts');
const realFetch = globalThis.fetch;

test('xAI rejects the key: the words come from Gemini instead', async (t) => {
  const seen: string[] = [];
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    seen.push(u);
    if (u.includes('api.x.ai')) return new Response('{"error":"Incorrect API key provided."}', { status: 400 });
    assert.match(u, /generativelanguage\.googleapis\.com\/v1beta\/models\/[^/]+:generateContent$/);
    const body = JSON.parse(String(init?.body));
    assert.equal(body.contents[0].parts[0].inline_data.mime_type, 'audio/webm');
    assert.equal(body.contents[0].parts[0].inline_data.data, Buffer.from('hello audio').toString('base64'));
    assert.equal((init?.headers as Record<string, string>)['x-goog-api-key'], 'gem-key');
    return Response.json({ candidates: [{ content: { parts: [{ text: '  What is the weather today?\n' }] } }] });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  const text = await voice.transcribeAudio(new Blob(['hello audio'], { type: 'audio/webm' }), 'd.webm', 'en', 'usr_x');
  assert.equal(text, 'What is the weather today?');
  assert.equal(seen.length, 2);
});

test('both fail: transcription reports failure (null)', async (t) => {
  globalThis.fetch = (async () => new Response('nope', { status: 500 })) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  assert.equal(await voice.transcribeAudio(new Blob(['x'], { type: 'audio/webm' }), 'd.webm', undefined, 'usr_x'), null);
});

test('Gemini speech: finds a TTS model, asks for audio in the chosen voice, returns 24 kHz PCM', async (t) => {
  const { geminiSpeak } = await import('../src/gemini.ts');
  const pcm = Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]);
  const calls: string[] = [];
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    calls.push(u.replace(/\?.*/, ''));
    if (u.includes('/v1beta/models?')) {
      return Response.json({ models: [
        { name: 'models/gemini-flash-latest', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-2.5-pro-preview-tts', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-2.5-flash-preview-tts', supportedGenerationMethods: ['generateContent'] },
      ] });
    }
    assert.match(u, /models\/gemini-2\.5-flash-preview-tts:generateContent$/);
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body.generationConfig.responseModalities, ['AUDIO']);
    assert.equal(body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Puck');
    assert.equal(body.contents[0].parts[0].text, 'Sunny today.', 'only the words to say, no instruction to read out');
    return Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: pcm.toString('base64') } }] } }] });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  const out = await geminiSpeak('usr_x', 'Sunny today.', 'Puck');
  assert.ok(out);
  assert.deepEqual([...out!], [...pcm]);
  // The model list is read once and kept.
  await geminiSpeak('usr_x', 'Again.', 'Puck');
  assert.equal(calls.filter((c) => c.endsWith('/v1beta/models')).length, 1);
});

test('Gemini speech: an unknown voice uses the default; a failed call gives null', async (t) => {
  const { geminiSpeak } = await import('../src/gemini.ts');
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    if (String(url).includes(':generateContent')) {
      assert.equal(JSON.parse(String(init?.body)).generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Kore');
      return new Response('quota', { status: 429 });
    }
    return Response.json({ models: [{ name: 'models/gemini-2.5-flash-preview-tts', supportedGenerationMethods: ['generateContent'] }] });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  assert.equal(await geminiSpeak('usr_x', 'Hi.', 'NotAVoice'), null);
});
