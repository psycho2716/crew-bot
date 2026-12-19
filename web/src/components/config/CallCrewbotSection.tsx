import { useEffect, useState, type ReactNode } from 'react';
import { useStore } from '../../store';
import { voiceApi } from '../../voice/api';
import { Switch } from './ui';
import { HANG_UP_CHOICES, readSummonPrefs, saveSummonPrefs, type SummonPrefs, type SummonTalk } from '../../summon/summonPrefs';

const hangUpLabel = (s: number) => (s < 60 ? `${s} seconds` : s === 60 ? '1 minute' : `${s / 60} minutes`);

/**
 * Settings → Voice → Call Crewbot: the desktop shortcut's call (hold Ctrl+Alt to talk, Ctrl+Shift+Space to type).
 * Saved in this browser's storage, which the desktop app's summon bar shares; it applies the next time the bar opens.
 */
export function CallCrewbotSection({ geminiReady }: { geminiReady: boolean }) {
  const bots = useStore((s) => s.bots);
  const [p, setP] = useState<SummonPrefs>(readSummonPrefs);
  const [voices, setVoices] = useState<string[]>([]);
  useEffect(() => { voiceApi.options().then((o) => setVoices(o.geminiVoices ?? [])).catch(() => setVoices([])); }, []);

  const set = <K extends keyof SummonPrefs>(key: K, value: SummonPrefs[K]) => setP((cur) => saveSummonPrefs({ ...cur, [key]: value }));
  const people = bots.filter((b) => b.kind !== 'room');
  const primary = people.find((b) => b.isPrimary);
  const gemini = p.talk === 'gemini';

  return (
    <section className="cfg-section">
      <h2 className="cfg-section__label">Call Crewbot</h2>
      <div className="cfg-field__hint">The desktop shortcut: hold Ctrl+Alt to talk, or press Ctrl+Shift+Space to type, from any app. Changes apply the next time you call.</div>
      <div className="cfg-card general-card">
        <Row title="Who answers" sub="The Bot that picks up when you call.">
          <select className="text-input cfg-select" aria-label="Bot that answers" value={p.botId} onChange={(e) => set('botId', e.target.value)}>
            <option value="">{primary ? `${primary.name} (primary Bot)` : 'Primary Bot'}</option>
            {people.filter((b) => !b.isPrimary).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        </Row>
        <Row title="Talking" sub={gemini ? 'A live Gemini call: it answers aloud and stays on for follow-ups.' : 'Records what you say, turns it into text and sends it as a message.'}>
          <select className="text-input cfg-select" aria-label="How talking works" value={p.talk} onChange={(e) => set('talk', e.target.value as SummonTalk)}>
            <option value="gemini">Gemini Live call</option>
            <option value="record">Record and send as text</option>
          </select>
        </Row>
        {gemini && !geminiReady && <div className="cfg-error">Gemini Live isn’t set up yet: add a Gemini API key above. Until then, talking records and sends text.</div>}
        {gemini && (
          <>
            <Row title="Gemini voice" sub="The voice for these calls. The Bot’s own voice is set under Voice chat in its details panel.">
              <select className="text-input cfg-select" aria-label="Gemini voice" value={p.voice} onChange={(e) => set('voice', e.target.value)}>
                <option value="">The Bot’s own voice</option>
                {voices.map((v) => <option key={v} value={v}>{v}</option>)}
              </select>
            </Row>
            <Row title="Say hello first" sub="The Bot greets you when the call connects.">
              <Switch on={p.greet} onChange={(v) => set('greet', v)} label="Say hello first" />
            </Row>
            <Row title="Hang up after" sub="Quiet time before the call ends. Gemini Live is charged while a call is open.">
              <select className="text-input cfg-select" aria-label="Hang up after" value={p.hangUpSec} onChange={(e) => set('hangUpSec', Number(e.target.value))}>
                {HANG_UP_CHOICES.map((s) => <option key={s} value={s}>{hangUpLabel(s)}</option>)}
              </select>
            </Row>
          </>
        )}
      </div>
      <div className="cfg-field__hint">Turn the Crewbot mascot by the pointer on or off in the desktop app’s tray menu.</div>
    </section>
  );
}

function Row({ title, sub, children }: { title: string; sub?: string; children: ReactNode }) {
  return (
    <div className="cfg-row pref-row">
      <div className="cfg-row__text">
        <div className="cfg-row__title">{title}</div>
        {sub && <div className="cfg-row__sub">{sub}</div>}
      </div>
      <div className="pref-row__control">{children}</div>
    </div>
  );
}
