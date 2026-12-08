import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Toolkit } from '@shared/types';
import { BotAvatarFor } from '../../avatar/BotAvatar';
import { api, isConnectedMessage, openPopup, type AppAccount, type AppsResponse } from '../../lib/api';
import { useStore } from '../../store';
import { Icon } from '../Icon';
import { Menu } from '../Menu';
import { ToolkitLogo } from '../ToolkitLogo';
import { Modal } from './Modal';

/** Design pill → backend (Composio) category. */
const PILLS: { label: string; category: string }[] = [
  { label: 'Password Managers', category: 'security & identity tools' },
  { label: 'Productivity', category: 'productivity' },
  { label: 'Communication', category: 'communication' },
  { label: 'Design', category: 'images & design' },
  { label: 'Code', category: 'developer tools' },
];
const titleCase = (s: string) => s.replace(/\b\w/g, (c) => c.toUpperCase()).replace(/\bAi\b/g, 'AI').replace(/\bCrm\b/g, 'CRM').replace(/\bSeo\b/g, 'SEO').replace(/\bIt\b/g, 'IT').replace(/\bHr\b/g, 'HR').replace(/\bSms\b/g, 'SMS').replace(/\bUrl\b/g, 'URL').replace(/\bOcr\b/g, 'OCR');
const pillLabel = (cat: string) => PILLS.find((p) => p.category === cat)?.label ?? titleCase(cat);

type View = { kind: 'all' } | { kind: 'category'; category: string } | { kind: 'connected' };

/** Opens the hosted sign-in in a popup for a new account of `slug`. */
async function startConnect(slug: string, label?: string) {
  const popup = openPopup('about:blank');
  try {
    const { redirectUrl } = await api.connect(slug, undefined, undefined, label);
    if (popup) popup.location.href = redirectUrl; else window.open(redirectUrl, '_blank');
  } catch (e) {
    popup?.close();
    throw e;
  }
}

function AccountItem({ account, only, onChanged }: { account: AppAccount; only: boolean; onChanged: () => void }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(account.label);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setName(account.label); }, [account.label]);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true); setError(null);
    try { await fn(); onChanged(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const save = () => {
    const v = name.trim();
    if (!v || v === account.label) { setEditing(false); setName(account.label); return; }
    run(() => api.updateAccount(account.id, { label: v })).then(() => setEditing(false));
  };

  return (
    <li className="acct">
      <span className="acct__main">
        {editing ? (
          <input className="acct__input" value={name} autoFocus maxLength={40} aria-label="Account name"
            onChange={(e) => setName(e.target.value)} onBlur={save}
            onKeyDown={(e) => { if (e.key === 'Enter') save(); if (e.key === 'Escape') { setEditing(false); setName(account.label); } }} />
        ) : (
          <button type="button" className="acct__name" onClick={() => setEditing(true)} title="Rename">{account.label}</button>
        )}
        {error ? <span className="acct__sub is-error">{error}</span>
          : account.identity && account.identity !== account.label && <span className="acct__sub">{account.identity}</span>}
      </span>
      {!only && (account.isDefault
        ? <span className="acct__badge" title="Bots use this account unless you pick another in a Bot’s settings">Default</span>
        : <button type="button" className="acct__btn" disabled={busy} onClick={() => run(() => api.updateAccount(account.id, { isDefault: true }))}>Make default</button>)}
      <button type="button" className={`acct__btn acct__btn--danger${confirm ? ' is-confirm' : ''}`} disabled={busy}
        onMouseLeave={() => setConfirm(false)}
        onClick={() => { if (!confirm) { setConfirm(true); return; } run(() => api.removeAccount(account.id)); }}>
        {confirm ? 'Remove?' : 'Remove'}
      </button>
    </li>
  );
}

function AccountsPanel({ app, accounts, onChanged }: { app: Toolkit; accounts: AppAccount[]; onChanged: () => void }) {
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState('');
  const [state, setState] = useState<'idle' | 'busy' | 'waiting'>('idle');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setState('idle'); setAdding(false); setLabel(''); }, [accounts.length]);

  const add = async () => {
    setState('busy'); setError(null);
    try { await startConnect(app.slug, label.trim() || undefined); setState('waiting'); }
    catch (e) { setError((e as Error).message || 'Couldn’t start the connection'); setState('idle'); }
  };

  return (
    <div className="acct-panel">
      <ul className="acct-list">
        {accounts.map((a) => <AccountItem key={a.id} account={a} only={accounts.length === 1} onChanged={onChanged} />)}
      </ul>
      {adding ? (
        <div className="acct-add">
          <input className="acct__input" value={label} autoFocus maxLength={40} placeholder="Name it, e.g. Work or Personal (optional)"
            aria-label="Name for the new account" onChange={(e) => setLabel(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') add(); if (e.key === 'Escape') setAdding(false); }} />
          <button type="button" className="app-row__connect" onClick={add} disabled={state !== 'idle'}>
            {state === 'busy' ? 'Opening…' : state === 'waiting' ? 'Waiting…' : 'Sign in'}
          </button>
          <button type="button" className="acct__btn" onClick={() => { setAdding(false); setState('idle'); }}>Cancel</button>
        </div>
      ) : (
        <button type="button" className="acct-add__open" onClick={() => setAdding(true)}>
          <Icon name="plus" size={12} opacity={0.66} /> Add another {app.name} account
        </button>
      )}
      {state === 'waiting' && <div className="acct__hint">Finish signing in in the popup. Use a different {app.name} login than the ones above.</div>}
      {error && <div className="acct__hint is-error">{error}</div>}
    </div>
  );
}

function AppRow({ app, accounts, onChanged }: { app: Toolkit; accounts: AppAccount[]; onChanged: () => void }) {
  const [state, setState] = useState<'idle' | 'busy' | 'waiting'>('idle');
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setState('idle'); if (!app.connected) setOpen(false); }, [app.connected]);

  const connect = async () => {
    setState('busy'); setError(null);
    try { await startConnect(app.slug); setState('waiting'); }
    catch (e) { setError((e as Error).message || 'Couldn’t start the connection'); setState('idle'); }
  };
  const count = accounts.length;

  return (
    <div className={`app-row-wrap${open ? ' is-open' : ''}`}>
      <div className="app-row" title={app.description}>
        <ToolkitLogo name={app.name} logo={app.logo} />
        <span className="app-row__text">
          <span className="app-row__name">{app.name}</span>
          {error ? <span className="app-row__error">{error}</span>
            : app.connected && (count > 1 || (count === 1 && !/^Account \d+$/.test(accounts[0].label))) ? <span className="app-row__accounts">{count === 1 ? accounts[0].label : accounts.map((x) => x.label).join(', ')}</span>
            : app.description && <span className="app-row__desc">{app.description}</span>}
        </span>
        {app.connected ? (
          <button type="button" className={`app-row__manage${open ? ' is-open' : ''}`} onClick={() => setOpen(!open)} aria-expanded={open}>
            <Icon name="check" size={12} opacity={0.56} />
            <span>{count > 1 ? `${count} accounts` : 'Connected'}</span>
            <Icon name="chev_down" size={10} opacity={0.56} />
          </button>
        ) : app.noAuth ? (
          <span className="app-row__connected is-static"><Icon name="check" size={12} opacity={0.56} />Built in</span>
        ) : (
          <button type="button" className="app-row__connect" onClick={connect} disabled={state === 'busy'}>
            {state === 'busy' ? 'Opening…' : state === 'waiting' ? 'Waiting…' : 'Connect'}
          </button>
        )}
      </div>
      {open && app.connected && <AccountsPanel app={app} accounts={accounts} onChanged={onChanged} />}
    </div>
  );
}

