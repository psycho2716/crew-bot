import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { AppPermission, Toolkit } from '@shared/types';
import { BotAvatarFor } from '../../avatar/BotAvatar';
import { configApi, type ComputerDetails } from '../../lib/configApi';
import { relativeShort } from '../../lib/time';
import { useConfigUI, type AppSection, type Theme } from '../../configStore';
import { useStore } from '../../store';
import { computerStatusText } from '../DetailsPanel';
import { Icon } from '../Icon';
import { ToolkitLogo } from '../ToolkitLogo';
import { Glyph } from './glyphs';
import { AccountSection } from './AccountSection';
import { ConfirmButton, Switch } from './ui';
import { modKeyLabel, useUiPrefs } from '../../lib/uiPrefs';
import { AiProviderSection } from './AiProviderSection';
import { VoiceSection } from './VoiceSection';
import { TelegramSection } from './TelegramSection';
import { Segmented } from './ui';
import type { BackendState } from '../../lib/configApi';
import { ImportSection } from './ImportSection';
import { UsageSection } from './UsageSection';
import { LoginsSection } from './LoginsSection';
import { McpSection } from './McpSection';

const SECTIONS: { id: AppSection; label: string }[] = [
  { id: 'general', label: 'General' },
  { id: 'ai', label: 'AI provider' },
  { id: 'voice', label: 'Voice' },
  { id: 'telegram', label: 'Telegram' },
  { id: 'computer', label: 'Computer' },
  { id: 'permissions', label: 'Permissions' },
  { id: 'apps', label: 'Connected apps' },
  { id: 'logins', label: 'Website logins' },
  { id: 'mcp', label: 'MCP servers' },
  { id: 'usage', label: 'Usage' },
  { id: 'import', label: 'Import from Grok Bot' },
  { id: 'account', label: 'Account' },
];

/** Full-window settings page, opened from the account menu. */
export function AppSettings() {
  const section = useConfigUI((s) => s.appSettings);
  const close = useConfigUI((s) => s.closeAppSettings);
  const open = useConfigUI((s) => s.openAppSettings);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('.modal-root')) { e.preventDefault(); close(); } };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [close]);
  if (!section) return null;
  return createPortal(
    <div className="app-settings" role="dialog" aria-modal="true" aria-label="Settings">
      <aside className="app-settings__nav">
        <button type="button" className="app-settings__back" onClick={close}><Glyph name="arrow_left" size={14} /> Back to Bots</button>
        <div className="app-settings__heading">Settings</div>
        {SECTIONS.map((s) => (
          <button key={s.id} type="button" className={`cfg-nav__item${section === s.id ? ' is-active' : ''}`} onClick={() => open(s.id)} aria-current={section === s.id || undefined}>
            {s.label}
          </button>
        ))}
      </aside>
      <div className="app-settings__main">
        <button type="button" className="app-settings__close icon-btn" onClick={close} aria-label="Close settings" title="Close (Esc)"><Icon name="close" opacity={0.8} /></button>
        <div className="app-settings__page">
          {section === 'general' && <GeneralSection />}
          {section === 'ai' && <AiProviderSection />}
          {section === 'voice' && <VoiceSection />}
          {section === 'telegram' && <TelegramSection />}
          {section === 'computer' && <ComputerSection />}
          {section === 'permissions' && <PermissionsSection />}
          {section === 'apps' && <AppsSection />}
          {section === 'import' && <ImportSection />}
          {section === 'logins' && <LoginsSection />}
          {section === 'mcp' && <McpSection />}
          {section === 'usage' && <UsageSection />}
          {section === 'account' && <AccountSection />}
        </div>
      </div>
    </div>,
    document.body,
  );
}

function PageHead({ title, sub }: { title: string; sub?: string }) {
  return (
    <div className="app-settings__head">
      <h1>{title}</h1>
      {sub && <p>{sub}</p>}
    </div>
  );
}

// ---------------------------------------------------------------------------

function ThemeTile({ value, label, current, onPick }: { value: Theme; label: string; current: Theme; onPick: (t: Theme) => void }) {
  return (
    <button type="button" role="radio" aria-checked={current === value} className={`theme-tile${current === value ? ' is-active' : ''}`} onClick={() => onPick(value)}>
      <span className={`theme-tile__art is-${value}`} aria-hidden>
        <span className="theme-tile__side" />
        <span className="theme-tile__pane"><i /><i /><b /></span>
      </span>
      <span className="theme-tile__label">{label}</span>
    </button>
  );
}

