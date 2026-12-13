import { useEffect, useState } from 'react';
import { isFreeTextOption } from '@shared/questions';
import type { CardBody, Row } from '@shared/types';
import { api, openPopup } from '../../lib/api';
import { useStore } from '../../store';
import { Icon } from '../Icon';
import { ToolkitLogo } from '../ToolkitLogo';
import { BotAvatarFor } from '../../avatar/BotAvatar';
import { useConfigUI } from '../../configStore';

type Card<K extends CardBody['card']> = Extract<CardBody, { card: K }>;

function useBusy() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key); setError(null);
    try { await fn(); } catch (e) { setError((e as Error).message || 'Something went wrong'); } finally { setBusy(null); }
  };
  return { busy, error, run };
}

const prettyTool = (s: string) => s.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
const KNOWN: Record<string, string> = { github: 'GitHub', gitlab: 'GitLab', hubspot: 'HubSpot', linkedin: 'LinkedIn', youtube: 'YouTube', clickup: 'ClickUp', googledocs: 'Google Docs', googledrive: 'Google Drive', googlesheets: 'Google Sheets', googlecalendar: 'Google Calendar', googletasks: 'Google Tasks', googlemeet: 'Google Meet' };
/** "googlecalendar" → "Google Calendar", "slack" → "Slack". */
export const humanizeToolkit = (slug: string) => KNOWN[slug.toLowerCase()] ?? slug.replace(/^(google|microsoft)(?=\w)/i, '$1 ').replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

// ---------------- approval ----------------

const APPROVAL_OUTCOME: Record<string, string> = { allowed: 'Allowed once', always: 'Always allowed', denied: 'Not allowed', expired: 'Expired' };

export function ApprovalCard({ body }: { body: Card<'approval'> }) {
  const { busy, error, run } = useBusy();
  const pending = body.status === 'pending';
  const decide = (d: 'allow' | 'always' | 'deny') => run(d, () => api.approve(body.approvalId, d));
  const name = body.toolkit ? humanizeToolkit(body.toolkit) : prettyTool(body.tool);
  return (
    <div className={`card approval-card${pending ? '' : ' is-resolved'}`}>
      <div className="card__head">
        <ToolkitLogo name={name} logo={body.toolkit ? `https://logos.composio.dev/api/${body.toolkit.toLowerCase()}` : undefined} size={44} />
        <div className="card__titles">
          <div className="card__title">{body.title}</div>
          <div className="card__sub">{name}</div>
        </div>
      </div>
      {body.detail && <div className="card__body">{body.detail}</div>}
      {pending ? (
        <>
          <div className="card__actions">
            <button type="button" className="btn btn--secondary" disabled={!!busy} onClick={() => decide('deny')}>Don't allow</button>
            <button type="button" className="btn btn--secondary" disabled={!!busy} onClick={() => decide('always')}>Always allow</button>
            <button type="button" className="btn btn--primary" disabled={!!busy} onClick={() => decide('allow')}>Allow</button>
          </div>
          {error && <div className="card__error">{error}</div>}
        </>
      ) : (
        <div className={`card__outcome is-${body.status}`}>
          <Icon name={body.status === 'denied' || body.status === 'expired' ? 'close' : 'check'} size={12} opacity={0.7} />
          {APPROVAL_OUTCOME[body.status] ?? body.status}
        </div>
      )}
    </div>
  );
}

// ---------------- question ----------------

