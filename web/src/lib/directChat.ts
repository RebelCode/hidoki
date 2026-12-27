import type { Conversation, Id } from '../api/types.ts';

// The untitled chat with exactly these people that's already loaded, picked by the server's rule: a
// two-person private chat before a former group, then one with posts, then the one with the most
// history, then the oldest. The server is asked first; this is what opens when it won't answer.
export function reopenedConversation(all: Conversation[], ws: Id, userIds: Id[]): Conversation | undefined {
  const want = new Set(userIds);
  const rank = (c: Conversation) => [want.size === 2 && c.private !== false ? 1 : 0, c.lastObjIndex >= 0 ? 1 : 0, c.lastObjIndex, -c.id];
  const better = (a: number[], b: number[]) => {
    const at = a.findIndex((x, i) => x !== b[i]);
    return at >= 0 && a[at] > b[at];
  };
  return all
    .filter((c) => c.workspaceId === ws && !c.title && c.userIds.length === want.size && c.userIds.every((u) => want.has(u)))
    .reduce<Conversation | undefined>((best, c) => (!best || better(rank(c), rank(best)) ? c : best), undefined);
}
