import { useEffect, useMemo, useState } from 'react';
import type { Bot } from '@shared/types';
import { threadRows } from '../lib/botThread';
import { sortedRows, useStore } from '../store';
import { Transcript } from './Transcript';

/** The messages one bot sent another, in the same transcript as the parent chat. */
export function BotThreadView({ self, otherId, otherName }: { self: Bot; otherId: string; otherName: string }) {
  const selfTranscript = useStore((s) => s.transcripts[self.id]);
  const otherTranscript = useStore((s) => s.transcripts[otherId]);
  const selfRows = useMemo(() => sortedRows(selfTranscript), [selfTranscript]);
  const otherRows = useMemo(() => sortedRows(otherTranscript), [otherTranscript]);
  const liveName = useStore((s) => s.bots.find((b) => b.id === otherId)?.name);
  const name = liveName ?? otherName;
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let dead = false;
    setFailed(false);
    useStore.getState().loadRows(otherId).catch(() => { if (!dead) setFailed(true); });
    return () => { dead = true; };
  }, [otherId]);

  const ready = !!otherTranscript?.loaded || failed;
  const rows = useMemo(
    () => threadRows({ id: self.id, name: self.name }, { id: otherId, name }, selfRows, otherRows),
    [self.id, self.name, otherId, name, selfRows, otherRows],
  );

  if (!ready && rows.length === 0) {
    return (
      <div className="transcript-wrap">
        <div className="transcript">
          <div className="transcript__col">
            <div className="system-event">Loading conversation…</div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <Transcript
      bot={self}
      rows={rows}
      live={undefined}
      loaded={ready}
      quiet
      emptyHint={`No messages between ${self.name} and ${name} yet.`}
    />
  );
}
