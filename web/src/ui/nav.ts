import type { Id } from '../api/types.ts';

export interface ListNav {
  ids: Id[];
  open: (id: Id, replace?: boolean) => void;
  context: 'inbox-active' | 'inbox-done' | 'channel' | 'mentions' | 'favorites' | 'saved' | 'alerts';
  channelId?: Id;
}

let current: ListNav | null = null;
const listeners = new Set<() => void>();

export function setListNav(nav: ListNav | null): void {
  current = nav;
  listeners.forEach((fn) => fn());
}

export function subscribeListNav(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

export function getListNav(): ListNav | null {
  return current;
}

export function isTypingTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  return el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName);
}

export type ListContext = 'inbox' | 'done' | 'mentions' | 'favorites' | 'saved' | 'alerts' | 'channel';

export function listPath(ws: Id, from: ListContext, channelId?: Id): string {
  if (from === 'inbox') return `/w/${ws}/inbox`;
  if (from === 'done') return `/w/${ws}/inbox?filter=done`;
  if (from === 'mentions') return `/w/${ws}/inbox?filter=mentions`;
  if (from === 'favorites') return `/w/${ws}/inbox?filter=favorites`;
  if (from === 'saved') return `/w/${ws}/saved`;
  if (from === 'alerts') return `/w/${ws}/alerts`;
  return `/w/${ws}/ch/${channelId}`;
}

export function threadPath(ws: Id, channelId: Id, threadId: Id, from?: ListContext, extra = ''): string {
  const q = from && from !== 'channel' ? '?in=' + from : '';
  return `/w/${ws}/ch/${channelId}/t/${threadId}${q}${extra}`;
}
