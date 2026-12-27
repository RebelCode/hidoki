import { one, type DB } from '../db/db.ts';
import type { Config } from '../config.ts';
import { commentJson, type CommentRow } from '../routes/comments.ts';
import { getThread, threadJson } from '../routes/threads.ts';
import { loadMessageJson, type MessageRow } from './conversations.ts';
import { addPayloadProjector, adoptLegacyWebhooks } from './webhook-delivery.ts';

// What full-payload and legacy webhooks send for each object: the shape the realtime events carry,
// read at delivery with no viewer, so nobody's own read state goes out, with where the object is now.
// Deleted objects send none.
export function installWebhookPayloads(db: DB, config: Pick<Config, 'secretKey' | 'secretKeyPrevious'>): void {
  addPayloadProjector('thread', (d, id) => {
    const t = getThread(d, id);
    return t && !t.deleted ? { data: threadJson(d, t), channelId: t.channel_id, conversationId: null } : undefined;
  });
  addPayloadProjector('comment', (d, id) => {
    const c = one<CommentRow>(d, 'SELECT * FROM comments WHERE id = ?', id);
    const t = c && !c.deleted ? getThread(d, c.thread_id) : undefined;
    return c && t && !t.deleted ? { data: commentJson(d, c, null), channelId: t.channel_id, conversationId: null } : undefined;
  });
  addPayloadProjector('message', (d, id) => {
    const m = one<MessageRow & { deleted?: number }>(d, 'SELECT * FROM conversation_messages WHERE id = ?', id);
    return m && !m.deleted ? { data: loadMessageJson(d, m), channelId: null, conversationId: m.conversation_id } : undefined;
  });
  adoptLegacyWebhooks(db, config);
}
