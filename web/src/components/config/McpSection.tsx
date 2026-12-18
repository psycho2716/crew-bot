import { useCallback, useEffect, useState } from 'react';
import type { McpServerInfo, McpServerInput } from '@shared/mcp';
import { configApi } from '../../lib/configApi';
import { useStore } from '../../store';
import { Icon } from '../Icon';
import { ConfirmButton, Field, Segmented, Switch } from './ui';

type Transport = 'http' | 'stdio';
interface HeaderRow { name: string; value: string }
interface Draft { name: string; description: string; transport: Transport; url: string; command: string; headers: HeaderRow[]; replaceHeaders: boolean }

const emptyDraft: Draft = { name: '', description: '', transport: 'http', url: '', command: '', headers: [], replaceHeaders: true };

const checkedAgo = (ts: number | null) => {
  if (!ts) return 'not connected yet';
  const m = Math.round((Date.now() - ts) / 60000);
  if (m < 1) return 'checked just now';
  if (m < 60) return `checked ${m} min ago`;
  const h = Math.round(m / 60);
  return h < 24 ? `checked ${h} h ago` : `checked ${Math.round(h / 24)} d ago`;
};

/** Settings → MCP servers: custom MCP servers every Bot can use. */
export function McpSection() {
  const bots = useStore((s) => s.bots);
  const [servers, setServers] = useState<McpServerInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<McpServerInfo | 'new' | null>(null);
  const [testing, setTesting] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});

  const load = useCallback(() => {
    configApi.mcpServers().then((r) => setServers(r.servers)).catch((e) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  const addedBy = (s: McpServerInfo) => (s.addedBy === 'user' ? 'Added by you' : `Added by ${bots.find((b) => b.id === s.addedBy)?.name ?? 'a Bot'}`);

  const test = async (s: McpServerInfo) => {
    setTesting(s.id);
    setNotes((n) => ({ ...n, [s.id]: '' }));
    try {
      const r = await configApi.testMcpServer(s.id);
      setNotes((n) => ({ ...n, [s.id]: r.ok ? `Connected: ${r.tools?.length ?? 0} tools.` : `Didn’t connect: ${r.error}` }));
      if (r.ok) setOpen(s.id);
      load();
    } catch (e) {
      setNotes((n) => ({ ...n, [s.id]: (e as Error).message }));
    } finally { setTesting(null); }
  };

  const toggle = async (s: McpServerInfo, on: boolean) => {
    try { await configApi.updateMcpServer(s.id, { enabled: on }); load(); } catch (e) { setError((e as Error).message); }
  };

  return (
    <>
      <div className="app-settings__head">
        <h1>MCP servers</h1>
        <p>Add MCP servers once and every Bot can use their tools. Bots can also add one when a task needs it; you approve it first.</p>
      </div>

      <section className="cfg-section">
        <div className="logins-how">
          <Icon name="settings" size={14} opacity={0.6} />
          <span>A <b>remote</b> server is an https address the app connects to. A <b>command</b> server (like <code>npx -y @modelcontextprotocol/server-github</code>) runs on the Bot’s own computer, never on this server. Put keys in headers or the command as <code>$NAME</code> of a saved key, so the key itself stays in your encrypted keys.</span>
        </div>
      </section>

      {editing && (
        <McpForm server={editing === 'new' ? null : editing} onCancel={() => setEditing(null)} onSaved={(s) => { setEditing(null); load(); void test(s); }} />
      )}

      <section className="cfg-section">
        <div className="logins-head">
          <div className="cfg-section__label">Servers</div>
          {!editing && <button type="button" className="cfg-btn cfg-btn--primary" onClick={() => setEditing('new')}><Icon name="plus" size={12} /> Add a server</button>}
        </div>
        {error && <div className="cfg-error">{error}</div>}
        {servers === null ? (
          <div className="cfg-empty">Loading…</div>
        ) : servers.length === 0 ? (
          <div className="cfg-empty">No MCP servers yet. Add one, or ask a Bot to set one up for you.</div>
        ) : (
          <div className="cfg-card">
            {servers.map((s) => (
              <div key={s.id} className="mcp-row">
                <div className="cfg-row login-row">
                  <span className="login-row__mark" aria-hidden>{s.name.charAt(0).toUpperCase()}</span>
                  <div className="cfg-row__text">
                    <div className="cfg-row__title">
                      {s.name}
                      <span className={`mcp-badge is-${s.transport}`}>{s.transport === 'stdio' ? 'Command' : 'Remote'}</span>
                      {s.lastError ? <span className="mcp-badge is-error">Not connected</span> : s.toolsAt ? <span className="mcp-badge is-ok">{s.tools.length} tools</span> : null}
                    </div>
                    <div className="cfg-row__sub mcp-row__addr">{s.transport === 'stdio' ? s.command : s.url}</div>
                    <div className="cfg-row__sub">
                      {s.description ? `${s.description} · ` : ''}{s.headerNames.length ? `Headers: ${s.headerNames.join(', ')} · ` : ''}{addedBy(s)} · {checkedAgo(s.toolsAt)}
                    </div>
                    {s.lastError && <div className="cfg-row__sub mcp-row__error">{s.lastError}</div>}
                    {notes[s.id] && <div className="cfg-row__sub">{notes[s.id]}</div>}
                  </div>
                  <Switch on={s.enabled} onChange={(v) => void toggle(s, v)} label={`Use ${s.name}`} />
                  <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => void test(s)} disabled={testing === s.id}>{testing === s.id ? 'Connecting…' : 'Test'}</button>
                  <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setEditing(s)} disabled={!!editing}>Edit</button>
                  <ConfirmButton confirmLabel="Delete" onConfirm={async () => { await configApi.deleteMcpServer(s.id); load(); }}>Remove</ConfirmButton>
                </div>
                {s.tools.length > 0 && (
                  <button type="button" className="link-btn mcp-row__toggle" onClick={() => setOpen(open === s.id ? null : s.id)}>
                    {open === s.id ? 'Hide tools' : `Show ${s.tools.length} tools`}
                  </button>
                )}
                {open === s.id && (
                  <ul className="mcp-tools">
                    {s.tools.map((t) => <li key={t.name}><code>{t.name}</code>{t.description && <span> — {t.description}</span>}</li>)}
                  </ul>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </>
  );
}

function McpForm({ server, onCancel, onSaved }: { server: McpServerInfo | null; onCancel: () => void; onSaved: (s: McpServerInfo) => void }) {
  const [d, setD] = useState<Draft>(() => server
    ? { name: server.name, description: server.description, transport: server.transport, url: server.url, command: server.command, headers: server.headerNames.map((name) => ({ name, value: '' })), replaceHeaders: false }
    : emptyDraft);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (p: Partial<Draft>) => { setD({ ...d, ...p }); setError(null); };
  const setHeader = (i: number, p: Partial<HeaderRow>) => set({ headers: d.headers.map((h, n) => (n === i ? { ...h, ...p } : h)), replaceHeaders: true });

  const ready = !!d.name.trim() && (d.transport === 'http' ? !!d.url.trim() : !!d.command.trim());

  const save = async () => {
    setBusy(true); setError(null);
    const body: McpServerInput = {
      name: d.name, description: d.description, transport: d.transport,
      ...(d.transport === 'http' ? { url: d.url } : { command: d.command }),
      ...(d.transport === 'http' && d.replaceHeaders ? { headers: Object.fromEntries(d.headers.filter((h) => h.name.trim() && h.value.trim()).map((h) => [h.name.trim(), h.value.trim()])) } : {}),
    };
    try {
      const r = server ? await configApi.updateMcpServer(server.id, body) : await configApi.createMcpServer(body);
      onSaved(r.server);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <section className="cfg-section">
      <div className="cfg-section__label">{server ? `Edit ${server.name}` : 'New MCP server'}</div>
      <form className="login-form" onSubmit={(e) => { e.preventDefault(); void save(); }} autoComplete="off">
        <div className="login-form__grid">
          <Field label="Name" htmlFor="mcp-name" hint="How Bots refer to it, e.g. GitHub or Brave Search.">
            <input id="mcp-name" className="text-input" value={d.name} maxLength={60} placeholder="GitHub" onChange={(e) => set({ name: e.target.value })} />
          </Field>
          <Field label="What it’s for (optional)" htmlFor="mcp-desc">
            <input id="mcp-desc" className="text-input" value={d.description} maxLength={300} placeholder="Issues and pull requests in my repos" onChange={(e) => set({ description: e.target.value })} />
          </Field>
        </div>
        <Segmented<Transport>
          label="Kind of server"
          value={d.transport}
          options={[{ value: 'http', label: 'Remote (URL)' }, { value: 'stdio', label: 'Command on the Bot’s computer' }]}
          onChange={(v) => set({ transport: v })}
        />
        {d.transport === 'http' ? (
          <>
            <Field label="Server URL" htmlFor="mcp-url" hint="The Streamable HTTP endpoint, usually ending in /mcp. Must be https.">
              <input id="mcp-url" className="text-input" value={d.url} maxLength={500} placeholder="https://mcp.example.com/mcp" onChange={(e) => set({ url: e.target.value })} />
            </Field>
            <Field label="Headers (optional)" hint={server && !d.replaceHeaders && server.headerNames.length
              ? <>Saved: {server.headerNames.join(', ')}. Values are hidden; <button type="button" className="link-btn" onClick={() => set({ replaceHeaders: true, headers: server.headerNames.map((name) => ({ name, value: '' })) })}>replace them</button>.</>
              : <>Use <code>$NAME</code> for a saved key, e.g. <code>Bearer $GITHUB_TOKEN</code>.</>}>
              {d.replaceHeaders && (
                <div className="mcp-headers">
                  {d.headers.map((h, i) => (
                    <div key={i} className="mcp-headers__row">
                      <input className="text-input" value={h.name} placeholder="Authorization" aria-label="Header name" onChange={(e) => setHeader(i, { name: e.target.value })} />
                      <input className="text-input" value={h.value} placeholder="Bearer $MY_TOKEN" aria-label="Header value" autoComplete="off" onChange={(e) => setHeader(i, { value: e.target.value })} />
                      <button type="button" className="cfg-btn cfg-btn--secondary" aria-label="Remove header" onClick={() => set({ headers: d.headers.filter((_, n) => n !== i), replaceHeaders: true })}>×</button>
                    </div>
                  ))}
                  <button type="button" className="link-btn" onClick={() => set({ headers: [...d.headers, { name: d.headers.length ? '' : 'Authorization', value: '' }], replaceHeaders: true })}>+ Add a header</button>
                </div>
              )}
            </Field>
          </>
        ) : (
          <Field label="Command" htmlFor="mcp-cmd" hint={<>Starts the server on the Bot’s computer (Node’s <code>npx</code> or Python’s <code>uvx</code>). Keys as <code>$NAME</code>, e.g. <code>GITHUB_PERSONAL_ACCESS_TOKEN=$GITHUB_TOKEN npx -y @modelcontextprotocol/server-github</code>.</>}>
            <input id="mcp-cmd" className="text-input mcp-cmd" value={d.command} maxLength={600} placeholder="npx -y @modelcontextprotocol/server-filesystem /home/user" onChange={(e) => set({ command: e.target.value })} />
          </Field>
        )}
        {error && <div className="cfg-error">{error}</div>}
        <div className="provider-actions">
          <button type="button" className="cfg-btn cfg-btn--secondary" onClick={onCancel} disabled={busy}>Cancel</button>
          <button type="submit" className="cfg-btn cfg-btn--primary" disabled={busy || !ready}>{busy ? 'Saving…' : server ? 'Save and test' : 'Add and test'}</button>
        </div>
      </form>
    </section>
  );
}