function GeneralSection() {
  const theme = useConfigUI((s) => s.theme);
  const setTheme = useConfigUI((s) => s.setTheme);
  const prefs = useUiPrefs();
  const [notifyNote, setNotifyNote] = useState<string | null>(null);
  const notifySupported = typeof Notification !== 'undefined';

  const toggleNotify = async (on: boolean) => {
    setNotifyNote(null);
    if (!on) { prefs.set('notify', false); return; }
    if (!notifySupported) { setNotifyNote('This browser doesn’t support notifications.'); return; }
    const perm = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
    if (perm !== 'granted') { setNotifyNote('Notifications are blocked for this site. Allow them in your browser’s site settings, then try again.'); return; }
    prefs.set('notify', true);
    new Notification('Notifications are on', { body: 'You’ll hear from your Bots here when they reply or need you.' });
  };

  return (
    <>
      <PageHead title="General" />
      <section className="cfg-section">
        <div className="cfg-section__label">Theme</div>
        <div className="theme-tiles" role="radiogroup" aria-label="Theme">
          <ThemeTile value="system" label="System" current={theme} onPick={setTheme} />
          <ThemeTile value="light" label="Light" current={theme} onPick={setTheme} />
          <ThemeTile value="dark" label="Dark" current={theme} onPick={setTheme} />
          <ThemeTile value="halloween" label="Halloween" current={theme} onPick={setTheme} />
        </div>
        <div className="cfg-field__hint">{theme === 'halloween' ? 'Plum after dark, lit in pumpkin orange.' : 'System follows your device’s light or dark setting.'}</div>
        {theme === 'halloween' && (
          <div className="cfg-card general-card">
            <PrefRow title="Dress up Bots" sub="Each Bot wears a costume: pumpkin, ghost, witch and more. Pick one per Bot in its settings.">
              <Switch on={prefs.dressUp} onChange={(v) => prefs.set('dressUp', v)} label="Dress up Bots" />
            </PrefRow>
            <PrefRow title="Bats and cobwebs" sub="Decorations behind the chat. Hidden when motion is reduced.">
              <Switch on={prefs.effects} onChange={(v) => prefs.set('effects', v)} label="Bats and cobwebs" />
            </PrefRow>
          </div>
        )}
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">Display</div>
        <div className="cfg-card general-card">
          <PrefRow title="Chat text size" sub="Size of messages in conversations.">
            <Segmented label="Chat text size" value={prefs.textSize} onChange={(v) => prefs.set('textSize', v)} options={[{ value: 'small', label: 'Small' }, { value: 'default', label: 'Default' }, { value: 'large', label: 'Large' }]} />
          </PrefRow>
          <PrefRow title="Reduce motion" sub="Turns off animated transitions and theme animations. “Device” follows your system setting.">
            <Segmented label="Reduce motion" value={prefs.motion} onChange={(v) => prefs.set('motion', v)} options={[{ value: 'system', label: 'Device' }, { value: 'reduce', label: 'Always' }]} />
          </PrefRow>
        </div>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">Chat</div>
        <div className="cfg-card general-card">
          <PrefRow title="Send messages with" sub={prefs.sendKey === 'enter' ? 'Shift+Enter adds a new line.' : 'Enter adds a new line.'}>
            <Segmented label="Send messages with" value={prefs.sendKey} onChange={(v) => prefs.set('sendKey', v)} options={[{ value: 'enter', label: 'Enter' }, { value: 'mod-enter', label: `${modKeyLabel()}+Enter` }]} />
          </PrefRow>
        </div>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">Notifications</div>
        <div className="cfg-card general-card">
          <PrefRow title="Desktop notifications" sub="When a Bot replies or needs your OK while you’re in another tab or another Bot’s chat. Click one to jump to that Bot.">
            <Switch on={prefs.notify} onChange={(v) => { void toggleNotify(v); }} label="Desktop notifications" disabled={!notifySupported} />
          </PrefRow>
        </div>
        {notifyNote && <div className="cfg-error">{notifyNote}</div>}
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">Keyboard shortcuts</div>
        <div className="cfg-card general-card shortcuts">
          {[
            [`${modKeyLabel()}+K`, 'Search'],
            [`${modKeyLabel()}+B`, 'Show or hide the sidebar'],
            [`Shift+${modKeyLabel()}+,`, 'Show or hide the details panel'],
            [`${modKeyLabel()}+,`, 'Open Settings'],
            ['Esc', 'Close Settings or a dialog'],
            [prefs.sendKey === 'enter' ? 'Enter' : `${modKeyLabel()}+Enter`, 'Send a message'],
            [prefs.sendKey === 'enter' ? 'Shift+Enter' : 'Enter', 'New line in a message'],
          ].map(([k, what]) => (
            <div key={what} className="shortcut-row"><span>{what}</span><kbd>{k}</kbd></div>
          ))}
        </div>
      </section>
    </>
  );
}

