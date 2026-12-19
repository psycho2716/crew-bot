import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AttachmentRef, Bot } from '@shared/types';
import { TeachModal } from './TeachModal';
import { api, type RoomMember } from '../lib/api';
import { activeMention, applyMention, filterMentionNames, mentionArrowDest, mentionEditRange, settledMentionHits } from '../lib/mentions';
import { displayName, isHelperBot, useStore } from '../store';
import { MentionSuggestions, type MentionCandidate } from './MentionSuggestions';
import { ComposerMentionMirror } from './MentionText';
import { Icon } from './Icon';
import { FileViewer } from './FileViewer';
import { modKeyLabel, useUiPrefs } from '../lib/uiPrefs';
import { Menu } from './Menu';
import { jumpToMessage, useReply } from '../lib/reply';
import { findSensitive, PERSONAL_KINDS } from '@shared/privacy-detect';
import { PHONE, useMedia } from '../lib/media';
import { ModelPicker } from './ModelPicker';
import { endCall, isCallActive, startCall, useVoice } from '../voice/call';
import { useDictation } from '../voice/dictation';

const MAX_H = 200;

/** Grow and shrink the field. An empty value drops the inline height so the CSS one-line size returns. */
function fitComposerInput(el: HTMLTextAreaElement, value: string) {
  if (!value) {
    el.style.height = '';
    el.style.overflowY = 'hidden';
    return;
  }
  // 'auto' drops the previous pixel height (a leftover 0/hidden box keeps the old scrollHeight).
  el.style.overflowY = 'hidden';
  el.style.height = 'auto';
  const full = el.scrollHeight;
  el.style.height = `${Math.min(full, MAX_H)}px`;
  el.style.overflowY = full > MAX_H ? 'auto' : 'hidden';
}
const drafts = new Map<string, string>();
const MAX_FILES = 10;
const MAX_BYTES = 15 * 1024 * 1024;

interface Pending {
  key: string;
  file: File;
  status: 'uploading' | 'ready' | 'error';
  ref?: AttachmentRef;
  error?: string;
  /** Object URL for image thumbnails. */
  preview?: string;
  abort: AbortController;
}

let keySeq = 0;
const isImage = (f: File) => /^image\/(png|jpe?g|gif|webp)$/.test(f.type);
const sizeText = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

