// The in-browser voice agent. Calls run as a second, lightweight agent against the xAI realtime
// API that speaks as the bot and relays real work to the bot's main text agent (hand_off_task). Results come
// back through the normal transcript stream and are injected into the call as [task_result] notes.
// Engines: xAI realtime (default), Gemini Live, or 'browser': the browser's own speech recognition and
// speech synthesis, with the voice agent running as text turns on the user's AI provider (/api/voice/turn).
import { create } from 'zustand';
import type { Row } from '@shared/types';
import { sortedRows, useStore } from '../store';
import { voiceApi, type VoiceSession } from './api';
import { MicCapture, PcmPlayer, RATE, base64ToPcm, createAudioContext, micErrorMessage, openMic, pcmToBase64 } from './audio';
import { SpeakerSampler } from './speaker-sampler';

export interface Caption { id: string; role: 'user' | 'assistant'; text: string; final: boolean }

export type CallStatus = 'idle' | 'connecting' | 'live' | 'ending' | 'error';

interface VoiceState {
  status: CallStatus;
  botId: string | null;
  callId: string | null;
  muted: boolean;
  /** Bot audio is playing. */
  speaking: boolean;
  /** Server VAD hears the user. */
  listening: boolean;
  /** A response is being generated but no audio yet. */
  thinking: boolean;
  /** hand_off_task requests still running in the text agent. */
  working: { seq: number; request: string }[];
  captions: Caption[];
  error: string | null;
  startedAt: number | null;
  engine: VoiceSession['engine'] | null;
  /** Shown on the call bar, e.g. why it fell back to browser voice. */
  notice: string | null;
}

export const useVoice = create<VoiceState>(() => ({
  status: 'idle', botId: null, callId: null, muted: false, speaking: false, listening: false, thinking: false,
  working: [], captions: [], error: null, startedAt: null, engine: null, notice: null,
}));

const setV = (p: Partial<VoiceState>) => useVoice.setState(p);

let current: VoiceCall | null = null;

/**
 * How a call starts. The desktop shortcut uses Gemini Live, passes the window it was used over, skips the greeting
 * and talks push-to-talk (the mic is muted between holds).
 */
export interface CallOptions { engine?: 'gemini'; summoned?: { app?: string; title?: string }; greet?: boolean; /** A Gemini voice for this call instead of the Bot's own. */ voice?: string }

/** Start a call with a bot. Must be called from a user gesture (click) so audio can start. */
export function startCall(botId: string, opts: CallOptions = {}) {
  if (current && !current.ended) {
    if (current.botId === botId) return;
    current.end();
  }
  current = new VoiceCall(botId, opts);
  void current.start();
}

export function endCall() { current?.end(); }
export function toggleMute() { current?.setMuted(!useVoice.getState().muted); }
/** Mute or unmute the mic of the running call (push to talk). */
export function setCallMuted(m: boolean) { current?.setMuted(m); }
export function callLevels(): { out: number; mic: number } {
  return current && !current.ended ? { out: current.outLevel(), mic: current.micLevel() } : { out: 0, mic: 0 };
}
export const isCallActive = (s: VoiceState = useVoice.getState()) => s.status === 'connecting' || s.status === 'live';

type Json = Record<string, any>;

interface PendingTask { seq: number; request: string; since: number; startedBusy: boolean; sawRunning: boolean; awaitingNoted: boolean; doneSince: number | null }

class VoiceCall {
  ended = false;
  readonly ctx: AudioContext;
  readonly player: PcmPlayer;
  private mic: MicCapture | null = null;
  /** Sends caller utterances for Voice ID (the server ignores them unless this is the primary Bot). */
  private sampler: SpeakerSampler | null = null;
  private ws: WebSocket | null = null;
  private sess: VoiceSession | null = null;
  private ready = false;
  private responseActive = false;
  private responseSpoke = false;
  private responseId: string | null = null;
  /** Response the user talked over; its late audio deltas are dropped. */
  private interruptedId: string | null = null;
  private userSpeaking = false;
  private inflight = new Map<string, { name: string; promise: Promise<string> }>();
  private handledCalls = new Set<string>();
  private tasks: PendingTask[] = [];
  private notes: string[] = [];
  private flushWaiting = false;
  private unsubStore: (() => void) | null = null;
  private checkTimer: ReturnType<typeof setTimeout> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private onUnload = () => { if (this.sess && !this.ended) voiceApi.endBeacon(this.botId, this.sess.callId, this.transcript()); };

  /** Mic audio from before the session was ready (Gemini only), sent once it is: words said while it connects aren't lost. */
  private early: Int16Array[] = [];
  private earlySamples = 0;

