import type { VoiceOption } from '@shared/types';

export interface VoiceSession {
  /** 'xai' = the app's default realtime voice; 'gemini' = Gemini Live; 'browser' = browser speech + the user's AI provider. */
  engine: 'xai' | 'gemini' | 'browser';
  /** Why the call fell back to another engine, if it did. */
  notice?: string;
  /** Mic sample rate the engine expects. */
  inputSampleRate: number;
  callId: string;
  clientSecret: string;
  expiresAt: number;
  model: string;
  websocketUrl: string;
  sampleRate: number;
  instructions: string;
  voice: string;
  speed: number;
  language: string;
  tools: unknown[];
  session: Record<string, unknown>;
}

export interface VoiceOptions { voices: VoiceOption[]; languages: { code: string; name: string }[]; speeds: number[]; geminiVoices?: string[]; xaiAvailable?: boolean }

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`/api/voice${path}`, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) {
    let msg = res.statusText;
    try { msg = ((await res.json()) as { error?: string }).error ?? msg; } catch { /* not json */ }
    throw new Error(msg || `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

let optionsPromise: Promise<VoiceOptions> | null = null;

export const voiceApi = {
  options: () => (optionsPromise ??= fetch('/api/voice/options', { credentials: 'include' }).then((r) => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json() as Promise<VoiceOptions>;
  }).catch((e) => { optionsPromise = null; throw e; })),
  /** `engine: 'gemini'` asks for Gemini Live whatever the Bot's call engine is; `summoned` = the window the desktop shortcut was used over. */
  session: (botId: string, opts?: { engine?: 'gemini'; summoned?: { app?: string; title?: string } }) => post<VoiceSession>('/session', { botId, ...opts }),
  /** One browser-voice turn: what the user said, an automatic note, or tool results. quiet = store results without replying. */
  turn: (botId: string, callId: string, input: { say?: string; note?: string; results?: { id: string; output: string }[]; quiet?: boolean }) =>
    post<{ text: string; toolCalls: { id: string; name: string; args: unknown }[] }>('/turn', { botId, callId, ...input }),
  tool: (botId: string, callId: string, name: string, args: unknown) => post<{ output: string; taskSeq?: number }>('/tool', { botId, callId, name, args }),
  /** One caller utterance for Voice ID (16-bit mono PCM, base64). */
  speaker: (botId: string, callId: string, sampleRate: number, pcm: string) => post<{ status?: string; skipped?: boolean }>('/speaker', { botId, callId, sampleRate, pcm }),
  end: (botId: string, callId: string, transcript: { role: 'user' | 'assistant'; text: string }[], error?: string) => post<{ ok: true }>('/end', { botId, callId, transcript, error }),
  /** Best-effort end on tab close. */
  endBeacon: (botId: string, callId: string, transcript: { role: 'user' | 'assistant'; text: string }[]) => {
    try { navigator.sendBeacon('/api/voice/end', new Blob([JSON.stringify({ botId, callId, transcript })], { type: 'application/json' })); } catch { /* ignore */ }
  },
  /** `engine: 'gemini'` speaks with the Bot's Gemini voice, falling back to xAI. */
  async preview(p: { botId: string; voice?: string; speed?: number; language?: string; text?: string; engine?: 'gemini' }): Promise<Int16Array> {
    const res = await fetch('/api/voice/preview', { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...p, codec: 'pcm' }) });
    if (!res.ok) throw new Error('Preview unavailable');
    const buf = await res.arrayBuffer();
    return new Int16Array(buf, 0, buf.byteLength >> 1);
  },
  /** Text of a recording; `voiceCheck` is the server's one-time Voice ID result id, sent back with the message. */
  async transcribe(blob: Blob, language?: string): Promise<{ text: string; voiceCheck?: string }> {
    const fd = new FormData();
    if (language) fd.append('language', language);
    const ext = blob.type.includes('ogg') ? 'ogg' : blob.type.includes('mp4') ? 'm4a' : 'webm';
    fd.append('file', blob, `dictation.${ext}`);
    const res = await fetch('/api/voice/stt', { method: 'POST', credentials: 'include', body: fd });
    if (!res.ok) {
      let msg = 'Transcription failed';
      try { msg = ((await res.json()) as { error?: string }).error ?? msg; } catch { /* not json */ }
      throw new Error(msg);
    }
    const j = (await res.json()) as { text: string; voiceCheck?: string };
    return { text: j.text, voiceCheck: j.voiceCheck };
  },
};
