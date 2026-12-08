import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AttachmentRef, Bot, LiveState, MessageBody, Reaction, Row, ToolCallBody } from '@shared/types';
import { api } from '../lib/api';
import { useEmojiPrefs } from '../lib/emojiPrefs';
import { firstEmoji } from '@shared/emoji';
import { BotAvatar, BotAvatarFor } from '../avatar/BotAvatar';
import { clock, dividerLabel } from '../lib/time';
import { useStore } from '../store';
import { ActivityLine } from './ActivityLine';
import { CardRow } from './cards/Cards';
import { Icon } from './Icon';
import { Markdown } from './Markdown';
import { jumpToMessage, useReply } from '../lib/reply';

type Item =
  | { kind: 'divider'; key: string; ts: number }
  | { kind: 'group'; key: string; side: 'left' | 'right'; from?: MessageBody['from']; rows: Row[] }
  | { kind: 'steps'; key: string; rows: Row[] }
  | { kind: 'row'; key: string; row: Row };

const DIVIDER_GAP = 60 * 60 * 1000;
const GROUP_GAP = 5 * 60 * 1000;

/** Turns rows into render items: date dividers, grouped bubbles, collapsed tool-call steps, cards, events. */
function buildItems(rows: Row[]): Item[] {
  const items: Item[] = [];
  let prevTs = 0;
  for (const row of rows) {
    if (!prevTs || row.createdAt - prevTs > DIVIDER_GAP) items.push({ kind: 'divider', key: `d${row.seq}`, ts: row.createdAt });
    prevTs = row.createdAt;
    const last = items[items.length - 1];
    const b = row.body;
    if (b.type === 'tool-call') {
      if (b.name === 'react') continue; // the reaction itself shows on the message
      if (last?.kind === 'steps') last.rows.push(row);
      else items.push({ kind: 'steps', key: `s${row.seq}`, rows: [row] });
      continue;
    }
    if (b.type === 'message') {
      if (!b.text && !b.streaming && !b.attachments?.length) continue;
      const side = b.role === 'user' && (!b.from || b.from.kind === 'voice') ? 'right' : 'left';
      const sender = b.from ? `${b.from.kind}:${b.from.id}` : b.role;
      const lastRow = last?.kind === 'group' ? last.rows[last.rows.length - 1] : null;
      const lastBody = lastRow?.body as MessageBody | undefined;
      const lastSender = lastBody ? (lastBody.from ? `${lastBody.from.kind}:${lastBody.from.id}` : lastBody.role) : null;
      if (last?.kind === 'group' && lastSender === sender && row.createdAt - lastRow!.createdAt < GROUP_GAP) last.rows.push(row);
      else items.push({ kind: 'group', key: `g${row.seq}`, side, from: b.from, rows: [row] });
      continue;
    }
    items.push({ kind: 'row', key: `r${row.seq}`, row });
  }
  return items;
}

function cornerClass(i: number, n: number) {
  if (n < 2) return '';
  if (i === 0) return ' is-first';
  if (i === n - 1) return ' is-last';
  return ' is-mid';
}

