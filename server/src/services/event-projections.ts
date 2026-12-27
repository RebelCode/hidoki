import { callerSeesThread, threadObject } from '../routes/threads.ts';
import { commentObjects, type CommentRow } from '../routes/comments.ts';
import { getThread } from '../routes/threads.ts';
import { one, type DB } from '../db/db.ts';
import { canSeeConversation } from '../permissions.ts';
import { eventLogFor } from './event-log.ts';
import { loadMessageJson, type MessageRow } from './conversations.ts';

// Live channels (WebSocket, SSE, polling) carry the object as REST returns it to this viewer now
// (API-SPEC 3.10): read at delivery, so a deleted object, or one moved where the viewer or the
// credential can't follow, goes out as ids only. Reactions and inbox events name their thread,
// comment or message, so they get it too.
export function installObjectProjectors(db: DB): void {
  const log = eventLogFor(db);
  log.addProjector('thread', (row, viewer) => {
    const t = row.object_id == null ? undefined : getThread(db, row.object_id);
    if (!t || t.deleted || !callerSeesThread(db, viewer.userId, viewer.credential, t.id)) return undefined;
    return threadObject(db, t, viewer.userId);
  });
  log.addProjector('comment', (row, viewer) => {
    const c = row.object_id == null ? undefined : one<CommentRow>(db, 'SELECT * FROM comments WHERE id = ?', row.object_id);
    if (!c || c.deleted || !callerSeesThread(db, viewer.userId, viewer.credential, c.thread_id)) return undefined;
    return commentObjects(db, [c], viewer.userId, viewer.credential)[0];
  });
  log.addProjector('message', (row, viewer) => {
    const m = row.object_id == null ? undefined : one<MessageRow & { deleted?: number }>(db, 'SELECT * FROM conversation_messages WHERE id = ?', row.object_id);
    if (!m || m.deleted || !canSeeConversation(db, viewer.userId, m.conversation_id)) return undefined;
    return { object: 'message', ...loadMessageJson(db, m, viewer.userId) };
  });
}
