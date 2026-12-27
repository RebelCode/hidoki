import { one, type DB } from '../db/db.ts';
import {
  visibleUserIdsForChannel,
  visibleUserIdsForConversation,
  visibleUserIdsForThread,
  workspaceRole,
  workspaceUserIds,
} from '../permissions.ts';
import { eventLogFor, type Audience, type LogInput } from '../services/event-log.ts';
import type { Hub } from './hub.ts';

// Every change goes into the event log first. The hub delivers it once its transaction commits:
// on the WebSocket to the users computed here, filtered per connection by credential, and on the
// event streams to whoever the row's audience allows at that moment. toThread and toChannel keep
// their signatures; the legacy outgoing-webhook tap wraps them.
export function createEvents(db: DB, _hub: Hub) {
  const log = eventLogFor(db);
  const record = (userIds: Iterable<number>, type: string, workspaceId: number | null, data: unknown, audience: Audience,
    hint: Pick<LogInput, 'channelId' | 'threadId' | 'conversationId'> = {}) => {
    const ids = [...new Set(userIds)];
    log.record({ type, workspaceId, data, audience, ...hint }, { userIds: ids, event: { type, workspaceId, data } });
  };
  const toUsers = (userIds: Iterable<number>, type: string, workspaceId: number | null, data: unknown) => {
    const ids = [...new Set(userIds)];
    if (ids.length) record(ids, type, workspaceId, data, { users: ids });
  };
  const also = (ids: number[]) => (ids.length ? { users: [...new Set(ids)] } : {});
  const scopeOf = (table: 'channels' | 'conversations', id: number) =>
    one<{ w: number }>(db, `SELECT workspace_id AS w FROM ${table} WHERE id = ?`, id)?.w ?? null;

  return {
    toUsers,
    toWorkspace(workspaceId: number, type: string, data: unknown) {
      record(workspaceUserIds(db, workspaceId), type, workspaceId, data, { workspace: workspaceId });
    },
    toChannel(channelId: number, type: string, data: unknown, alsoUserIds: number[] = []) {
      record([...visibleUserIdsForChannel(db, channelId), ...alsoUserIds], type, scopeOf('channels', channelId), data,
        { channel: channelId, ...also(alsoUserIds) }, { channelId });
    },
    // Everyone who sees the channel but its guests. The object type is in NOT_FOR_GUESTS
    // (services/event-log.ts), which keeps guests out of the streams, feeds and webhooks too.
    toChannelMembers(channelId: number, type: string, data: unknown) {
      const ws = scopeOf('channels', channelId);
      const ids = [...visibleUserIdsForChannel(db, channelId)].filter((id) => ws === null || workspaceRole(db, ws, id) !== 'GUEST');
      record(ids, type, ws, data, { channel: channelId }, { channelId });
    },
    toThread(threadId: number, type: string, data: unknown) {
      const t = one<{ w: number; c: number }>(db, 'SELECT workspace_id AS w, channel_id AS c FROM threads WHERE id = ?', threadId);
      if (!t) return;
      record(visibleUserIdsForThread(db, threadId), type, t.w, data, { channel: t.c }, { threadId, channelId: t.c });
    },
    toConversation(conversationId: number, type: string, data: unknown, alsoUserIds: number[] = []) {
      record([...visibleUserIdsForConversation(db, conversationId), ...alsoUserIds], type, scopeOf('conversations', conversationId), data,
        { conversation: conversationId, ...also(alsoUserIds) }, { conversationId });
    },
  };
}

export type Events = ReturnType<typeof createEvents>;