function fileSize(n: number) {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function Attachments({ items }: { items: AttachmentRef[] }) {
  const images = items.filter((a) => /^image\/(png|jpe?g|gif|webp)$/.test(a.mime));
  const files = items.filter((a) => !images.includes(a));
  return (
    <div className="bubble__files">
      {images.length > 0 && (
        <div className="bubble__images">
          {images.map((a) => (
            <a key={a.id} href={`/api/attachments/${a.id}`} target="_blank" rel="noreferrer" title={a.name}>
              <img src={`/api/attachments/${a.id}`} alt={a.name} loading="lazy" />
            </a>
          ))}
        </div>
      )}
      {files.map((a) => (
        <a key={a.id} className="file-chip" href={`/api/attachments/${a.id}?download`} title={`Download ${a.name}`}>
          <Icon name="file" size={14} opacity={0.66} />
          <span className="file-chip__name">{a.name}</span>
          <span className="file-chip__size">{fileSize(a.size)}</span>
        </a>
      ))}
    </div>
  );
}

const Bubble = memo(function Bubble({ row, side, pos, botId, botName }: { row: Row; side: 'left' | 'right'; pos: string; botId: string; botName: string }) {
  const b = row.body as MessageBody;
  const canReply = !b.streaming && !!(b.text || b.attachments?.length);
  const reply = () => {
    const full = (b.text || (b.attachments ?? []).map((a) => a.name).join(', ')).trim();
    const name = b.from?.name ?? (b.role === 'assistant' ? botName : 'You');
    useReply.getState().set(botId, { seq: row.seq, role: b.role, name, text: full.length > 600 ? `${full.slice(0, 600).trimEnd()}…` : full });
    window.dispatchEvent(new CustomEvent('composer-focus'));
  };
  const [picking, setPicking] = useState(false);
  const react = (emoji: string) => {
    setPicking(false);
    api.react(botId, row.seq, emoji).catch(() => {});
  };
  return (
    <div className={`bubble-wrap is-${side}`} id={`msg-${row.seq}`}>
      <div className="bubble-col">
      <div className={`bubble is-${side === 'right' ? 'user' : 'agent'}${pos}${b.streaming ? ' is-streaming' : ''}`}>
        {b.replyTo && (
          <button type="button" className="bubble__quote" title="Show the message this replies to" onClick={() => jumpToMessage(b.replyTo!.seq)}>
            <span className="bubble__quote-name">{b.replyTo.name}</span>
            <span className="bubble__quote-text">{b.replyTo.text}</span>
          </button>
        )}
        {b.attachments && b.attachments.length > 0 && <Attachments items={b.attachments} />}
        {b.text ? (side === 'right' ? <div className="bubble__plain"><WithSecrets text={b.text} /></div> : <Markdown text={b.text.replace(/\[secret ([A-Z0-9_]+)\]/g, '`🔒 $1`')} />) : !b.attachments?.length && <Markdown text=" " />}
        {b.citations && b.citations.length > 0 && (
          <div className="bubble__cites">
            {b.citations.filter((c) => /^https?:\/\//i.test(c.url)).slice(0, 6).map((c, i) => {
              let host = c.url;
              try { host = new URL(c.url).hostname.replace(/^www\./, ''); } catch { /* keep */ }
              return <a key={i} className="cite-chip" href={c.url} target="_blank" rel="noreferrer noopener" title={c.title ?? c.url}>{host}</a>;
            })}
          </div>
        )}
      </div>
      {b.hidden && b.hidden.length > 0 && (
        <div className="bubble__private" title={`Saved as ${b.hidden.map((h) => h.name).join(', ')}. Bots use them by name and never see the values. Manage them in the Bot's settings under Keys.`}>
          <Icon name="lock" size={12} /> Kept private from the AI: {[...new Set(b.hidden.map((h) => h.label))].join(', ')}
        </div>
      )}
      {b.reactions && b.reactions.length > 0 && <Reactions list={b.reactions} onToggle={react} />}
      </div>
      <span className="bubble__meta">
        {canReply && (
          <span className="react-anchor">
            <button type="button" className="bubble__reply" onClick={() => setPicking(!picking)} aria-label="React to this message" aria-expanded={picking} title="React">
              <Icon name="react" size={14} />
            </button>
            {picking && <EmojiPicker mine={(b.reactions ?? []).filter((r) => r.by === 'user').map((r) => r.emoji)} onPick={react} onClose={() => setPicking(false)} />}
          </span>
        )}
        {canReply && (
          <button type="button" className="bubble__reply" onClick={reply} aria-label="Reply to this message" title="Reply">
            <Icon name="reply" size={14} />
          </button>
        )}
        <span className="bubble__time">{clock(row.createdAt)}</span>
      </span>
    </div>
  );
});

