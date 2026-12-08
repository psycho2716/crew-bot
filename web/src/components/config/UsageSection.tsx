import { useEffect, useMemo, useState } from 'react';
import { configApi, type UsageRow } from '../../lib/configApi';
import { useStore } from '../../store';

const WEEKS = 12;
const DAY = 24 * 3600_000;

/** Local YYYY-MM-DD for a Date. */
const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const parse = (s: string) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
/** Monday of the week containing `d` (weeks run Monday to Sunday). */
const mondayOf = (d: Date) => { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return x; };
const addDays = (d: Date, n: number) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };

const fmt = (n: number) => n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}K` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n);
const fmtFull = (n: number) => n.toLocaleString();
const weekLabel = (mon: Date) => {
  const sun = addDays(mon, 6);
  const o: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' };
  return `${mon.toLocaleDateString(undefined, o)} – ${sun.toLocaleDateString(undefined, o)}`;
};

interface Totals { tokens: number; input: number; output: number; requests: number; actions: number; background: number }
const zero = (): Totals => ({ tokens: 0, input: 0, output: 0, requests: 0, actions: 0, background: 0 });
function add(t: Totals, r: UsageRow) {
  if (r.kind === 'tool') { t.actions += r.requests; return; }
  t.input += r.inputTokens; t.output += r.outputTokens; t.tokens += r.inputTokens + r.outputTokens;
  t.requests += r.requests;
  if (r.kind === 'background') t.background += r.inputTokens + r.outputTokens;
}

/** Settings → Usage: what the user's Bots used, week by week. */
export function UsageSection() {
  const allBots = useStore((s) => s.bots);
  const [rows, setRows] = useState<UsageRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const thisMonday = useMemo(() => mondayOf(new Date()), []);
  const [selected, setSelected] = useState(WEEKS - 1);

  useEffect(() => { configApi.usage(WEEKS).then((r) => setRows(r.rows)).catch((e) => setError(e.message)); }, []);

  const weeks = useMemo(() => {
    const list = Array.from({ length: WEEKS }, (_, i) => ({ monday: addDays(thisMonday, (i - (WEEKS - 1)) * 7), totals: zero(), days: Array.from({ length: 7 }, zero), rows: [] as UsageRow[] }));
    const first = list[0].monday.getTime();
    for (const r of rows ?? []) {
      const d = parse(r.day);
      const i = Math.floor((mondayOf(d).getTime() - first) / (7 * DAY) + 0.5);
      if (i < 0 || i >= WEEKS) continue;
      const w = list[i];
      add(w.totals, r);
      add(w.days[(d.getDay() + 6) % 7], r);
      w.rows.push(r);
    }
    return list;
  }, [rows, thisMonday]);

  const week = weeks[selected];
  // The current week is compared with the same days of last week (Monday up to today), not a whole week.
  const partial = selected === WEEKS - 1;
  const prev = useMemo(() => {
    if (selected === 0) return null;
    const p = weeks[selected - 1];
    if (!partial) return p.totals;
    const upTo = (new Date().getDay() + 6) % 7;
    const t = zero();
    for (const d of p.days.slice(0, upTo + 1)) { t.tokens += d.tokens; t.input += d.input; t.output += d.output; t.requests += d.requests; t.actions += d.actions; t.background += d.background; }
    return t;
  }, [weeks, selected, partial]);
  const versus = partial ? 'vs same days last week' : 'vs week before';
  const maxWeek = Math.max(1, ...weeks.map((w) => w.totals.tokens));
  const maxDay = Math.max(1, ...week.days.map((d) => d.tokens));
  const botName = (id: string | null) => (id ? allBots.find((b) => b.id === id)?.name ?? 'Removed Bot' : 'Account');

  const group = (key: (r: UsageRow) => string) => {
    const m = new Map<string, Totals>();
    for (const r of week.rows) { const k = key(r); const t = m.get(k) ?? zero(); add(t, r); m.set(k, t); }
    return [...m.entries()].sort((a, b) => b[1].tokens - a[1].tokens || b[1].actions - a[1].actions);
  };
  const byBot = group((r) => r.botId ?? '');
  const byModel = group((r) => (r.kind === 'tool' ? '' : r.model)).filter(([k]) => k);

  const change = (cur: number, before: number | undefined) => {
    if (before === undefined) return null;
    if (!before) return cur ? <span className="usage-delta">{partial ? "none the same days last week" : "none the week before"}</span> : null;
    const pct = Math.round(((cur - before) / before) * 100);
    return <span className={`usage-delta ${pct > 0 ? 'is-up' : pct < 0 ? 'is-down' : ''}`}>{pct > 0 ? '▲' : pct < 0 ? '▼' : ''} {Math.abs(pct)}% {versus}</span>;
  };

  return (
    <>
      <div className="app-settings__head">
        <h1>Usage</h1>
        <p>How much your Bots used, week by week (Monday to Sunday). Tokens are counted as your AI provider reports them; for what you’re billed, check your provider’s dashboard.</p>
      </div>
      {error && <div className="cfg-error">{error}</div>}

      <section className="cfg-section">
        <div className="cfg-section__label">Last {WEEKS} weeks</div>
        <div className="usage-weeks" role="listbox" aria-label="Weeks">
          {weeks.map((w, i) => (
            <button
              key={i}
              type="button"
              role="option"
              aria-selected={i === selected}
              className={`usage-week ${i === selected ? 'is-selected' : ''}`}
              onClick={() => setSelected(i)}
              title={`${weekLabel(w.monday)}: ${fmtFull(w.totals.tokens)} tokens`}
            >
              <span className="usage-week__bar"><span style={{ height: `${Math.max(w.totals.tokens ? 4 : 0, (w.totals.tokens / maxWeek) * 100)}%` }} /></span>
              <span className="usage-week__label">{i === WEEKS - 1 ? 'This wk' : w.monday.toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' })}</span>
            </button>
          ))}
        </div>
      </section>

      <section className="cfg-section">
        <div className="cfg-section__label">{selected === WEEKS - 1 ? 'This week' : 'Week'} · {weekLabel(week.monday)}</div>
        {rows === null ? <div className="cfg-empty">Loading…</div> : (
          <>
            <div className="usage-stats">
              <div className="usage-stat">
                <div className="usage-stat__label">Tokens</div>
                <div className="usage-stat__value" title={fmtFull(week.totals.tokens)}>{fmt(week.totals.tokens)}</div>
                <div className="usage-stat__sub">{fmt(week.totals.input)} in · {fmt(week.totals.output)} out</div>
                {change(week.totals.tokens, prev?.tokens)}
              </div>
              <div className="usage-stat">
                <div className="usage-stat__label">AI requests</div>
                <div className="usage-stat__value">{fmtFull(week.totals.requests)}</div>
                <div className="usage-stat__sub">{week.totals.background ? `${fmt(week.totals.background)} tokens on memory and summaries` : 'Replies and steps of work'}</div>
                {change(week.totals.requests, prev?.requests)}
              </div>
              <div className="usage-stat">
                <div className="usage-stat__label">Actions</div>
                <div className="usage-stat__value">{fmtFull(week.totals.actions)}</div>
                <div className="usage-stat__sub">Clicks, searches, app and shell steps</div>
                {change(week.totals.actions, prev?.actions)}
              </div>
            </div>

            <div className="usage-days" aria-label="Tokens per day">
              {week.days.map((d, i) => {
                const date = addDays(week.monday, i);
                const future = date.getTime() > Date.now();
                return (
                  <div key={i} className={`usage-day ${future ? 'is-future' : ''} ${ymd(date) === ymd(new Date()) ? 'is-today' : ''}`} title={`${date.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' })}: ${fmtFull(d.tokens)} tokens, ${d.requests} requests, ${d.actions} actions`}>
                    <span className="usage-day__value">{d.tokens ? fmt(d.tokens) : ''}</span>
                    <span className="usage-day__bar"><span style={{ height: `${Math.max(d.tokens ? 4 : 0, (d.tokens / maxDay) * 100)}%` }} /></span>
                    <span className="usage-day__label">{date.toLocaleDateString(undefined, { weekday: 'short' })}</span>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </section>

      {rows !== null && (
        <section className="cfg-section">
          {week.rows.length === 0 ? (
            <div className="cfg-empty">No usage this week.</div>
          ) : (
            <div className="usage-tables">
              <UsageTable title="By Bot" rows={byBot.map(([k, t]) => [botName(k || null), t])} total={week.totals.tokens} />
              {byModel.length > 0 && <UsageTable title="By model" rows={byModel} total={week.totals.tokens} actions={false} />}
            </div>
          )}
        </section>
      )}
    </>
  );
}

function UsageTable({ title, rows, total, actions = true }: { title: string; rows: [string, Totals][]; total: number; actions?: boolean }) {
  return (
    <div>
      <div className="cfg-section__label">{title}</div>
      <div className={`cfg-card usage-table ${actions ? '' : 'usage-table--no-actions'}`}>
        <div className="usage-table__row usage-table__head"><span>Name</span><span>Tokens</span><span>Requests</span>{actions && <span>Actions</span>}</div>
        {rows.map(([name, t]) => (
          <div key={name} className="usage-table__row">
            <span className="usage-table__name">
              <span className="usage-table__text" title={name}>{name}</span>
              <span className="usage-table__share"><span style={{ width: `${total ? (t.tokens / total) * 100 : 0}%` }} /></span>
            </span>
            <span title={fmtFull(t.tokens)}>{fmt(t.tokens)}</span>
            <span>{fmtFull(t.requests)}</span>
            {actions && <span>{t.actions ? fmtFull(t.actions) : '–'}</span>}
          </div>
        ))}
      </div>
    </div>
  );
}
