import { useEffect, useSyncExternalStore } from 'react';
import { api } from '../api/client.ts';
import type { Id, ReportTarget } from '../api/types.ts';
import { errorMessage, toast } from '../store/actions.ts';
import { getState, useStore } from '../store/store.ts';
import { t } from '../i18n/index.ts';

// Who you've blocked, loaded once on first use. A block hides that person's posts from the server's answers,
// so after blocking or unblocking the page reloads to show them the new way.
let blocked: ReadonlySet<Id> = new Set();
let loadedFor: Id | null = null;
const listeners = new Set<() => void>();

const set = (next: Id[]) => {
  blocked = new Set(next);
  for (const fn of listeners) fn();
};

// Per signed-in person, so a second account in the same tab never sees the first one's list.
export function loadBlocked(): void {
  const me = getState().me?.id ?? null;
  if (me === null || loadedFor === me) return;
  loadedFor = me;
  set([]);
  api.blockedUsers().then((rows) => loadedFor === me && set(rows.map((r) => r.userId)), () => { if (loadedFor === me) loadedFor = null; });
}

export function useBlocked(): ReadonlySet<Id> {
  const me = useStore((s) => s.me?.id);
  useEffect(loadBlocked, [me]);
  return useSyncExternalStore((fn) => {
    listeners.add(fn);
    return () => void listeners.delete(fn);
  }, () => blocked);
}

export async function setBlocked(userId: Id, block: boolean, reload: () => void = () => location.reload()): Promise<boolean> {
  try {
    await (block ? api.blockUser(userId) : api.unblockUser(userId));
  } catch (e) {
    toast({ tone: 'error', message: errorMessage(e) });
    return false;
  }
  const next = new Set(blocked);
  if (block) next.add(userId);
  else next.delete(userId);
  set([...next]);
  toast({ message: block ? t('safety.blocked') : t('safety.unblocked') });
  setTimeout(reload, 600);
  return true;
}

export interface ReportRequest {
  targetType: ReportTarget;
  targetId: Id;
}

let opener: ((r: ReportRequest) => void) | null = null;

export function setReportOpener(fn: ((r: ReportRequest) => void) | null): () => void {
  opener = fn;
  return () => {
    if (opener === fn) opener = null;
  };
}

export function openReport(r: ReportRequest): void {
  opener?.(r);
}
