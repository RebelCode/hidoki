import type { Id } from '../api/types.ts';

// approval.* realtime events, for the cards and the inbox section to refresh themselves.
export type ApprovalEvent = { type: string; id: Id; status?: string; threadId?: Id | null; conversationId?: Id | null };
const listeners = new Set<(ev: ApprovalEvent) => void>();

export function onApprovalEvent(fn: (ev: ApprovalEvent) => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

export function emitApprovalEvent(type: string, data: unknown): void {
  const d = (data ?? {}) as Partial<ApprovalEvent>;
  if (typeof d.id !== 'number') return;
  const ev: ApprovalEvent = { type, id: d.id, status: d.status, threadId: d.threadId ?? null, conversationId: d.conversationId ?? null };
  listeners.forEach((fn) => fn(ev));
}
