import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Bot, CardBody, LiveState, MessageBody, Row, ServerEvent } from '@shared/types';
import { api } from '../lib/api';
import { activityPhrase } from '../lib/phrases';
import { Markdown } from '../components/Markdown';
import { Icon } from '../components/Icon';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { voiceApi } from '../voice/api';
import { createAudioContext, micErrorMessage, openMic, PcmPlayer } from '../voice/audio';
import { endCall, setCallMuted, startCall, useVoice } from '../voice/call';
import { useStore } from '../store';
import { summonBridge, type BuddyMood, type SummonEvent } from './bridge';
import { plainForSpeech, speechParts } from './speech';
import { isNewBuildDeployed } from './freshness';
import { readSummonPrefs, type SummonPrefs } from './summonPrefs';

/**
 * The bar the desktop app floats over any app (apps/desktop/src/summon.ts): ask the primary Bot by typing or by
 * holding Ctrl+Alt to talk, see its answer, approve what it asks, and hear the answer read aloud.
 * Messages sent here carry the app and window the user was in, so the Bot knows what "this" means.
 *
 * Typed requests (and recordings sent as text) go to a temporary chat of the Bot, started on the first message after
 * the bar opens and ended when it hides: the bar shows and reads only that conversation, never the Bot's main chat.
 *
 * Talking is a push-to-talk Gemini Live call: holding Ctrl+Alt unmutes the call (started on first use), letting go
 * mutes it and Gemini answers aloud. Work it hands off runs as a summoned turn of the primary Bot. Without Gemini Live
 * set up, talking records the words, transcribes them and sends them as a typed message instead.
 */

type Phase = 'idle' | 'listening' | 'transcribing' | 'sending' | 'working';
type ApprovalCard = Extract<CardBody, { card: 'approval' }>;

const MUTE_KEY = 'crewbot.summon.muted';
/** After an answer from talking has been read out, the bar hides itself this long later (if the pointer isn't on it). */
const AUTO_HIDE_MS = 9000;
const MAX_RECORD_MS = 90_000;
/** Longest answer read aloud; it is read in parts, one after the other. */
const MAX_READ_CHARS = 6000;
/** Wait this long after the Bot stops before reading, in case another message of the same answer follows. */
const READ_SETTLE_MS = 700;
/** A summoned call hangs up after this long with nothing said, heard or running. */