function PrefRow({ title, sub, children }: { title: string; sub?: string; children: ReactNode }) {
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

// ---------------------------------------------------------------------------

const screenLabel = (id: string) => (id === 'default' ? 'Main screen' : `Screen ${Number(id.replace('screen-', '')) - 98 || id}`);

function ComputerSection() {
  const computer = useStore((s) => s.computer);
  const bots = useStore((s) => s.bots);
  const [details, setDetails] = useState<ComputerDetails | null>(null);
  const [busy, setBusy] = useState<'wake' | 'sleep' | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const load = useCallback(() => { configApi.computerDetails().then(setDetails).catch(() => {}); }, []);
  useEffect(() => { load(); }, [load, computer?.status, computer?.screens.length]);

  const status = computer?.status ?? details?.computer.status;
  const running = status === 'running';
  const transitioning = status === 'starting' || status === 'resuming' || status === 'creating' || status === 'suspending';
  const act = async (kind: 'wake' | 'sleep') => {
    setBusy(kind); setNote(null);
    try { kind === 'wake' ? await configApi.wake() : await configApi.sleep(); }
    catch (e) { setNote((e as Error).message); }
    finally { setBusy(null); }
  };
  const byId = new Map(bots.map((b) => [b.id, b]));

  return (
    <>
      <PageHead title="Computer" sub="Your Bots share one Linux computer. Each Bot works on its own screen." />
      <BackendChooser onChanged={load} />
      <section className="cfg-section">
        <div className="cfg-card">
          <div className="cfg-row">
            <span className={`computer-status-dot is-${running ? 'on' : transitioning ? 'busy' : 'off'}`} aria-hidden />
            <div className="cfg-row__text">
              <div className="cfg-row__title">Bots’ computer · {computerStatusText(computer ?? null)}</div>
              <div className="cfg-row__sub">
                {details ? `Goes to sleep after ${details.hibernation.idleMinutes} idle minutes when nobody is watching. Starts again on its own once a Bot has work.` : 'Checking…'}
              </div>
            </div>
            {running || status === 'suspending' ? (
              <button type="button" className="cfg-btn cfg-btn--secondary" disabled={!running || !!busy} onClick={() => act('sleep')}>{busy === 'sleep' || status === 'suspending' ? 'Going to sleep…' : 'Sleep'}</button>
            ) : (
              <button type="button" className="cfg-btn cfg-btn--primary" disabled={transitioning || !!busy} onClick={() => act('wake')}>{busy === 'wake' || transitioning ? 'Waking…' : 'Wake'}</button>
            )}
          </div>
          {computer?.error && status === 'error' && <div className="cfg-error cfg-error--inset">{computer.error}</div>}
          {note && <div className="cfg-error cfg-error--inset">{note}</div>}
        </div>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">Screens in use</div>
        <div className="cfg-card">
          {!details ? <div className="cfg-empty cfg-empty--flat">Loading…</div> : details.screens.length === 0 ? (
            <div className="cfg-empty cfg-empty--flat">No Bot has used the computer yet.</div>
          ) : details.screens.map((s) => {
            const bot = byId.get(s.botId);
            return (
              <div key={s.botId} className="cfg-row">
                {bot ? <BotAvatarFor bot={bot} size={28} /> : <span className="cfg-row__ph" />}
                <div className="cfg-row__text">
                  <div className="cfg-row__title">{bot?.name ?? 'Removed Bot'}</div>
                  <div className="cfg-row__sub">{screenLabel(s.screenId)} · used {relativeShort(s.lastUsedAt) === 'now' ? 'just now' : `${relativeShort(s.lastUsedAt)}${/^\d/.test(relativeShort(s.lastUsedAt)) ? ' ago' : ''}`}</div>
                </div>
                <ConfirmButton
                  className="cfg-btn cfg-btn--secondary"
                  confirmLabel="Reset screen"
                  disabled={!running}
                  title={running ? 'Closes everything open on this screen' : 'Wake the computer first'}
                  onConfirm={async () => { try { await configApi.resetScreen(s.botId); setNote(null); load(); } catch (e) { setNote((e as Error).message); } }}
                >
                  Reset
                </ConfirmButton>
              </div>
            );
          })}
        </div>
        <div className="cfg-field__hint">Reset closes every window on that Bot’s screen, so it starts clean next time. Up to 4 Bots can have a screen at once.</div>
      </section>
    </>
  );
}

function BackendChooser({ onChanged }: { onChanged: () => void }) {
  const [b, setB] = useState<BackendState | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { configApi.computerBackend().then(setB).catch((e) => setErr((e as Error).message)); }, []);
  if (!b) return err ? <div className="cfg-error">{err}</div> : null;

  const pick = async (next: 'orgo' | 'docker') => {
    if (next === b.backend || busy) return;
    setBusy(true); setErr(null);
    try {
      await configApi.setComputerBackend(next);
      setB(await configApi.computerBackend());
      onChanged();
    } catch (e) { setErr((e as Error).message); }
    finally { setBusy(false); }
  };

  const where = b.docker.via === 'desktop' ? `on ${b.docker.device ?? 'your PC'} (through the Crewbot desktop app)` : 'on the server’s Docker';
  const dockerNote = !b.docker.ok
    ? (b.docker.via === 'desktop'
      ? (b.docker.device
        ? `The desktop app on ${b.docker.device} is connected, but Docker isn’t running there: ${b.docker.error ?? 'not running'}. Start Docker Desktop.`
        : 'Open the Crewbot desktop app on your PC, with Docker Desktop running, to run the computer there.')
      : `Docker isn’t available on the server: ${b.docker.error ?? 'not running'}. Install Docker Desktop (or Docker Engine) and start it.`)
    : b.docker.image
      ? `Runs in a container ${where}. Free, private, and fast to wake.`
      : `Runs in a container ${where}. The first start builds the desktop image, which takes a few minutes.`;

  return (
    <section className="cfg-section">
      <div className="cfg-section__label">Where it runs</div>
      <Segmented
        label="Where the computer runs"
        value={b.backend}
        onChange={pick}
        options={[{ value: 'orgo', label: 'Orgo cloud' }, { value: 'docker', label: 'Local Docker' }]}
      />
      <div className="cfg-field__hint">
        {b.backend === 'orgo'
          ? (b.orgo.available ? 'A cloud computer from Orgo. Uses your Orgo credits.' : 'Orgo isn’t set up on this server (no ORGO_API_KEY).')
          : dockerNote}
        {' '}Switching keeps the other computer asleep, so you can switch back to it later.
      </div>
      {busy && <div className="cfg-field__hint">Switching…</div>}
      {err && <div className="cfg-error">{err}</div>}
    </section>
  );
}