function Grid({ apps, accounts, onChanged }: { apps: Toolkit[]; accounts: AppAccount[]; onChanged: () => void }) {
  return (
    <div className="app-grid">
      {apps.map((a) => <AppRow key={a.slug} app={a} accounts={accounts.filter((x) => x.toolkit === a.slug)} onChanged={onChanged} />)}
    </div>
  );
}

function Section({ title, apps, accounts, onViewAll, onChanged }: { title: string; apps: Toolkit[]; accounts: AppAccount[]; onViewAll?: () => void; onChanged: () => void }) {
  if (!apps.length) return null;
  return (
    <section className="apps-section">
      <div className="apps-section__head">
        <span className="apps-section__title">{title}</span>
        {onViewAll && <button type="button" className="link-btn link-btn--small" onClick={onViewAll}>View all</button>}
      </div>
      <Grid apps={apps} accounts={accounts} onChanged={onChanged} />
    </section>
  );
}

export function ConnectAppsModal() {
  const setModal = useStore((s) => s.setModal);
  const connectionsVersion = useStore((s) => s.connectionsVersion);
  const primary = useStore((s) => s.bots.find((b) => b.isPrimary));
  const close = useCallback(() => setModal(null), [setModal]);
  const [view, setView] = useState<View>({ kind: 'all' });
  const [search, setSearch] = useState('');
  const [debounced, setDebounced] = useState('');
  const [data, setData] = useState<AppsResponse | null>(null);
  const [connectedApps, setConnectedApps] = useState<Toolkit[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [bump, setBump] = useState(0);
  const refresh = useCallback(() => setBump((n) => n + 1), []);

  useEffect(() => { const t = setTimeout(() => setDebounced(search.trim()), 200); return () => clearTimeout(t); }, [search]);

  useEffect(() => {
    let alive = true;
    setLoading(true); setError(null);
    const category = view.kind === 'category' ? view.category : '';
    api.apps(debounced, category)
      .then((d) => { if (alive) setData(d); })
      .catch((e) => { if (alive) setError(e.message); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [debounced, view, connectionsVersion, bump]);

  // Connected list (for the header chip and the Connected view): resolve the connected slugs to full entries.
  useEffect(() => {
    if (!data) return;
    const missing = data.connected.filter((s) => !data.apps.some((a) => a.slug === s));
    if (!missing.length) { setConnectedApps(data.apps.filter((a) => a.connected)); return; }
    let alive = true;
    Promise.all(data.connected.map((s) => api.apps(s).then((r) => r.apps.find((a) => a.slug === s)).catch(() => undefined)))
      .then((list) => { if (alive) setConnectedApps(list.filter((a): a is Toolkit => !!a)); });
    return () => { alive = false; };
  }, [data]);

  // Refresh after the OAuth popup reports back.
  useEffect(() => {
    const onMsg = (e: MessageEvent) => { if (isConnectedMessage(e)) refresh(); };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, [refresh]);

  const apps = data?.apps ?? [];
  const accounts = data?.accounts ?? [];
  const searching = debounced.length > 0;
  const moreCategories = useMemo(() => (data?.categories ?? []).filter((c) => !PILLS.some((p) => p.category === c)), [data?.categories]);
  const activeCategory = view.kind === 'category' ? view.category : null;
  const moreActive = activeCategory !== null && !PILLS.some((p) => p.category === activeCategory);

  let body: React.ReactNode;
  if (error) body = <div className="apps-empty">Couldn’t load apps. {error}</div>;
  else if (!data && loading) body = <div className="apps-empty">Loading apps…</div>;
  else if (view.kind === 'connected') body = connectedApps.length ? <Section accounts={accounts} title="Connected" apps={connectedApps} onChanged={refresh} /> : <div className="apps-empty">No apps connected yet.</div>;
  else if (searching || view.kind === 'category') {
    body = apps.length ? (
      <Section accounts={accounts} title={searching ? `Results${activeCategory ? ` in ${pillLabel(activeCategory)}` : ''}` : pillLabel(activeCategory!)} apps={apps} onChanged={refresh} />
    ) : <div className="apps-empty">No apps match “{debounced}”.</div>;
  } else {
    body = (
      <>
        <Section accounts={accounts} title="Picked for you" apps={apps.slice(0, 6)} onChanged={refresh} />
        {PILLS.map((p) => {
          const list = apps.filter((a) => a.categories.includes(p.category));
          return <Section accounts={accounts} key={p.category} title={p.label} apps={list.slice(0, 4)} onViewAll={list.length > 2 ? () => setView({ kind: 'category', category: p.category }) : undefined} onChanged={refresh} />;
        })}
      </>
    );
  }

  const connectedCount = data?.connected.length ?? 0;

  return (
    <Modal onClose={close} className="apps-modal" label="Connect Apps">
      <button type="button" className="modal__close apps-modal__close" onClick={close} aria-label="Close"><Icon name="close" size={16} opacity={0.68} /></button>
      <div className="apps-modal__head">
        <div className="apps-modal__titlerow">
          <span className="apps-modal__title">Connect Apps</span>
          <button type="button" className={`apps-modal__connected${view.kind === 'connected' ? ' is-active' : ''}`} onClick={() => setView(view.kind === 'connected' ? { kind: 'all' } : { kind: 'connected' })}>
            {connectedApps.length > 0 && (
              <span className="apps-modal__connected-logos">
                {connectedApps.slice(0, 4).map((a) => a.logo ? <img key={a.slug} src={a.logo} alt="" /> : null)}
              </span>
            )}
            <span>{connectedCount} connected{accounts.length > connectedCount ? ` · ${accounts.length} accounts` : ''}</span>
            <Icon name="chev_right" size={12} opacity={0.56} />
          </button>
        </div>
        <div className="apps-modal__controls">
          <div className="apps-modal__searchrow">
            <label className="pill-input">
              <Icon name="search" size={14} opacity={0.56} />
              <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search apps and skills" aria-label="Search apps" />
            </label>
            <button type="button" className="pill-chip" title="Bot templates are coming soon" disabled>
              {primary && <BotAvatarFor bot={primary} size={22} />}
              <span>Bot templates</span>
              <Icon name="share" size={12} opacity={0.56} />
            </button>
          </div>
          <div className="cat-pills">
            <button type="button" className={`cat-pill${view.kind === 'all' ? ' is-active' : ''}`} onClick={() => setView({ kind: 'all' })}>All</button>
            {PILLS.map((p) => (
              <button key={p.category} type="button" className={`cat-pill${activeCategory === p.category ? ' is-active' : ''}`} onClick={() => setView({ kind: 'category', category: p.category })}>{p.label}</button>
            ))}
            <span className="cat-pill-anchor">
              <button type="button" className={`cat-pill${moreActive ? ' is-active' : ''}`} onClick={() => setMore(!more)} aria-expanded={more}>
                {moreActive ? pillLabel(activeCategory!) : 'More'}
                <Icon name="chev_down" size={10} opacity={0.66} />
              </button>
              {more && (
                <Menu onClose={() => setMore(false)} items={moreCategories.map((c) => ({ label: titleCase(c), onSelect: () => setView({ kind: 'category', category: c }) }))} />
              )}
            </span>
          </div>
        </div>
      </div>
      <div className={`apps-modal__body${loading ? ' is-loading' : ''}`}>{body}</div>
    </Modal>
  );
}
