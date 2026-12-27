import { jsonParse, now, one, run, type DB } from '../../db/db.ts';
import { inScope, scopeTarget } from './store.ts';

export type OutboxKind = 'thread' | 'comment' | 'message' | 'reaction' | 'thread_state' | 'conversation_state';
export type OutboxOp = 'create' | 'update' | 'delete' | 'move' | 'add' | 'remove' | 'set';

export type OutboxItem = {
  kind: OutboxKind;
  localId: number;
  op: OutboxOp;
  userId?: number | null;
  payload?: Record<string, unknown>;
};

export type OutboxStatus = 'pending' | 'sending' | 'uncertain' | 'done' | 'failed' | 'skipped' | 'superseded' | 'paused' | 'quarantined';

export type OutboxRow = {
  id: number;
  workspace_id: number;
  kind: OutboxKind;
  local_id: number;
  op: OutboxOp;
  user_id: number | null;
  payload: string;
  status: OutboxStatus;
  attempts: number;
  next_at: number;
  sent_at: number | null;
  lease_until: number | null;
  twist_id: number | null;
  error: string | null;
  created_at: number;
};

let applying = 0;

export function asSync<T>(fn: () => T): T {
  applying++;
  try {
    return fn();
  } finally {
    applying--;
  }
}

export function syncEnabled(db: DB, workspaceId: number): boolean {
  return !!one(db, 'SELECT 1 FROM twist_sync WHERE workspace_id = ? AND enabled = 1', workspaceId);
}

const OPEN = "('pending', 'paused')";

const openRow = (db: DB, workspaceId: number, item: OutboxItem, op: OutboxOp, extra = '', ...params: (string | number)[]) =>
  one<OutboxRow>(db,
    `SELECT * FROM twist_outbox WHERE workspace_id = ? AND kind = ? AND local_id = ? AND op = ? AND status IN ${OPEN} AND coalesce(user_id, 0) = ?${extra} ORDER BY id DESC LIMIT 1`,
    workspaceId, item.kind, item.localId, op, item.userId ?? 0, ...params);

function isNativeSystemRow(db: DB, kind: string, localId: number): boolean {
  const table = kind === 'comment' ? 'comments' : kind === 'message' ? 'conversation_messages' : null;
  if (!table) return false;
  const row = one<{ system_message: string | null }>(db, `SELECT system_message FROM ${table} WHERE id = ?`, localId);
  return !!row?.system_message && jsonParse<{ native?: boolean } | null>(row.system_message, null)?.native === true;
}

export function enqueueTwist(db: DB, workspaceId: number, item: OutboxItem): void {
  if (applying > 0) return;
  const target = item.kind === 'reaction' && typeof item.payload?.targetType === 'string' ? item.payload.targetType : item.kind;
  if (isNativeSystemRow(db, target, item.localId)) return;
  const sync = one<{ enabled: number }>(db, 'SELECT enabled FROM twist_sync WHERE workspace_id = ?', workspaceId);
  if (!sync) return;
  if (!inScope(db, workspaceId, scopeTarget(db, item.kind, item.localId, item.payload))) return;
  const status = sync.enabled ? 'pending' : 'paused';
  const t = now();
  const payload = item.payload ?? {};
  if (item.op === 'update' && openRow(db, workspaceId, item, 'update')) return;
  if (item.op === 'set') {
    const latest = one<OutboxRow>(db,
      "SELECT * FROM twist_outbox WHERE workspace_id = ? AND kind = ? AND local_id = ? AND op = 'set' AND coalesce(user_id, 0) = ? ORDER BY id DESC LIMIT 1",
      workspaceId, item.kind, item.localId, item.userId ?? 0);
    if (latest && (latest.status === 'pending' || latest.status === 'paused')) {
      run(db, 'UPDATE twist_outbox SET payload = ?, status = ?, next_at = ? WHERE id = ?', JSON.stringify({ ...jsonParse(latest.payload, {}), ...payload }), status, t, latest.id);
      return;
    }
  }
  if (item.op === 'move') {
    run(db, `UPDATE twist_outbox SET status = 'superseded', error = 'a later move replaced it' WHERE workspace_id = ? AND kind = 'thread' AND local_id = ? AND op = 'move' AND status IN ${OPEN}`,
      workspaceId, item.localId);
  }
  if (item.kind === 'reaction') {
    const opposite = openRow(db, workspaceId, item, item.op === 'add' ? 'remove' : 'add', ' AND payload = ? AND attempts = 0', JSON.stringify(payload));
    if (opposite) {
      run(db, "UPDATE twist_outbox SET status = 'superseded' WHERE id = ?", opposite.id);
      return;
    }
  }
  if (item.op === 'delete') {
    const unsent = one(db,
      `SELECT 1 FROM twist_outbox WHERE workspace_id = ? AND kind = ? AND local_id = ? AND op = 'create' AND status IN ${OPEN}`,
      workspaceId, item.kind, item.localId);
    run(db, `UPDATE twist_outbox SET status = 'superseded' WHERE workspace_id = ? AND kind = ? AND local_id = ? AND status IN ${OPEN}`,
      workspaceId, item.kind, item.localId);
    if (unsent) return;
  }
  run(db,
    'INSERT INTO twist_outbox (workspace_id, kind, local_id, op, user_id, payload, status, next_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    workspaceId, item.kind, item.localId, item.op, item.userId ?? null, JSON.stringify(payload), status, t, t);
}

export function noteThreadMove(db: DB, workspaceId: number, threadId: number, channelId: number, userId: number): void {
  if (applying > 0) return;
  const mapped = one<{ source_id: number }>(db,
    "SELECT source_id FROM import_id_map WHERE source = 'twist' AND workspace_id = ? AND kind = 'thread' AND local_id = ?", workspaceId, threadId);
  if (!mapped) {
    const open = one(db,
      "SELECT 1 FROM twist_outbox WHERE workspace_id = ? AND kind = 'thread' AND local_id = ? AND op = 'create' AND status IN ('pending', 'paused', 'sending', 'quarantined')",
      workspaceId, threadId);
    if (open) enqueueTwist(db, workspaceId, { kind: 'thread', localId: threadId, op: 'move', userId, payload: { channelId } });
    return;
  }
  const synced = inScope(db, workspaceId, { channelId });
  run(db, "UPDATE import_id_map SET suspended = ?, suspended_at = ? WHERE source = 'twist' AND workspace_id = ? AND kind = 'thread' AND source_id = ?",
    synced ? 'moved here; waiting to move it in Twist' : "moved here to a channel that doesn't sync with Twist", now(), workspaceId, mapped.source_id);
  enqueueTwist(db, workspaceId, { kind: 'thread', localId: threadId, op: 'move', userId, payload: { channelId } });
}