// ---------------------------------------------------------------------------

function humanizeTool(slug: string): { app: string; action: string } {
  const parts = slug.split(/[_:]/).filter(Boolean);
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
  if (parts.length < 2) return { app: cap(slug), action: '' };
  return { app: cap(parts[0]), action: cap(parts.slice(1).join(' ')) };
}

function PermissionsSection() {
  const [policies, setPolicies] = useState<{ tool: string; mode: string }[] | null>(null);
  const load = useCallback(() => { configApi.policies().then((r) => setPolicies(r.policies)).catch(() => setPolicies([])); }, []);
  useEffect(() => { load(); }, [load]);
  return (
    <>
      <PageHead title="Permissions" sub="Actions your Bots can take without asking first. Remove one and they’ll ask again next time." />
      <section className="cfg-section">
        <div className="cfg-card">
          {policies === null ? <div className="cfg-empty cfg-empty--flat">Loading…</div> : policies.length === 0 ? (
            <div className="cfg-empty cfg-empty--flat">Nothing here yet. When you choose “Always allow” on an approval, it shows up here.</div>
          ) : policies.map((p) => {
            const h = humanizeTool(p.tool);
            return (
              <div key={p.tool} className="cfg-row">
                <div className="cfg-row__text">
                  <div className="cfg-row__title">{h.app}{h.action ? ` · ${h.action}` : ''}</div>
                  <div className="cfg-row__sub">{p.mode === 'always_allow' ? 'Always allowed' : p.mode === 'blocked' ? 'Never allowed' : 'Asks first'} · <code className="cfg-code">{p.tool}</code></div>
                </div>
                <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => configApi.deletePolicy(p.tool).then(load).catch(() => {})}>Ask again</button>
              </div>
            );
          })}
        </div>
      </section>
    </>
  );
}

