import { useState } from 'react';
import type { Bot } from '@shared/types';
import { api } from '../lib/api';
import { configApi } from '../lib/configApi';
import { useStore } from '../store';
import { Icon } from './Icon';
import { Modal } from './modals/Modal';

type Mode = 'show' | 'write';

/**
 * Teach a Bot a reusable task. "Show me" records a demonstration on the Bot's own computer (screenshots
 * plus the user's notes) and the Bot writes the skill itself; "Write the steps" saves a skill directly.
 */
export function TeachModal({ bot, onClose }: { bot: Bot; onClose: () => void }) {
  const set = useStore((s) => s.set);
  const computer = useStore((s) => s.computer);
  const [mode, setMode] = useState<Mode>('show');
  const [name, setName] = useState('');
  const [when, setWhen] = useState('');
  const [steps, setSteps] = useState<string[]>(['', '']);
  const [notes, setNotes] = useState('');
  const [tryNow, setTryNow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const nameOk = name.trim().length > 0;
  const filled = steps.map((s) => s.trim()).filter(Boolean);

  const startLesson = async () => {
    if (!nameOk || busy) return;
    setBusy(true); setError(null);
    try {
      if (computer?.status !== 'running') await api.ensureComputer().catch(() => {});
      const st = await api.teachStart(bot.id, name.trim(), when.trim());
      set({ lesson: { botId: bot.id, name: name.trim(), when: when.trim(), startedAt: st.startedAt ?? Date.now() }, viewerOpen: true });
      onClose();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  const saveSteps = async () => {
    if (!nameOk || !filled.length || busy) return;
    setBusy(true); setError(null);
    const body = [
      when.trim() && `**When to use:** ${when.trim()}`,
      '## Steps',
      filled.map((s, i) => `${i + 1}. ${s}`).join('\n'),
      notes.trim() && `## Notes\n${notes.trim()}`,
    ].filter(Boolean).join('\n\n');
    try {
      await configApi.createSkill(bot.id, { name: name.trim(), description: when.trim(), body });
      await api.send(bot.id, tryNow
        ? `I just taught you a new skill, “${name.trim()}”. Please try it now and tell me how it went.`
        : `I just taught you a new skill, “${name.trim()}”. Read it over and tell me if any step is unclear.`);
      onClose();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  const setStep = (i: number, v: string) => setSteps((cur) => cur.map((s, j) => (j === i ? v : s)));
  const move = (i: number, d: -1 | 1) => setSteps((cur) => {
    const j = i + d;
    if (j < 0 || j >= cur.length) return cur;
    const next = [...cur];
    [next[i], next[j]] = [next[j], next[i]];
    return next;
  });

  return (
    <Modal onClose={onClose} className="teach-modal" label={`Teach ${bot.name} a task`}>
      <div className="modal__header">
        <div className="modal__title">Teach {bot.name} a task</div>
        <button type="button" className="modal__close" onClick={onClose} aria-label="Close"><Icon name="close" size={14} opacity={0.68} /></button>
      </div>
      <div className="teach-modal__body">
        <div className="teach-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={mode === 'show'} className={`teach-tab${mode === 'show' ? ' is-active' : ''}`} onClick={() => setMode('show')}>
            <Icon name="monitor" size={16} opacity={0.8} />
            <span><b>Show me</b><small>Do it once on {bot.name}’s computer</small></span>
          </button>
          <button type="button" role="tab" aria-selected={mode === 'write'} className={`teach-tab${mode === 'write' ? ' is-active' : ''}`} onClick={() => setMode('write')}>
            <Icon name="edit" size={16} opacity={0.8} />
            <span><b>Write the steps</b><small>Type out how it’s done</small></span>
          </button>
        </div>

        <label className="teach-field">
          <span>Task name</span>
          <input className="text-input" value={name} maxLength={80} autoFocus placeholder="e.g. File my weekly expense report" onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="teach-field">
          <span>When should {bot.name} do this? <em>optional</em></span>
          <input className="text-input" value={when} maxLength={300} placeholder="e.g. Every Friday, or when I forward a receipt" onChange={(e) => setWhen(e.target.value)} />
        </label>

        {mode === 'show' ? (
          <div className="teach-how">
            <ol>
              <li>{bot.name}’s computer opens and you take control.</li>
              <li>Do the task once, start to finish. Add short notes as you go (“pick last week’s dates here”).</li>
              <li>Click <b>Finish lesson</b>. {bot.name} studies the screenshots and your notes, then saves it as a skill it can reuse.</li>
            </ol>
            <p className="teach-how__fine">Screenshots are taken every few seconds while the lesson runs, up to 20 minutes. Don’t type passwords during a lesson; save logins under Settings instead.</p>
          </div>
        ) : (
          <>
            <div className="teach-field">
              <span>Steps</span>
              <ol className="teach-steps">
                {steps.map((s, i) => (
                  <li key={i} className="teach-step">
                    <span className="teach-step__n">{i + 1}</span>
                    <textarea className="text-input" rows={1} value={s} placeholder={i === 0 ? 'e.g. Open the Expenses sheet in Google Drive' : 'Next step'}
                      onChange={(e) => setStep(i, e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); setSteps((cur) => [...cur.slice(0, i + 1), '', ...cur.slice(i + 1)]); requestAnimationFrame(() => (document.querySelectorAll<HTMLTextAreaElement>('.teach-step textarea')[i + 1])?.focus()); } }} />
                    <span className="teach-step__tools">
                      <button type="button" onClick={() => move(i, -1)} disabled={i === 0} aria-label="Move up">↑</button>
                      <button type="button" onClick={() => move(i, 1)} disabled={i === steps.length - 1} aria-label="Move down">↓</button>
                      <button type="button" onClick={() => setSteps((cur) => (cur.length > 1 ? cur.filter((_, j) => j !== i) : ['']))} aria-label="Remove step"><Icon name="close" size={11} /></button>
                    </span>
                  </li>
                ))}
              </ol>
              <button type="button" className="teach-add" onClick={() => setSteps((cur) => [...cur, ''])}><Icon name="plus" size={12} /> Add a step</button>
            </div>
            <label className="teach-field">
              <span>Anything else to know? <em>optional</em></span>
              <textarea className="text-input" rows={2} value={notes} maxLength={4000} placeholder="Gotchas, where things live, what “done” looks like" onChange={(e) => setNotes(e.target.value)} />
            </label>
            <label className="teach-check">
              <input type="checkbox" checked={tryNow} onChange={(e) => setTryNow(e.target.checked)} /> Have {bot.name} try it right away
            </label>
          </>
        )}

        {error && <div className="teach-error">{error}</div>}
      </div>
      <div className="teach-modal__footer">
        <button type="button" className="cfg-btn cfg-btn--secondary" onClick={onClose}>Cancel</button>
        {mode === 'show' ? (
          <button type="button" className="cfg-btn cfg-btn--primary" disabled={!nameOk || busy} onClick={startLesson}>{busy ? 'Starting…' : 'Start lesson'}</button>
        ) : (
          <button type="button" className="cfg-btn cfg-btn--primary" disabled={!nameOk || !filled.length || busy} onClick={saveSteps}>{busy ? 'Saving…' : 'Save skill'}</button>
        )}
      </div>
    </Modal>
  );
}
