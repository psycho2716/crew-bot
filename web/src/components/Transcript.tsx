import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AttachmentRef, Bot, LiveState, MessageBody, Reaction, Row } from '@shared/types';
import { api } from '../lib/api';
import { useEmojiPrefs } from '../lib/emojiPrefs';
import { firstEmoji } from '@shared/emoji';
import { BotAvatar, BotAvatarFor } from '../avatar/BotAvatar';
import { clock, dividerLabel } from '../lib/time';
import { useStore } from '../store';
import { ActivityLine } from './ActivityLine';
import { CardRow } from './cards/Cards';
import { SecretCard } from './cards/SecretCard';
import { Icon } from './Icon';
import { FileViewer } from './FileViewer';
import { Markdown } from './Markdown';
import { MentionInline } from './MentionText';
import { sentBlocks, sentOnly } from '../lib/botThread';
import { jumpToMessage, useReply } from '../lib/reply';
import { splitMarkdown } from '../lib/mdSegments';

type Item =
  | { kind: 'divider'; key: string; ts: number }
  | { kind: 'group'; key: string; side: 'left' | 'right'; from?: MessageBody['from']; rows: Row[] }
  | { kind: 'row'; key: string; row: Row };

const DIVIDER_GAP = 60 * 60 * 1000;
const GROUP_GAP = 5 * 60 * 1000;