// ---------------------------------------------------------------------------

const APP_PERMISSIONS: { value: AppPermission; label: string }[] = [
  { value: 'default', label: 'Ask before changes' },
  { value: 'always_allow', label: 'Always allow' },
  { value: 'ask', label: 'Ask every time' },
  { value: 'blocked', label: 'Blocked' },
];

function AppsSection() {
  const version = useStore((s) => s.connectionsVersion);
  const [apps, setApps] = useState<Toolkit[] | null>(null);
  const [permError, setPermError] = useState<string | null>(null);
  const shownRef = useRef<Toolkit[] | null>(null);
  const permEpoch = useRef<Record<string, number>>({});
  shownRef.current = apps;
  useEffect(() => { configApi.connectedApps().then((r) => setApps(r.connectedApps ?? [])).catch(() => setApps([])); }, [version]);
  const openApps = () => { useConfigUI.getState().closeAppSettings(); useStore.getState().setModal('apps'); };
  const setPermission = (slug: string, permission: AppPermission) => {
    const previous = shownRef.current?.find((a) => a.slug === slug)?.permission ?? 'default';
    const epoch = (permEpoch.current[slug] ?? 0) + 1;
    permEpoch.current[slug] = epoch;
    const next = shownRef.current?.map((a) => (a.slug === slug ? { ...a, permission } : a)) ?? shownRef.current;
    shownRef.current = next;
    setApps(next);
    setPermError(null);
    configApi.setAppPermission(slug, permission).catch((e: unknown) => {
      if (permEpoch.current[slug] !== epoch) return;
      const rolled = shownRef.current?.map((a) => (a.slug === slug ? { ...a, permission: previous } : a)) ?? shownRef.current;
      shownRef.current = rolled;
      setApps(rolled);
      setPermError(e instanceof Error ? e.message : 'Couldn’t save that permission');
    });
  };
  return (
    <>
      <PageHead title="Connected apps" sub="Apps your Bots can use for you, like email, calendar and docs." />
      <section className="cfg-section">
        <div className="cfg-card">
          <div className="cfg-row">
            <div className="cfg-row__text">
              <div className="cfg-row__title">{apps === null ? 'Checking…' : apps.length ? `${apps.length} app${apps.length === 1 ? '' : 's'} connected` : 'No apps connected yet'}</div>
              <div className="cfg-row__sub">Ask before changes is the default. Always allow skips the prompt for that app.</div>
            </div>
            <button type="button" className="cfg-btn cfg-btn--primary" onClick={openApps}>{apps?.length ? 'Manage apps' : 'Connect apps'}</button>
          </div>
          {apps?.map((a) => (
            <div key={a.slug} className="cfg-row cfg-row--app">
              <ToolkitLogo name={a.name} logo={a.logo} size={28} radius={7} />
              <div className="cfg-row__text">
                <div className="cfg-row__title">{a.name}</div>
                {a.description && <div className="cfg-row__sub">{a.description}</div>}
              </div>
              <select
                className="text-input cfg-select cfg-select--perm"
                aria-label={`Permission for ${a.name}`}
                value={a.permission ?? 'default'}
                onChange={(e) => setPermission(a.slug, e.target.value as AppPermission)}
              >
                {APP_PERMISSIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
              </select>
            </div>
          ))}
          {permError && <div className="cfg-error cfg-error--inset">{permError}</div>}
        </div>
      </section>
    </>
  );
}

