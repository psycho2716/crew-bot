import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Bot, CardBody, LiveState, MessageBody, Row, ServerEvent } from '@shared/types';
import { api } from '../lib/api';
import { activityPhrase } from '../lib/phrases';
import { Markdown } from '../components/Markdown';
import { Icon } from '../components/Icon';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { voiceApi } from '../voice/api';
import { createAudioContext, micErrorMessage, openMic, PcmPlayer } from '../voice/audio';
import { summonBridge, type SummonEvent } from './bridge';
import { plainForSpeech } from './speech';

/**
 * The bar the desktop app floats over any app (apps/desktop/src/summon.ts): ask the primary Bot by typing or by
 * holding Ctrl+Alt to talk, see its answer, approve what it asks, and hear the answer read aloud.
 * Messages sent here carry the app and window the user was in, so the Bot knows what "this" means.
 */

type Phase = 'idle' | 'listening' | 'transcribing' | 'sending' | 'working';
type ApprovalCard = Extract<CardBody, { card: 'approval' }>;

const MUTE_KEY = 'crewbot.summon.muted';
/** After an answer from talking has been read out, the bar hides itself this long later (if the pointer isn't on it). */
const AUTO_HIDE_MS = 9000;
const MAX_RECORD_MS = 90_000;

function pickMime(): string | undefined {
  if (typeof MediaRecorder === 'undefined') return undefined;
  for (const m of ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/webm']) if (MediaRecorder.isTypeSupported?.(m)) return m;
  return undefined;
}

export function SummonBar() {
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [bot, setBot] = useState<Bot | null>(null);
  const [over, setOver] = useState<{ app?: string; title?: string }>({});
  const [mode, setMode] = useState<'type' | 'talk'>('type');
  const [phase, setPhase] = useState<Phase>('idle');
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [rows, setRows] = useState<Row[]>([]);
  const [sentSeq, setSentSeq] = useState(0);
  const [live, setLive] = useState<LiveState | null>(null);
  const [muted, setMuted] = useState(() => localStorage.getItem(MUTE_KEY) === '1');
  const [speaking, setSpeaking] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const hovering = useRef(false);
  const rec = useRef<{ mr: MediaRecorder; stream: MediaStream; chunks: Blob[]; cancelled: boolean; timer: ReturnType<typeof setTimeout> } | null>(null);
  const speech = useRef<{ stop: () => void } | null>(null);
  const spokenSeq = useRef(0);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const botRef = useRef<Bot | null>(null);
  botRef.current = bot;

  // ---------- sign-in, the primary Bot, and its live updates ----------

  useEffect(() => {
    api.me().then((r) => setSignedIn(!!r.user)).catch(() => setSignedIn(false));
  }, []);

  useEffect(() => {
    if (!signedIn) return;
    api.bots().then((r) => {
      const primary = r.bots.find((b) => b.isPrimary) ?? null;
      setBot(primary);
      if (primary) setLive(r.live.find((l) => l.botId === primary.id) ?? null);
    }).catch(() => setError('Couldn’t reach Crewbot.'));
    const es = new EventSource('/api/events', { withCredentials: true });
    es.onmessage = (m) => {
      let ev: ServerEvent;
      try { ev = JSON.parse(m.data) as ServerEvent; } catch { return; }
      const id = botRef.current?.id;
      if (!id) return;
      if (ev.type === 'rows' && ev.botId === id) {
        setRows((prev) => {
          const next = new Map(prev.map((r) => [r.seq, r]));
          for (const r of ev.rows) next.set(r.seq, r);
          return [...next.values()].sort((a, b) => a.seq - b.seq).slice(-60);
        });
      } else if (ev.type === 'live' && ev.state.botId === id) {
        setLive(ev.state);
      } else if (ev.type === 'cleared' && ev.botId === id) {
        setRows([]);
      }
    };
    return () => es.close();
  }, [signedIn]);

  // ---------- what to show: the reply to the last request, and anything it's waiting on ----------

  const after = rows.filter((r) => sentSeq > 0 && r.seq > sentSeq);
  const replies = after.filter((r) => r.body.type === 'message' && r.body.role === 'assistant' && !r.body.from && !r.body.deleted && r.body.text.trim());
  const replyText = replies.map((r) => (r.body as MessageBody).text).join('\n\n');
  const lastReply = replies[replies.length - 1];
  const streaming = !!lastReply && !!(lastReply.body as MessageBody).streaming;
  const approvals = after
    .map((r) => r.body)
    .filter((b): b is ApprovalCard => b.type === 'card' && b.card === 'approval' && b.status === 'pending');
  const running = !!live?.isRunning;
  const busy = phase !== 'idle' || (sentSeq > 0 && running);
  const status = phase === 'listening' ? 'Listening… let go of Ctrl+Alt to send'
    : phase === 'transcribing' ? 'Getting your words…'
    : phase === 'sending' ? 'Sending…'
    : sentSeq > 0 && running && live ? activityPhrase(live, rows, 0)
    : '';

  // The request is answered once the Bot stops working.
  useEffect(() => {
    if (phase === 'working' && sentSeq > 0 && !running) setPhase('idle');
  }, [phase, running, sentSeq]);

  // ---------- speaking the answer ----------

  const stopSpeech = useCallback(() => {
    speech.current?.stop();
    speech.current = null;
    if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel();
    setSpeaking(false);
  }, []);

  const speak = useCallback(async (words: string, botId: string) => {
    stopSpeech();
    const say = plainForSpeech(words);
    if (!say) return;
    setSpeaking(true);
    let stopped = false;
    const ctx = createAudioContext();
    const player = new PcmPlayer(ctx);
    const end = () => { player.dispose(); void ctx.close().catch(() => {}); };
    speech.current = { stop: () => { stopped = true; end(); } };
    try {
      // The Bot's own voice; the system voice if that isn't available.
      const pcm = await voiceApi.preview({ botId, text: say });
      if (stopped) return;
      for (let i = 0; i < pcm.length; i += 2400) player.push(pcm.subarray(i, i + 2400));
      await player.whenIdle(60_000);
    } catch {
      end();
      if (stopped || typeof speechSynthesis === 'undefined') return;
      await new Promise<void>((resolve) => {
        const u = new SpeechSynthesisUtterance(say);
        u.onend = () => resolve();
        u.onerror = () => resolve();
        speech.current = { stop: () => { speechSynthesis.cancel(); resolve(); } };
        speechSynthesis.speak(u);
      });
    } finally {
      if (!stopped) { end(); speech.current = null; setSpeaking(false); }
    }
  }, [stopSpeech]);

  useEffect(() => {
    if (!lastReply || streaming || running || !bot || muted) return;
    if (lastReply.seq <= spokenSeq.current) return;
    spokenSeq.current = lastReply.seq;
    void speak(replyText, bot.id);
  }, [lastReply, streaming, running, bot, muted, replyText, speak]);

  // ---------- showing and hiding ----------

  const hide = useCallback(() => {
    stopSpeech();
    clearTimeout(hideTimer.current);
    summonBridge?.hide();
  }, [stopSpeech]);

  // After a spoken request is answered and read out, tidy the bar away unless the user is looking at it.
  useEffect(() => {
    clearTimeout(hideTimer.current);
    if (mode !== 'talk' || busy || speaking || approvals.length || !replyText || error) return;
    hideTimer.current = setTimeout(() => { if (!hovering.current) hide(); }, AUTO_HIDE_MS);
    return () => clearTimeout(hideTimer.current);
  }, [mode, busy, speaking, approvals.length, replyText, error, hide]);

  // The desktop window follows the page's height.
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el || !summonBridge) return;
    const ro = new ResizeObserver(() => summonBridge!.setHeight(Math.ceil(el.getBoundingClientRect().height) + 2));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // ---------- sending ----------

  const send = useCallback(async (words: string, voiceCheck?: string) => {
    const t = words.trim();
    const b = botRef.current;
    if (!t || !b) return;
    stopSpeech();
    setError('');
    setPhase('sending');
    try {
      const { row } = await api.summon(b.id, t, over, voiceCheck);
      setSentSeq(row.seq);
      setText('');
      setPhase('working');
    } catch (e) {
      setError((e as Error).message || 'Couldn’t send that.');
      setPhase('idle');
    }
  }, [over, stopSpeech]);

  // ---------- talking ----------

  const stopRecording = useCallback((cancel: boolean) => {
    const r = rec.current;
    if (!r) return;
    r.cancelled = cancel;
    clearTimeout(r.timer);
    if (r.mr.state !== 'inactive') r.mr.stop();
    else r.stream.getTracks().forEach((t) => t.stop());
  }, []);

  const startRecording = useCallback(async () => {
    if (rec.current) return;
    stopSpeech();
    setError('');
    setPhase('listening');
    try {
      const stream = await openMic();
      const mime = pickMime();
      const mr = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      const r = { mr, stream, chunks: [] as Blob[], cancelled: false, timer: setTimeout(() => stopRecording(false), MAX_RECORD_MS) };
      rec.current = r;
      mr.ondataavailable = (e) => { if (e.data.size) r.chunks.push(e.data); };
      mr.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        rec.current = null;
        if (r.cancelled || !r.chunks.length) { setPhase('idle'); return; }
        setPhase('transcribing');
        try {
          const { text: heard, voiceCheck } = await voiceApi.transcribe(new Blob(r.chunks, { type: mr.mimeType || mime || 'audio/webm' }));
          if (heard.trim()) await send(heard, voiceCheck);
          else { setError('I didn’t catch that.'); setPhase('idle'); }
        } catch (e) {
          setError((e as Error).message || 'Couldn’t hear that.');
          setPhase('idle');
        }
      };
      mr.start(250);
    } catch (e) {
      setError(micErrorMessage(e));
      setPhase('idle');
    }
  }, [send, stopRecording, stopSpeech]);

  // Events from the desktop app: opened (to type or to talk), and the talk keys let go.
  const latest = useRef({ replyText, approvals: approvals.length });
  latest.current = { replyText, approvals: approvals.length };
  useEffect(() => {
    if (!summonBridge) return;
    return summonBridge.onEvent((ev: SummonEvent) => {
      if (ev.type === 'open') {
        clearTimeout(hideTimer.current);
        setOver({ ...(ev.app ? { app: ev.app } : {}), ...(ev.title ? { title: ev.title } : {}) });
        setMode(ev.mode);
        if (ev.mode === 'talk') void startRecording();
        else setTimeout(() => inputRef.current?.focus(), 30);
      } else if (ev.type === 'talk') {
        if (ev.state === 'up') stopRecording(false);
        else {
          stopRecording(true);
          if (!latest.current.replyText && !latest.current.approvals) hide();
        }
      }
    });
  }, [startRecording, stopRecording, hide]);

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      if (rec.current) stopRecording(true);
      hide();
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [hide, stopRecording]);

  const toggleMute = () => {
    const next = !muted;
    setMuted(next);
    localStorage.setItem(MUTE_KEY, next ? '1' : '0');
    if (next) stopSpeech();
  };

  const decide = (approvalId: string, decision: 'allow' | 'deny') => {
    api.approve(approvalId, decision).catch((e) => setError((e as Error).message || 'Couldn’t send that.'));
  };

  // ---------- view ----------

  if (signedIn === false) {
    return (
      <div className="summon" ref={rootRef}>
        <div className="summon__bar">
          <span className="summon__hint">Open Crewbot and sign in to use it from anywhere.</span>
          <button type="button" className="summon__icon" onClick={hide} aria-label="Close" title="Close (Esc)"><Icon name="close" size={16} /></button>
        </div>
      </div>
    );
  }

  const placeholder = bot ? `Ask ${bot.name}${over.app ? ` about ${over.app}` : ''}…` : 'Loading…';
  return (
    <div className="summon" ref={rootRef} onMouseEnter={() => { hovering.current = true; }} onMouseLeave={() => { hovering.current = false; }}>
      {(replyText || approvals.length > 0 || error || status) && (
        <div className="summon__panel">
          {status && <div className="summon__status" role="status" aria-live="polite"><span className="summon__dot" />{status}</div>}
          {replyText && <div className="summon__reply"><Markdown text={replyText} /></div>}
          {approvals.map((a) => (
            <div key={a.approvalId} className="summon__approval">
              <span className="summon__approval-title">{a.title}</span>
              <button type="button" className="summon__btn is-primary" onClick={() => decide(a.approvalId, 'allow')}>Allow</button>
              <button type="button" className="summon__btn" onClick={() => decide(a.approvalId, 'deny')}>Deny</button>
            </div>
          ))}
          {error && <div className="summon__error" role="alert">{error}</div>}
        </div>
      )}
      <form className={`summon__bar${phase === 'listening' ? ' is-listening' : ''}`} onSubmit={(e) => { e.preventDefault(); void send(text); }}>
        {bot ? <BotAvatarFor bot={bot} size={28} /> : <span className="summon__avatar-gap" />}
        <input
          ref={inputRef}
          className="summon__input"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={phase === 'listening' ? 'Listening…' : placeholder}
          disabled={!bot || phase === 'listening' || phase === 'transcribing'}
          aria-label="Ask your Bot"
          maxLength={4000}
        />
        <button type="button" className={`summon__icon${phase === 'listening' ? ' is-on' : ''}`}
          onClick={() => (rec.current ? stopRecording(false) : void startRecording())}
          aria-label={phase === 'listening' ? 'Stop and send' : 'Talk'} title="Talk (or hold Ctrl+Alt anywhere)" disabled={!bot}>
          <Icon name="mic" size={16} />
        </button>
        <button type="button" className="summon__icon" onClick={toggleMute} aria-pressed={!muted}
          aria-label={muted ? 'Read answers aloud' : 'Stop reading answers aloud'} title={muted ? 'Answers are not read aloud' : 'Answers are read aloud'}>
          <Icon name={muted ? 'voice_b' : 'voice_a'} size={16} opacity={muted ? 0.4 : 1} />
        </button>
        <button type="button" className="summon__icon" onClick={hide} aria-label="Close" title="Close (Esc)"><Icon name="close" size={16} /></button>
      </form>
    </div>
  );
}