  constructor(readonly botId: string, private readonly opts: CallOptions = {}) {
    // Created synchronously inside the click so autoplay policy lets it run.
    this.ctx = createAudioContext();
    this.player = new PcmPlayer(this.ctx);
    this.player.onStart = () => setV({ speaking: true, thinking: false });
    this.player.onIdle = () => setV({ speaking: false });
  }

  micLevel() { return useVoice.getState().muted ? 0 : this.mic?.level ?? 0; }
  outLevel() { return this.browser ? (this.talking ? 0.25 + 0.15 * Math.abs(Math.sin(Date.now() / 140)) : 0) : this.player.level(); }

  async start() {
    setV({ status: 'connecting', botId: this.botId, callId: null, muted: false, speaking: false, listening: false, thinking: false, working: [], captions: [], error: null, startedAt: null, engine: null, notice: null });
    window.addEventListener('pagehide', this.onUnload);
    let stream: MediaStream;
    try {
      stream = await openMic();
    } catch (e) {
      this.end(micErrorMessage(e));
      return;
    }
    if (this.ended) { stream.getTracks().forEach((t) => t.stop()); return; }
    // A Gemini call records from the start, so words said while the session is set up are sent once it's ready.
    if (this.opts.engine === 'gemini') {
      this.mic = new MicCapture(this.ctx, stream, (pcm) => { this.sampler?.push(pcm); this.sendAudio(pcm); }, GEMINI_MIC_RATE);
      await this.mic.start().catch(() => { this.mic = null; });
    }
    try {
      this.sess = await voiceApi.session(this.botId, { ...(this.opts.engine ? { engine: this.opts.engine } : {}), ...(this.opts.summoned ? { summoned: this.opts.summoned } : {}), ...(this.opts.voice ? { voice: this.opts.voice } : {}) });
      if (this.ended) { stream.getTracks().forEach((t) => t.stop()); void voiceApi.end(this.botId, this.sess.callId, [], 'Cancelled'); return; }
      // Each engine wants its own mic rate (xAI 24 kHz, Gemini 16 kHz).
      const sess = this.sess;
      const micRate = sess.inputSampleRate || RATE;
      this.sampler = new SpeakerSampler(micRate, (pcm, rate) => voiceApi.speaker(this.botId, sess.callId, rate, pcm), () => useVoice.getState().speaking || useVoice.getState().muted);
      if (this.mic && micRate !== GEMINI_MIC_RATE) { this.end('Couldn’t start the call'); return; } // Gemini always takes 16 kHz
      if (!this.mic) {
        this.mic = new MicCapture(this.ctx, stream, (pcm) => { this.sampler?.push(pcm); this.sendAudio(pcm); }, sess.inputSampleRate || undefined);
        await this.mic.start();
      }
      setV({ callId: this.sess.callId, engine: this.sess.engine, notice: this.sess.notice ?? null });
      if (this.sess.engine === 'browser') this.connectBrowser(this.sess);
      else if (this.sess.engine === 'gemini') this.connectGemini(this.sess);
      else this.connect(this.sess);
    } catch (e) {
      this.end((e as Error).message || 'Could not start the call');
    }
  }

  private connect(sess: VoiceSession) {
    const ws = new WebSocket(sess.websocketUrl, [`xai-client-secret.${sess.clientSecret}`]);
    this.ws = ws;
    this.connectTimer = setTimeout(() => { if (!this.ready) this.end('Couldn’t connect the call'); }, 15000);
    ws.onopen = () => this.send({ type: 'session.update', session: sess.session });
    ws.onmessage = (m) => {
      if (typeof m.data !== 'string') return;
      try { this.handle(JSON.parse(m.data)); } catch (e) { console.warn('[voice] bad event', e); }
    };
    ws.onclose = (e) => {
      if (this.ended) return;
      this.end(this.ready ? 'Call dropped' : `Couldn’t connect the call${e.reason ? ` (${e.reason})` : ''}`);
    };
  }