export function Composer({ bot, running }: { bot: Bot; running: boolean }) {
  const sendKey = useUiPrefs((s) => s.sendKey);
  const phone = useMedia(PHONE);
  const [text, setText] = useState(() => drafts.get(bot.id) ?? '');
  const [caret, setCaret] = useState(() => (drafts.get(bot.id) ?? '').length);
  const [mentionActive, setMentionActive] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState<string | null>(null);
  const [mentionFocus, setMentionFocus] = useState(false);
  const [roomMembers, setRoomMembers] = useState<RoomMember[]>([]);
  const [memberRoomId, setMemberRoomId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [menu, setMenu] = useState(false);
  const [files, setFiles] = useState<Pending[]>([]);
  const [viewing, setViewing] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const [teaching, setTeaching] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const mirrorRef = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const filesRef = useRef(files);
  filesRef.current = files;
  const setModal = useStore((s) => s.setModal);

  // Per-bot drafts.
  useEffect(() => {
    const draft = drafts.get(bot.id) ?? '';
    setText(draft);
    setCaret(draft.length);
    setMentionDismissed(null);
    setError(null);
    ref.current?.focus();
  }, [bot.id]);
  // A lesson still recording on the server (after a reload): bring its bar back.
  useEffect(() => {
    if (bot.kind === 'room') return;
    let alive = true;
    api.teachStatus(bot.id).then((s) => {
      if (!alive || !s.active || useStore.getState().lesson) return;
      useStore.getState().set({ lesson: { botId: bot.id, name: s.name ?? 'Lesson', when: '', startedAt: s.startedAt ?? Date.now() }, viewerOpen: true });
    }).catch(() => {});
    return () => { alive = false; };
  }, [bot.id, bot.kind]);

  // Attachments belong to one Bot's chat: drop unsent ones when switching away.
  useEffect(() => () => { for (const f of filesRef.current) discard(f); setFiles([]); }, [bot.id]);

  const discard = (f: Pending) => {
    f.abort.abort();
    if (f.preview) URL.revokeObjectURL(f.preview);
    if (f.ref) api.removeAttachment(f.ref.id).catch(() => {});
  };

  const addFiles = (list: FileList | File[]) => {
    const incoming = Array.from(list);
    if (!incoming.length) return;
    const room = MAX_FILES - filesRef.current.length;
    if (room <= 0) { setError(`You can attach up to ${MAX_FILES} files per message.`); return; }
    if (incoming.length > room) setError(`Only the first ${room} file${room === 1 ? '' : 's'} were added (up to ${MAX_FILES} per message).`);
    const added: Pending[] = [];
    for (const file of incoming.slice(0, room)) {
      const p: Pending = { key: `f${++keySeq}`, file, status: 'uploading', abort: new AbortController(), preview: isImage(file) ? URL.createObjectURL(file) : undefined };
      if (file.size > MAX_BYTES) { p.status = 'error'; p.error = `Over ${MAX_BYTES / 1024 / 1024} MB`; }
      else if (file.size === 0) { p.status = 'error'; p.error = 'Empty file'; }
      added.push(p);
    }
    setFiles((cur) => [...cur, ...added]);
    for (const p of added) {
      if (p.status !== 'uploading') continue;
      api.uploadAttachment(bot.id, p.file, p.abort.signal)
        .then((r) => setFiles((cur) => cur.map((x) => (x.key === p.key ? { ...x, status: 'ready', ref: r } : x))))
        .catch((e) => { if (!p.abort.signal.aborted) setFiles((cur) => cur.map((x) => (x.key === p.key ? { ...x, status: 'error', error: (e as Error).message || 'Upload failed' } : x))); });
    }
    ref.current?.focus();
  };
  const removeFile = (key: string) => setFiles((cur) => { const f = cur.find((x) => x.key === key); if (f) discard(f); return cur.filter((x) => x.key !== key); });
  useEffect(() => { drafts.set(bot.id, text); }, [bot.id, text]);

  // ⌘I focuses the prompt.
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'i') { e.preventDefault(); ref.current?.focus(); } };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);

  // Replying to a message: set by a message's Reply button, which also asks the composer to take focus.
  const replyTo = useReply((s) => s.byBot[bot.id]);
  const clearReply = () => useReply.getState().set(bot.id, null);
  useEffect(() => {
    const focus = () => ref.current?.focus();
    window.addEventListener('composer-focus', focus);
    return () => window.removeEventListener('composer-focus', focus);
  }, []);

  const uploading = files.some((f) => f.status === 'uploading');
  const ready = files.filter((f) => f.status === 'ready');

  // Sensitive details in the draft: shown before sending, then kept from the AI unless the user says otherwise.
  const found = useMemo(() => (text.length > 2 ? findSensitive(text) : []), [text]);
  const [showPrivate, setShowPrivate] = useState(false);
  useEffect(() => { if (!found.length) setShowPrivate(false); }, [found.length]);

  const voiceCheckRef = useRef<{ botId: string; id: string } | null>(null);
  const send = async () => {
    const t = text.trim();
    if ((!t && !ready.length) || sending) return;
    if (uploading) { setError('Wait for the files to finish uploading.'); return; }
    setSending(true); setError(null);
    useStore.getState().setSending(bot.id, true);
    try {
      // A dictated message carries the server's Voice ID check (used once, by the primary Bot).
      const voiceCheck = voiceCheckRef.current?.botId === bot.id ? voiceCheckRef.current.id : undefined;
      voiceCheckRef.current = null;
      await api.send(bot.id, t, ready.map((f) => f.ref!.id), replyTo?.seq, showPrivate && found.length > 0, voiceCheck);
      setShowPrivate(false);
      clearReply();
      setText('');
      drafts.delete(bot.id);
      for (const f of files) if (f.preview) URL.revokeObjectURL(f.preview);
      // Sent files are kept; failed ones are dropped with the message.
      setFiles([]);
    } catch (e) {
      setError((e as Error).message || 'Message failed to send');
    } finally {
      setSending(false);
      useStore.getState().setSending(bot.id, false);
      ref.current?.focus();
    }
  };

  const stop = () => api.interrupt(bot.id).catch((e) => setError(e.message));
  const fresh = () => api.fresh(bot.id).catch((e) => setError(e.message));

  // Dictation: insert the transcript at the cursor, and keep its Voice ID check for the send.
  const insertText = (t: string, voiceCheck?: string) => {
    if (voiceCheck) voiceCheckRef.current = { botId: bot.id, id: voiceCheck };
    const el = ref.current;
    setText((cur) => {
      const start = el && document.activeElement === el ? el.selectionStart : cur.length;
      const end = el && document.activeElement === el ? el.selectionEnd : cur.length;
      const before = cur.slice(0, start);
      const after = cur.slice(end);
      const pre = before && !/\s$/.test(before) ? ' ' : '';
      const post = after && !/^\s/.test(after) ? ' ' : '';
      requestAnimationFrame(() => { if (el) { const pos = before.length + pre.length + t.length; el.focus(); el.setSelectionRange(pos, pos); setCaret(pos); } });
      return before + pre + t + post + after;
    });
  };
  const dictation = useDictation(insertText, setError, bot.voiceLanguage);
  const inCall = useVoice((s) => isCallActive(s) && s.botId === bot.id);

  const roster = useStore((s) => s.bots);
  // Group suggestions are that room's members. A 1:1 chat offers the other visible Bots (send_to_bot targets):
  // no groups, no hidden helpers, and not the Bot you are already talking to.
  useEffect(() => {
    if (bot.kind !== 'room') { setRoomMembers([]); setMemberRoomId(null); return; }
    let alive = true;
    api.roomMembers(bot.id).then((r) => { if (alive) { setRoomMembers(r.members); setMemberRoomId(bot.id); } }).catch(() => { if (alive) { setRoomMembers([]); setMemberRoomId(bot.id); } });
    return () => { alive = false; };
  }, [bot.id, bot.kind]);

  const candidates = useMemo((): MentionCandidate[] => {
    if (bot.kind === 'room') {
      const members = memberRoomId === bot.id ? roomMembers : [];
      return members
        .filter((m) => !isHelperBot(m) && m.name.trim())
        .map((m) => ({ id: m.id, name: m.name, label: m.label, avatarShape: m.avatarShape, avatarColor: m.avatarColor, kind: 'agent' as const }));
    }
    return roster
      .filter((b) => b.kind !== 'room' && !isHelperBot(b) && b.id !== bot.id && b.name.trim())
      .map((b) => ({ id: b.id, name: b.name, label: b.label, avatarShape: b.avatarShape, avatarColor: b.avatarColor, kind: b.kind }));
  }, [bot.kind, bot.id, roomMembers, memberRoomId, roster]);

  const mention = activeMention(text, caret);
  const mentionKey = mention ? `${mention.at}:${mention.query}` : null;
  const mentionMatches = useMemo(
    () => (mention ? filterMentionNames(candidates, mention.query) : []),
    [candidates, mention],
  );
  const mentionHitsInText = useMemo(() => settledMentionHits(text, caret, candidates), [text, caret, candidates]);
  // Auto-grow, and keep the mention overlay on the same scroll and width as the field.
  // Key off React text, not el.value: send clears state before the DOM value flushes, and a stale
  // scrollHeight would write the previous tall pixel height back onto an empty field.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    fitComposerInput(el, text);
    const mirror = mirrorRef.current;
    if (!mirror) return;
    const gutter = el.offsetWidth - el.clientWidth;
    mirror.style.paddingRight = gutter > 0 ? `${gutter}px` : '';
    mirror.scrollTop = el.scrollTop;
  }, [text, mentionHitsInText.length]);
  const mentionOpen = mentionFocus && mention !== null && mentionKey !== mentionDismissed && mentionMatches.length > 0;
  const mentionIndex = mentionMatches.length ? Math.min(mentionActive, mentionMatches.length - 1) : 0;
  const [mentionQuery, setMentionQuery] = useState(mentionKey);
  if (mentionQuery !== mentionKey) {
    setMentionQuery(mentionKey);
    setMentionActive(0);
  }

  const acceptMention = (item: MentionCandidate) => {
    const el = ref.current;
    const cur = el?.value ?? text;
    const pos = el && document.activeElement === el ? el.selectionStart : caret;
    const hit = activeMention(cur, pos);
    if (!hit) return;
    const next = applyMention(cur, hit.at, pos, item.name);
    setText(next.text);
    setCaret(next.caret);
    setMentionDismissed(null);
    requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(next.caret, next.caret); });
  };

  const hasText = text.trim().length > 0 || ready.length > 0;
  const multiline = text.includes('\n') || (ref.current?.scrollHeight ?? 0) > 30;

  return (
    <div
      className={`composer-area${dragging ? ' is-dragging' : ''}`}
      onDragEnter={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragging(true); } }}
      onDragOver={(e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false); }}
      onDrop={(e) => { if (e.dataTransfer.files.length) { e.preventDefault(); setDragging(false); addFiles(e.dataTransfer.files); } }}
    >
      {viewing && <FileViewer file={{ kind: 'local', file: viewing }} onClose={() => setViewing(null)} />}
      {dragging && <div className="composer__drop" aria-hidden><Icon name="paperclip" size={18} /> Drop files to attach</div>}
      {teaching && <TeachModal bot={bot} onClose={() => setTeaching(false)} />}
      <input ref={fileInput} type="file" multiple hidden onChange={(e) => { if (e.target.files) addFiles(e.target.files); e.target.value = ''; }} />
      {error && <div className="composer__error">{error} <button type="button" className="link-btn" onClick={() => setError(null)}>Dismiss</button></div>}
      <div className={`composer${multiline || files.length || replyTo || found.length ? ' is-multiline' : ''}`}>
        {mentionOpen && (
          <MentionSuggestions
            items={mentionMatches}
            active={mentionIndex}
            onActive={setMentionActive}
            onPick={acceptMention}
          />
        )}
        {found.length > 0 && (
          <div className={`composer__private${showPrivate ? ' is-off' : ''}`} role="status">
            <Icon name="lock" size={14} />
            <span className="composer__private-text">
              {showPrivate
                ? <>The AI will see {privateList(found)} in this message.</>
                : <>{cap(privateList(found))} will be kept private: saved to {bot.kind === 'room' ? 'your keys' : `${bot.name}’s keys`} and hidden from the AI.{found.some((f) => PERSONAL_KINDS.includes(f.kind)) ? (found.length > 1 ? ' The AI can still use them in forms, but can’t read them.' : ' The AI can still use it in forms, but can’t read it.') : ''}</>}
            </span>
            <label className="composer__private-toggle" title="Send this message as typed, so the AI can read these details">
              <input type="checkbox" checked={showPrivate} onChange={(e) => setShowPrivate(e.target.checked)} />
              Let the AI see it
            </label>
          </div>
        )}
        {replyTo && (
          <div className="composer__reply">
            <Icon name="reply" size={14} opacity={0.6} />
            <button type="button" className="composer__reply-body" onClick={() => jumpToMessage(replyTo.seq)} title="Show this message">
              <span className="composer__reply-name">Replying to {replyTo.name}</span>
              <span className="composer__reply-text">{replyTo.text}</span>
            </button>
            <button type="button" className="composer__reply-x" onClick={clearReply} aria-label="Cancel reply" title="Cancel reply (Esc)">
              <Icon name="close" size={14} />
            </button>
          </div>
        )}
        {files.length > 0 && (
          <div className="composer__files">
            {files.map((f) => (
              <div key={f.key} className={`attach-chip is-${f.status}`} title={f.error ? `${f.file.name}: ${f.error}` : f.file.name}>
                <button type="button" className="attach-chip__open" onClick={() => setViewing(f.file)} aria-label={`View ${f.file.name}`}>
                  {f.preview ? <img className="attach-chip__thumb" src={f.preview} alt="" /> : <span className="attach-chip__icon"><Icon name="file" size={16} opacity={0.7} /></span>}
                  <span className="attach-chip__text">
                    <span className="attach-chip__name">{f.file.name}</span>
                    <span className="attach-chip__meta">{f.status === 'uploading' ? 'Uploading…' : f.status === 'error' ? f.error : sizeText(f.file.size)}</span>
                  </span>
                </button>
                <button type="button" className="attach-chip__x" onClick={() => removeFile(f.key)} aria-label={`Remove ${f.file.name}`}><Icon name="close" size={12} /></button>
              </div>
            ))}
          </div>
        )}
        <div className="composer__left">
          <span className="composer__plus-anchor">
            <button type="button" className="composer__btn" onClick={() => setMenu(!menu)} aria-label="More actions" aria-expanded={menu}>
              <Icon name="composer_plus" opacity={0.56} />
            </button>
            {menu && (
              <Menu
                placement="above"
                onClose={() => setMenu(false)}
                items={[
                  { label: 'Attach files', icon: 'paperclip', sub: 'Images, documents, data. Up to 15 MB each.', onSelect: () => fileInput.current?.click() },
                  ...(bot.kind !== 'room' ? [{ label: 'Teach a task', icon: 'teach' as const, sub: `Show or tell ${bot.name} how to do something`, onSelect: () => setTeaching(true) }] : []),
                  { label: 'Connect apps', icon: 'apps', onSelect: () => setModal('apps'), separatorBefore: true },
                  { label: 'New conversation', icon: 'edit', onSelect: fresh },
                ]}
              />
            )}
          </span>
          <div className="composer__field">
          {mentionHitsInText.length > 0 && <ComposerMentionMirror ref={mirrorRef} text={text} hits={mentionHitsInText} />}
          <textarea
            ref={ref}
            className={`composer__input${mentionHitsInText.length ? ' is-ghost' : ''}`}
            rows={1}
            value={text}
            placeholder={`Message ${phone ? bot.name : displayName(bot)}`}
            onChange={(e) => {
              const next = e.target.value;
              setText(next);
              setCaret(e.target.selectionStart ?? next.length);
              fitComposerInput(e.target, next);
            }}
            onScroll={(e) => { if (mirrorRef.current) mirrorRef.current.scrollTop = e.currentTarget.scrollTop; }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
            onFocus={() => setMentionFocus(true)}
            onBlur={(e) => {
              if (e.currentTarget.closest('.composer')?.querySelector('.mention-pop')?.contains(e.relatedTarget as Node)) return;
              setMentionFocus(false);
            }}
            onPaste={(e) => {
              const pasted = Array.from(e.clipboardData.files);
              if (pasted.length) { e.preventDefault(); addFiles(pasted); }
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (mentionOpen) {
                if (e.key === 'ArrowDown') { e.preventDefault(); setMentionActive((i) => (i + 1) % mentionMatches.length); return; }
                if (e.key === 'ArrowUp') { e.preventDefault(); setMentionActive((i) => (i - 1 + mentionMatches.length) % mentionMatches.length); return; }
                if (e.key === 'Tab' && !e.shiftKey) { e.preventDefault(); const pick = mentionMatches[mentionIndex]; if (pick) acceptMention(pick); return; }
                if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); const pick = mentionMatches[mentionIndex]; if (pick) acceptMention(pick); return; }
                if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setMentionDismissed(mentionKey); return; }
              }
              const el = e.currentTarget;
              const plain = !e.metaKey && !e.ctrlKey && !e.altKey;
              if (plain && (e.key === 'Backspace' || e.key === 'Delete')) {
                const range = mentionEditRange(text, el.selectionStart ?? 0, el.selectionEnd ?? 0, mentionHitsInText, e.key);
                if (range) {
                  e.preventDefault();
                  const next = text.slice(0, range.start) + text.slice(range.end);
                  setText(next);
                  setCaret(range.start);
                  requestAnimationFrame(() => { el.setSelectionRange(range.start, range.start); });
                  return;
                }
              }
              if (plain && !e.shiftKey && el.selectionStart === el.selectionEnd && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
                const pos = el.selectionStart ?? 0;
                const dest = mentionArrowDest(text, pos, mentionHitsInText, e.key);
                if (dest !== null && dest !== pos) {
                  e.preventDefault();
                  el.setSelectionRange(dest, dest);
                  setCaret(dest);
                  return;
                }
              }
              if (e.key === 'Enter' && !e.shiftKey && (sendKey === 'enter' || e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); }
              else if (e.key === 'Escape' && replyTo) { e.preventDefault(); e.stopPropagation(); clearReply(); }
            }}
            aria-label={`Message ${bot.name}`}
            aria-expanded={mentionOpen}
            aria-controls={mentionOpen ? 'mention-suggestions' : undefined}
            aria-activedescendant={mentionOpen ? `mention-opt-${mentionMatches[mentionIndex]?.id ?? ''}` : undefined}
            aria-autocomplete="list"
          />
          </div>
        </div>
        <div className="composer__right">
          {bot.kind !== 'room' && <ModelPicker bot={bot} onError={setError} />}
          <button
            type="button"
            className={`composer__btn${dictation.state === 'recording' ? ' is-recording' : dictation.state === 'transcribing' ? ' is-transcribing' : ''}`}
            aria-label={dictation.state === 'recording' ? 'Stop dictation' : 'Dictate'}
            aria-pressed={dictation.state === 'recording'}
            title={dictation.state === 'recording' ? 'Release or click to stop · Esc cancels' : dictation.state === 'transcribing' ? 'Transcribing…' : 'Hold to dictate, or click to start'}
            disabled={dictation.state === 'transcribing'}
            onPointerDown={dictation.onPointerDown}
            onPointerUp={dictation.onPointerUp}
            onKeyDown={dictation.onKeyDown}
            onContextMenu={(e) => e.preventDefault()}
          >
            <Icon name="mic" opacity={0.56} />
          </button>
          {inCall && !hasText ? (
            <button type="button" className="composer__cta is-in-call" onClick={endCall} aria-label="End voice call" title="End voice call">
              <Icon name="voice_a" size={16} />
            </button>
          ) : running && !hasText ? (
            <button type="button" className="composer__cta" onClick={stop} aria-label="Stop" title="Stop">
              <Icon name="stop" size={14} />
            </button>
          ) : (
            <button
              type="button"
              className="composer__cta"
              onClick={hasText ? send : () => startCall(bot.id)}
              disabled={hasText && (sending || uploading)}
              aria-label={hasText ? 'Send' : `Start voice chat with ${bot.name}`}
              title={hasText ? `Send (${sendKey === 'enter' ? 'Enter' : `${modKeyLabel()}+Enter`})` : 'Start voice chat'}
            >
              <Icon name={hasText ? 'arrow_up' : 'voice_a'} size={16} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** "your password and math grade" */
function privateList(found: { label: string }[]): string {
  const labels = [...new Set(found.map((f) => f.label))];
  const words = labels.length > 3 ? [...labels.slice(0, 2), `${labels.length - 2} more details`] : labels;
  const joined = words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}` : words[0];
  return `your ${joined}`;
}
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
