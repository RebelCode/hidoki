import { all, jsonParse, now, one, run, type DB } from '../../db/db.ts';
import { LEGACY_TWIST_ORIGIN } from '../../legacy.ts';
import { openStored, sealStored, secretKeysFor, TWIST_SYNC_SEALED, twistSyncAad } from '../../services/stored-secrets.ts';

export const SOURCE = 'twist';
// Rows mapped by a send from here carry LOCAL_ORIGIN; Twist-born rows carry 'twist'.
export const LOCAL_ORIGIN = 'hidoki';
export const LEGACY_ORIGIN = LEGACY_TWIST_ORIGIN;
export const isLocalOrigin = (origin: string | null | undefined): boolean => origin === LOCAL_ORIGIN || origin === LEGACY_ORIGIN;
// For SQL: matches both values; the literals are constants, not input.
export const LOCAL_ORIGIN_SQL = `('${LOCAL_ORIGIN}', '${LEGACY_ORIGIN}')`;

export type MapKind = 'workspace' | 'user' | 'group' | 'channel' | 'thread' | 'comment' | 'conversation' | 'message';

export type SyncRow = {
  workspace_id: number;
  enabled: number;
  twist_workspace_id: number | null;
  api_base: string | null;
  oauth_base: string | null;
  client_id: string | null;
  client_secret_enc: string | null;
  sync_token_enc: string | null;
  sync_twist_user_id: number | null;
  fallback_prefix: string;
  hook_secret: string | null;
  hooks_subscribed: number;
  threads_cursor: number | null;
  conversations_cursor: number | null;
  cycles: number;
  last_sweep_at: number | null;
  last_run_at: number | null;
  last_duration_ms: number | null;
  last_calls: number | null;
  last_lag_seconds: number | null;
  last_error: string | null;
  generation: number;
  cooldown_until: number | null;
  reconcile_cursor: string;
  hooks_cleanup: string | null;
  sync_dms: number;
  hooks_token_enc: string | null;
  hooks_url: string | null;
  members_checked_at: number | null;
};

export type MapRow = {
  kind: MapKind;
  source_id: number;
  local_id: number;
  origin: 'twist' | typeof LOCAL_ORIGIN | typeof LEGACY_ORIGIN | null;
  local_hash: string | null;
  remote_hash: string | null;
  remote_edited_at: number | null;
  remote_updated_at: number | null;
  remote_changed_at: number | null;
  remote_index: number | null;
  remote_reactions: string | null;
  suspended: string | null;
  suspended_at: number | null;
};

export function syncRow(db: DB, workspaceId: number): SyncRow | undefined {
  const row = one<SyncRow>(db, 'SELECT * FROM twist_sync WHERE workspace_id = ?', workspaceId);
  if (!row) return row;
  const keys = secretKeysFor(db);
  for (const col of TWIST_SYNC_SEALED) row[col] = openStored(keys, twistSyncAad(col, workspaceId), row[col]);
  return row;
}

export function ensureSyncRow(db: DB, workspaceId: number): SyncRow {
  const t = now();
  run(db, 'INSERT OR IGNORE INTO twist_sync (workspace_id, created_at, updated_at) VALUES (?, ?, ?)', workspaceId, t, t);
  return syncRow(db, workspaceId)!;
}

export function updateSync(db: DB, workspaceId: number, patch: Partial<SyncRow>): void {
  const cols = Object.keys(patch);
  if (!cols.length) return;
  const keys = secretKeysFor(db);
  const value = (c: string) => {
    const v = (patch as Record<string, any>)[c] ?? null;
    return typeof v === 'string' && (TWIST_SYNC_SEALED as readonly string[]).includes(c) ? sealStored(keys, twistSyncAad(c, workspaceId), v) : v;
  };
  run(db, `UPDATE twist_sync SET ${cols.map((c) => c + ' = ?').join(', ')}, updated_at = ? WHERE workspace_id = ?`,
    ...cols.map(value), now(), workspaceId);
}

