import { useEffect, useState } from 'react';
import type { Bot, LiveState, Row } from '@shared/types';
import { BotAvatarFor } from '../avatar/BotAvatar';
import { activityPhrase } from '../lib/phrases';
import { elapsed } from '../lib/time';
import { useStore } from '../store';

/** The single live "activity line": avatar mark + shimmering phrase + elapsed time. */
/** `queued`: the message is waiting for the Bot to finish earlier work, or still being sent. */
export function ActivityLine({ bot, live, rows, queued = false }: { bot: Bot; live: LiveState; rows: Row[]; queued?: boolean }) {
  const actor = useStore((s) => (live.actorBotId ? s.bots.find((b) => b.id === live.actorBotId) : undefined));
  const mark = actor ?? bot;
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const since = live.startedAt ?? live.activity?.since ?? live.awaiting?.since ?? now;
  const tick = Math.floor((now - (live.activity?.since ?? since)) / 6000);
  const phrase = queued ? (live.queued ? 'Finishing up, then on to your message' : 'Sending') : activityPhrase(live, rows, tick);
  const waiting = !queued && !live.isRunning && (live.awaiting || live.activity?.kind === 'waiting_for_you');
  return (
    <div className={`activity-line${waiting ? ' is-waiting' : ''}`} role="status" aria-live="polite">
      <span className="activity-line__mark"><BotAvatarFor bot={mark} size={20} /></span>
      <span className="activity-line__text shimmer" key={phrase}>{phrase}</span>
      {!waiting && now - since >= 1000 && <span className="activity-line__time">· {elapsed(now - since)}</span>}
      {waiting && live.awaiting?.reason && <span className="activity-line__time">· {live.awaiting.reason}</span>}
    </div>
  );
}
