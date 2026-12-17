import { useEffect, useRef, useState } from 'react';
import { micErrorMessage, openMic } from '../../voice/audio';
import { ConfirmButton } from './ui';

/** Settings → Voice → Voice ID: enrol the owner's voice so the primary Bot can tell who is speaking. */

interface VoiceIdState {
  available: boolean;
  enrolled: boolean;
  needsReEnrol: boolean;
  enrolledAt: number | null;
  samples: number;
  pendingSamples: number;
  samplesNeeded: number;
  minSeconds: number;
}

const SENTENCES = [
  'The quick brown fox jumps over the lazy dog, then naps in the warm afternoon sun.',
  'Please check my calendar for tomorrow and remind me about anything important.',
  'I would like a short summary of my unread email before lunch, if that is possible.',
  'Seven bright yellow kites drifted slowly over the quiet harbour at sunset.',
];
const RECORD_MS = 7000;

async function call<T>(method: string, path: string, body?: FormData): Promise<T> {
  const res = await fetch(`/api/voiceprint${path}`, { method, credentials: 'include', body });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((j as { error?: string }).error ?? res.statusText);
  return j as T;
}

function pickMime(): string | undefined {
  if (typeof MediaRecorder === 'undefined') return undefined;
  for (const m of ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/webm', 'audio/mp4']) if (MediaRecorder.isTypeSupported?.(m)) return m;
  return undefined;
}

/** Record up to `ms` of audio with the same mic settings as dictation and calls. */
function useRecorder() {
  const [recording, setRecording] = useState(false);
  const stopRef = useRef<(() => void) | null>(null);
  const record = async (ms: number): Promise<Blob> => {
    const stream = await openMic();
    const mime = pickMime();
    const mr = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    const chunks: Blob[] = [];
    mr.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    return new Promise((resolve) => {
      const done = () => { if (mr.state !== 'inactive') mr.stop(); };
      const timer = setTimeout(done, ms);
      stopRef.current = done;
      mr.onstop = () => {
        clearTimeout(timer);
        stream.getTracks().forEach((t) => t.stop());
        stopRef.current = null;
        setRecording(false);
        resolve(new Blob(chunks, { type: mr.mimeType || mime || 'audio/webm' }));
      };
      setRecording(true);
      mr.start(250);
    });
  };
  useEffect(() => () => stopRef.current?.(), []);
  return { recording, record, stop: () => stopRef.current?.() };
}

const form = (blob: Blob) => {
  const fd = new FormData();
  fd.append('file', blob, `voice.${blob.type.includes('ogg') ? 'ogg' : blob.type.includes('mp4') ? 'm4a' : 'webm'}`);
  return fd;
};

export function VoiceIdSection() {
  const [s, setS] = useState<VoiceIdState | null>(null);
  const [enrolling, setEnrolling] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const rec = useRecorder();

  useEffect(() => { call<VoiceIdState>('GET', '/').then(setS).catch((e) => setNote({ ok: false, text: (e as Error).message })); }, []);

  const step = s?.pendingSamples ?? 0;

  const begin = async () => {
    setNote(null);
    setS(await call<VoiceIdState>('POST', '/enroll/reset'));
    setEnrolling(true);
  };

  const recordSample = async () => {
    setNote(null);
    try {
      const blob = await rec.record(RECORD_MS);
      setBusy(true);
      const next = await call<VoiceIdState>('POST', '/enroll/sample', form(blob));
      if (next.pendingSamples >= next.samplesNeeded) {
        const done = await call<VoiceIdState>('POST', '/enroll/finish');
        setS(done);
        setEnrolling(false);
        setNote({ ok: true, text: 'Voice ID is on. Your chief of staff now checks spoken requests against your voice.' });
      } else setS(next);
    } catch (e) {
      const err = e as Error & { name?: string };
      setNote({ ok: false, text: err.name && err.name !== 'Error' ? micErrorMessage(err) : err.message });
      // A rejected "one voice" check clears the recordings on the server: show that.
      setS(await call<VoiceIdState>('GET', '/').catch(() => s));
    } finally { setBusy(false); }
  };

  const tryIt = async () => {
    setNote(null);
    try {
      const blob = await rec.record(5000);
      setBusy(true);
      const r = await call<{ status: string; reason: string | null; score: number | null }>('POST', '/test', form(blob));
      setNote(r.status === 'verified'
        ? { ok: true, text: `Recognised: that's you (match ${Math.round((r.score ?? 0) * 100)}%).` }
        : r.reason === 'too-short' ? { ok: false, text: 'Too little speech to tell. Talk for a few seconds.' }
        : r.status === 'unverified' ? { ok: false, text: `Not recognised (match ${Math.round((r.score ?? 0) * 100)}%). If this was you, set up Voice ID again with the mic you use most.` }
        : { ok: false, text: 'Voice ID could not check that recording.' });
    } catch (e) {
      setNote({ ok: false, text: micErrorMessage(e) });
    } finally { setBusy(false); }
  };

  if (!s) return note ? <div className="cfg-error">{note.text}</div> : null;

  return (
    <section className="cfg-section">
      <div className="cfg-card">
        <div className="cfg-row">
          <span className={`computer-status-dot is-${s.enrolled ? 'on' : 'off'}`} aria-hidden />
          <div className="cfg-row__text">
            <div className="cfg-row__title">Voice ID · {!s.available ? 'Not available on this server' : s.enrolled ? 'On' : 'Off'}</div>
            <div className="cfg-row__sub">
              {s.enrolled
                ? `Your chief of staff checks dictation, voice calls and Telegram voice notes against your voice. If it doesn't recognise the voice, it asks your approval before every action. Set up ${new Date(s.enrolledAt ?? 0).toLocaleDateString()}.`
                : s.needsReEnrol ? 'Your voiceprint can no longer be read (the server key changed). Set it up again.'
                : 'Teach your chief of staff your voice, so it can tell when someone else speaks to it on your account.'}
            </div>
          </div>
          {s.enrolled && !enrolling && (
            <ConfirmButton className="cfg-btn cfg-btn--secondary" confirmLabel="Delete voiceprint" onConfirm={async () => { setS(await call<VoiceIdState>('DELETE', '/')); setNote({ ok: true, text: 'Voiceprint deleted. Voice ID is off.' }); }}>Delete</ConfirmButton>
          )}
        </div>
      </div>

      {enrolling ? (
        <div className="cfg-card voice-id">
          <div className="cfg-row__sub">Sentence {Math.min(step + 1, s.samplesNeeded)} of {s.samplesNeeded}. Somewhere quiet, read it aloud at your normal volume.</div>
          <p className="voice-id__sentence">“{SENTENCES[step % SENTENCES.length]}”</p>
          <div className="provider-actions">
            {rec.recording
              ? <button type="button" className="cfg-btn cfg-btn--primary" onClick={rec.stop}>Done reading</button>
              : <button type="button" className="cfg-btn cfg-btn--primary" disabled={busy} onClick={recordSample}>{busy ? 'Checking…' : 'Record'}</button>}
            <button type="button" className="cfg-btn cfg-btn--secondary" disabled={rec.recording || busy} onClick={() => { setEnrolling(false); void call('POST', '/enroll/reset'); }}>Cancel</button>
          </div>
        </div>
      ) : s.available && (
        <div className="provider-actions">
          <button type="button" className="cfg-btn cfg-btn--primary" disabled={busy || rec.recording} onClick={begin}>{s.enrolled ? 'Set up again' : 'Set up Voice ID'}</button>
          {s.enrolled && <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={rec.recording ? rec.stop : tryIt}>{rec.recording ? 'Stop' : busy ? 'Checking…' : 'Test my voice'}</button>}
        </div>
      )}
      {note && <div className={note.ok ? 'cfg-ok' : 'cfg-error'}>{note.text}</div>}
      <div className="cfg-field__hint">Your voiceprint is a set of numbers, not a recording. It's stored encrypted on the server and only used for this check. A recording or a cloned voice could still fool it, so it adds caution but doesn't replace your sign-in.</div>
    </section>
  );
}