export function QuestionCard({ row, body }: { row: Row; body: Card<'question'> }) {
  const { busy, error, run } = useBusy();
  const pending = body.status === 'pending';
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const choices = body.options.map((opt, i) => ({ opt, i })).filter(({ opt }) => !isFreeTextOption(opt));
  const fields = [
    ...(body.fields ?? []),
    ...body.options.filter(isFreeTextOption).map((label) => ({ label, placeholder: 'Type your answer' })),
  ].slice(0, 4);
  const [values, setValues] = useState<string[]>(() => fields.map(() => ''));
  const freeLabels = new Set(body.options.filter(isFreeTextOption));
  const hint = !pending
    ? (body.status === 'dismissed' ? 'Skipped' : 'Answered')
    : fields.length && choices.length
      ? 'Pick an option, or type your answer'
      : fields.length
        ? 'Type your answer'
        : 'Pick an option or reply in your own words';

  const submitFields = () => {
    const filled = fields.map((f, i) => ({ f, v: (values[i] ?? '').trim() })).filter((x) => x.v);
    if (!filled.length) return;
    const answer = filled.length === 1 && freeLabels.has(filled[0].f.label)
      ? filled[0].v
      : filled.map((x) => `${x.f.label}: ${x.v}`).join('\n');
    return run('fields', () => api.answer(row.botId, row.seq, answer));
  };

  /** A picked option also carries what was typed in the labeled fields (e.g. Notes), so nothing typed is lost. */
  const pickOption = (opt: string, i: number) => {
    const extras = fields
      .map((f, n) => ({ f, v: (values[n] ?? '').trim() }))
      .filter((x) => x.v && !freeLabels.has(x.f.label))
      .map((x) => `${x.f.label}: ${x.v}`);
    return run(String(i), () => api.answer(row.botId, row.seq, extras.length ? `${opt}\n${extras.join('\n')}` : opt));
  };

  const pickedOption = body.answer ? choices.find(({ opt }) => body.answer === opt || body.answer!.startsWith(`${opt}\n`))?.opt : undefined;
  const typedAnswer = !body.answer ? '' : pickedOption ? body.answer.slice(pickedOption.length).trim() : body.answer;

  return (
    <div className={`card question-card${pending ? '' : ' is-resolved'}`}>
      <div className="question-card__head">
        <div className="question-card__q">{body.question}</div>
        <div className="question-card__hint">{hint}</div>
      </div>
      {(choices.length > 0 || pending && fields.length > 0 || typedAnswer) && (
        <div className="question-card__options">
          {choices.map(({ opt, i }) => {
            const chosen = pickedOption === opt;
            return (
              <button
                key={i}
                type="button"
                className={`question-option${chosen ? ' is-chosen' : ''}`}
                disabled={!pending || !!busy}
                onClick={() => void pickOption(opt, i)}
              >
                <span className="question-option__key">{letters[i] ?? i + 1}</span>
                <span className="question-option__label">{opt}</span>
                {chosen && <Icon name="check" size={12} opacity={0.6} style={{ marginLeft: 'auto', marginTop: 6 }} />}
              </button>
            );
          })}
          {pending && fields.map((field, i) => {
            const letter = body.options.findIndex((o) => o === field.label);
            return (
              <label key={`${field.label}-${i}`} className="question-field">
                {letter >= 0 ? (
                  <span className="question-option__key">{letters[letter] ?? letter + 1}</span>
                ) : (
                  <span className="question-field__label">{field.label}</span>
                )}
                <input
                  className="question-field__input"
                  value={values[i] ?? ''}
                  placeholder={field.placeholder || field.label}
                  disabled={!!busy}
                  aria-label={field.label}
                  onChange={(e) => setValues((prev) => prev.map((v, n) => (n === i ? e.target.value : v)))}
                  onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void submitFields(); } }}
                />
              </label>
            );
          })}
          {!pending && typedAnswer && <div className="question-card__typed">{typedAnswer}</div>}
        </div>
      )}
      {pending && (
        <div className="question-card__foot">
          {fields.length > 0 && (
            <button type="button" className="btn btn--primary btn--sm" disabled={!!busy || values.every((v) => !v.trim())} onClick={() => void submitFields()}>Send</button>
          )}
          <button type="button" className="link-btn" disabled={!!busy} onClick={() => run('dismiss', () => api.dismiss(row.botId, row.seq))}>Skip</button>
        </div>
      )}
      {error && <div className="card__error">{error}</div>}
    </div>
  );
}

// ---------------- connect ----------------

export function ConnectCard({ row, body }: { row: Row; body: Card<'connect'> }) {
  const { busy, error, run } = useBusy();
  const [waiting, setWaiting] = useState(false);
  const connectionsVersion = useStore((s) => s.connectionsVersion);
  const pending = body.status === 'pending';

  // Leave the "waiting" state once the server reports a connection change or the card resolves.
  useEffect(() => { setWaiting(false); }, [connectionsVersion, body.status]);

  const connect = () => run('connect', async () => {
    const popup = openPopup('about:blank');
    try {
      const { redirectUrl } = await api.connect(body.toolkit, row.botId, row.seq);
      if (popup) popup.location.href = redirectUrl; else window.open(redirectUrl, '_blank');
      setWaiting(true);
    } catch (e) { popup?.close(); throw e; }
  });

  return (
    <div className={`card connect-card${pending ? '' : ' is-resolved'}`}>
      <div className="card__head">
        <ToolkitLogo name={body.toolkitName} logo={body.logo} size={44} />
        <div className="card__titles">
          <div className="card__title">Connect {body.toolkitName}</div>
          <div className="card__sub">{body.reason}</div>
        </div>
      </div>
      {pending ? (
        <>
          <div className="card__actions">
            <button type="button" className="btn btn--secondary" disabled={!!busy} onClick={() => run('skip', () => api.dismiss(row.botId, row.seq))}>Skip</button>
            <button type="button" className="btn btn--primary" disabled={!!busy} onClick={connect}>{waiting ? 'Waiting for sign-in…' : 'Connect'}</button>
          </div>
          {error && <div className="card__error">{error}</div>}
        </>
      ) : (
        <div className={`card__outcome is-${body.status}`}>
          <Icon name={body.status === 'connected' ? 'check' : 'close'} size={12} opacity={0.7} />
          {body.status === 'connected' ? `${body.toolkitName} connected` : 'Skipped'}
        </div>
      )}
    </div>
  );
}