/** Plain text with each "[secret NAME]" shown as a lock pill. */
function WithSecrets({ text }: { text: string }) {
  const parts = text.split(/\[secret ([A-Z0-9_]+)\]/);
  if (parts.length === 1) return <>{text}</>;
  return <>{parts.map((p, i) => (i % 2 ? <span key={i} className="secret-pill" title={`Kept private as ${p}`}><Icon name="lock" size={11} />{p}</span> : p))}</>;
}

const QUICK = ['👍', '❤️', '😂', '🎉', '😮', '😢', '🙏', '🔥', '👀', '✅', '💯', '👏'];

/** More emoji to choose from when adding one to the picker. */
const MORE = [
  '😀', '😁', '😅', '🤣', '😊', '😇', '🙂', '😉', '😍', '🥰', '😘', '😎', '🤩', '🥳', '🤔', '🤨',
  '😐', '🙄', '😬', '😴', '😭', '😡', '🤯', '🥺', '😱', '🤗', '🫡', '🤝', '👌', '✌️', '🤞', '💪',
  '🙌', '👋', '👎', '💔', '💖', '⭐', '✨', '⚡', '🌟', '🎯', '🏆', '🚀', '💡', '📌', '📝', '⏰',
  '❌', '⚠️', '❓', '❗', '💸', '☕', '🍕', '🎂', '🌈', '☀️', '🐐', '🫶', '🤙', '💀',
];

