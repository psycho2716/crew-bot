import type { Row, ServerEvent } from '@shared/types';
import { useUiPrefs } from './uiPrefs';

/**
 * Desktop notifications (Settings → General): a Bot finished a reply, or is waiting for your approval,
 * while this tab is in the background or you're looking at another Bot.
 */

const seen = new Set<string>();
const awaiting = new Map<string, number>();

interface Ctx { selectedBotId: string | null; botName: (id: string) => string; open: (id: string) => void }

function show(title: string, body: string, botId: string, ctx: Ctx) {
  try {
    const n = new Notification(title, { body, tag: `crewbot:${botId}`, silent: false });
    n.onclick = () => { window.focus(); ctx.open(botId); n.close(); };
  } catch { /* notifications unavailable */ }
}

const away = (botId: string, ctx: Ctx) => document.visibilityState !== 'visible' || !document.hasFocus() || ctx.selectedBotId !== botId;

export function notifyFor(ev: ServerEvent, ctx: Ctx) {
  if (!useUiPrefs.getState().notify || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  if (ev.type === 'rows') {
    for (const r of ev.rows as Row[]) {
      const b = r.body as any;
      if (r.kind !== 'message' || b?.role !== 'assistant' || b.streaming || !String(b.text ?? '').trim()) continue;
      const key = `${r.botId}:${r.generation}:${r.seq}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // Rows re-sent after a reconnect are old news.
      if (Date.now() - r.createdAt > 5 * 60_000 || !away(r.botId, ctx)) continue;
      const text = String(b.text).replace(/[#*_`>[\]]/g, '').replace(/\s+/g, ' ').trim();
      show(ctx.botName(r.botId), text.length > 160 ? `${text.slice(0, 157)}…` : text, r.botId, ctx);
    }
  } else if (ev.type === 'live') {
    const s = ev.state;
    const prev = awaiting.get(s.botId);
    if (s.awaiting && prev !== s.awaiting.since) {
      awaiting.set(s.botId, s.awaiting.since);
      if (away(s.botId, ctx)) show(`${ctx.botName(s.botId)} needs you`, `Waiting for your OK: ${s.awaiting.reason}`, s.botId, ctx);
    } else if (!s.awaiting) awaiting.delete(s.botId);
  }
}
