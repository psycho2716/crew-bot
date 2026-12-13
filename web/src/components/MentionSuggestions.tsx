import { useEffect, useRef } from 'react';
import type { AvatarColor, AvatarShape, Bot } from '@shared/types';
import { BotAvatarFor } from '../avatar/BotAvatar';

export interface MentionCandidate {
  id: string;
  name: string;
  label: string;
  avatarShape: AvatarShape | string;
  avatarColor: AvatarColor | string;
  /** 'room' uses the group mark (jack-o'-lanterns while dressed up). Member bots omit this. */
  kind?: Bot['kind'];
}

/** Bot-name list above the composer. Choosing a row inserts that bot's exact name. */
export function MentionSuggestions({
  items,
  active,
  onActive,
  onPick,
}: {
  items: MentionCandidate[];
  active: number;
  onActive: (index: number) => void;
  onPick: (item: MentionCandidate) => void;
}) {
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    list.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [active, items]);

  return (
    <div
      ref={list}
      id="mention-suggestions"
      className="mention-pop"
      role="listbox"
      aria-label="Bots"
      onMouseDown={(e) => e.preventDefault()}
    >
      {items.map((item, i) => (
        <button
          key={item.id}
          type="button"
          role="option"
          id={`mention-opt-${item.id}`}
          aria-selected={i === active}
          className={`mention-pop__item${i === active ? ' is-active' : ''}`}
          onMouseEnter={() => onActive(i)}
          onClick={() => onPick(item)}
        >
          <BotAvatarFor
            bot={{
              id: item.id,
              name: item.name,
              avatarShape: item.avatarShape as AvatarShape,
              avatarColor: item.avatarColor as AvatarColor,
              kind: item.kind,
            }}
            size={18}
          />
          <span className="mention-pop__name">{item.name}</span>
          {item.label ? <span className="mention-pop__label">{item.label}</span> : null}
        </button>
      ))}
    </div>
  );
}
