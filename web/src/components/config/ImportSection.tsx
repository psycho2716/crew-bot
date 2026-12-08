import { useCallback, useEffect, useRef, useState } from 'react';
import { configApi, type ImportBot, type ImportResult } from '../../lib/configApi';
import { useStore } from '../../store';
import { useConfigUI } from '../../configStore';
import { BotSetup } from './BotSetup';
import { Segmented } from './ui';

interface ExportFile { id: string; name: string; size: number; text: string }
const MAX_FILE = 2_000_000;
const fmtSize = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/**
 * Settings → Import from Grok Bot. Grok Bot can't export, so: 1) copy a prompt that makes each Bot write out
 * its own setup, 2) paste the replies here and check the preview, 3) import, then finish the steps that
 * can't move automatically (app logins, keys, event routines).
 */
export function ImportSection() {
  const [prompt, setPrompt] = useState('');
  const [copied, setCopied] = useState(false);
  const [showPrompt, setShowPrompt] = useState(false);
  const [text, setText] = useState('');
  const [mode, setMode] = useState<'upload' | 'paste'>('upload');
  const [picked, setPicked] = useState<ExportFile[]>([]);
  const [dragging, setDragging] = useState(false);
  const [bots, setBots] = useState<(ImportBot & { include: boolean })[] | null>(null);
  const [notes, setNotes] = useState<string[]>([]);
  const [enableRoutines, setEnableRoutines] = useState(false);
  const [busy, setBusy] = useState<'read' | 'import' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<ImportResult[] | null>(null);
  const files = useRef<HTMLInputElement>(null);

  useEffect(() => { configApi.grokPrompt().then((r) => setPrompt(r.prompt)).catch((e) => setError((e as Error).message)); }, []);

  const copy = async () => {
    try { await navigator.clipboard.writeText(prompt); setCopied(true); setTimeout(() => setCopied(false), 2000); }
    catch { setShowPrompt(true); }
  };

  const addFiles = async (list: FileList | File[] | null) => {
    const all = Array.from(list ?? []);
    if (!all.length) return;
    const skipped: string[] = [];
    const added: ExportFile[] = [];
    for (const f of all) {
      if (!/\.(json|txt|md)$/i.test(f.name) && !/json|text/.test(f.type)) { skipped.push(`${f.name} isn’t a JSON or text file`); continue; }
      if (f.size > MAX_FILE) { skipped.push(`${f.name} is larger than 2 MB`); continue; }
      added.push({ id: `${f.name}-${f.size}-${f.lastModified}`, name: f.name, size: f.size, text: await f.text() });
    }
    // The same file picked twice is listed once.
    setPicked((cur) => [...cur, ...added.filter((a) => !cur.some((c) => c.id === a.id))]);
    setError(skipped.length ? skipped.join('. ') + '.' : null);
    setBots(null); setNotes([]);
  };
  const removeFile = (id: string) => { setPicked((cur) => cur.filter((f) => f.id !== id)); setBots(null); setNotes([]); };

  const read = async () => {
    setBusy('read'); setError(null); setNotes([]);
    try {
      if (mode === 'paste') {
        const r = await configApi.parseGrok(text);
        setBots(r.bots.map((b) => ({ ...b, include: true })));
        setNotes(r.errors);
      } else {
        // One request per file, so a problem says which file it came from.
        const found: ImportBot[] = [];
        const msgs: string[] = [];
        for (const f of picked) {
          // Sent as-is: export files often have ``` code fences inside their skills.
          try {
            const r = await configApi.parseGrok(f.text);
            found.push(...r.bots);
            msgs.push(...r.errors.map((e) => `${f.name}: ${e}`));
          } catch (e) { msgs.push(`${f.name}: ${(e as Error).message}`); }
        }
        if (!found.length) { setError(msgs[0] ?? 'No Bot export found in those files'); setNotes(msgs.slice(1)); setBots(null); return; }
        setBots(found.map((b) => ({ ...b, include: true })));
        setNotes(msgs);
      }
    } catch (e) { setError((e as Error).message); setBots(null); }
    finally { setBusy(null); }
  };

  const doImport = async () => {
    if (!bots) return;
    const chosen = bots.filter((b) => b.include).map(({ include, ...b }) => { void include; return b; });
    setBusy('import'); setError(null);
    try {
      const r = await configApi.commitGrok(chosen, enableRoutines);
      setResults(r.imported);
      setBots(null); setText(''); setPicked([]);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(null); }
  };

  const update = (key: string, p: Partial<ImportBot & { include: boolean }>) => setBots((list) => list && list.map((b) => (b.key === key ? { ...b, ...p } : b)));
  const chosen = bots?.filter((b) => b.include).length ?? 0;

  if (results) {
    return (
      <>
        <div className="app-settings__head">
          <h1>Import from Grok Bot</h1>
          <p>Imported {results.length} Bot{results.length === 1 ? '' : 's'}. Finish the steps below so each one works like it did in Grok Bot, or set them up later.</p>
        </div>
        <div className="setup-later">
          <div className="setup-later__text">
            <b>Not now?</b> Your Bots already work; the steps only add their apps, keys and event routines. Everything you leave is saved: finish it from <b>Finish setup</b> in a Bot’s details panel, or here under <b>Waiting for setup</b>.
          </div>
          <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => { useStore.getState().selectBot(results[0].botId); useConfigUI.getState().closeAppSettings(); }}>Set up later</button>
        </div>
        {results.map((r, i) => <ImportedBot key={r.botId} r={r} open={i === 0} />)}
        <div className="provider-actions">
          <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setResults(null)}>Import more Bots</button>
        </div>
      </>
    );
  }

  return (
    <>
      <div className="app-settings__head">
        <h1>Import from Grok Bot</h1>
        <p>Bring your Bots over with their instructions, skills, memories and routines. Grok Bot can’t export, so each Bot writes out its own setup for you.</p>
      </div>

      <WaitingForSetup />

      <section className="cfg-section">
        <div className="cfg-section__label">1 · Ask each Bot for its setup</div>
        <ol className="import-steps">
          <li>Open Grok Bot and go to a Bot’s chat.</li>
          <li>Paste the export prompt and send it. The Bot replies with one block of JSON (or a file). It doesn’t change anything on its side.</li>
          <li>Copy the whole reply. Repeat for every Bot you want to bring over.</li>
        </ol>
        <div className="provider-actions provider-actions--start">
          <button type="button" className="cfg-btn cfg-btn--primary" disabled={!prompt} onClick={copy}>{copied ? 'Copied' : 'Copy export prompt'}</button>
          <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setShowPrompt(!showPrompt)}>{showPrompt ? 'Hide prompt' : 'Show prompt'}</button>
        </div>
        {showPrompt && <pre className="import-prompt">{prompt}</pre>}
        <div className="cfg-field__hint">The prompt tells the Bot never to include passwords or API keys. Anything that still looks like one is removed before import.</div>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">2 · Add the replies</div>
        <Segmented label="How to add the replies" value={mode} onChange={(v) => { setMode(v); setBots(null); setNotes([]); setError(null); }}
          options={[{ value: 'upload', label: 'Upload files' }, { value: 'paste', label: 'Paste text' }]} />
        <input ref={files} type="file" accept=".json,.txt,.md,application/json,text/plain" multiple hidden onChange={(e) => { void addFiles(e.target.files); e.target.value = ''; }} />
        {mode === 'upload' ? (
          <>
            <button
              type="button"
              className={`import-drop${dragging ? ' is-over' : ''}`}
              onClick={() => files.current?.click()}
              onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => { e.preventDefault(); setDragging(false); void addFiles(e.dataTransfer.files); }}
            >
              <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden><path d="M12 16V4m0 0-4 4m4-4 4 4M5 15v3a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
              <span className="import-drop__title">Drop export files here, or click to choose</span>
              <span className="import-drop__sub">One or more .json files (or .txt / .md replies), up to 2 MB each. A file can hold one Bot or several.</span>
            </button>
            {picked.length > 0 && (
              <ul className="import-files">
                {picked.map((f) => (
                  <li key={f.id}>
                    <span className="import-files__name">{f.name}</span>
                    <span className="import-dim">{fmtSize(f.size)}</span>
                    <button type="button" className="import-files__x" aria-label={`Remove ${f.name}`} onClick={() => removeFile(f.id)}>×</button>
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : (
          <textarea
            className="text-input cfg-textarea import-paste"
            value={text}
            spellCheck={false}
            placeholder={'Paste one or more Bot replies here, one after another.\n\n```json\n{ "format": "grok-bot-export/1", "bot": { "name": "…" }, … }\n```'}
            onChange={(e) => { setText(e.target.value); setBots(null); }}
          />
        )}
        <div className="provider-actions provider-actions--start">
          <button type="button" className="cfg-btn cfg-btn--primary" disabled={(mode === 'paste' ? !text.trim() : !picked.length) || busy !== null} onClick={read}>
            {busy === 'read' ? 'Reading…' : mode === 'upload' && picked.length ? `Read ${picked.length} file${picked.length === 1 ? '' : 's'}` : 'Read exports'}
          </button>
          {mode === 'upload' && picked.length > 0 && <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => files.current?.click()}>Add more files</button>}
          {mode === 'upload' && picked.length > 1 && <button type="button" className="link-btn" onClick={() => { setPicked([]); setBots(null); setNotes([]); }}>Clear</button>}
        </div>
        {error && <div className="cfg-error">{error}</div>}
        {notes.map((n) => <div key={n} className="cfg-field__hint import-note">{n}</div>)}
      </section>

      {bots && (
        <section className="cfg-section">
          <div className="cfg-section__label">3 · Check and import</div>
          {bots.map((b) => <PreviewCard key={b.key} b={b} onChange={(p) => update(b.key, p)} />)}
          <label className="import-option">
            <input type="checkbox" checked={enableRoutines} onChange={(e) => setEnableRoutines(e.target.checked)} />
            <span>
              <b>Turn on imported routines now</b>
              <span className="cfg-field__hint">Leave this off until you’ve paused them in Grok Bot, so nothing runs twice. You can turn each one on later.</span>
            </span>
          </label>
          <div className="provider-actions">
            <button type="button" className="cfg-btn cfg-btn--primary" disabled={!chosen || busy !== null} onClick={doImport}>
              {busy === 'import' ? 'Importing…' : `Import ${chosen} Bot${chosen === 1 ? '' : 's'}`}
            </button>
          </div>
        </section>
      )}
    </>
  );
}

function PreviewCard({ b, onChange }: { b: ImportBot & { include: boolean }; onChange: (p: Partial<ImportBot & { include: boolean }>) => void }) {
  const [open, setOpen] = useState(false);
  const scheduled = b.routines.filter((r) => r.kind === 'schedule' && !r.problem).length;
  const toRebuild = b.routines.length - scheduled;
  const unmatched = b.apps.filter((a) => !a.slug).length;
  const chips = [
    `${b.skills.length} skill${b.skills.length === 1 ? '' : 's'}`,
    `${b.memories.length + b.workLog.length} memor${b.memories.length + b.workLog.length === 1 ? 'y' : 'ies'}`,
    `${scheduled} routine${scheduled === 1 ? '' : 's'}`,
    b.apps.length ? `${b.apps.length} app${b.apps.length === 1 ? '' : 's'} to connect` : '',
    b.credentials.length ? `${b.credentials.length} key${b.credentials.length === 1 ? '' : 's'} to add` : '',
    toRebuild ? `${toRebuild} routine${toRebuild === 1 ? '' : 's'} to rebuild` : '',
  ].filter(Boolean);

  return (
    <div className={`import-card${b.include ? '' : ' is-off'}`}>
      <div className="import-card__head">
        <input type="checkbox" aria-label={`Import ${b.name}`} checked={b.include} onChange={(e) => onChange({ include: e.target.checked })} />
        <div className="import-card__title">
          <input className="text-input import-card__name" value={b.name} maxLength={60} aria-label="Bot name" onChange={(e) => onChange({ name: e.target.value })} />
          {b.job && <span className="import-card__job">{b.job}</span>}
        </div>
        <button type="button" className="link-btn link-btn--small" onClick={() => setOpen(!open)}>{open ? 'Hide details' : 'Details'}</button>
      </div>
      <div className="import-card__chips">{chips.map((c) => <span key={c} className="cfg-chip">{c}</span>)}</div>
      {b.warnings.length > 0 && <ul className="import-card__warn">{b.warnings.map((w) => <li key={w}>{w}</li>)}</ul>}
      {open && (
        <div className="import-card__details">
          {b.description && <p>{b.description}</p>}
          <Detail label="Instructions">{b.instructions ? <pre>{b.instructions.slice(0, 1500)}{b.instructions.length > 1500 ? '…' : ''}</pre> : <em>None</em>}</Detail>
          {b.skills.length > 0 && <Detail label="Skills">{b.skills.map((s) => <div key={s.name}><b>{s.name}</b>{s.description ? ` · ${s.description}` : ''} <span className="import-dim">({s.body.length.toLocaleString()} characters)</span></div>)}</Detail>}
          {b.routines.length > 0 && <Detail label="Routines">{b.routines.map((r) => (
            <div key={r.name}><b>{r.name}</b> · {r.kind === 'event' ? `when ${r.eventDescription || r.eventSource || 'an event happens'} (rebuilt after import)` : r.problem ? `${r.problem} (fixed after import)` : <code>{r.cron}</code>} {r.kind === 'schedule' && !r.problem && <span className="import-dim">{r.timezone}</span>}</div>
          ))}</Detail>}
          {b.apps.length > 0 && <Detail label="Apps">{b.apps.map((a) => <div key={a.name}>{a.name}{a.account ? ` (${a.account})` : ''} {a.slug ? <span className="import-dim">· connect after import</span> : <span className="import-dim">· not in the catalog</span>}</div>)}{unmatched > 0 && <div className="import-dim">Apps that aren’t in the catalog can use an API key instead.</div>}</Detail>}
          {b.credentials.length > 0 && <Detail label="Keys and logins">{b.credentials.map((c) => <div key={c.envName}>{c.service} <span className="import-dim">· {c.kind === 'login' ? 'login' : 'key'}{c.usedFor ? ` for ${c.usedFor}` : ''}</span></div>)}</Detail>}
          {b.memories.length > 0 && <Detail label={`Memories (${b.memories.length})`}>{b.memories.slice(0, 8).map((m, i) => <div key={i}>{m.text}</div>)}{b.memories.length > 8 && <div className="import-dim">…and {b.memories.length - 8} more</div>}</Detail>}
        </div>
      )}
    </div>
  );
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const Detail = ({ label, children }: { label: string; children: React.ReactNode }) => (
  <div className="import-detail"><div className="import-detail__label">{label}</div><div className="import-detail__body">{children}</div></div>
);

function ImportedBot({ r, open }: { r: ImportResult; open: boolean }) {
  const [expanded, setExpanded] = useState(open);
  const [pending, setPending] = useState(r.pendingSetup);
  const go = () => { useStore.getState().selectBot(r.botId); useConfigUI.getState().closeAppSettings(); };
  return (
    <section className="cfg-section import-result">
      <div className="import-result__head">
        <div>
          <div className="cfg-row__title">{r.name}</div>
          <div className="cfg-row__sub">{plural(r.counts.skills, 'skill')} · {plural(r.counts.memories, 'memory', 'memories')} · {plural(r.counts.routines, 'routine')} · {pending ? `${plural(pending, 'setup step')} left` : 'ready'}</div>
        </div>
        {pending > 0 && (
          <button type="button" className="cfg-btn cfg-btn--secondary" onClick={() => setExpanded(!expanded)} title={expanded ? 'Keep these steps for later' : undefined}>
            {expanded ? 'Set up later' : 'Finish setup'}
          </button>
        )}
        <button type="button" className="cfg-btn cfg-btn--secondary" onClick={go}>Open chat</button>
      </div>
      {expanded && <BotSetup botId={r.botId} botName={r.name} onChange={setPending} />}
      {!expanded && pending > 0 && <div className="cfg-field__hint setup-later__saved">Saved for later. Finish it from this Bot’s details panel or under Waiting for setup.</div>}
    </section>
  );
}

/** Imported Bots that still have setup steps, so the user can come back to them after choosing "Set up later". */
function WaitingForSetup() {
  const bots = useStore((s) => s.bots);
  const [counts, setCounts] = useState<Record<string, number> | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const load = () => configApi.setup().then((r) => {
    const c: Record<string, number> = {};
    for (const i of r.items) if (i.status === 'pending') c[i.botId] = (c[i.botId] ?? 0) + 1;
    setCounts(c);
  }).catch(() => setCounts({}));
  useEffect(() => { void load(); }, []);
  const waiting = bots.filter((b) => counts?.[b.id] || open === b.id);
  if (!waiting.length) return null;
  return (
    <section className="cfg-section">
      <div className="cfg-section__label">Waiting for setup</div>
      {waiting.map((b) => (
        <WaitingRow key={b.id} botId={b.id} title={`${b.name}${b.label ? ` · ${b.label}` : ''}`} botName={b.name} count={counts![b.id]}
          open={open === b.id} onToggle={() => setOpen(open === b.id ? null : b.id)} setCounts={setCounts} />
      ))}
    </section>
  );
}

function WaitingRow({ botId, botName, title, count, open, onToggle, setCounts }: {
  botId: string; botName: string; title: string; count: number; open: boolean; onToggle: () => void;
  setCounts: React.Dispatch<React.SetStateAction<Record<string, number> | null>>;
}) {
  // Stable, so BotSetup's effect doesn't run again on every render.
  const onChange = useCallback((n: number) => setCounts((c) => (c?.[botId] === n ? c : { ...(c ?? {}), [botId]: n })), [botId, setCounts]);
  return (
    <div className="import-result waiting-setup">
      <div className="import-result__head">
        <div>
          <div className="cfg-row__title">{title}</div>
          <div className="cfg-row__sub">{count ? `${plural(count, 'setup step')} left` : 'All set'}</div>
        </div>
        <button type="button" className="cfg-btn cfg-btn--secondary" onClick={onToggle}>{open ? (count ? 'Set up later' : 'Done') : 'Finish setup'}</button>
      </div>
      {open && <BotSetup botId={botId} botName={botName} onChange={onChange} />}
    </div>
  );
}
