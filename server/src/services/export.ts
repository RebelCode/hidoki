import { createReadStream, existsSync } from 'node:fs';
import path from 'node:path';
import { BRAND } from '../brand.ts';
import { all, type DB, type Param } from '../db/db.ts';
import type { FileRow } from '../db/rows.ts';
import { LEGACY_EXPORT_FORMAT } from '../legacy.ts';
import { canSeeChannel, canSeeConversation } from '../permissions.ts';
import { safeFileName } from './files.ts';
import { exportedPreview } from './link-preview.ts';
import { hidesAuthor, redactReference } from './system-messages.ts';
import { workspaceJson } from './serialize.ts';
import { getWorkspace } from './workspaces.ts';
import type { ZipEntry } from './zip.ts';

export const EXPORT_FORMAT_VERSION = 1;
export const EXPORT_FORMAT = `${BRAND.slug}-workspace-export`;
// Compat: exports written before the rename carry the old tag; anything reading an export accepts both.
export const isWorkspaceExport = (format: unknown): boolean => format === EXPORT_FORMAT || format === LEGACY_EXPORT_FORMAT;

const JSON_COLUMNS = new Set(['attachments', 'recipients', 'groups', 'actions', 'system_message', 'mask', 'default_recipients', 'default_groups', 'rule', 'poll', 'symbol', 'link_preview']);
const FLAG_COLUMNS = new Set([
  'deleted', 'pinned', 'closed', 'public', 'archived', 'use_default_recipients', 'bot', 'removed', 'pending',
  'favorited', 'in_inbox', 'done', 'starred', 'private', 'multiple', 'anonymous', 'add_to_summary', 'alerts',
]);

const camel = (key: string) => key.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase());

// When something is due to be erased is the server's own bookkeeping.
const INTERNAL_COLUMNS = new Set(['deleted_at', 'erased_at', 'erase_from', 'unlinked_at']);

function toJson(row: Record<string, unknown>, omit: string[] = []): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (INTERNAL_COLUMNS.has(key) || omit.includes(key)) continue;
    let v = value;
    if (JSON_COLUMNS.has(key) && typeof value === 'string') {
      try {
        v = JSON.parse(value);
        if (key === 'link_preview') v = exportedPreview(v as Parameters<typeof exportedPreview>[0]);
      } catch {
        v = value;
      }
    } else if (FLAG_COLUMNS.has(key) && typeof value === 'number') {
      v = value === 1;
    }
    out[camel(key)] = v;
  }
  return out;
}

const jsonl = (rows: unknown[]) => Buffer.from(rows.map((r) => JSON.stringify(r) + '\n').join(''), 'utf8');

function groupBy<T extends Record<string, unknown>>(rows: T[], key: keyof T) {
  const map = new Map<unknown, T[]>();
  for (const r of rows) {
    const list = map.get(r[key]);
    if (list) list.push(r);
    else map.set(r[key], [r]);
  }
  return map;
}

export type ExportScope = { viewerId: number } | 'full';

type Row = Record<string, unknown>;