export function enabledWorkspaces(db: DB): number[] {
  return all<{ workspace_id: number }>(db, 'SELECT workspace_id FROM twist_sync WHERE enabled = 1').map((r) => r.workspace_id);
}

const MAP_COLS = 'kind, source_id, local_id, origin, local_hash, remote_hash, remote_edited_at, remote_updated_at, remote_index, remote_reactions, suspended, suspended_at, remote_changed_at';

export function mapBySource(db: DB, workspaceId: number, kind: MapKind, sourceId: number): MapRow | undefined {
  return one<MapRow>(db, `SELECT ${MAP_COLS} FROM import_id_map WHERE source = ? AND workspace_id = ? AND kind = ? AND source_id = ?`,
    SOURCE, workspaceId, kind, sourceId);
}

export function mapByLocal(db: DB, workspaceId: number, kind: MapKind, localId: number): MapRow | undefined {
  return one<MapRow>(db, `SELECT ${MAP_COLS} FROM import_id_map WHERE source = ? AND workspace_id = ? AND kind = ? AND local_id = ?`,
    SOURCE, workspaceId, kind, localId);
}

export const localIdOf = (db: DB, workspaceId: number, kind: MapKind, sourceId: number) => mapBySource(db, workspaceId, kind, sourceId)?.local_id;
export const twistIdOf = (db: DB, workspaceId: number, kind: MapKind, localId: number) => mapByLocal(db, workspaceId, kind, localId)?.source_id;

export type MapFields = Partial<Omit<MapRow, 'kind' | 'source_id' | 'local_id'>>;

export class MappingCollision extends Error {}

export function putMap(db: DB, workspaceId: number, kind: MapKind, sourceId: number, localId: number, fields: MapFields = {}): void {
  const bySource = mapBySource(db, workspaceId, kind, sourceId);
  const byLocal = mapByLocal(db, workspaceId, kind, localId);
  if ((bySource && bySource.local_id !== localId) || (byLocal && byLocal.source_id !== sourceId)) {
    throw new MappingCollision(`Twist ${kind} ${sourceId} and local ${kind} ${localId} are already linked elsewhere`);
  }
  if (!bySource) {
    run(db, 'INSERT INTO import_id_map (source, workspace_id, kind, source_id, local_id, created, origin) VALUES (?, ?, ?, ?, ?, 0, ?)',
      SOURCE, workspaceId, kind, sourceId, localId, fields.origin ?? 'twist');
  }
  setMap(db, workspaceId, kind, sourceId, fields);
}

export function suspendMap(db: DB, workspaceId: number, kind: MapKind, sourceId: number, reason: string, localId?: number): boolean {
  const m = mapBySource(db, workspaceId, kind, sourceId);
  if (!m || m.suspended === reason) return false;
  setMap(db, workspaceId, kind, sourceId, { suspended: reason, suspended_at: now() });
  syncLog(db, workspaceId, 'error', `Paused syncing this ${kind}: ${reason}`, { kind, localId: localId ?? m.local_id, twistId: sourceId });
  return true;
}

export function resumePaused(db: DB, workspaceId: number): void {
  if (!one(db, 'SELECT 1 FROM twist_sync WHERE workspace_id = ? AND enabled = 1', workspaceId)) return;
  run(db, "UPDATE twist_outbox SET status = 'pending', next_at = 0 WHERE workspace_id = ? AND status = 'paused'", workspaceId);
}

export function setMap(db: DB, workspaceId: number, kind: MapKind, sourceId: number, fields: MapFields): void {
  const cols = Object.keys(fields);
  if (!cols.length) return;
  run(db, `UPDATE import_id_map SET ${cols.map((c) => c + ' = ?').join(', ')} WHERE source = ? AND workspace_id = ? AND kind = ? AND source_id = ?`,
    ...cols.map((c) => (fields as Record<string, any>)[c] ?? null), SOURCE, workspaceId, kind, sourceId);
}

export type LogLevel = 'info' | 'conflict' | 'error';