// ---------------- draft (screen 02) ----------------

const CHANNEL_LABEL: Record<string, string> = { email: 'Email', slack: 'Slack', message: 'Chat' };

export function DraftCard({ body }: { body: Card<'draft'> }) {
  const { busy, error, run } = useBusy();
  const user = useStore((s) => s.user);
  const pending = body.status === 'pending';
  const [copied, setCopied] = useState(false);
  const copy = async () => { try { await navigator.clipboard.writeText(body.text); setCopied(true); setTimeout(() => setCopied(false), 1200); } catch { /* ignore */ } };
  const handle = user?.email ? `@${user.email.split('@')[0]}` : '';
  return (
    <div className={`card draft-card${pending ? '' : ' is-resolved'}`}>
      <div className="draft-card__head">
        <span className="draft-card__tile"><Icon name="chat_filled" size={18} color="#FFFFFF" /></span>
        <div className="draft-card__titles">
          <div className="draft-card__channel">{CHANNEL_LABEL[body.channel] ?? 'Message'}</div>
          <div className="draft-card__from">{handle}</div>
        </div>
        <button type="button" className="draft-card__copy" onClick={copy} aria-label="Copy draft" title={copied ? 'Copied' : 'Copy'}>
          <Icon name={copied ? 'check' : 'copy'} size={12} opacity={0.66} />
        </button>
      </div>
      <div className="draft-card__content">
        <div className="draft-card__to">
          <span className="draft-card__to-label">To</span>
          <span className="draft-card__to-avatar">{(body.to.trim()[0] ?? '?').toUpperCase()}</span>
          <span className="draft-card__to-name">{body.to}</span>
        </div>
        {body.subject && <div className="draft-card__subject">{body.subject}</div>}
        <div className="draft-card__text">{body.text}</div>
      </div>
      {pending ? (
        <div className="draft-card__actions">
          <button type="button" className="btn btn--secondary btn--grow" disabled={!!busy} onClick={() => run('discard', () => api.approve(body.approvalId, 'deny'))}>Discard</button>
          <button type="button" className="btn btn--primary btn--grow" disabled={!!busy} onClick={() => run('send', () => api.approve(body.approvalId, 'allow'))}>Send</button>
        </div>
      ) : (
        <div className={`card__outcome is-${body.status}`} style={{ padding: '0 16px 16px' }}>
          <Icon name={body.status === 'sent' ? 'check' : 'close'} size={12} opacity={0.7} />
          {body.status === 'sent' ? 'Sent' : 'Discarded'}
        </div>
      )}
      {error && <div className="card__error" style={{ padding: '0 16px 12px' }}>{error}</div>}
    </div>
  );
}

export function CardRow({ row }: { row: Row }) {
  const b = row.body;
  if (b.type !== 'card') return null;
  switch (b.card) {
    case 'approval': return <ApprovalCard body={b} />;
    case 'question': return <QuestionCard row={row} body={b} />;
    case 'connect': return <ConnectCard row={row} body={b} />;
    case 'draft': return <DraftCard body={b} />;
    case 'bot': return <BotCard body={b} />;
    default: return null;
  }
}

/** A Bot this Bot created or changed, with a way to open it. */
export function BotCard({ body }: { body: Card<'bot'> }) {
  const bot = useStore((s) => s.bots.find((b) => b.id === body.botId));
  const name = bot?.name ?? body.name;
  const job = bot?.label ?? body.label;
  const created = body.action === 'created';
  return (
    <div className="card bot-card">
      <div className="card__head">
        {bot ? <BotAvatarFor bot={bot} size={40} /> : <span className="bot-card__gone" aria-hidden />}
        <div className="card__titles">
          <div className="bot-card__kicker">{created ? 'New Bot' : 'Bot updated'}</div>
          <div className="card__title">{name}{job ? <span className="bot-card__job"> · {job}</span> : null}</div>
        </div>
      </div>
      {created && (bot?.description ?? body.description) && <div className="card__body bot-card__desc">{bot?.description ?? body.description}</div>}
      {!created && body.changed?.length ? <div className="card__body bot-card__desc">Changed: {body.changed.join(', ')}</div> : null}
      {body.skills && body.skills.length > 0 && (
        <div className="bot-card__skills">{body.skills.map((s) => <span key={s} className="bot-card__skill">{s}</span>)}</div>
      )}
      {bot ? (
        <div className="card__actions">
          <button type="button" className="btn btn--secondary" onClick={() => useConfigUI.getState().openBotSettings(bot.id)}>Settings</button>
          <button type="button" className="btn btn--primary" onClick={() => useStore.getState().selectBot(bot.id)}>Open chat</button>
        </div>
      ) : (
        <div className="card__outcome">This Bot was removed.</div>
      )}
    </div>
  );
}