export function snapshotWorkspace(db: DB, wsId: number, dataDir: string, scope: ExportScope) {
  const q = <T = Row>(sql: string, ...p: Param[]) => all<T & Row>(db, sql, ...p);
  const ws = getWorkspace(db, wsId)!;
  const viewer = scope === 'full' ? null : scope.viewerId;
  const live = (r: Row) => viewer === null || r.deleted !== 1;

  const channelRows = q('SELECT * FROM channels WHERE workspace_id = ? ORDER BY id', wsId)
    .filter((c) => viewer === null || canSeeChannel(db, viewer, c.id as number));
  const channelIds = new Set(channelRows.map((c) => c.id));
  const threadRows = q('SELECT * FROM threads WHERE workspace_id = ? ORDER BY id', wsId)
    .filter((t) => channelIds.has(t.channel_id) && live(t));
  const threadIds = new Set(threadRows.map((t) => t.id));
  const commentRows = q('SELECT * FROM comments WHERE workspace_id = ? ORDER BY thread_id, obj_index', wsId)
    .filter((c) => threadIds.has(c.thread_id) && live(c));
  const commentIds = new Set(commentRows.map((c) => c.id));
  const conversationRows = q('SELECT * FROM conversations WHERE workspace_id = ? ORDER BY id', wsId)
    .filter((c) => viewer === null || canSeeConversation(db, viewer, c.id as number));
  const conversationIds = new Set(conversationRows.map((c) => c.id));
  const messageRows = q('SELECT * FROM conversation_messages WHERE workspace_id = ? ORDER BY conversation_id, obj_index', wsId)
    .filter((m) => conversationIds.has(m.conversation_id) && live(m));
  const messageIds = new Set(messageRows.map((m) => m.id));
  const visibleTarget = (type: unknown, id: unknown) =>
    type === 'thread' ? threadIds.has(id) : type === 'comment' ? commentIds.has(id) : type === 'message' ? messageIds.has(id) : type === 'workspace';
  const ownOnly = (r: Row) => viewer === null || r.user_id === viewer;

  const authors = new Set([...threadRows, ...commentRows, ...messageRows].map((r) => r.creator));
  const users = q(
    `SELECT u.id, u.email, u.name, u.short_name, u.timezone, u.profession, u.lang, u.bot, u.pending, u.created_at,
       wu.role, wu.joined_at, coalesce(wu.removed, 1) AS removed
     FROM users u LEFT JOIN workspace_users wu ON wu.user_id = u.id AND wu.workspace_id = ?
     ORDER BY u.id`, wsId).filter((u) => u.role != null || authors.has(u.id)).map((r) => toJson(r));

  const groupMembers = groupBy(q('SELECT gm.group_id, gm.user_id FROM group_members gm JOIN groups g ON g.id = gm.group_id WHERE g.workspace_id = ? ORDER BY gm.user_id', wsId), 'group_id');
  const groups = q('SELECT * FROM groups WHERE workspace_id = ? ORDER BY id', wsId)
    .map((g) => ({ ...toJson(g), userIds: (groupMembers.get(g.id) ?? []).map((m) => m.user_id) }));

  const memberView = (m: Row, parentKey: string) =>
    ownOnly(m) ? toJson(m, [parentKey, 'twist_listed']) : { userId: m.user_id };
  const channelMembers = groupBy(q(
    'SELECT m.* FROM channel_members m JOIN channels c ON c.id = m.channel_id WHERE c.workspace_id = ? ORDER BY m.user_id', wsId), 'channel_id');
  const channels = channelRows
    .map((c) => ({ ...toJson(c), members: (channelMembers.get(c.id) ?? []).map((m) => memberView(m, 'channel_id')) }));

  const participants = groupBy(q(
    'SELECT p.thread_id, p.user_id FROM thread_participants p JOIN threads t ON t.id = p.thread_id WHERE t.workspace_id = ? ORDER BY p.user_id', wsId), 'thread_id');
  const threads = threadRows
    .map((t) => ({ ...toJson(t), participantIds: (participants.get(t.id) ?? []).map((p) => p.user_id) }));
  const threadStates = q(
    'SELECT s.* FROM thread_user_state s JOIN threads t ON t.id = s.thread_id WHERE t.workspace_id = ? ORDER BY s.thread_id, s.user_id', wsId)
    .filter((s) => threadIds.has(s.thread_id) && ownOnly(s)).map((s) => toJson(s));
  // Saved items' Later details (state, due date, reminder): each person's own, for posts in the export.
  const savedItems = q('SELECT * FROM saved_items WHERE workspace_id = ? ORDER BY user_id, target_type, target_id', wsId)
    .filter((s) => visibleTarget(s.target_type, s.target_id) && ownOnly(s)).map((s) => toJson(s));
  const comments = commentRows.map((c) => {
    const json = toJson(c) as Row;
    if (viewer !== null) {
      const shown = redactReference(db, json.systemMessage, viewer);
      if (hidesAuthor(json.systemMessage, shown)) json.creator = null;
      json.systemMessage = shown;
    }
    return json;
  });

  const convUsers = groupBy(q(
    'SELECT cu.* FROM conversation_users cu JOIN conversations c ON c.id = cu.conversation_id WHERE c.workspace_id = ? ORDER BY cu.user_id', wsId), 'conversation_id');
  const conversations = conversationRows
    .map((c) => ({ ...toJson(c), users: (convUsers.get(c.id) ?? []).map((u) => memberView(u, 'conversation_id')) }));
  const messages = messageRows.map((m) => toJson(m));

  const reactions = q(
    `SELECT r.* FROM reactions r WHERE
       (r.target_type = 'thread' AND r.target_id IN (SELECT id FROM threads WHERE workspace_id = ?))
       OR (r.target_type = 'comment' AND r.target_id IN (SELECT id FROM comments WHERE workspace_id = ?))
       OR (r.target_type = 'message' AND r.target_id IN (SELECT id FROM conversation_messages WHERE workspace_id = ?))
     ORDER BY r.target_type, r.target_id, r.created_at`, wsId, wsId, wsId)
    .filter((r) => visibleTarget(r.target_type, r.target_id)).map((r) => toJson(r));

  // Follow-ups on posts in the export; a member's export has the ones they asked for or were given.
  const followUps = q('SELECT * FROM follow_ups WHERE workspace_id = ? ORDER BY id', wsId)
    .filter((f) => visibleTarget(f.target_type, f.target_id) && (viewer === null || f.assignee_id === viewer || f.creator_id === viewer))
    .map((f) => toJson(f, ['surfaced_on']));

  // Polls with their options and counts. An anonymous poll's voters are left out of every export.
  const options = groupBy(q('SELECT o.* FROM poll_options o JOIN polls p ON p.id = o.poll_id WHERE p.workspace_id = ? ORDER BY o.position, o.id', wsId), 'poll_id');
  const votes = groupBy(q('SELECT v.option_id, v.user_id FROM poll_votes v JOIN polls p ON p.id = v.poll_id WHERE p.workspace_id = ? ORDER BY v.created_at, v.user_id', wsId), 'option_id');
  const polls = q('SELECT * FROM polls WHERE workspace_id = ? ORDER BY id', wsId)
    .filter((p) => visibleTarget(p.target_type, p.target_id))
    .map((p) => ({
      ...toJson(p),
      options: (options.get(p.id) ?? []).map((o) => {
        const voterIds = (votes.get(o.id) ?? []).map((v) => v.user_id);
        return { id: o.id, label: o.label, count: voterIds.length, ...(p.anonymous === 1 ? {} : { voterIds }) };
      }),
    }));
  // Send later: only the person's own, as in the app.
  const scheduledPosts = q('SELECT * FROM scheduled_posts WHERE workspace_id = ? ORDER BY send_at, id', wsId).filter(ownOnly).map((s) => toJson(s, ['credential_id']));
  const inChannels = (table: 'thread_templates' | 'recurring_threads') =>
    q(`SELECT * FROM ${table} WHERE workspace_id = ? ORDER BY id`, wsId).filter((r) => channelIds.has(r.channel_id)).map((r) => toJson(r, ['retry_at', 'credential_id']));
  const templates = inChannels('thread_templates');
  const recurring = inChannels('recurring_threads');

  const refs = groupBy(q(
    'SELECT r.* FROM file_refs r JOIN files f ON f.id = r.file_id WHERE f.workspace_id = ? ORDER BY r.created_at', wsId), 'file_id');
  const fileEntries: ZipEntry[] = [];
  const files = q<FileRow>('SELECT * FROM files WHERE workspace_id = ? ORDER BY created_at, id', wsId).flatMap((f) => {
    const fileRefs = (refs.get(f.id) ?? []).filter((r) => viewer === null || visibleTarget(r.target_type, r.target_id));
    if (viewer !== null && fileRefs.length === 0) return [];
    const abs = path.join(dataDir, f.path);
    const zipPath = existsSync(abs) ? `files/${f.id}/${safeFileName(f.file_name)}` : null;
    if (zipPath) fileEntries.push({ name: zipPath, data: () => createReadStream(abs) as AsyncIterable<Uint8Array> });
    return [{ ...toJson(f, ['path']), zipPath, refs: fileRefs.map((r) => ({ targetType: r.target_type, targetId: r.target_id })) }];
  });

  const tables = {
    users, groups, channels, threads, thread_states: threadStates, saved_items: savedItems, comments, conversations, messages, reactions,
    follow_ups: followUps, polls, scheduled_posts: scheduledPosts, thread_templates: templates, recurring_threads: recurring, files,
  };
  const manifest = {
    format: EXPORT_FORMAT,
    version: EXPORT_FORMAT_VERSION,
    exportedAt: Math.floor(Date.now() / 1000),
    scope: viewer === null ? 'full' : 'member',
    ...(viewer === null ? {} : { exportedBy: viewer }),
    workspace: workspaceJson(ws),
    counts: Object.fromEntries(Object.entries(tables).map(([k, v]) => [k, v.length])),
    files: Object.keys(tables).map((k) => `${k}.jsonl`),
  };
  const entries: ZipEntry[] = [
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2) + '\n') },
    ...Object.entries(tables).map(([k, rows]) => ({ name: `${k}.jsonl`, data: jsonl(rows) })),
    ...fileEntries,
  ];
  return { manifest, entries };
}