function pickMime(): string | undefined {
  if (typeof MediaRecorder === 'undefined') return undefined;
  for (const m of ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/webm']) if (MediaRecorder.isTypeSupported?.(m)) return m;
  return undefined;
}

/** After "Gemini Live isn't set up", how long talking records instead before Gemini is tried again. */
const LIVE_RETRY_MS = 2 * 60_000;

/** The Bot chosen in Settings → Voice → Call Crewbot, else the primary Bot. */
function chosenBot(bots: Bot[], p: SummonPrefs): Bot | null {
  return (p.botId && bots.find((b) => b.id === p.botId)) || bots.find((b) => b.isPrimary) || bots[0] || null;
}

export function SummonBar() {
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [bot, setBot] = useState<Bot | null>(null);
  /** Every Bot and its live state, to switch to the one chosen in Settings → Voice → Call Crewbot. */
  const roster = useRef<{ bots: Bot[]; live: LiveState[] }>({ bots: [], live: [] });
  const prefs = useRef<SummonPrefs>(readSummonPrefs());
  /** Answer as this Bot from now on, following its live state (the voice call reads it from the shared store). */
  const answerAs = (b: Bot | null) => {
    endChat();
    setBot(b);
    follow(b?.id ?? null);
    const l = b ? roster.current.live.find((x) => x.botId === b.id) ?? null : null;
    setLive(l);
    if (b && l) useStore.setState((st) => ({ live: { ...st.live, [b.id]: l } }));
  };
  /** The conversation the bar shows: the temporary chat while one is open, else the Bot (for a voice call's cards). */
  const feedRef = useRef<string | null>(null);
  const follow = (id: string | null) => {
    feedRef.current = id;
    setRows([]);
    setSentSeq(0);
    spokenSeq.current = 0;
    setLive(null);
  };
  /** This opening's temporary chat (created on the first typed request). */
  const chatRef = useRef<string | null>(null);
  const endChat = () => {
    const id = chatRef.current;
    if (!id) return;
    chatRef.current = null;
    void api.endSummonChat(id);
    follow(botRef.current?.id ?? null);
  };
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
  const call = useVoice();
  /** Whether talking goes through Gemini Live: unknown until the first call, 'no' after a call couldn't start. */
  const liveOk = useRef<'unknown' | 'yes' | 'no'>('unknown');
  const liveNoAt = useRef(0);
  /** The newest row when the call started: approvals after it belong to this call. */
  const [callFromSeq, setCallFromSeq] = useState(0);
  const inCall = !!bot && call.botId === bot.id && (call.status === 'connecting' || call.status === 'live');
  const overRef = useRef(over);
  overRef.current = over;
  const rowsRef = useRef<Row[]>([]);
  rowsRef.current = rows;

  // ---------- sign-in, the primary Bot, and its live updates ----------

  useEffect(() => {
    api.me().then((r) => setSignedIn(!!r.user)).catch(() => setSignedIn(false));
  }, []);

  useEffect(() => {
    if (!signedIn) return;
    api.bots().then((r) => {
      roster.current = { bots: r.bots, live: r.live };
      answerAs(chosenBot(r.bots, prefs.current));
    }).catch(() => setError('Couldn’t reach Crewbot.'));
    const es = new EventSource('/api/events', { withCredentials: true });
    es.onmessage = (m) => {
      let ev: ServerEvent;
      try { ev = JSON.parse(m.data) as ServerEvent; } catch { return; }
      if (ev.type === 'rows' || ev.type === 'live' || ev.type === 'cleared') useStore.getState().handleEvent(ev);
      const id = feedRef.current;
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

  // The bar's own request runs from its message until the next message someone sends this Bot (in the app, Telegram
  // or a call). What the Bot does after that isn't the bar's: it isn't read aloud, and the mascot doesn't show for it.
  const nextRequest = sentSeq > 0
    ? rows.find((r) => r.seq > sentSeq && r.body.type === 'message' && r.body.role === 'user')?.seq ?? 0
    : 0;
  const requestOpen = sentSeq > 0 && !nextRequest;
  const after = rows.filter((r) => sentSeq > 0 && r.seq > sentSeq && (!nextRequest || r.seq < nextRequest));
  const replies = after.filter((r) => r.body.type === 'message' && r.body.role === 'assistant' && !r.body.from && !r.body.deleted && r.body.text.trim());
  const replyText = replies.map((r) => (r.body as MessageBody).text).join('\n\n');
  const lastReply = replies[replies.length - 1];
  const streaming = !!lastReply && !!(lastReply.body as MessageBody).streaming;
  const approvals = rows.filter((r) => (inCall ? r.seq > callFromSeq : requestOpen && r.seq > sentSeq))
    .map((r) => r.body)
    .filter((b): b is ApprovalCard => b.type === 'card' && b.card === 'approval' && b.status === 'pending');
  const running = !!live?.isRunning;
  // On a call, the answer is what Gemini says (its captions), including results of work it handed off.
  const heard = inCall ? [...call.captions].reverse().find((c) => c.role === 'user')?.text ?? '' : '';
  const said = inCall ? [...call.captions].reverse().find((c) => c.role === 'assistant')?.text ?? '' : '';
  const shownReply = inCall ? said : replyText;
  const callBusy = inCall && (call.status === 'connecting' || !call.muted || call.thinking || call.speaking || call.working.length > 0);
  const busy = phase !== 'idle' || (requestOpen && running) || callBusy;
  const status = inCall ? (
    call.status === 'connecting' ? 'Connecting to Gemini Live…'
    : !call.muted ? 'Listening… let go of Ctrl+Alt to send'
    : call.working.length && running && live ? activityPhrase(live, rows, 0)
    : call.thinking ? 'Thinking…'
    : ''
  ) : phase === 'listening' ? 'Listening… let go of Ctrl+Alt to send'
    : phase === 'transcribing' ? 'Getting your words…'
    : phase === 'sending' ? 'Sending…'
    : requestOpen && running && live ? activityPhrase(live, rows, 0)
    : '';

  // The mascot by the pointer (desktop app) shows what Crewbot is doing.
  const buddyMood: BuddyMood = phase === 'listening' || (inCall && !call.muted) ? 'listening'
    : speaking || (inCall && call.speaking) ? 'speaking'
    : phase === 'working' || (requestOpen && running) || (inCall && call.working.length > 0) ? 'working'
    : phase === 'transcribing' || phase === 'sending' || (inCall && (call.thinking || call.status === 'connecting')) ? 'thinking'
    : 'idle';
  useEffect(() => { summonBridge?.buddy?.(buddyMood); }, [buddyMood]);

  // The request is answered once the Bot stops working.
  useEffect(() => {
    if (phase === 'working' && sentSeq > 0 && (!running || !requestOpen)) setPhase('idle');
  }, [phase, running, sentSeq, requestOpen]);

  // ---------- speaking the answer ----------

  /** Bumped by stopSpeech: reading that started earlier stops at its next step. */
  const speechGen = useRef(0);
  /** Readings run one after another; a new answer waits for the one being read. */
  const speechChain = useRef<Promise<void>>(Promise.resolve());
  const speechPending = useRef(0);

  const stopSpeech = useCallback(() => {
    speechGen.current++;
    speech.current?.stop();
    speech.current = null;
    if (typeof speechSynthesis !== 'undefined') speechSynthesis.cancel();
    setSpeaking(false);
  }, []);

  /** Say one part in the system voice (when the Bot's voice can't be had). */
  const sayWithSystem = (say: string, gen: number) => new Promise<void>((resolve) => {
    if (gen !== speechGen.current || typeof speechSynthesis === 'undefined') return resolve();
    const u = new SpeechSynthesisUtterance(say);
    u.onend = () => resolve();
    u.onerror = () => resolve();
    speech.current = { stop: () => { speechSynthesis.cancel(); resolve(); } };
    speechSynthesis.speak(u);
  });

  /** Read parts in the answering Bot's own Gemini voice, fetching the next part while one plays. */
  const readParts = useCallback(async (parts: string[], botId: string, gen: number) => {
    const fetchPart = (t: string) => voiceApi.preview({ botId, text: t, engine: 'gemini' }).catch(() => null);
    let next: Promise<Int16Array | null> | null = fetchPart(parts[0]);
    for (let i = 0; i < parts.length; i++) {
      const pcm = await next;
      next = i + 1 < parts.length ? fetchPart(parts[i + 1]) : null;
      if (gen !== speechGen.current) return;
      if (!pcm) { await sayWithSystem(parts[i], gen); continue; }
      const ctx = createAudioContext();
      const player = new PcmPlayer(ctx);
      const end = () => { player.dispose(); void ctx.close().catch(() => {}); };
      speech.current = { stop: end };
      for (let j = 0; j < pcm.length; j += 2400) player.push(pcm.subarray(j, j + 2400));
      await player.whenIdle(pcm.length / 24 + 5000);
      end();
    }
  }, []);

  /** Read text aloud after anything already being read. */
  const speak = useCallback((words: string, botId: string) => {
    const parts = speechParts(plainForSpeech(words, MAX_READ_CHARS));
    if (!parts.length) return;
    const gen = speechGen.current;
    speechPending.current++;
    setSpeaking(true);
    speechChain.current = speechChain.current
      .then(() => (gen === speechGen.current ? readParts(parts, botId, gen) : undefined))
      .catch(() => undefined)
      .then(() => {
        speechPending.current--;
        if (gen === speechGen.current) speech.current = null;
        if (!speechPending.current) setSpeaking(false);
      });
  }, [readParts]);

  // Read the answer once the Bot has finished: only what wasn't read yet, so nothing restarts or repeats.
  useEffect(() => {
    if (!lastReply || streaming || running || !bot || muted || inCall) return;
    if (lastReply.seq <= spokenSeq.current) return;
    const t = setTimeout(() => {
      const fresh = replies.filter((r) => r.seq > spokenSeq.current);
      spokenSeq.current = lastReply.seq;
      speak(fresh.map((r) => (r.body as MessageBody).text).join('\n\n'), bot.id);
    }, READ_SETTLE_MS);
    return () => clearTimeout(t);
  }, [lastReply, streaming, running, bot, muted, replies, speak, inCall]);

  // ---------- showing and hiding ----------

  const hide = useCallback(() => {
    stopSpeech();
    endChat(); // closing the bar ends this opening's temporary chat
    setCallMuted(true);
    clearTimeout(hideTimer.current);
    summonBridge?.hide();
    // A newer build was deployed while this page sat hidden: load it now, between uses, unless a call is open.
    void isNewBuildDeployed().then((stale) => {
      const v = useVoice.getState();
      if (stale && v.status !== 'connecting' && v.status !== 'live' && !rec.current) location.reload();
    });
  }, [stopSpeech]);

  // After a spoken request is answered and read out, tidy the bar away unless the user is looking at it.
  useEffect(() => {
    clearTimeout(hideTimer.current);
    if (mode !== 'talk' || busy || speaking || approvals.length || !shownReply || error) return;
    hideTimer.current = setTimeout(() => { if (!hovering.current) hide(); }, AUTO_HIDE_MS);
    return () => clearTimeout(hideTimer.current);
  }, [mode, busy, speaking, approvals.length, shownReply, error, hide]);

  // A summoned call stays open for quick follow-ups, then hangs up once nothing has happened for a minute.
  useEffect(() => {
    if (!inCall || callBusy) return;
    const t = setTimeout(() => endCall(), prefs.current.hangUpSec * 1000);
    return () => clearTimeout(t);
  }, [inCall, callBusy]);

  // Talking always goes through Gemini Live. Only when Gemini Live isn't set up at all (no account or server
  // key) does the next hold record and transcribe instead; any other failure (network, a dropped call) is
  // tried again through Gemini on the next hold.
  useEffect(() => {
    if (call.status === 'live' && call.botId === bot?.id) liveOk.current = 'yes';
    if (call.status !== 'error') return;
    const notSetUp = /isn[’']t set up/i.test(call.error ?? '');
    if (notSetUp) {
      liveOk.current = 'no';
      liveNoAt.current = Date.now();
      setError(`${call.error} Until then, hold Ctrl+Alt to talk by recording instead.`);
    } else {
      setError(`${call.error ?? 'Gemini Live couldn’t start.'} Hold Ctrl+Alt to try again.`);
    }
  }, [call.status, call.botId, call.error, bot?.id]);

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
    endCall(); // a typed question gets a written answer
    setError('');
    setPhase('sending');
    try {
      if (!chatRef.current) {
        const chat = await api.summonChat(b.id);
        chatRef.current = chat.id;
        follow(chat.id);
      }
      const { row } = await api.summon(chatRef.current, t, over, voiceCheck);
      setSentSeq(row.seq);
      setText('');
      setPhase('working');
    } catch (e) {
      setError((e as Error).message || 'Couldn’t send that.');
      setPhase('idle');
    }
  }, [over, stopSpeech]);

  // ---------- talking ----------

  /** Start talking: unmute the Gemini Live call, starting it if needed. False = use recording instead. */
  const talkLive = useCallback((): boolean => {
    const b = botRef.current;
    if (!b || liveOk.current === 'no' || prefs.current.talk === 'record') return false;
    stopSpeech();
    setError('');
    const v = useVoice.getState();
    if (v.botId === b.id && (v.status === 'connecting' || v.status === 'live')) { setCallMuted(false); return true; }
    // Answers now come from the call; cards it raises show up in the Bot's own chat, so follow that.
    if (feedRef.current !== b.id) follow(b.id);
    setCallFromSeq(feedRef.current === b.id ? rowsRef.current[rowsRef.current.length - 1]?.seq ?? 0 : 0);
    setSentSeq(0);
    const p = prefs.current;
    startCall(b.id, { engine: 'gemini', summoned: overRef.current, greet: p.greet });
    return true;
  }, [stopSpeech]);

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

  // Typing: put the cursor in the box. The window may take focus a moment after the event, so try a few times.
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const focusInput = useCallback(() => {
    for (const ms of [0, 40, 120, 300, 600]) setTimeout(() => { if (modeRef.current === 'type') inputRef.current?.focus(); }, ms);
  }, []);
  useEffect(() => {
    const onFocus = () => { if (modeRef.current === 'type') inputRef.current?.focus(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  // Events from the desktop app: opened (to type or to talk), and the talk keys let go.
  const latest = useRef({ replyText: shownReply, approvals: approvals.length });
  latest.current = { replyText: shownReply, approvals: approvals.length };
  useEffect(() => {
    if (!summonBridge) return;
    return summonBridge.onEvent((ev: SummonEvent) => {
      if (ev.type === 'open') {
        clearTimeout(hideTimer.current);
        // Settings may have changed since the bar last opened: the Bot that answers, how talking works.
        const p = readSummonPrefs();
        const changed = p.botId !== prefs.current.botId || p.talk !== prefs.current.talk;
        prefs.current = p;
        // Gemini Live wasn't set up: try it again after a while, in case a key has been added since.
        if (changed || (liveOk.current === 'no' && Date.now() - liveNoAt.current > LIVE_RETRY_MS)) liveOk.current = 'unknown';
        if (changed) {
          endCall();
          const next = chosenBot(roster.current.bots, p);
          if (next && next.id !== botRef.current?.id) answerAs(next);
        }
        const where = { ...(ev.app ? { app: ev.app } : {}), ...(ev.title ? { title: ev.title } : {}) };
        overRef.current = where; // the call below starts before the next render updates it
        setOver(where);
        setMode(ev.mode);
        if (ev.mode === 'talk') { if (!talkLive()) void startRecording(); }
        else focusInput();
      } else if (ev.type === 'talk') {
        // Letting go (or pressing another key) mutes the call; Gemini answers what it heard.
        setCallMuted(true);
        if (ev.state === 'up') stopRecording(false);
        else {
          stopRecording(true);
          if (!latest.current.replyText && !latest.current.approvals) hide();
        }
      }
    });
  }, [startRecording, stopRecording, hide, talkLive, focusInput]);

  // The desktop app can hide the bar by itself (the shortcut pressed again), and the app can quit: either way this
  // opening is over, so its temporary chat ends and reading stops.
  useEffect(() => {
    const gone = () => { if (document.visibilityState === 'hidden') { stopSpeech(); endChat(); } };
    const leave = () => endChat();
    document.addEventListener('visibilitychange', gone);
    window.addEventListener('pagehide', leave);
    return () => { document.removeEventListener('visibilitychange', gone); window.removeEventListener('pagehide', leave); };
  }, [stopSpeech]);

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      if (rec.current) stopRecording(true);
      endCall();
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
      {(shownReply || heard || approvals.length > 0 || error || status) && (
        <div className="summon__panel">
          {status && <div className="summon__status" role="status" aria-live="polite"><span className="summon__dot" />{status}</div>}
          {inCall && heard && <div className="summon__heard">{heard}</div>}
          {shownReply && <div className="summon__reply"><Markdown text={shownReply} /></div>}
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
        <button type="button" className={`summon__icon${phase === 'listening' || (inCall && !call.muted) ? ' is-on' : ''}`}
          onClick={() => {
            if (inCall && !call.muted) { setCallMuted(true); return; }
            if (rec.current) { stopRecording(false); return; }
            if (!talkLive()) void startRecording();
          }}
          aria-label={phase === 'listening' || (inCall && !call.muted) ? 'Stop and send' : 'Talk'} title="Talk (or hold Ctrl+Alt anywhere)" disabled={!bot}>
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