  private send(ev: Json) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(ev));
  }

  private get gemini() { return this.sess?.engine === 'gemini'; }
  private get browser() { return this.sess?.engine === 'browser'; }

  private sendAudio(pcm: Int16Array) {
    if (this.browser) return; // the browser's recognizer has its own mic stream; ours only drives the level meter
    if (this.ended || useVoice.getState().muted) return;
    if (!this.ready) {
      // Keep up to EARLY_MAX_S of speech said while Gemini connects.
      const early = this.gemini || (!this.sess && this.opts.engine === 'gemini');
      if (early && this.earlySamples < EARLY_MAX_S * (this.sess?.inputSampleRate || GEMINI_MIC_RATE)) { this.early.push(pcm); this.earlySamples += pcm.length; }
      return;
    }
    if (this.gemini) this.send({ realtimeInput: { audio: { data: pcmToBase64(pcm), mimeType: `audio/pcm;rate=${this.sess!.inputSampleRate}` } } });
    else this.send({ type: 'input_audio_buffer.append', audio: pcmToBase64(pcm) });
  }

  setMuted(m: boolean) {
    if (this.mic) this.mic.muted = m;
    if (this.browser) {
      setV({ muted: m, listening: false });
      if (m) this.stopListening(); else this.listen();
      return;
    }
    if (m && this.ready) this.send(this.gemini ? { realtimeInput: { audioStreamEnd: true } } : { type: 'input_audio_buffer.clear' });
    setV({ muted: m, listening: m ? false : useVoice.getState().listening });
  }

  // ---------- Browser voice ----------

  private rec: SpeechRecognitionLike | null = null;
  private heardFinal = '';
  private heardTimer: ReturnType<typeof setTimeout> | null = null;
  private userCapB: string | null = null;
  /** Speech synthesis is talking (or about to). */
  private talking = false;
  private speechDone: Promise<void> = Promise.resolve();

  private connectBrowser(sess: VoiceSession) {
    if (!speechRecognitionCtor() || !('speechSynthesis' in window)) {
      this.end('This browser can’t recognise speech. Use Chrome or Edge, or set up Gemini Live in Settings → Voice.');
      return;
    }
    window.speechSynthesis.cancel();
    this.ready = true;
    setV({ status: 'live', startedAt: Date.now() });
    this.watchTranscript();
    if (sess.notice) console.info('[voice]', sess.notice);
    void this.browserTurn({ note: '(The call just connected. Greet me briefly.)' });
  }

  private lang() {
    const l = this.sess?.language;
    return l && l !== 'auto' ? l : navigator.language || 'en-US';
  }

  /** Start the recognizer unless the bot is talking, thinking, muted, or the call is over. */
  private listen() {
    if (!this.browser || this.ended || this.rec || this.talking || this.responseActive || useVoice.getState().muted) return;
    const Ctor = speechRecognitionCtor()!;
    const rec = new Ctor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = this.lang();
    this.heardFinal = '';
    rec.onresult = (e) => {
      if (this.rec !== rec) return;
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) this.heardFinal += `${r[0].transcript} `;
        else interim += r[0].transcript;
      }
      const text = `${this.heardFinal}${interim}`.trim();
      if (!text) return;
      if (!this.userCapB) { this.userCapB = `b-u-${++this.turn}`; this.userSpeaking = true; setV({ listening: true }); }
      this.caption(this.userCapB, 'user', text, false, 'set');
      // Send once they pause.
      if (this.heardTimer) clearTimeout(this.heardTimer);
      this.heardTimer = setTimeout(() => this.submitHeard(), interim ? 1600 : 800);
    };
    rec.onerror = (e) => {
      if (this.rec !== rec) return;
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') this.end('Speech recognition was blocked. Allow the microphone for this site and try again.');
      else if (e.error === 'network') this.end('Speech recognition needs an internet connection (the browser sends audio to its speech service).');
      else if (e.error === 'audio-capture') this.end('No microphone found');
      // 'no-speech' and 'aborted' are routine; onend restarts it.
    };
    rec.onend = () => {
      if (this.rec !== rec) return;
      this.rec = null;
      if (this.heardFinal.trim()) { this.submitHeard(); return; }
      if (!this.ended) setTimeout(() => this.listen(), 150);
    };
    this.rec = rec;
    try { rec.start(); } catch { this.rec = null; }
  }

  private stopListening() {
    if (this.heardTimer) { clearTimeout(this.heardTimer); this.heardTimer = null; }
    const rec = this.rec;
    this.rec = null;
    try { rec?.abort(); } catch { /* already stopped */ }
  }

  private submitHeard() {
    if (this.heardTimer) { clearTimeout(this.heardTimer); this.heardTimer = null; }
    const text = this.userCapB ? (useVoice.getState().captions.find((c) => c.id === this.userCapB)?.text ?? '') : this.heardFinal;
    if (this.userCapB) this.caption(this.userCapB, 'user', '', true, 'append');
    this.userCapB = null;
    this.heardFinal = '';
    this.userSpeaking = false;
    setV({ listening: false });
    this.stopListening();
    if (this.ended) return;
    if (!text.trim()) { this.listen(); return; }
    void this.browserTurn({ say: text.trim() });
  }

  private async browserTurn(input: { say?: string; note?: string; results?: { id: string; output: string }[] }) {
    if (this.ended || !this.sess) return;
    this.responseActive = true;
    this.stopListening();
    setV({ thinking: true });
    let r: { text: string; toolCalls: { id: string; name: string; args: unknown }[] };
    try {
      r = await voiceApi.turn(this.botId, this.sess.callId, input);
    } catch (e) {
      if (this.ended) return;
      this.responseActive = false;
      setV({ thinking: false });
      this.caption(`b-err-${++this.turn}`, 'assistant', `(${(e as Error).message || 'No answer'})`, true, 'set');
      this.listen();
      return;
    }
    if (this.ended) return;
    this.responseActive = false;
    setV({ thinking: false });
    this.responseSpoke = !!r.text;
    if (r.text) this.speak(r.text);
    for (const tc of r.toolCalls) this.startTool(tc.id, tc.name, JSON.stringify(tc.args ?? {}));
    if (this.inflight.size) void this.finishTools(this.responseSpoke);
    else this.afterSpeech();
  }

  /** Once the bot has finished talking: deliver queued notes, or go back to listening. */
  private afterSpeech() {
    void this.speechDone.then(() => {
      if (this.ended || this.talking || this.responseActive || this.inflight.size) return;
      if (this.notes.length) this.flushNotes();
      else this.listen();
    });
  }

  private speak(text: string) {
    const synth = window.speechSynthesis;
    const id = `b-a-${++this.turn}`;
    this.caption(id, 'assistant', text, true, 'set');
    // Chrome cuts long utterances off, so speak sentence by sentence.
    const parts = text.match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g)?.map((p) => p.trim()).filter(Boolean) ?? [text];
    const voice = pickVoice(this.lang());
    this.talking = true;
    this.stopListening();
    setV({ speaking: true });
    this.speechDone = new Promise<void>((resolve) => {
      let left = parts.length;
      const done = () => {
        if (--left > 0) return;
        if (this.speechDone === mine) { this.talking = false; setV({ speaking: false }); }
        resolve();
      };
      for (const part of parts) {
        const u = new SpeechSynthesisUtterance(part);
        u.lang = this.lang();
        if (voice) u.voice = voice;
        u.rate = Math.min(2, Math.max(0.5, this.sess?.speed || 1));
        u.onend = done;
        u.onerror = done;
        synth.speak(u);
      }
    });
    const mine = this.speechDone;
  }

  // ---------- Gemini Live ----------

  private turn = 0;
  private userCap: string | null = null;
  private botCap: string | null = null;

  private connectGemini(sess: VoiceSession) {
    const ws = new WebSocket(sess.websocketUrl);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.connectTimer = setTimeout(() => { if (!this.ready) this.end('Couldn’t connect the call'); }, 15000);
    ws.onopen = () => this.send(sess.session); // { setup: {...} }
    ws.onmessage = (m) => {
      const text = typeof m.data === 'string' ? m.data : new TextDecoder().decode(m.data as ArrayBuffer);
      try { this.handleGemini(JSON.parse(text)); } catch (e) { console.warn('[voice] bad gemini message', e); }
    };
    ws.onclose = (e) => {
      if (this.ended) return;
      this.end(this.ready ? 'Call dropped' : `Couldn’t connect the call${e.reason ? ` (${e.reason})` : ''}`);
    };
  }

  private geminiSay(text: string) {
    this.send({ clientContent: { turns: [{ role: 'user', parts: [{ text }] }], turnComplete: true } });
  }

  private handleGemini(msg: Json) {
    if (msg.setupComplete) {
      if (this.ready) return;
      this.ready = true;
      if (this.connectTimer) clearTimeout(this.connectTimer);
      setV({ status: 'live', startedAt: Date.now() });
      this.watchTranscript();
      const rate = this.sess!.inputSampleRate;
      for (const pcm of this.early) this.send({ realtimeInput: { audio: { data: pcmToBase64(pcm), mimeType: `audio/pcm;rate=${rate}` } } });
      this.early = []; this.earlySamples = 0;
      // Push to talk: the user already let go before the call was ready, so close their turn now.
      if (useVoice.getState().muted) this.send({ realtimeInput: { audioStreamEnd: true } });
      if (this.opts.greet === false) return;
      this.responseActive = true;
      this.geminiSay('(The call just connected. Greet me briefly.)');
      return;
    }
    if (msg.toolCall) {
      for (const fc of (msg.toolCall.functionCalls ?? []) as Json[]) this.startTool(fc.id, fc.name, JSON.stringify(fc.args ?? {}));
      if (this.inflight.size) void this.finishTools(this.responseSpoke);
      return;
    }
    if (msg.goAway) {
      this.queueNote('The call is about to reach its time limit. Tell the user briefly that the call will end in a moment and they can call again.');
      return;
    }
    const sc = msg.serverContent;
    if (!sc) return;
    if (sc.inputTranscription?.text) {
      if (!this.userCap) { this.userCap = `g-u-${++this.turn}`; this.userSpeaking = true; setV({ listening: true }); }
      this.caption(this.userCap, 'user', sc.inputTranscription.text, false, 'append');
    }
    if (sc.interrupted) {
      this.player.clear();
      this.endBotTurn();
      return;
    }
    const parts = (sc.modelTurn?.parts ?? []) as Json[];
    if (parts.length || sc.outputTranscription?.text) {
      if (this.userCap) { this.caption(this.userCap, 'user', '', true, 'append'); this.userCap = null; }
      if (this.userSpeaking) { this.userSpeaking = false; setV({ listening: false }); }
      if (!this.responseActive) { this.responseActive = true; this.responseSpoke = false; setV({ thinking: true }); }
      if (!this.botCap) { this.botCap = `g-a-${++this.turn}`; this.caption(this.botCap, 'assistant', '', false, 'set'); }
    }
    for (const part of parts) {
      const data = part.inlineData?.data;
      if (data) { this.responseSpoke = true; this.player.push(base64ToPcm(data), this.sess?.sampleRate); }
    }
    if (sc.outputTranscription?.text) {
      this.responseSpoke = true;
      this.caption(this.botCap!, 'assistant', sc.outputTranscription.text, false, 'append');
    }
    if (sc.turnComplete) {
      this.endBotTurn();
      this.flushNotes();
    }
  }

  private endBotTurn() {
    if (this.botCap) this.caption(this.botCap, 'assistant', '', true, 'append');
    this.botCap = null;
    this.responseActive = false;
    setV({ thinking: false });
  }

  // ---------- realtime events ----------

  private handle(ev: Json) {
    switch (ev.type) {
      case 'session.updated':
        if (!this.ready) {
          this.ready = true;
          if (this.connectTimer) clearTimeout(this.connectTimer);
          setV({ status: 'live', startedAt: Date.now() });
          this.watchTranscript();
          this.send({ type: 'response.create' }); // the bot greets first
        }
        return;

      case 'input_audio_buffer.speech_started':
        this.userSpeaking = true;
        setV({ listening: true });
        // Barge-in: stop talking and listen.
        if (this.player.playing) this.player.clear();
        if (this.responseActive) {
          this.interruptedId = this.responseId;
          this.send({ type: 'response.cancel' });
        }
        return;
      case 'input_audio_buffer.speech_stopped':
      case 'input_audio_buffer.committed':
        this.userSpeaking = false;
        setV({ listening: false });
        this.flushNotes();
        return;

      case 'conversation.item.added':
      case 'conversation.item.created': {
        const item = ev.item ?? {};
        if (item.role === 'user' && Array.isArray(item.content) && item.content.some((c: Json) => c?.type === 'input_audio')) {
          const t = item.content.find((c: Json) => c?.transcript)?.transcript;
          this.caption(item.id, 'user', t ?? '', !!t, 'set');
        }
        return;
      }
      // xAI sends the cumulative transcript in `.updated`; OpenAI sends `.delta` increments.
      case 'conversation.item.input_audio_transcription.updated':
        this.caption(ev.item_id, 'user', ev.transcript ?? '', false, 'set');
        return;
      case 'conversation.item.input_audio_transcription.delta':
        this.caption(ev.item_id, 'user', ev.delta ?? '', false, 'append');
        return;
      case 'conversation.item.input_audio_transcription.completed':
        this.caption(ev.item_id, 'user', ev.transcript ?? '', true, 'set');
        return;

      case 'response.created':
        this.responseActive = true;
        this.responseSpoke = false;
        this.responseId = ev.response?.id ?? null;
        setV({ thinking: true });
        return;
      case 'response.output_item.added':
        if (ev.item?.type === 'message') this.caption(ev.item.id, 'assistant', '', false, 'set');
        return;
      case 'response.output_audio_transcript.delta':
      case 'response.audio_transcript.delta':
      case 'response.output_text.delta':
      case 'response.text.delta':
        this.responseSpoke = true;
        this.caption(ev.item_id, 'assistant', ev.delta ?? '', false, 'append');
        return;
      case 'response.output_audio_transcript.done':
      case 'response.audio_transcript.done':
        if (ev.transcript) this.caption(ev.item_id, 'assistant', ev.transcript, true, 'set');
        return;
      case 'response.output_audio.delta':
      case 'response.audio.delta':
        if (ev.delta && !(this.interruptedId && ev.response_id === this.interruptedId)) {
          this.responseSpoke = true;
          this.player.push(base64ToPcm(ev.delta), this.sess?.sampleRate);
        }
        return;

      case 'response.function_call_arguments.done':
        this.startTool(ev.call_id, ev.name, ev.arguments);
        return;
      case 'response.done': {
        this.responseActive = false;
        setV({ thinking: false });
        for (const o of (ev.response?.output ?? []) as Json[]) if (o?.type === 'function_call') this.startTool(o.call_id, o.name, o.arguments);
        if (this.inflight.size) void this.finishTools(this.responseSpoke);
        else this.flushNotes();
        return;
      }

      case 'error': {
        const code = ev.error?.code ?? ev.code ?? '';
        if (/cancel/i.test(String(code)) || /no active response/i.test(String(ev.error?.message ?? ''))) return;
        console.warn('[voice] realtime error', ev.error ?? ev);
        if (!this.ready) this.end(ev.error?.message ?? 'Voice service error');
        return;
      }
    }
  }

  private caption(id: string | undefined, role: Caption['role'], text: string, final: boolean, mode: 'set' | 'append') {
    if (!id) return;
    const caps = useVoice.getState().captions;
    const i = caps.findIndex((c) => c.id === id);
    if (i < 0) {
      setV({ captions: [...caps, { id, role, text, final }].slice(-200) });
      return;
    }
    const prev = caps[i];
    const next = { ...prev, text: mode === 'append' ? prev.text + text : text || prev.text, final: final || prev.final };
    const copy = caps.slice();
    copy[i] = next;
    setV({ captions: copy });
  }

  transcript() {
    return useVoice.getState().captions.filter((c) => c.text.trim()).map((c) => ({ role: c.role, text: c.text.trim() }));
  }

  // ---------- relay tools ----------

  private startTool(callId: string | undefined, name: string | undefined, rawArgs: string | undefined) {
    if (!callId || !name || this.handledCalls.has(callId)) return;
    this.handledCalls.add(callId);
    let args: Json = {};
    try { args = rawArgs ? JSON.parse(rawArgs) : {}; } catch { /* model sent bad JSON */ }
    let promise: Promise<string>;
    if (name === 'hang_up') promise = Promise.resolve('Ending the call.');
    else {
      // Show "working" right away; replaced by the real task once the server answers.
      const placeholder = { seq: -1, request: String(args.request ?? '') };
      const dropOptimistic = () => setV({ working: useVoice.getState().working.filter((x) => x !== placeholder) });
      if (name === 'hand_off_task') setV({ working: [...useVoice.getState().working, placeholder] });
      promise = voiceApi.tool(this.botId, this.sess!.callId, name, args)
        .then((r) => {
          if (name === 'hand_off_task') {
            dropOptimistic();
            if (r.taskSeq) this.addTask(r.taskSeq, String(args.request ?? ''));
          }
          return r.output;
        })
        .catch((e) => {
          if (name === 'hand_off_task') dropOptimistic();
          return `Tool error: ${(e as Error).message}. Tell the user it didn't go through.`;
        });
    }
    this.inflight.set(callId, { name, promise });
  }

  private async finishTools(spoke: boolean) {
    const batch = [...this.inflight.entries()];
    this.inflight.clear();
    const outputs = await Promise.all(batch.map(([, b]) => b.promise));
    if (this.ended) return;
    if (this.browser) {
      const results = batch.map(([callId], i) => ({ id: callId, output: outputs[i] }));
      if (batch.some(([, b]) => b.name === 'hang_up')) {
        await this.speechDone;
        this.end();
        return;
      }
      const needsReply = !spoke || batch.some(([, b]) => b.name !== 'hand_off_task');
      if (needsReply) {
        await this.speechDone;
        if (!this.ended) void this.browserTurn({ results });
      } else {
        await voiceApi.turn(this.botId, this.sess!.callId, { results, quiet: true }).catch(() => {});
        this.afterSpeech();
      }
      return;
    }
    if (this.gemini) {
      // Gemini continues on its own once it has the results.
      this.send({ toolResponse: { functionResponses: batch.map(([callId, b], i) => ({ id: callId, name: b.name, response: { result: outputs[i] } })) } });
      if (batch.some(([, b]) => b.name === 'hang_up')) { await this.player.whenIdle(8000); this.end(); }
      return;
    }
    // Every output first, then a single response.create (xAI parallel-call rule).
    batch.forEach(([callId], i) => this.send({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: callId, output: outputs[i] } }));
    if (batch.some(([, b]) => b.name === 'hang_up')) {
      await this.player.whenIdle(8000);
      this.end();
      return;
    }
    // A hand-off the bot already announced needs no follow-up turn; read tools do.
    const needsReply = !spoke || batch.some(([, b]) => b.name !== 'hand_off_task');
    if (needsReply) {
      await this.player.whenIdle(8000); // don't talk over the current sentence
      if (!this.ended && !this.responseActive && !this.inflight.size) this.send({ type: 'response.create' });
    } else this.flushNotes();
  }

  // ---------- task_result: watch the text agent finish what was asked by voice ----------

  private addTask(seq: number, request: string) {
    const live = useStore.getState().live[this.botId];
    this.tasks.push({ seq, request, since: Date.now(), startedBusy: !!live?.isRunning, sawRunning: false, awaitingNoted: false, doneSince: null });
    this.syncWorking();
    this.scheduleCheck(800);
  }

  private syncWorking() {
    const optimistic = useVoice.getState().working.filter((x) => x.seq === -1);
    setV({ working: [...this.tasks.map((t) => ({ seq: t.seq, request: t.request })), ...optimistic] });
  }

  private watchTranscript() {
    this.unsubStore = useStore.subscribe((s, prev) => {
      if (!this.tasks.length) return;
      if (s.live[this.botId] !== prev.live[this.botId] || s.transcripts[this.botId] !== prev.transcripts[this.botId]) {
        if (s.live[this.botId]?.isRunning) for (const t of this.tasks) t.sawRunning = true;
        this.scheduleCheck(400);
      }
    });
  }

  private scheduleCheck(ms: number) {
    if (this.checkTimer) clearTimeout(this.checkTimer);
    this.checkTimer = setTimeout(() => this.checkTasks(), ms);
  }

  private checkTasks() {
    if (this.ended || !this.tasks.length) return;
    const st = useStore.getState();
    const live = st.live[this.botId];
    const rows = sortedRows(st.transcripts[this.botId]);
    const now = Date.now();
    let recheck = false;
    for (const task of [...this.tasks]) {
      if (live?.isRunning) task.sawRunning = true;
      const after = rows.filter((r) => r.seq > task.seq);
      if (live?.awaiting) {
        if (!task.awaitingNoted) {
          task.awaitingNoted = true;
          this.queueNote(`The work you handed off ("${clip(task.request, 160)}") is paused and needs ${this.firstName()}'s OK in the chat: ${live.awaiting.reason}. Tell them it's waiting for their approval on screen.`);
        }
        task.doneSince = null;
        continue;
      }
      task.awaitingNoted = false;
      const replies = after.filter((r) => r.body.type === 'message' && r.body.role === 'assistant' && !r.body.streaming);
      const streaming = after.some((r) => r.body.type === 'message' && r.body.streaming);
      const finished = !live?.isRunning && !live?.queued && !streaming && (replies.length > 0 || (task.sawRunning && !task.startedBusy)) && now - task.since > 1500;
      if (!finished) { task.doneSince = null; continue; }
      // Stay "finished" for a moment: back-to-back queued turns briefly look idle.
      if (task.doneSince === null) { task.doneSince = now; recheck = true; continue; }
      if (now - task.doneSince < 1200) { recheck = true; continue; }
      this.tasks = this.tasks.filter((t) => t !== task);
      this.queueNote(landedNote(task.request, replies, after));
    }
    this.syncWorking();
    if (recheck) this.scheduleCheck(700);
  }

  private firstName() {
    const u = useStore.getState().user;
    return u?.nickname?.trim() || (u?.name ?? '').split(/\s+/)[0] || 'the user';
  }

  private queueNote(text: string) {
    this.notes.push(text);
    this.flushNotes();
  }

  private flushNotes() {
    if (!this.ready || this.ended || !this.notes.length) return;
    if (this.responseActive || this.userSpeaking || this.inflight.size) return; // retried on response.done / speech_stopped
    if (this.browser) {
      if (this.talking) { this.afterSpeech(); return; }
      const note = this.notes.splice(0).map((n) => `[task_result] ${n}`).join('\n\n');
      void this.browserTurn({ note: `${note}\n\n(Automatic note from your text agent, not spoken by ${this.firstName()}. Tell them the outcome now, briefly.)` });
      return;
    }
    if (this.player.playing) {
      if (!this.flushWaiting) {
        this.flushWaiting = true;
        void this.player.whenIdle().then(() => { this.flushWaiting = false; this.flushNotes(); });
      }
      return;
    }
    const text = this.notes.splice(0).map((n) => `[task_result] ${n}`).join('\n\n');
    if (this.gemini) {
      this.responseActive = true;
      this.geminiSay(`${text}\n\n(Automatic note from your text agent, not spoken by ${this.firstName()}. Tell them the outcome now, briefly.)`);
      return;
    }
    // A user-role item: the voice model ignores system-role items mid-call (tested), but relays these.
    this.send({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `${text}\n\n(Automatic note from your text agent, not spoken by ${this.firstName()}. Tell them the outcome now, briefly.)` }] } });
    this.send({ type: 'response.create' });
  }

  // ---------- teardown ----------

  end(error?: string) {
    if (this.ended) return;
    this.ended = true;
    window.removeEventListener('pagehide', this.onUnload);
    if (this.connectTimer) clearTimeout(this.connectTimer);
    if (this.checkTimer) clearTimeout(this.checkTimer);
    this.unsubStore?.();
    if (this.browser) { this.stopListening(); try { window.speechSynthesis.cancel(); } catch { /* ignore */ } this.talking = false; }
    try { this.ws?.close(1000, 'call ended'); } catch { /* ignore */ }
    this.sampler?.stop();
    this.mic?.stop();
    this.player.dispose();
    void this.ctx.close().catch(() => {});
    const transcript = this.transcript();
    if (this.sess) void voiceApi.end(this.botId, this.sess.callId, transcript, error).catch((e) => console.warn('[voice] end failed', e));
    if (current === this) current = null;
    if (error) {
      setV({ status: 'error', error, speaking: false, listening: false, thinking: false, working: [] });
      setTimeout(() => { if (useVoice.getState().status === 'error' && !current) setV({ status: 'idle', botId: null, error: null }); }, 6000);
    } else {
      setV({ status: 'idle', botId: null, callId: null, speaking: false, listening: false, thinking: false, working: [], startedAt: null });
    }
  }
}

