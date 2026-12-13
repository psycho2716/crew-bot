import { forwardRef, useMemo, type ReactNode } from 'react';
import type { AvatarColor, AvatarShape, Bot } from '@shared/types';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { mentionHits, type MentionHit } from '../lib/mentions';
import { isHelperBot, useStore } from '../store';

/** A bot the mention chip can draw. The sent text still uses `name`, not `id`. */
export interface MentionBot {
  id: string;
  name: string;
  avatarShape: string;
  avatarColor: string;
  kind?: Bot['kind'];
}

function avatarBot(bot: MentionBot) {
  return {
    id: bot.id,
    name: bot.name,
    avatarShape: bot.avatarShape as AvatarShape,
    avatarColor: bot.avatarColor as AvatarColor,
    kind: bot.kind,
  };
}

function renderMentionNodes(text: string, hits: MentionHit<MentionBot>[], variant: 'lock' | 'msg'): ReactNode[] {
  const out: ReactNode[] = [];
  let cursor = 0;
  for (const hit of hits) {
    if (hit.start > cursor) out.push(<span key={`t${cursor}`}>{text.slice(cursor, hit.start)}</span>);
    const raw = text.slice(hit.start, hit.end);
    const bot = avatarBot(hit.bot);
    if (variant === 'lock') {
      out.push(
        <span key={`m${hit.start}`} className="mention-chip mention-chip--lock"><span className="mention-chip__sigil"><span className="mention-chip__at">@</span><span className="mention-chip__face" aria-hidden><BotAvatarFor bot={bot} size={12} /></span></span>{raw.slice(1)}</span>,
      );
    } else {
      out.push(
        <span key={`m${hit.start}`} className="mention-chip mention-chip--msg"><span className="mention-chip__face" aria-hidden><BotAvatarFor bot={bot} size={14} /></span><span className="mention-chip__label">{raw}</span></span>,
      );
    }
    cursor = hit.end;
  }
  if (cursor < text.length) out.push(<span key={`t${cursor}`}>{text.slice(cursor)}</span>);
  return out;
}

/** Composer overlay. The textarea still holds `@Name`; this paints the chip on those same characters. */
export const ComposerMentionMirror = forwardRef<HTMLDivElement, { text: string; hits: MentionHit<MentionBot>[] }>(
  function ComposerMentionMirror({ text, hits }, ref) {
    if (!hits.length) return null;
    const nodes = renderMentionNodes(text, hits, 'lock');
    if (text.endsWith('\n')) nodes.push('\u200b');
    return <div ref={ref} className="composer__mirror" aria-hidden>{nodes}</div>;
  },
);

/** Sent text: `@Known Bot` becomes a chip. Anything else, including unknown @words, stays plain. */
export function MentionInline({ text }: { text: string }) {
  const bots = useStore((s) => s.bots);
  const known = useMemo(
    () => bots.filter((b) => b.kind !== 'room' && !isHelperBot(b) && b.name.trim()),
    [bots],
  );
  if (!text.includes('@')) return <>{text}</>;
  const hits = mentionHits(text, known);
  if (!hits.length) return <>{text}</>;
  return <>{renderMentionNodes(text, hits, 'msg')}</>;
}