/** Turns rows into render items: date dividers, grouped bubbles, cards, events. Tool steps stay out of the chat. */
function buildItems(rows: Row[]): Item[] {
  const items: Item[] = [];
  let prevTs = 0;
  for (const row of rows) {
    if (!prevTs || row.createdAt - prevTs > DIVIDER_GAP) items.push({ kind: 'divider', key: `d${row.seq}`, ts: row.createdAt });
    prevTs = row.createdAt;
    const last = items[items.length - 1];
    const b = row.body;
    if (b.type === 'tool-call') continue;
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

const isImage = (a: AttachmentRef) => /^image\/(png|jpe?g|gif|webp)$/.test(a.mime);

function Attachments({ items, className = 'bubble__files' }: { items: AttachmentRef[]; className?: string }) {
  const images = items.filter(isImage);
  const files = items.filter((a) => !images.includes(a));
  const [viewing, setViewing] = useState<AttachmentRef | null>(null);
  return (
    <div className={className}>
      {viewing && <FileViewer file={{ kind: 'sent', id: viewing.id, name: viewing.name, mime: viewing.mime, size: viewing.size }} onClose={() => setViewing(null)} />}
      {images.length > 0 && (
        <div className="bubble__images">
          {images.map((a) => (
            <button key={a.id} type="button" onClick={() => setViewing(a)} title={a.name} aria-label={`View ${a.name}`}>
              <img src={`/api/attachments/${a.id}`} alt={a.name} loading="lazy" />
            </button>
          ))}
        </div>
      )}
      {files.map((a) => (
        <button key={a.id} type="button" className="file-chip" onClick={() => setViewing(a)} title={`View ${a.name}`}>
          <Icon name="file" size={14} opacity={0.66} />
          <span className="file-chip__name">{a.name}</span>
          <span className="file-chip__size">{fileSize(a.size)}</span>
        </button>
      ))}
    </div>
  );
}

const Bubble = memo(function Bubble({ row, side, pos, botId, botName, quiet }: { row: Row; side: 'left' | 'right'; pos: string; botId: string; botName: string; quiet?: boolean }) {
  const b = row.body as MessageBody;
  if (b.role === 'assistant' && !b.from && b.text && !b.streaming && sentOnly(b.text)) return null;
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
  // Bot replies are laid out like chat apps do: prose runs together, each table in a wider bubble of its own.
  const agentText = side === 'left' && b.text ? b.text.replace(/\[secret ([A-Z0-9_]+)\]/g, '`🔒 $1`') : '';
  const segments = useMemo(() => (agentText ? splitMarkdown(agentText) : [{ kind: 'prose' as const, text: agentText }]), [agentText]);
  const firstTable = segments[0]?.kind === 'table';
  // Pictures sit under the message on their own, like in chat apps; other files stay in the bubble.
  const pictures = (b.attachments ?? []).filter(isImage);
  const files = (b.attachments ?? []).filter((a) => !isImage(a));
  const showBubble = !!(b.text || files.length || b.replyTo || b.citations?.length || !pictures.length);
  return (
    <div className={`bubble-wrap is-${side}`} id={`msg-${row.seq}`}>
      <div className="bubble-col">
      {showBubble && <div className={`bubble is-${side === 'right' ? 'user' : 'agent'}${pos}${b.streaming ? ' is-streaming' : ''}${firstTable ? ' is-table' : ''}`}>
        {b.replyTo && (
          <button type="button" className="bubble__quote" title="Show the message this replies to" onClick={() => jumpToMessage(b.replyTo!.seq)}>
            <span className="bubble__quote-name">{b.replyTo.name}</span>
            <span className="bubble__quote-text"><MentionInline text={b.replyTo.text} /></span>
          </button>
        )}
        {files.length > 0 && <Attachments items={files} />}
        {b.text ? (side === 'right' ? <div className="bubble__plain"><WithSecrets text={b.text} /></div> : <Markdown text={segments[0].text} />) : !files.length && <Markdown text=" " />}
        {b.citations && b.citations.length > 0 && (
          <div className="bubble__cites">
            {b.citations.filter((c) => /^https?:\/\//i.test(c.url)).slice(0, 6).map((c, i) => {
              let host = c.url;
              try { host = new URL(c.url).hostname.replace(/^www\./, ''); } catch { /* keep */ }
              return <a key={i} className="cite-chip" href={c.url} target="_blank" rel="noreferrer noopener" title={c.title ?? c.url}>{host}</a>;
            })}
          </div>
        )}
      </div>}
      {segments.slice(1).map((seg, i) => (
        <div key={i} className={`bubble is-agent is-more${seg.kind === 'table' ? ' is-table' : ''}${b.streaming ? ' is-streaming' : ''}`}>
          <Markdown text={seg.text} />
        </div>
      ))}
      {pictures.length > 0 && <Attachments items={pictures} className={`bubble-pictures is-${side}`} />}
      {b.hidden && b.hidden.length > 0 && (
        <div className="bubble__private" title={`Saved as ${b.hidden.map((h) => h.name).join(', ')}. Bots use them by name and never see the values. Manage them in the Bot's settings under Keys.`}>
          <Icon name="lock" size={12} /> Kept private from the AI: {[...new Set(b.hidden.map((h) => h.label))].join(', ')}
        </div>
      )}
      {b.reactions && b.reactions.length > 0 && <Reactions list={b.reactions} onToggle={react} />}
      </div>
      <span className="bubble__meta">
        {!quiet && canReply && (
          <span className="react-anchor">
            <button type="button" className="bubble__reply" onClick={() => setPicking(!picking)} aria-label="React to this message" aria-expanded={picking} title="React">
              <Icon name="react" size={14} />
            </button>
            {picking && <EmojiPicker mine={(b.reactions ?? []).filter((r) => r.by === 'user').map((r) => r.emoji)} onPick={react} onClose={() => setPicking(false)} />}
          </span>
        )}
        {!quiet && canReply && (
          <button type="button" className="bubble__reply" onClick={reply} aria-label="Reply to this message" title="Reply">
            <Icon name="reply" size={14} />
          </button>
        )}
        {b.speaker && b.speaker.status !== 'unknown' && (
          <span className={`bubble__voice is-${b.speaker.status}`} title={b.speaker.status === 'verified' ? 'Voice ID: this was your voice' : 'Voice ID: this voice was not recognised, so actions need your approval'}>
            {b.speaker.status === 'verified' ? 'Your voice' : 'Voice not recognised'}
          </span>
        )}
        <span className="bubble__time">{clock(row.createdAt)}</span>
      </span>
    </div>
  );
});

/** Plain text with each "[secret NAME]" shown as a lock pill. */
function WithSecrets({ text }: { text: string }) {
  const parts = text.split(/\[secret ([A-Z0-9_]+)\]/);
  if (parts.length === 1) return <MentionInline text={text} />;
  return <>{parts.map((p, i) => (i % 2 ? <span key={i} className="secret-pill" title={`Kept private as ${p}`}><Icon name="lock" size={11} />{p}</span> : <MentionInline key={i} text={p} />))}</>;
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

/** One centered "Messaged {name}" control per bot a message was handed to. The body stays out of this chat. */
function MessagedLines({ text, refId, onOpen }: { text: string; refId?: string; onOpen?: (peer: { id: string; name: string }) => void }) {
  const blocks = sentBlocks(text) ?? [];
  const refBot = useStore((s) => (refId ? s.bots.find((b) => b.id === refId) : undefined));
  return (
    <div className="bot-pings">
      {blocks.map((block, i) => {
        const id = blocks.length === 1 || refBot?.name === block.name ? refId : undefined;
        return <MessagedLine key={`${block.name}-${i}`} name={block.name} botId={id} onOpen={onOpen} />;
      })}
    </div>
  );
}

function MessagedLine({ name, botId, onOpen }: { name: string; botId?: string; onOpen?: (peer: { id: string; name: string }) => void }) {
  const bot = useStore((s) => s.bots.find((b) => (botId ? b.id === botId : b.name === name)));
  const id = bot?.id ?? botId;
  const label = bot?.name ?? name;
  return (
    <button
      type="button"
      className="bot-ping"
      disabled={!id || !onOpen}
      onClick={() => { if (id) onOpen?.({ id, name: label }); }}
      aria-label={id && onOpen ? `Messaged ${label}. Open conversation` : `Messaged ${label}`}
    >
      <span>Messaged</span>
      {bot ? <BotAvatarFor bot={bot} size={16} /> : <BotAvatar shape="blob" color="gray" size={16} />}
      <span className="bot-ping__name">{label}</span>
    </button>
  );
}

function SystemRow({ row, onOpenThread }: { row: Row; onOpenThread?: (peer: { id: string; name: string }) => void }) {
  const b = row.body;
  if (b.type === 'event' && b.event === 'bot-message' && sentOnly(b.text)) return <MessagedLines text={b.text} refId={b.ref} onOpen={onOpenThread} />;
  if (b.type === 'event') return <div className="system-event">{b.text}</div>;
  if (b.type === 'notice') return <div className={`notice is-${b.tone ?? 'info'}`}>{b.text}</div>;
  if (b.type === 'card' && b.card === 'secret') return <SecretCard row={row} body={b} />;
  if (b.type === 'card') return <CardRow row={row} />;
  return null;
}

interface Props {
  bot: Bot;
  rows: Row[];
  live: LiveState | undefined;
  loaded: boolean;
  /** Bot-to-bot thread: same bubbles, no reply, react, or live activity. */
  quiet?: boolean;
  emptyHint?: string;
  /** When false the pane is hidden; keep the scroll position for when it shows again. */
  visible?: boolean;
  onOpenThread?: (peer: { id: string; name: string }) => void;
}

export function Transcript({ bot, rows, live, loaded, quiet, emptyHint, visible = true, onOpenThread }: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const saved = useRef(0);
  const [showJump, setShowJump] = useState(false);
  const items = useMemo(() => buildItems(rows), [rows]);

  const running = !!live?.isRunning;
  const waiting = !running && (!!live?.awaiting || live?.activity?.kind === 'waiting_for_you');
  const last = rows[rows.length - 1];
  const streamingNow = last?.body.type === 'message' && last.body.role === 'assistant' && !!last.body.streaming;
  const showActivity = !quiet && ((running && !streamingNow) || waiting);

  // Keep pinned to the bottom while new content arrives, unless the user scrolled up.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!visible || !el || !stick.current) return;
    el.scrollTop = el.scrollHeight;
  });
  // Jump to bottom when switching bots.
  useLayoutEffect(() => {
    stick.current = true;
    saved.current = 0;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [bot.id]);
  // Restore the place the user left when this transcript is shown again.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !visible || stick.current) return;
    el.scrollTop = saved.current;
  }, [visible]);

  const onScroll = () => {
    if (!visible) return;
    const el = scrollRef.current!;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    stick.current = dist < 40;
    saved.current = el.scrollTop;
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
        {loaded && rows.length === 0 && (emptyHint ? <div className="empty-chat"><div className="empty-chat__sub">{emptyHint}</div></div> : <EmptyChat bot={bot} />)}
        {items.map((it) => {
          switch (it.kind) {
            case 'divider':
              return <div key={it.key} className="divider">{dividerLabel(it.ts)}</div>;
            case 'row':
              return <SystemRow key={it.key} row={it.row} onOpenThread={onOpenThread} />;
            case 'group':
              return (
                <div key={it.key} className={`group is-${it.side}`}>
                  {it.from && <SenderLabel from={it.from} />}
                  {it.rows.map((r, i) => (
                    <Fragment key={r.seq}><Bubble row={r} side={it.side} pos={cornerClass(i, it.rows.length)} botId={bot.id} botName={bot.name} quiet={quiet} /></Fragment>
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
