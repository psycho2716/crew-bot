import { useEffect, useMemo, useRef, useState } from 'react';
import type { User } from '@shared/types';
import { configApi } from '../../lib/configApi';
import { useStore } from '../../store';
import { UserAvatar } from '../UserAvatar';
import { Field } from './ui';

type Draft = Pick<User, 'name' | 'nickname' | 'role' | 'timezone' | 'about' | 'avatarUrl'>;

const draftOf = (u: User): Draft => ({ name: u.name, nickname: u.nickname ?? '', role: u.role ?? '', timezone: u.timezone ?? '', about: u.about ?? '', avatarUrl: u.avatarUrl ?? null });
const browserTz = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { return ''; } };
const allTimezones = (): string[] => {
  try { return (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? []; } catch { return []; }
};

/** Settings → Account: the user's profile (photo, name, what Bots know about them) and sign-out. */
export function AccountSection() {
  const user = useStore((s) => s.user);
  const [draft, setDraft] = useState<Draft | null>(user ? draftOf(user) : null);
  const [busy, setBusy] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const file = useRef<HTMLInputElement>(null);

  useEffect(() => { if (user && !draft) setDraft(draftOf(user)); }, [user, draft]);

  const zones = useMemo(() => {
    const list = allTimezones();
    const cur = draft?.timezone;
    return cur && !list.includes(cur) ? [cur, ...list] : list;
  }, [draft?.timezone]);

  if (!user || !draft) return null;

  const saved = draftOf(user);
  const dirty = (Object.keys(draft) as (keyof Draft)[]).some((k) => (draft[k] ?? '') !== (saved[k] ?? ''));
  const set = (p: Partial<Draft>) => { setDraft({ ...draft, ...p }); setNote(null); };

  const pickPhoto = async (f: File | undefined) => {
    if (!f) return;
    if (!/^image\//.test(f.type)) { setNote({ ok: false, text: 'Pick an image file.' }); return; }
    try { set({ avatarUrl: await squarePhoto(f, 256) }); }
    catch { setNote({ ok: false, text: 'Couldn’t read that image. Try a JPEG or PNG.' }); }
  };

  const save = async () => {
    if (!draft.name.trim()) { setNote({ ok: false, text: 'Your name can’t be empty.' }); return; }
    setBusy(true); setNote(null);
    try {
      const patch: Partial<Draft> = {};
      for (const k of Object.keys(draft) as (keyof Draft)[]) if ((draft[k] ?? '') !== (saved[k] ?? '')) (patch as Record<string, unknown>)[k] = draft[k];
      const { user: next } = await configApi.updateProfile(patch);
      useStore.setState({ user: next });
      setDraft(draftOf(next));
      setNote({ ok: true, text: 'Profile saved. Your Bots will use it from their next message.' });
    } catch (e) {
      setNote({ ok: false, text: (e as Error).message || 'Couldn’t save your profile.' });
    } finally { setBusy(false); }
  };

  const detected = browserTz();

  return (
    <>
      <div className="app-settings__head">
        <h1>Account</h1>
        <p>How you appear in the app, and what your Bots know about you.</p>
      </div>

      <section className="cfg-section">
        <div className="cfg-card">
          <div className="cfg-row profile-photo">
            <UserAvatar user={user} src={draft.avatarUrl} size={56} />
            <div className="cfg-row__text">
              <div className="cfg-row__title">{draft.name.trim() || user.name}</div>
              <div className="cfg-row__sub">{user.email}</div>
            </div>
            <input ref={file} type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden onChange={(e) => { void pickPhoto(e.target.files?.[0]); e.target.value = ''; }} />
            <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => file.current?.click()}>{draft.avatarUrl ? 'Change photo' : 'Upload photo'}</button>
            {draft.avatarUrl && <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => set({ avatarUrl: null })}>Remove</button>}
          </div>
        </div>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">Profile</div>
        <Field label="Name" htmlFor="profile-name" hint="Shown in the app and to your Bots.">
          <input id="profile-name" className="text-input" value={draft.name} maxLength={80} autoComplete="name" onChange={(e) => set({ name: e.target.value })} />
        </Field>
        <Field label="What should your Bots call you?" htmlFor="profile-nickname" hint={`Leave empty to use your first name (${draft.name.trim().split(/\s+/)[0] || '…'}).`}>
          <input id="profile-nickname" className="text-input" value={draft.nickname} maxLength={40} placeholder={draft.name.trim().split(/\s+/)[0] || ''} autoComplete="nickname" onChange={(e) => set({ nickname: e.target.value })} />
        </Field>
        <Field label="Role" htmlFor="profile-role" hint="Helps your Bots pitch their work at the right level.">
          <input id="profile-role" className="text-input" value={draft.role} maxLength={80} placeholder="e.g. Founder, Product designer, Student" autoComplete="organization-title" onChange={(e) => set({ role: e.target.value })} />
        </Field>
        <Field
          label="Time zone"
          htmlFor="profile-tz"
          hint={draft.timezone ? 'Bots use it for schedules and when they say “today” or “tomorrow”.' : 'Not set: Bots see times in UTC.'}
        >
          <div className="profile-tz">
            <select id="profile-tz" className="text-input" value={draft.timezone} onChange={(e) => set({ timezone: e.target.value })}>
              <option value="">Not set</option>
              {zones.map((z) => <option key={z} value={z}>{z.replace(/_/g, ' ')}</option>)}
            </select>
            {detected && draft.timezone !== detected && (
              <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => set({ timezone: detected })}>Use {detected.replace(/_/g, ' ')}</button>
            )}
          </div>
        </Field>
        <Field label="About you" htmlFor="profile-about" hint={`What every Bot should know: your work, preferences, how you like updates. ${draft.about.length}/2000`}>
          <textarea id="profile-about" className="text-input cfg-textarea cfg-textarea--tall" value={draft.about} maxLength={2000} placeholder="e.g. I run a two-person design studio. Keep updates short, and never schedule anything before 10am." onChange={(e) => set({ about: e.target.value })} />
        </Field>

        {note && <div className={note.ok ? 'cfg-ok' : 'cfg-error'}>{note.text}</div>}
        <div className="provider-actions">
          {dirty && <button type="button" className="cfg-btn cfg-btn--secondary" disabled={busy} onClick={() => { setDraft(saved); setNote(null); }}>Discard</button>}
          <button type="button" className="cfg-btn cfg-btn--primary" disabled={busy || !dirty} onClick={save}>{busy ? 'Saving…' : 'Save profile'}</button>
        </div>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">Session</div>
        <div className="cfg-card">
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">Signed in as {user.email}</div>
              <div className="cfg-row__sub">Your email is your sign-in, so it can’t be changed here.</div>
            </div>
            <button type="button" className="cfg-btn cfg-btn--secondary" disabled={signingOut} onClick={async () => { setSigningOut(true); await configApi.logout().catch(() => {}); location.reload(); }}>
              {signingOut ? 'Signing out…' : 'Sign out'}
            </button>
          </div>
        </div>
      </section>
    </>
  );
}

/** Center-crop an image to a square and shrink it, as a JPEG data URL. */
async function squarePhoto(f: File, size: number): Promise<string> {
  const bmp = await createImageBitmap(f);
  const side = Math.min(bmp.width, bmp.height);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const g = canvas.getContext('2d')!;
  g.fillStyle = '#fff';
  g.fillRect(0, 0, size, size);
  g.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, size, size);
  bmp.close();
  return canvas.toDataURL('image/jpeg', 0.86);
}