export function syncLog(db: DB, workspaceId: number, level: LogLevel, message: string, ref: { kind?: string; localId?: number | null; twistId?: number | null } = {}): void {
  run(db, 'INSERT INTO twist_sync_log (workspace_id, at, level, kind, local_id, twist_id, message) VALUES (?, ?, ?, ?, ?, ?, ?)',
    workspaceId, now(), level, ref.kind ?? null, ref.localId ?? null, ref.twistId ?? null, message);
}

export type ScopeTarget = { channelId: number } | { conversationId: number } | null;

export function scopeTarget(db: DB, kind: string, localId: number, payload: Record<string, unknown> = {}): ScopeTarget {
  if (kind === 'thread' || kind === 'thread_state') {
    const t = one<{ channel_id: number }>(db, 'SELECT channel_id FROM threads WHERE id = ?', localId);
    return t ? { channelId: t.channel_id } : null;
  }
  if (kind === 'comment') {
    const t = one<{ channel_id: number }>(db, 'SELECT t.channel_id FROM comments c JOIN threads t ON t.id = c.thread_id WHERE c.id = ?', localId);
    return t ? { channelId: t.channel_id } : null;
  }
  if (kind === 'message') {
    const m = one<{ conversation_id: number }>(db, 'SELECT conversation_id FROM conversation_messages WHERE id = ?', localId);
    return m ? { conversationId: m.conversation_id } : null;
  }
  if (kind === 'conversation' || kind === 'conversation_state') return { conversationId: localId };
  if (kind === 'reaction' && typeof payload.targetType === 'string') return scopeTarget(db, payload.targetType, localId);
  return null;
}

export function inScope(db: DB, workspaceId: number, target: ScopeTarget): boolean {
  if (!target) return false;
  if ('channelId' in target) return !!one(db, 'SELECT 1 FROM twist_sync_channels WHERE workspace_id = ? AND channel_id = ?', workspaceId, target.channelId);
  return !!one(db, 'SELECT 1 FROM twist_sync WHERE workspace_id = ? AND sync_dms = 1', workspaceId)
    && !one(db, "SELECT 1 FROM twist_holds WHERE workspace_id = ? AND kind = 'conversation' AND local_id = ? AND decision = 'local_only'", workspaceId, target.conversationId);
}

export const objectInScope = (db: DB, workspaceId: number, kind: string, localId: number, payload?: Record<string, unknown>) =>
  inScope(db, workspaceId, scopeTarget(db, kind, localId, payload));

export function scopeChannelIds(db: DB, workspaceId: number): number[] {
  return all<{ channel_id: number }>(db, 'SELECT channel_id FROM twist_sync_channels WHERE workspace_id = ? ORDER BY channel_id', workspaceId).map((r) => r.channel_id);
}

export function holdObject(db: DB, workspaceId: number, kind: string, localId: number, reason: string): void {
  if (run(db, 'INSERT OR IGNORE INTO twist_holds (workspace_id, kind, local_id, reason, at) VALUES (?, ?, ?, ?, ?)', workspaceId, kind, localId, reason, now()).changes) {
    syncLog(db, workspaceId, 'error', `Held this ${kind} for an admin: ${reason}`, { kind, localId });
  }
}

export const WHOLE_THREAD_UNREAD = -2;

export function userBaseline(db: DB, workspaceId: number, userId: number, kind: 'thread' | 'conversation', localId: number): Record<string, unknown> {
  return jsonParse(one<{ state: string }>(db, 'SELECT state FROM twist_user_state WHERE workspace_id = ? AND user_id = ? AND kind = ? AND local_id = ?',
    workspaceId, userId, kind, localId)?.state ?? null, {});
}

export function mergeBaseline(db: DB, workspaceId: number, userId: number, kind: 'thread' | 'conversation', localId: number, patch: Record<string, unknown>): void {
  run(db, 'INSERT INTO twist_user_state (workspace_id, user_id, kind, local_id, state) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET state = excluded.state',
    workspaceId, userId, kind, localId, JSON.stringify({ ...userBaseline(db, workspaceId, userId, kind, localId), ...patch }));
}