// ---------- Web Speech API (not in every TS lib) ----------

interface SpeechRecognitionLike {
  continuous: boolean; interimResults: boolean; lang: string;
  onresult: ((e: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void; abort(): void;
}
function speechRecognitionCtor(): (new () => SpeechRecognitionLike) | null {
  const w = window as unknown as { SpeechRecognition?: new () => SpeechRecognitionLike; webkitSpeechRecognition?: new () => SpeechRecognitionLike };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}
/** The nicest installed voice for a language ("Natural"/online voices first). */
function pickVoice(lang: string): SpeechSynthesisVoice | null {
  const voices = window.speechSynthesis.getVoices();
  const base = lang.toLowerCase().split('-')[0];
  const exact = voices.filter((v) => v.lang.toLowerCase() === lang.toLowerCase());
  const same = exact.length ? exact : voices.filter((v) => v.lang.toLowerCase().split(/[-_]/)[0] === base);
  const score = (v: SpeechSynthesisVoice) => (/natural|neural|online/i.test(v.name) ? 4 : 0) + (/google/i.test(v.name) ? 2 : 0) + (v.default ? 1 : 0);
  return same.sort((a, b) => score(b) - score(a))[0] ?? null;
}

/** Seconds of speech kept while a Gemini call connects. */
const EARLY_MAX_S = 15;
/** The mic rate Gemini Live takes. */
const GEMINI_MIC_RATE = 16000;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function landedNote(request: string, replies: Row[], after: Row[]): string {
  const text = replies.map((r) => (r.body.type === 'message' ? r.body.text : '')).join('\n\n').trim();
  const waiting = after
    .map((r) => r.body)
    .filter((b) => b.type === 'card' && b.status === 'pending')
    .map((b) => (b.type === 'card' ? (b.card === 'approval' ? b.title : b.card === 'question' ? `a question: ${b.question}` : b.card === 'connect' ? `connecting ${b.toolkitName}` : 'a draft to review') : ''));
  return `The work you handed off just finished. Request: "${clip(request, 200)}". ${text ? `Your text agent replied:\n"""\n${clip(text, 1800)}\n"""` : 'It finished without a written reply.'}${waiting.length ? `\nStill waiting on the user in the chat: ${waiting.join('; ')}.` : ''}`;
}

/** Play a short TTS sample through the same PCM path the call uses. */
export async function previewVoice(p: { botId: string; voice?: string; speed?: number; language?: string }): Promise<void> {
  const ctx = createAudioContext();
  const player = new PcmPlayer(ctx);
  try {
    const pcm = await voiceApi.preview(p);
    // Feed it in 100 ms chunks, like realtime deltas.
    for (let i = 0; i < pcm.length; i += 2400) player.push(pcm.subarray(i, i + 2400));
    await player.whenIdle(30000);
  } finally {
    player.dispose();
    void ctx.close().catch(() => {});
  }
}
