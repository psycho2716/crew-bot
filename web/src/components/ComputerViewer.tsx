import { useEffect, useRef, useState } from 'react';
import type RFBType from '@novnc/novnc';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { api } from '../lib/api';
import { botVars } from '../lib/colors';
import { useSelectedBot, useStore } from '../store';
import { computerStatusText } from './DetailsPanel';
import { Icon } from './Icon';

type Mode = 'watch' | 'control';
type Conn = 'connecting' | 'connected' | 'disconnected' | 'error';

/** Fullscreen computer stage: noVNC over our relay. Watch mode is view-only; Take control reconnects with mode=control. */
export function ComputerViewer() {
  const bot = useSelectedBot();
  const computer = useStore((s) => s.computer);
  const set = useStore((s) => s.set);
  const screenRef = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<RFBType | null>(null);
  const lesson = useStore((s) => (s.lesson && s.lesson.botId === bot?.id ? s.lesson : null));
  const [mode, setMode] = useState<Mode>(() => (useStore.getState().lesson ? 'control' : 'watch'));
  const [conn, setConn] = useState<Conn>('connecting');
  const [attempt, setAttempt] = useState(0);
  const running = computer?.status === 'running';
  const close = () => { if (!lesson) set({ viewerOpen: false }); };

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      // In control mode Escape belongs to the remote desktop.
      if (e.key === 'Escape' && mode === 'watch' && !lesson) { e.preventDefault(); close(); }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, lesson]);

  useEffect(() => {
    if (!bot || !running || !screenRef.current) return;
    let disposed = false;
    let rfb: RFBType | null = null;
    setConn('connecting');
    (async () => {
      const { default: RFB } = await import('@novnc/novnc');
      if (disposed || !screenRef.current) return;
      // Ask for a one-time address: the web app may be served from another origin (Vercel) that can't proxy WebSockets.
      const ticket = await fetch(`/api/bots/${bot.id}/screen-ticket?mode=${mode}`, { method: 'POST', credentials: 'include' });
      if (!ticket.ok) throw new Error(`screen ticket ${ticket.status}`);
      const { url } = (await ticket.json()) as { url: string };
      if (disposed || !screenRef.current) return;
      rfb = new RFB(screenRef.current, url, { shared: true });
      rfb.viewOnly = mode === 'watch';
      rfb.scaleViewport = true;
      rfb.resizeSession = false;
      rfb.background = 'transparent';
      rfb.focusOnClick = mode === 'control';
      rfb.addEventListener('connect', () => { if (!disposed) { setConn('connected'); if (mode === 'control') rfb?.focus(); } });
      rfb.addEventListener('disconnect', (e) => { if (!disposed) setConn((e as CustomEvent<{ clean: boolean }>).detail?.clean ? 'disconnected' : 'error'); });
      rfb.addEventListener('securityfailure', () => { if (!disposed) setConn('error'); });
      rfbRef.current = rfb;
    })().catch(() => setConn('error'));
    return () => {
      disposed = true;
      try { rfb?.disconnect(); } catch { /* already closed */ }
      rfbRef.current = null;
      if (screenRef.current) screenRef.current.innerHTML = '';
    };
  }, [bot?.id, running, mode, attempt]);

  if (!bot) return null;
  const busy = computer?.status === 'starting' || computer?.status === 'resuming' || computer?.status === 'creating';

  return (
    <div className="viewer" role="dialog" aria-modal="true" aria-label={`${bot.name}'s computer`} style={botVars(bot.avatarColor)}>
      <div className="viewer__scrim" onClick={mode === 'watch' ? close : undefined} />
      <div className="viewer__top">
        <div className="viewer__title">
          <BotAvatarFor bot={bot} size={24} />
          <span>{bot.name}'s computer</span>
          <span className="viewer__status">{computerStatusText(computer)}</span>
        </div>
        {!lesson && <button type="button" className="viewer__close" onClick={close} aria-label="Close computer"><Icon name="close" color="#FFFFFF" /></button>}
      </div>

      <div className="viewer__stage">
        {running ? (
          <>
            <div ref={screenRef} className={`viewer__screen${mode === 'control' ? ' is-control' : ''}`} />
            {conn !== 'connected' && (
              <div className="viewer__overlay">
                {conn === 'connecting' ? 'Connecting to the screen…' : (
                  <>
                    <span>{conn === 'error' ? 'Couldn’t reach the screen.' : 'Disconnected.'}</span>
                    <button type="button" className="btn btn--light" onClick={() => setAttempt((n) => n + 1)}>Reconnect</button>
                  </>
                )}
              </div>
            )}
          </>
        ) : (
          <div className="viewer__overlay viewer__overlay--asleep">
            <span className="viewer__sleep-face"><i /><i /></span>
            <span>{busy ? computerStatusText(computer) : 'The computer is asleep.'}</span>
            {!busy && <button type="button" className="btn btn--light" onClick={() => api.ensureComputer().catch(() => {})}>Wake computer</button>}
            {computer?.error && <span className="viewer__err">{computer.error}</span>}
          </div>
        )}
      </div>

      {lesson && <LessonBar botId={bot.id} lesson={lesson} mode={mode} onControl={() => setMode('control')} />}
      {running && !lesson && (
        <div className={`viewer__bar${mode === 'control' ? ' is-control' : ''}`}>
          {mode === 'watch' ? (
            <>
              <span className="viewer__bar-text"><b>Watching</b> · Take control to use the mouse and keyboard</span>
              <button type="button" className="btn btn--light" onClick={() => setMode('control')}>Take control</button>
            </>
          ) : (
            <>
              <span className="viewer__bar-text"><span className="viewer__live-dot" /> <b>You're in control</b></span>
              <button type="button" className="btn btn--light" onClick={() => setMode('watch')}>I'm done</button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** Shown while a "Teach a task" lesson records: elapsed time, notes, finish or cancel. */
function LessonBar({ botId, lesson, mode, onControl }: { botId: string; lesson: { name: string; when: string; startedAt: number }; mode: Mode; onControl: () => void }) {
  const set = useStore((s) => s.set);
  const [note, setNote] = useState('');
  const [notes, setNotes] = useState(0);
  const [frames, setFrames] = useState(0);
  const [busy, setBusy] = useState<null | 'finish' | 'cancel'>(null);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(Date.now());
  const [confirmCancel, setConfirmCancel] = useState(false);

  useEffect(() => {
    const t = setInterval(() => setNowMs(Date.now()), 1000);
    const p = setInterval(() => { api.teachStatus(botId).then((s) => { setFrames(s.frames ?? 0); if (s.error) setError(`Can’t see the screen: ${s.error}`); else setError(null); if (!s.active) set({ lesson: null }); }).catch(() => {}); }, 4000);
    return () => { clearInterval(t); clearInterval(p); };
  }, [botId, set]);

  const secs = Math.max(0, Math.floor((nowMs - lesson.startedAt) / 1000));
  const clock = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;

  const addNote = async () => {
    const t = note.trim();
    if (!t) return;
    try { const s = await api.teachNote(botId, t); setNotes(s.notes ?? notes + 1); setNote(''); }
    catch (e) { setError((e as Error).message); }
  };
  const finish = async () => {
    setBusy('finish'); setError(null);
    try {
      if (note.trim()) await api.teachNote(botId, note.trim()).catch(() => {});
      await api.teachFinish(botId, lesson.when);
      set({ lesson: null, viewerOpen: false });
    } catch (e) { setError((e as Error).message); setBusy(null); }
  };
  const cancel = async () => {
    if (!confirmCancel) { setConfirmCancel(true); return; }
    setBusy('cancel');
    await api.teachCancel(botId).catch(() => {});
    set({ lesson: null, viewerOpen: false });
  };

  return (
    <div className="viewer__bar is-control lesson-bar">
      <span className="lesson-bar__title">
        <span className="viewer__live-dot" />
        <span><b>Recording lesson</b> · {lesson.name}</span>
        <span className="lesson-bar__meta">{clock} · {frames} screenshot{frames === 1 ? '' : 's'}{notes ? ` · ${notes} note${notes === 1 ? '' : 's'}` : ''}</span>
      </span>
      <span className="lesson-bar__note">
        <input value={note} maxLength={1000} placeholder="Add a note about this step (Enter)" aria-label="Lesson note"
          onChange={(e) => setNote(e.target.value)} onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') addNote(); }} />
      </span>
      {mode === 'watch' && <button type="button" className="btn btn--light" onClick={onControl}>Take control</button>}
      <button type="button" className="btn btn--ghost-light" onClick={cancel} onMouseLeave={() => setConfirmCancel(false)} disabled={!!busy}>{confirmCancel ? 'Discard lesson?' : 'Cancel'}</button>
      <button type="button" className="btn btn--light" onClick={finish} disabled={!!busy}>{busy === 'finish' ? 'Sending…' : 'Finish lesson'}</button>
      {error && <span className="lesson-bar__error">{error}</span>}
    </div>
  );
}
