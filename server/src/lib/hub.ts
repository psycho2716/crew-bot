import type { ServerEvent } from '../types.js';

type Listener = (ev: ServerEvent) => void;

/** Per-user fan-out of server events to connected SSE clients. */
class Hub {
  private listeners = new Map<string, Set<Listener>>();
  /** Server-side observers of every user's events (e.g. the Telegram bridge). They don't count as the user being online. */
  private observers = new Set<(userId: string, ev: ServerEvent) => void>();

  observe(fn: (userId: string, ev: ServerEvent) => void): () => void {
    this.observers.add(fn);
    return () => { this.observers.delete(fn); };
  }

  subscribe(userId: string, fn: Listener): () => void {
    let set = this.listeners.get(userId);
    if (!set) this.listeners.set(userId, (set = new Set()));
    set.add(fn);
    return () => {
      set!.delete(fn);
      if (set!.size === 0) this.listeners.delete(userId);
    };
  }

  emit(userId: string, ev: ServerEvent) {
    for (const fn of this.observers) {
      try { fn(userId, ev); } catch { /* ignore broken observer */ }
    }
    const set = this.listeners.get(userId);
    if (!set) return;
    for (const fn of set) {
      try { fn(ev); } catch { /* ignore broken listener */ }
    }
  }

  isOnline(userId: string) {
    return (this.listeners.get(userId)?.size ?? 0) > 0;
  }
}

export const hub = new Hub();