/** The reaction picker: common emoji plus any you added, and a "+" to add more. Closes on Esc or a click elsewhere. */
function EmojiPicker({ mine, onPick, onClose }: { mine: string[]; onPick: (e: string) => void; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const custom = useEmojiPrefs((s) => s.custom);
  const [adding, setAdding] = useState(false);
  useEffect(() => {
    const down = (e: MouseEvent) => { if (!ref.current?.parentElement?.contains(e.target as Node)) close.current(); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') close.current(); };
    document.addEventListener('mousedown', down);
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', down); document.removeEventListener('keydown', key); };
  }, []);
  useEffect(() => { if (!adding) ref.current?.querySelector<HTMLButtonElement>('.emoji-picker__item')?.focus(); }, [adding]);

  const options = [...QUICK, ...custom.filter((e) => !QUICK.includes(e))];
  const item = (e: string, extra?: string) => (
    <button key={e} type="button" role="menuitemcheckbox" aria-checked={mine.includes(e)} className={`emoji-picker__item${mine.includes(e) ? ' is-mine' : ''}${extra ?? ''}`}
      onClick={() => onPick(e)} aria-label={mine.includes(e) ? `Remove your ${e} reaction` : `React with ${e}`} title={mine.includes(e) ? 'Click to remove' : undefined}>{e}</button>
  );
  return (
    <div ref={ref} className={`emoji-picker${adding ? ' is-adding' : ''}`} role="menu" aria-label="Pick a reaction">
      {adding ? (
        <AddEmoji
          custom={custom}
          onBack={() => setAdding(false)}
          onAdd={(e) => { if (!QUICK.includes(e)) useEmojiPrefs.getState().add(e); onPick(e); }}
        />
      ) : (
        <>
          {options.map((e) => item(e, custom.includes(e) && !QUICK.includes(e) ? ' is-custom' : ''))}
          <button type="button" className="emoji-picker__item emoji-picker__add" onClick={() => setAdding(true)} aria-label="Add an emoji to these options" title="Add an emoji">
            <Icon name="plus" size={16} />
          </button>
        </>
      )}
    </div>
  );
}

/** Pick from more emoji or type/paste any emoji; it joins your picker options. Your added ones can be removed here. */
function AddEmoji({ custom, onAdd, onBack }: { custom: string[]; onAdd: (e: string) => void; onBack: () => void }) {
  const [text, setText] = useState('');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  const typed = firstEmoji(text);
  const remove = useEmojiPrefs((s) => s.remove);
  return (
    <div className="emoji-add">
      <div className="emoji-add__head">
        <button type="button" className="emoji-add__back" onClick={onBack} aria-label="Back to reactions" title="Back"><Icon name="chev_left" size={14} /></button>
        <span className="emoji-add__title">Add an emoji</span>
      </div>
      <form className="emoji-add__form" onSubmit={(e) => { e.preventDefault(); if (typed) onAdd(typed); }}>
        <input ref={input} className="emoji-add__input" value={text} onChange={(e) => setText(e.target.value)} placeholder="Type or paste any emoji" aria-label="Type or paste an emoji"
          onKeyDown={(e) => { if (e.key === 'Escape' && text) { e.stopPropagation(); e.nativeEvent.stopImmediatePropagation(); setText(''); } }} />
        <button type="submit" className="emoji-add__go" disabled={!typed} title={typed ? `Add ${typed} and react` : 'Type or paste an emoji first'}>{typed ? `Add ${typed}` : 'Add'}</button>
      </form>
      <div className="emoji-add__hint">Tip: press {navigator.platform.startsWith('Mac') ? 'Ctrl + Cmd + Space' : 'Win + .'} to open your emoji keyboard.</div>
      <div className="emoji-add__grid">
        {MORE.map((e) => (
          <button key={e} type="button" className="emoji-picker__item" onClick={() => onAdd(e)} aria-label={`Add ${e} and react`}>{e}</button>
        ))}
      </div>
      {custom.length > 0 && (
        <>
          <div className="emoji-add__label">Your added emoji</div>
          <div className="emoji-add__mine">
            {custom.map((e) => (
              <span key={e} className="emoji-add__chip">
                {e}
                <button type="button" onClick={() => remove(e)} aria-label={`Remove ${e} from your options`} title="Remove from options"><Icon name="close" size={10} /></button>
              </span>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

/** Reactions under a message, one chip per emoji. Clicking a chip adds or removes yours. */
function Reactions({ list, onToggle }: { list: Reaction[]; onToggle: (e: string) => void }) {
  const groups = new Map<string, Reaction[]>();
  for (const r of list) groups.set(r.emoji, [...(groups.get(r.emoji) ?? []), r]);
  return (
    <div className="reacts">
      {[...groups].map(([emoji, rs]) => {
        const mine = rs.some((r) => r.by === 'user');
        return (
          <button key={emoji} type="button" className={`react-chip${mine ? ' is-mine' : ''}`} onClick={() => onToggle(emoji)}
            title={`${rs.map((r) => r.name).join(', ')} reacted ${emoji}`} aria-pressed={mine}>
            <span className="react-chip__emoji">{emoji}</span>
            {rs.length > 1 && <span className="react-chip__n">{rs.length}</span>}
          </button>
        );
      })}
    </div>
  );
}

function SenderLabel({ from }: { from: NonNullable<MessageBody['from']> }) {
  const bot = useStore((s) => (from.kind === 'bot' ? s.bots.find((b) => b.id === from.id) : undefined));
  return (
    <div className="sender-label">
      {bot ? <BotAvatarFor bot={bot} size={16} /> : from.kind === 'routine' ? <Icon name="clock" size={12} opacity={0.56} /> : from.kind === 'voice' ? <Icon name="voice_a" size={12} opacity={0.56} /> : <BotAvatar shape="blob" color="gray" size={16} />}
      <span>{from.kind === 'routine' ? `Routine · ${from.name}` : from.kind === 'voice' ? 'Asked on a voice call' : `From ${from.name}`}</span>
    </div>
  );
}

function Steps({ rows, hideRunning }: { rows: Row[]; hideRunning: boolean }) {
  const [open, setOpen] = useState(false);
  const calls = rows.map((r) => r.body as ToolCallBody);
  const visible = hideRunning ? calls.filter((c) => c.status !== 'running') : calls;
  if (!visible.length) return null;
  const n = visible.length;
  return (
    <div className={`steps${open ? ' is-open' : ''}`}>
      <button type="button" className="steps__toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
        {n} {n === 1 ? 'step' : 'steps'}
        <Icon name="chev_down" size={10} opacity={0.66} className="steps__chev" />
      </button>
      {open && (
        <ul className="steps__list">
          {visible.map((c) => (
            <li key={c.callId} className={`step is-${c.status}`}>
              <span className="step__dot" />
              <span className="step__label">{c.label}</span>
              {c.summary && <span className="step__summary">{c.summary}</span>}
              {c.status === 'error' && <span className="step__summary">Failed</span>}
              {c.status === 'denied' && <span className="step__summary">Not allowed</span>}
              {c.screenshot && <img className="step__shot" src={c.screenshot} alt="" />}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function SystemRow({ row }: { row: Row }) {
  const b = row.body;
  if (b.type === 'event') return <div className="system-event">{b.text}</div>;
  if (b.type === 'notice') return <div className={`notice is-${b.tone ?? 'info'}`}>{b.text}</div>;
  if (b.type === 'card') return <CardRow row={row} />;
  return null;
}

interface Props { bot: Bot; rows: Row[]; live: LiveState | undefined; loaded: boolean }

export function Transcript({ bot, rows, live, loaded }: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const items = useMemo(() => buildItems(rows), [rows]);

  const running = !!live?.isRunning;
  const waiting = !running && (!!live?.awaiting || live?.activity?.kind === 'waiting_for_you');
  const last = rows[rows.length - 1];
  const streamingNow = last?.body.type === 'message' && last.body.role === 'assistant' && !!last.body.streaming;
  const showActivity = (running && !streamingNow) || waiting;

  // Keep pinned to the bottom while new content arrives, unless the user scrolled up.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  });
  // Jump to bottom when switching bots.
  useLayoutEffect(() => {
    stick.current = true;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [bot.id]);

  const onScroll = () => {
    const el = scrollRef.current!;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    stick.current = dist < 40;
    setShowJump(dist > 200);
  };

  const jump = () => {
    const el = scrollRef.current!;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  return (
    <div className="transcript-wrap">
    <div className="transcript" ref={scrollRef} onScroll={onScroll}>
      <div className="transcript__col">
        {loaded && rows.length === 0 && <EmptyChat bot={bot} />}
        {items.map((it) => {
          switch (it.kind) {
            case 'divider':
              return <div key={it.key} className="divider">{dividerLabel(it.ts)}</div>;
            case 'steps':
              return <Steps key={it.key} rows={it.rows} hideRunning={running} />;
            case 'row':
              return <SystemRow key={it.key} row={it.row} />;
            case 'group':
              return (
                <div key={it.key} className={`group is-${it.side}`}>
                  {it.from && <SenderLabel from={it.from} />}
                  {it.rows.map((r, i) => (
                    <Fragment key={r.seq}><Bubble row={r} side={it.side} pos={cornerClass(i, it.rows.length)} botId={bot.id} botName={bot.name} /></Fragment>
                  ))}
                </div>
              );
          }
        })}
        {showActivity && live && <ActivityLine bot={bot} live={live} rows={rows} />}
      </div>
    </div>
      {showJump && (
        <button type="button" className="jump-btn" onClick={jump} aria-label="Scroll to bottom">
          <Icon name="arrow_down" size={16} />
        </button>
      )}
    </div>
  );
}

function EmptyChat({ bot }: { bot: Bot }) {
  return (
    <div className="empty-chat">
      <BotAvatarFor bot={bot} size={72} />
      <div className="empty-chat__title">{bot.name}</div>
      <div className="empty-chat__sub">{bot.description || (bot.mode === 'teammate' ? 'A Bot for the whole team. Hand it a task and it will see it through.' : 'Your personal assistant. Hand it a task and it will see it through.')}</div>
    </div>
  );
}
