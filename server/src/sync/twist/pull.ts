import { all, jsonParse, now, one, run, tx, type DB } from '../../db/db.ts';
import type { ChannelRow } from '../../db/rows.ts';
import type { Deps } from '../../http.ts';
import { readByIndex } from '../../importers/twist/by-index.ts';
import { listConversations } from '../../importers/twist/export-conversations.ts';
import { pageByTs } from '../../importers/twist/export.ts';
import { mapAttachments, ownPlaceholder } from '../../importers/twist/load.ts';
import { keepMaskPicture, withStoredPicture } from '../../importers/twist/mask-pictures.ts';
import { normalizeTwistSystem } from '../../importers/twist/system.ts';
import { visibleUserIdsForChannel } from '../../permissions.ts';
import { createCommentRecord, publishComment, queueCommentPreview, type CommentRow } from '../../routes/comments.ts';
import { reactionsOf, type ReactionTarget } from '../../routes/reactions.ts';
import { createThreadRecord, getThread, publishThread, queueThreadPreview } from '../../routes/threads.ts';
import { loadMessageJson, postMessage, queueMessagePreview, settleLastActive, type MessageRow } from '../../services/conversations.ts';
import { httpUrl } from '../../services/content.ts';
import { publishUnread } from '../../services/notify.ts';
import { keepPollOnEdit } from '../../services/polls.ts';
import { twistPlaceholderEmail, twistStatus } from '../../services/users.ts';
import { recordDecision } from '../../services/workspaces.ts';
import { indexComment, indexMessage, reindexThread, unindex, unindexThread } from '../../services/search-index.ts';
import { isTransient, TwistFencedError, type TwistApi } from './api.ts';
import { fromTwistContent, hashParts, localHash, remoteHash, stripPrefix, type LinkContext } from './content.ts';
import { queueTwistFiles } from './files.ts';
import { explains, openIfShort, POSTS, type HistoryKind } from './history-store.ts';
import { asSync } from './outbox.ts';
import { markReauth, prefixFor, quarantineCandidate } from './push.ts';
import { inScope, isLocalOrigin, localIdOf, mapByLocal, mapBySource, putMap, scopeChannelIds, setMap, suspendMap, syncLog, twistIdOf, type MapRow, type SyncRow } from './store.ts';

type Any = Record<string, any>;

export type ConnectedUser = { userId: number; twistUserId: number; api: TwistApi };

export type Stats = {
  created: number;
  updated: number;
  deleted: number;
  conflicts: number;
  pushed: number;
  failed: number;
  lag: number[];
};

export type Dirty = { threads: Set<number>; conversations: Set<number>; comments: Set<number>; messages: Set<number> };

export type SyncCtx = {
  deps: Deps;
  db: DB;
  wsId: number;
  twistWs: number;
  row: SyncRow;
  api: TwistApi;
  link: LinkContext;
  connected: ConnectedUser[];
  stats: Stats;
  sweep: boolean;
  sweepWindow: number;
  dirty: Dirty;
  usersRefreshed?: boolean;
  // Why Twist's member list, or part of it, couldn't be read for now.
  usersFailed?: Error;
  reauth: Set<number>;
  fence: () => void;
  resumeAfterDrain?: boolean;
  pullFailed?: boolean;
  itemCheck?: () => void;
  remoteChannels?: Map<number, Any | null>;
  convCap?: number;
  threadCap?: number;
  incomplete?: string[];
};

export function applyTx<T>(ctx: SyncCtx, fn: () => T): T {
  return tx(ctx.db, () => {
    ctx.fence();
    return asSync(fn);
  });
}

export function noteIncomplete(ctx: SyncCtx, unit: string) {
  (ctx.incomplete ??= []).push(unit);
}

export const MISSING_THREAD = "Twist can't find this thread: it was deleted, or moved somewhere the sync account can't see";

const PAGE = 100;
const BIG_PAGE = 500;
const SEP = ' ';
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const ids = (v: unknown) => (Array.isArray(v) ? v.filter(num) : []);
const bool = (v: unknown) => (v ? 1 : 0);

export function allocId(db: DB, table: string, preferred: number): number {
  if (Number.isSafeInteger(preferred) && preferred > 0 && !one(db, `SELECT 1 FROM ${table} WHERE id = ?`, preferred)) return preferred;
  return one<{ id: number }>(db, `SELECT coalesce(max(id), 0) + 1 AS id FROM ${table}`)!.id;
}

// Not complete: rows older than stuckAt weren't read. full says it stopped at the page limit; otherwise
// more rows share the second stuckAt than one page holds.
export type Paged = { rows: Any[]; complete: boolean; stuckAt: number | null; full?: boolean };

const MAX_PAGES = 200;

export async function pagedNewer(fetchPage: (older: number | undefined, limit: number) => Promise<Any[]>, tsKey: string, since: number,
  opts: { before?: number; pages?: number } = {}): Promise<Paged> {
  const byId = new Map<number, Any>();
  let older = opts.before;
  let limit = PAGE;
  for (let i = 0; i < (opts.pages ?? MAX_PAGES); i++) {
    const page = await fetchPage(older, limit);
    let added = 0;
    for (const r of page) {
      if ((r[tsKey] ?? 0) <= since || byId.has(r.id)) continue;
      byId.set(r.id, r);
      added++;
    }
    if (page.length < PAGE) return { rows: [...byId.values()], complete: true, stuckAt: null };
    const min = Math.min(...page.map((r) => r[tsKey] ?? 0));
    if (min <= since) return { rows: [...byId.values()], complete: true, stuckAt: null };
    const stuck = added === 0 || min + 1 === older;
    if (stuck) {
      if (limit < BIG_PAGE) {
        limit = BIG_PAGE;
        continue;
      }
      return { rows: [...byId.values()], complete: false, stuckAt: min };
    }
    older = min + 1;
  }
  return { rows: [...byId.values()], complete: false, stuckAt: older ?? null, full: true };
}

// A long conversation or thread is read this many posts at a time, newest first; history.ts reads the rest.
const NEWEST_PAGES = 20;
const NEWEST = NEWEST_PAGES * PAGE;
const LATE = 86400;

// Posts that belong before one that's already here and were written a while ago: history.ts puts them in
// their place without telling anyone. Applying them as new would add them at the end and notify people.
function splitLate(ctx: SyncCtx, kind: HistoryKind, localId: number, rows: Any[]): { rows: Any[]; late: boolean } {
  const { table, parent } = POSTS[kind];
  const top = one<{ i: number | null }>(ctx.db,
    `SELECT max(m.remote_index) AS i FROM ${table} x JOIN import_id_map m ON m.source = 'twist' AND m.workspace_id = ? AND m.kind = ? AND m.local_id = x.id WHERE x.${parent} = ?`,
    ctx.wsId, kind, localId)?.i;
  if (top === null || top === undefined) return { rows, late: false };
  const before = now() - LATE;
  const kept = rows.filter((r) => !(num(r.obj_index) && r.obj_index < top && (r.posted_ts ?? 0) < before && !r.deleted && !mapBySource(ctx.db, ctx.wsId, kind, r.id)));
  return { rows: kept, late: kept.length < rows.length };
}

export const localUser = (ctx: SyncCtx, twistId: unknown) => (num(twistId) ? localIdOf(ctx.db, ctx.wsId, 'user', twistId) ?? null : null);

export function activeMembers(ctx: SyncCtx): Set<number> {
  return new Set(all<{ user_id: number }>(ctx.db, 'SELECT user_id FROM workspace_users WHERE workspace_id = ? AND removed = 0', ctx.wsId).map((r) => r.user_id));
}

export const localUsers = (ctx: SyncCtx, v: unknown, members?: Set<number>) =>
  [...new Set(ids(v).map((id) => localUser(ctx, id)).filter((x): x is number => x !== null && (!members || members.has(x))))];

export const localGroups = (ctx: SyncCtx, v: unknown) =>
  [...new Set(ids(v).map((id) => localIdOf(ctx.db, ctx.wsId, 'group', id)).filter((x): x is number => x !== undefined))];

export const reactionUsers = (o: Any) => Object.values((o.reactions ?? {}) as Record<string, unknown>).flatMap((v) => ids(v));

const MEMBERS_EVERY = 86400;

// Everyone Twist lists in the workspace, removed people included. complete: both halves arrived and
// the account that asked is among them, so someone missing really isn't listed.
async function listMembers(ctx: SyncCtx): Promise<{ list: Any[]; complete: boolean }> {
  const current = await ctx.api.get<Any[]>('workspace_users/get', { id: ctx.twistWs }, ctx.api.v4);
  if (!Array.isArray(current)) throw new Error("Twist didn't send the member list");
  const self = one<{ id: number | null }>(ctx.db, 'SELECT sync_twist_user_id AS id FROM twist_sync WHERE workspace_id = ?', ctx.wsId)?.id;
  let complete = current.length > 0 && current.every((u) => num(u?.id)) && (!num(self) || current.some((u) => u.id === self));
  const byId = new Map(current.map((u) => [u.id, u]));
  try {
    const removed = await ctx.api.get<Any[]>('workspace_users/get', { id: ctx.twistWs, archived: true }, ctx.api.v4);
    if (!Array.isArray(removed)) complete = false;
    else for (const u of removed) byId.set(u.id, u);
  } catch (err) {
    if (err instanceof TwistFencedError) throw err;
    if (isTransient(err)) ctx.usersFailed = err as Error;
    complete = false;
  }
  return { list: [...byId.values()], complete };
}

// Brings every mapped person's Twist status up to date from a complete list. Only someone still
// waiting to join is also taken out or put back, and never against a removal made here.
function recordMembers(ctx: SyncCtx, list: Any[]): void {
  const byId = new Map(list.map((u) => [u.id, u]));
  const takenOut: number[] = [];
  for (const m of all<{ source_id: number; user_id: number; twist_status: string | null; removed: number; removed_here: number; pending: number }>(ctx.db,
    `SELECT m.source_id, wu.user_id, wu.twist_status, wu.removed, wu.removed_here, u.pending FROM import_id_map m
     JOIN workspace_users wu ON wu.workspace_id = m.workspace_id AND wu.user_id = m.local_id JOIN users u ON u.id = m.local_id
     WHERE m.source = 'twist' AND m.kind = 'user' AND m.workspace_id = ?`, ctx.wsId)) {
    const listed = byId.get(m.source_id);
    const status = listed ? twistStatus(listed.removed) : m.twist_status === 'removed' ? 'removed' : null;
    const removed = m.pending && !m.removed_here && status ? bool(status === 'removed') : m.removed;
    if (status === m.twist_status && removed === m.removed) continue;
    run(ctx.db, 'UPDATE workspace_users SET twist_status = ?, removed = ? WHERE workspace_id = ? AND user_id = ?', status, removed, ctx.wsId, m.user_id);
    if (removed && !m.removed) takenOut.push(m.user_id);
  }
  recordDecision(ctx.db, ctx.wsId, takenOut, 'removed');
  run(ctx.db, 'UPDATE twist_sync SET members_checked_at = ? WHERE workspace_id = ?', now(), ctx.wsId);
}

export async function refreshMembers(ctx: SyncCtx): Promise<void> {
  const last = one<{ at: number | null }>(ctx.db, 'SELECT members_checked_at AS at FROM twist_sync WHERE workspace_id = ?', ctx.wsId)?.at;
  if (last && last > now() - MEMBERS_EVERY) return;
  const { list, complete } = await listMembers(ctx);
  if (!complete) throw new Error('it was incomplete');
  applyTx(ctx, () => recordMembers(ctx, list));
}

export async function ensureUsers(ctx: SyncCtx, twistIds: Iterable<unknown>): Promise<void> {
  const missing = new Set([...twistIds].filter(num).filter((id) => localIdOf(ctx.db, ctx.wsId, 'user', id) === undefined));
  if (!missing.size || ctx.usersRefreshed) return;
  ctx.usersRefreshed = true;
  ctx.usersFailed = undefined;
  const { list, complete } = await listMembers(ctx).catch((err) => {
    if (isTransient(err)) ctx.usersFailed = err;
    throw err;
  });
  const t = now();
  applyTx(ctx, () => {
    for (const u of list) {
      if (!missing.has(u.id)) continue;
      // Same rules as the importer: a placeholder in another workspace is someone else's, and Twist's
      // email is only a claim until the person proves it. An account in use gets only a current member's.
      const email = String(u.email ?? '').trim().toLowerCase();
      const placeholderEmail = twistPlaceholderEmail(u.id, ctx.wsId);
      const match = email ? one<{ id: number; pending: number }>(ctx.db, 'SELECT id, pending FROM users WHERE lower(trim(email)) = ?', email) : undefined;
      const linkable = match && (match.pending || u.removed === false) && (one(ctx.db, 'SELECT 1 FROM workspace_users WHERE workspace_id = ? AND user_id = ?', ctx.wsId, match.id) ||
        (match.pending && !one(ctx.db, 'SELECT 1 FROM workspace_users WHERE user_id = ?', match.id)));
      let local = linkable ? match.id : ownPlaceholder(ctx.db, ctx.wsId, placeholderEmail, email);
      if (local === undefined) {
        local = allocId(ctx.db, 'users', u.id);
        const name = String(u.name || u.short_name || email || placeholderEmail).trim();
        run(ctx.db,
          'INSERT INTO users (id, email, claim_email, name, short_name, password_hash, timezone, profession, bot, pending, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, 1, ?)',
          local, placeholderEmail, email || null, name, String(u.short_name || name.split(/\s+/)[0] || name), u.timezone || 'UTC', u.profession || '', bool(u.bot), t);
      }
      const role = ['ADMIN', 'USER', 'GUEST'].includes(u.user_type) ? u.user_type : 'USER';
      run(ctx.db,
        'INSERT INTO workspace_users (workspace_id, user_id, role, joined_at, removed, twist_status) VALUES (?, ?, ?, ?, ?, ?) ' +
          'ON CONFLICT(workspace_id, user_id) DO UPDATE SET twist_status = excluded.twist_status',
        ctx.wsId, local, role, t, bool(u.removed), twistStatus(u.removed));
      putMap(ctx.db, ctx.wsId, 'user', u.id, local, { origin: 'twist' });
      syncLog(ctx.db, ctx.wsId, 'info', 'Added a Twist member', { kind: 'user', localId: local, twistId: u.id });
    }
    if (complete) recordMembers(ctx, list);
  });
}

// The people in a conversation. Fails while Twist's member list can't be read, or someone in it who isn't
// known here yet would look like a difference between the two sides, which pauses the conversation.
export async function ensureMembers(ctx: SyncCtx, twistIds: unknown): Promise<void> {
  const members = ids(twistIds);
  await ensureUsers(ctx, members);
  if (ctx.usersFailed && members.some((id) => localIdOf(ctx.db, ctx.wsId, 'user', id) === undefined)) throw ctx.usersFailed;
}

export function maskOf(ctx: SyncCtx, sm: unknown): { name: string; avatarUrl: string | null } | null {
  if (!sm || typeof sm !== 'object') return null;
  const s = sm as Any;
  if (!s.mask_type && s.type !== 'USER_MASK') return null;
  return withStoredPicture(ctx.db, ctx.wsId, { name: String(s.poster ?? s.initiator_name ?? ''), avatarUrl: httpUrl(s.avatar_url) });
}

export function systemOf(ctx: SyncCtx, sm: unknown): string | null {
  return normalizeTwistSystem(sm, (kind, id) => (kind === 'user' ? localUser(ctx, id) : localIdOf(ctx.db, ctx.wsId, kind, id) ?? null));
}

export const attachmentsIn = (list: unknown): Any[] => mapAttachments(list, new Map(), { local: 0, remote: 0, links: 0 }) as Any[];

// The post routes keep only the attachment fields a person may set, so a new post from Twist loses the
// mark that an attachment is a Twist upload (load.ts isUpload). It goes back on here: the Twist file
// backfill copies only marked attachments.
function keepUploadMark(ctx: SyncCtx, table: 'threads' | 'comments' | 'conversation_messages', id: number, mapped: Any[]) {
  const uploads = new Set(mapped.filter((a) => a.remote === true).map((a) => a.url));
  if (!uploads.size) return;
  const stored = jsonParse<Any[]>(one<{ attachments: string }>(ctx.db, `SELECT attachments FROM ${table} WHERE id = ?`, id)?.attachments, []);
  let changed = false;
  const next = stored.map((a) => {
    if (!a || a.fileId || a.remote === true || !uploads.has(a.url)) return a;
    changed = true;
    return { ...a, remote: true };
  });
  if (changed) run(ctx.db, `UPDATE ${table} SET attachments = ? WHERE id = ?`, JSON.stringify(next), id);
}

function pendingLocalEdit(ctx: SyncCtx, kind: string, localId: number): boolean {
  return !!one(ctx.db,
    "SELECT 1 FROM twist_outbox WHERE workspace_id = ? AND kind = ? AND local_id = ? AND op = 'update' AND status IN ('pending', 'sending', 'uncertain')",
    ctx.wsId, kind, localId);
}

type EditKind = 'thread' | 'comment' | 'message';
const TABLE: Record<EditKind, string> = { thread: 'threads', comment: 'comments', message: 'conversation_messages' };

export function applyRemoteEdit(ctx: SyncCtx, kind: EditKind, m: MapRow, row: Any, o: Any): boolean {
  const rh = remoteHash(o);
  const revisionAdvanced = o.last_edited_ts != null && o.last_edited_ts !== m.remote_edited_at;
  if (rh === m.remote_hash && !revisionAdvanced) return false;
  const fields = { remote_hash: rh, remote_edited_at: o.last_edited_ts ?? null };
  if (row.deleted) {
    setMap(ctx.db, ctx.wsId, kind, m.source_id, fields);
    return false;
  }
  if (pendingLocalEdit(ctx, kind, row.id)) {
    ctx.stats.conflicts++;
    const twistTs = o.last_edited_ts ?? o.posted_ts ?? 0;
    const localTs = row.last_edited_at ?? row.posted_at ?? 0;
    if (twistTs <= localTs) {
      syncLog(ctx.db, ctx.wsId, 'conflict', `Edited on both sides; kept the edit made here (${localTs} >= ${twistTs})`, { kind, localId: row.id, twistId: m.source_id });
      setMap(ctx.db, ctx.wsId, kind, m.source_id, fields);
      return false;
    }
    run(ctx.db, "UPDATE twist_outbox SET status = 'superseded' WHERE workspace_id = ? AND kind = ? AND local_id = ? AND op = 'update' AND status IN ('pending', 'sending', 'uncertain')",
      ctx.wsId, kind, row.id);
    syncLog(ctx.db, ctx.wsId, 'conflict', `Edited on both sides; kept the Twist edit (${twistTs} > ${localTs})`, { kind, localId: row.id, twistId: m.source_id });
  }
  const prefix = isLocalOrigin(m.origin) ? prefixFor(ctx, row.creator) : null;
  const pulled = stripPrefix(prefix, fromTwistContent(ctx.link, o.content ?? ''));
  // Twist holds a poll as text: only the words around it change here, and the poll stays.
  const kept = keepPollOnEdit(row.parts, { content: pulled });
  const content = kept?.content ?? pulled;
  const filesChanged = m.remote_hash !== null && hashParts(m.remote_hash).files !== hashParts(rh).files;
  const sets: string[] = [];
  const params: (string | number | null)[] = [];
  if (content !== row.content) sets.push('content = ?'), params.push(content);
  if (kept && kept.parts !== row.parts) sets.push('parts = ?'), params.push(kept.parts);
  if (kind === 'thread' && typeof o.title === 'string' && o.title !== row.title) sets.push('title = ?'), params.push(o.title);
  if (filesChanged) sets.push('attachments = ?'), params.push(JSON.stringify(attachmentsIn(o.attachments)));
  if (sets.length) {
    sets.push('last_edited_at = ?');
    params.push(o.last_edited_ts ?? now());
    run(ctx.db, `UPDATE ${TABLE[kind]} SET ${sets.join(', ')} WHERE id = ?`, ...params, row.id);
    ctx.stats.updated++;
  }
  const fresh = one<Any>(ctx.db, `SELECT * FROM ${TABLE[kind]} WHERE id = ?`, row.id)!;
  setMap(ctx.db, ctx.wsId, kind, m.source_id, { ...fields, local_hash: localHash(fresh), ...(sets.length ? { remote_changed_at: now() } : {}) });
  if (sets.length) queueTwistFiles(ctx.db, ctx.wsId, kind, row.id, { edited: true });
  return sets.length > 0;
}

export function mergeReactions(ctx: SyncCtx, type: ReactionTarget, m: MapRow, localId: number, remote: unknown): boolean {
  const pairs = (map: unknown) => {
    const out = new Set<string>();
    if (!map || typeof map !== 'object') return out;
    for (const [emoji, users] of Object.entries(map as Any)) for (const u of localUsers(ctx, users)) out.add(emoji + SEP + u);
    return out;
  };
  const r = pairs(remote);
  const b = pairs(jsonParse(m.remote_reactions, {}));
  const local = new Set(all<{ emoji: string; user_id: number }>(ctx.db, 'SELECT emoji, user_id FROM reactions WHERE target_type = ? AND target_id = ?', type, localId)
    .map((x) => x.emoji + SEP + x.user_id));
  const pending = new Set(all<{ user_id: number; payload: string }>(ctx.db,
    "SELECT user_id, payload FROM twist_outbox WHERE workspace_id = ? AND kind = 'reaction' AND local_id = ? AND status IN ('pending', 'sending', 'uncertain')",
    ctx.wsId, localId).filter((x) => jsonParse<Any>(x.payload, {}).targetType === type).map((x) => jsonParse<Any>(x.payload, {}).emoji + SEP + x.user_id));
  let changed = false;
  const t = now();
  for (const p of r) {
    if (b.has(p) || local.has(p) || pending.has(p)) continue;
    const [emoji, uid] = p.split(SEP);
    run(ctx.db, 'INSERT OR IGNORE INTO reactions (target_type, target_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?, ?)', type, localId, Number(uid), emoji!, t);
    changed = true;
  }
  for (const p of b) {
    if (r.has(p) || !local.has(p) || pending.has(p)) continue;
    const [emoji, uid] = p.split(SEP);
    run(ctx.db, 'DELETE FROM reactions WHERE target_type = ? AND target_id = ? AND user_id = ? AND emoji = ?', type, localId, Number(uid), emoji!);
    changed = true;
  }
  setMap(ctx.db, ctx.wsId, type, m.source_id, { remote_reactions: JSON.stringify(remote ?? {}) });
  return changed;
}

function publishReactions(ctx: SyncCtx, type: ReactionTarget, localId: number, threadId: number | null, conversationId: number | null) {
  const data = { targetType: type, targetId: localId, reactions: reactionsOf(ctx.db, type, localId) };
  if (threadId) ctx.deps.events.toThread(threadId, 'reaction.updated', data);
  else if (conversationId) ctx.deps.events.toConversation(conversationId, 'reaction.updated', data);
}

function noteLag(ctx: SyncCtx, posted: unknown) {
  if (num(posted) && now() - posted < 600) ctx.stats.lag.push(Math.max(0, now() - posted));
}

export function deleteLocalThread(ctx: Pick<SyncCtx, 'db' | 'wsId' | 'deps' | 'stats'>, id: number) {
  const t = getThread(ctx.db, id);
  if (!t || t.deleted) return;
  const audience = visibleUserIdsForChannel(ctx.db, t.channel_id);
  run(ctx.db, "UPDATE twist_outbox SET status = 'superseded' WHERE workspace_id = ? AND kind = 'thread' AND local_id = ? AND status = 'pending'", ctx.wsId, id);
  run(ctx.db, 'UPDATE threads SET deleted = 1 WHERE id = ?', id);
  run(ctx.db, 'DELETE FROM follow_ups WHERE thread_id = ?', id);
  unindexThread(ctx.db, id);
  ctx.stats.deleted++;
  ctx.deps.events.toUsers(audience, 'thread.deleted', t.workspace_id, { id, channelId: t.channel_id });
  publishUnread(ctx.deps, t.workspace_id, all<{ user_id: number }>(ctx.db, 'SELECT user_id FROM thread_user_state WHERE thread_id = ? AND in_inbox = 1', id).map((r) => r.user_id));
}

export function deleteLocalComment(ctx: SyncCtx, c: CommentRow) {
  if (c.deleted) return;
  run(ctx.db, "UPDATE twist_outbox SET status = 'superseded' WHERE workspace_id = ? AND kind = 'comment' AND local_id = ? AND status = 'pending'", ctx.wsId, c.id);
  run(ctx.db, 'UPDATE comments SET deleted = 1, deleted_by = NULL WHERE id = ?', c.id);
  run(ctx.db, "DELETE FROM follow_ups WHERE target_type = 'comment' AND target_id = ?", c.id);
  if (!c.system_message) run(ctx.db, 'UPDATE threads SET comment_count = max(comment_count - 1, 0) WHERE id = ?', c.thread_id);
  unindex(ctx.db, 'comment', c.id);
  ctx.stats.deleted++;
  ctx.deps.events.toThread(c.thread_id, 'comment.deleted', { id: c.id, threadId: c.thread_id, channelId: c.channel_id });
}

export function deleteLocalMessage(ctx: SyncCtx, m: MessageRow) {
  if (m.deleted) return;
  run(ctx.db, "UPDATE twist_outbox SET status = 'superseded' WHERE workspace_id = ? AND kind = 'message' AND local_id = ? AND status = 'pending'", ctx.wsId, m.id);
  run(ctx.db, "UPDATE conversation_messages SET deleted = 1, content = '', attachments = '[]' WHERE id = ?", m.id);
  run(ctx.db, "DELETE FROM follow_ups WHERE target_type = 'message' AND target_id = ?", m.id);
  run(ctx.db, "DELETE FROM reactions WHERE target_type = 'message' AND target_id = ?", m.id);
  unindex(ctx.db, 'message', m.id);
  ctx.stats.deleted++;
  ctx.deps.events.toConversation(m.conversation_id, 'message.deleted', { id: m.id, conversationId: m.conversation_id });
}

const userName = (ctx: SyncCtx, id: number) => one<{ name: string }>(ctx.db, 'SELECT name FROM users WHERE id = ?', id)?.name ?? '';

function applyThread(ctx: SyncCtx, t: Any, channel: ChannelRow): number | undefined {
  const m = mapBySource(ctx.db, ctx.wsId, 'thread', t.id);
  if (!m) {
    if (quarantineCandidate(ctx, 'thread', t, t.channel_id)) return undefined;
    const creator = localUser(ctx, t.creator);
    if (creator === null) {
      syncLog(ctx.db, ctx.wsId, 'error', 'Skipped a Twist thread by an unknown user', { kind: 'thread', twistId: t.id });
      return undefined;
    }
    const attachments = attachmentsIn(t.attachments);
    const thread = createThreadRecord(ctx.deps, {
      channel,
      title: String(t.title ?? ''),
      content: fromTwistContent(ctx.link, t.content ?? ''),
      attachments: attachments as never,
      recipients: localUsers(ctx, t.recipients, activeMembers(ctx)),
      groups: localGroups(ctx, t.groups),
      mask: maskOf(ctx, t.system_message),
      creatorId: creator,
      creatorName: userName(ctx, creator),
    });
    run(ctx.db, 'UPDATE threads SET posted_at = ?, last_updated_at = ?, last_edited_at = ?, pinned = ?, pinned_at = ?, closed = ? WHERE id = ?',
      t.posted_ts ?? thread.posted_at, Math.max(t.posted_ts ?? 0, thread.posted_at), t.last_edited_ts ?? null, bool(t.pinned), t.pinned_ts ?? null,
      bool(t.closed), thread.id);
    keepUploadMark(ctx, 'threads', thread.id, attachments);
    putMap(ctx.db, ctx.wsId, 'thread', t.id, thread.id, {
      origin: 'twist', remote_hash: remoteHash(t), local_hash: localHash(getThread(ctx.db, thread.id)!),
      remote_edited_at: t.last_edited_ts ?? null, remote_reactions: '{}',
    });
    keepMaskPicture(ctx.db, ctx.wsId, 'thread', thread.id);
    queueTwistFiles(ctx.db, ctx.wsId, 'thread', thread.id);
    if (mergeReactions(ctx, 'thread', mapBySource(ctx.db, ctx.wsId, 'thread', t.id)!, thread.id, t.reactions)) publishReactions(ctx, 'thread', thread.id, thread.id, null);
    ctx.stats.created++;
    noteLag(ctx, t.posted_ts);
    return thread.id;
  }
  const row = getThread(ctx.db, m.local_id);
  if (!row) return undefined;
  const moving = one(ctx.db,
    "SELECT 1 FROM twist_outbox WHERE workspace_id = ? AND kind = 'thread' AND local_id = ? AND op = 'move' AND status IN ('pending', 'paused', 'sending')", ctx.wsId, row.id);
  const moved = !row.deleted && row.channel_id !== channel.id && !moving;
  if (moved) {
    run(ctx.db, 'UPDATE threads SET channel_id = ? WHERE id = ?', channel.id, row.id);
    run(ctx.db, 'UPDATE comments SET channel_id = ? WHERE thread_id = ?', channel.id, row.id);
    run(ctx.db, 'UPDATE runs SET channel_id = ? WHERE thread_id = ?', channel.id, row.id);
  }
  const edited = applyRemoteEdit(ctx, 'thread', m, row, t);
  if (edited || moved) reindexThread(ctx.db, row.id);
  const flags = !row.deleted && (!!t.pinned !== !!row.pinned || !!t.closed !== !!row.closed);
  if (flags) run(ctx.db, 'UPDATE threads SET pinned = ?, pinned_at = ?, closed = ? WHERE id = ?', bool(t.pinned), t.pinned_ts ?? null, bool(t.closed), row.id);
  const reacted = !row.deleted && mergeReactions(ctx, 'thread', mapBySource(ctx.db, ctx.wsId, 'thread', t.id)!, row.id, t.reactions);
  if (!row.deleted && (edited || moved || flags)) publishThread(ctx.deps, row.id, 'thread.updated');
  if (!row.deleted && edited) queueThreadPreview(ctx.deps, row.id);
  if (reacted) publishReactions(ctx, 'thread', row.id, row.id, null);
  return row.id;
}

const TWIN_KEYS = ['threadId', 'newTitle'];

export function bindNativeTwin(ctx: SyncCtx, c: Any, threadId: number, systemMessage: string): boolean {
  const sm = jsonParse<Any>(systemMessage, {});
  const keys = TWIN_KEYS.filter((k) => typeof sm[k] === 'number' || typeof sm[k] === 'string');
  const twin = one<Any>(ctx.db,
    `SELECT x.* FROM comments x WHERE x.thread_id = ? AND x.deleted = 0
     AND json_extract(x.system_message, '$.native') = 1 AND json_extract(x.system_message, '$.type') = ?
     ${keys.map((k) => `AND json_extract(x.system_message, '$.${k}') = ?`).join(' ')}
     AND NOT EXISTS (SELECT 1 FROM import_id_map m WHERE m.source = 'twist' AND m.workspace_id = ? AND m.kind = 'comment' AND m.local_id = x.id)
     ORDER BY x.obj_index DESC LIMIT 1`, threadId, sm.type, ...keys.map((k) => sm[k]), ctx.wsId);
  if (!twin) return false;
  putMap(ctx.db, ctx.wsId, 'comment', c.id, twin.id, {
    origin: 'twist', remote_hash: remoteHash(c), local_hash: localHash(twin),
    remote_edited_at: c.last_edited_ts ?? null, remote_index: c.obj_index ?? null, remote_reactions: '{}',
  });
  if (mergeReactions(ctx, 'comment', mapBySource(ctx.db, ctx.wsId, 'comment', c.id)!, twin.id, c.reactions)) {
    publishReactions(ctx, 'comment', twin.id, threadId, null);
  }
  return true;
}

function applyComment(ctx: SyncCtx, c: Any, threadId: number) {
  const m = mapBySource(ctx.db, ctx.wsId, 'comment', c.id);
  if (!m) {
    if (c.deleted) return;
    if (quarantineCandidate(ctx, 'comment', c, c.thread_id)) return;
    const creator = localUser(ctx, c.creator);
    const thread = getThread(ctx.db, threadId);
    if (creator === null || !thread || thread.deleted) return;
    const systemMessage = systemOf(ctx, c.system_message);
    if (systemMessage && bindNativeTwin(ctx, c, threadId, systemMessage)) return;
    const recipients = localUsers(ctx, c.recipients, activeMembers(ctx));
    const attachments = attachmentsIn(c.attachments);
    const comment = createCommentRecord(ctx.deps, {
      thread,
      content: fromTwistContent(ctx.link, c.content ?? ''),
      attachments: attachments as never,
      recipients: recipients.length ? recipients : undefined,
      groups: localGroups(ctx, c.groups),
      mask: maskOf(ctx, c.system_message),
      systemMessage,
      creatorId: creator,
      creatorName: userName(ctx, creator),
    });
    run(ctx.db, 'UPDATE comments SET posted_at = ?, last_edited_at = ? WHERE id = ?', c.posted_ts ?? comment.posted_at, c.last_edited_ts ?? null, comment.id);
    keepUploadMark(ctx, 'comments', comment.id, attachments);
    run(ctx.db,
      'UPDATE threads SET last_updated_at = max(posted_at, coalesce((SELECT max(posted_at) FROM comments WHERE thread_id = ? AND deleted = 0), 0)) WHERE id = ?',
      threadId, threadId);
    putMap(ctx.db, ctx.wsId, 'comment', c.id, comment.id, {
      origin: 'twist', remote_hash: remoteHash(c), local_hash: localHash(one<Any>(ctx.db, 'SELECT * FROM comments WHERE id = ?', comment.id)!),
      remote_edited_at: c.last_edited_ts ?? null, remote_index: c.obj_index ?? null, remote_reactions: '{}',
    });
    keepMaskPicture(ctx.db, ctx.wsId, 'comment', comment.id);
    queueTwistFiles(ctx.db, ctx.wsId, 'comment', comment.id);
    if (mergeReactions(ctx, 'comment', mapBySource(ctx.db, ctx.wsId, 'comment', c.id)!, comment.id, c.reactions)) {
      publishReactions(ctx, 'comment', comment.id, threadId, null);
    }
    ctx.stats.created++;
    noteLag(ctx, c.posted_ts);
    return;
  }
  const row = one<CommentRow>(ctx.db, 'SELECT * FROM comments WHERE id = ?', m.local_id);
  if (!row) return;
  if (c.deleted) {
    deleteLocalComment(ctx, row);
    return;
  }
  if (m.remote_index !== (c.obj_index ?? null)) setMap(ctx.db, ctx.wsId, 'comment', c.id, { remote_index: c.obj_index ?? null });
  if (applyRemoteEdit(ctx, 'comment', m, row, c)) {
    const fresh = one<CommentRow>(ctx.db, 'SELECT * FROM comments WHERE id = ?', row.id)!;
    indexComment(ctx.db, fresh);
    publishComment(ctx.deps, 'comment.updated', fresh);
    queueCommentPreview(ctx.deps, row.id);
  }
  if (!row.deleted && mergeReactions(ctx, 'comment', mapBySource(ctx.db, ctx.wsId, 'comment', c.id)!, row.id, c.reactions)) {
    publishReactions(ctx, 'comment', row.id, row.thread_id, null);
  }
}

export const MOVED_OUT = "the Twist thread was moved in Twist to a channel that doesn't sync";

async function stillInPlace(ctx: SyncCtx, t: Any, localChannelId: number): Promise<Any | null> {
  let fresh: Any;
  try {
    fresh = await ctx.api.get<Any>('threads/getone', { id: t.id });
  } catch {
    return null;
  }
  if (!fresh || fresh.deleted) return null;
  if (fresh.channel_id !== t.channel_id) {
    const there = num(fresh.channel_id) ? localIdOf(ctx.db, ctx.wsId, 'channel', fresh.channel_id) : undefined;
    if (there === undefined || !inScope(ctx.db, ctx.wsId, { channelId: there })) applyTx(ctx, () => suspendMap(ctx.db, ctx.wsId, 'thread', t.id, MOVED_OUT));
    else ctx.threadCap = Math.min(ctx.threadCap ?? Infinity, (t.last_updated_ts ?? 0) - 1);
    return null;
  }
  return channelAudience(ctx, t.channel_id, localChannelId, true);
}

// Why replies read from Twist can't be written here any more, checked in the transaction that writes them:
// the thread, its channel or who can see it may have changed while Twist answered.
export function threadChanged(ctx: SyncCtx, twistId: number, threadId: number, channelId: number, remoteChannel: Any): string | null {
  const m = mapBySource(ctx.db, ctx.wsId, 'thread', twistId);
  const local = getThread(ctx.db, threadId);
  if (!m || m.suspended || !local || local.deleted || local.channel_id !== channelId || !inScope(ctx.db, ctx.wsId, { channelId })) return 'syncing it just stopped';
  return mapByLocal(ctx.db, ctx.wsId, 'channel', channelId)?.suspended ?? audienceDiff(ctx, channelId, remoteChannel);
}

async function pullComments(ctx: SyncCtx, t: Any, threadId: number, localChannelId: number, older: boolean): Promise<boolean> {
  const long = Math.max(t.comment_count ?? 0, (t.last_obj_index ?? -1) + 1) > NEWEST;
  const { rows, complete } = long
    ? await pagedNewer((before, limit) => ctx.api.get<Any[]>('comments/get', { thread_id: t.id, limit, older_than_ts: before }), 'posted_ts', 0, { pages: NEWEST_PAGES })
    : await pageByTs(
      (before) => ctx.api.get<Any[]>('comments/get', { thread_id: t.id, limit: 500, older_than_ts: before }),
      'posted_ts', 500, num(t.comment_count) ? t.comment_count : undefined,
    );
  const comments = rows.sort((a, b) => (a.obj_index ?? 0) - (b.obj_index ?? 0));
  await ensureUsers(ctx, comments.flatMap((c) => [c.creator, ...ids(c.recipients), ...reactionUsers(c)]));
  const remoteChannel = await stillInPlace(ctx, t, localChannelId);
  if (!remoteChannel) return false;
  const gone = complete ? await confirmGoneComments(ctx, threadId, new Set(comments.map((c) => c.id as number))) : [];
  const applied = applyTx(ctx, () => {
    if (mapBySource(ctx.db, ctx.wsId, 'thread', t.id)?.suspended) return false;
    const local = getThread(ctx.db, threadId);
    if (!local || local.channel_id !== localChannelId || !inScope(ctx.db, ctx.wsId, { channelId: local.channel_id }) || audienceDiff(ctx, local.channel_id, remoteChannel)) return false;
    const { rows: current, late } = splitLate(ctx, 'comment', threadId, comments);
    for (const c of current) applyComment(ctx, c, threadId);
    if (!complete || late) openIfShort(ctx.db, ctx.wsId, 'comment', threadId);
    for (const id of gone) {
      const row = one<CommentRow>(ctx.db, 'SELECT * FROM comments WHERE id = ?', id);
      if (row) deleteLocalComment(ctx, row);
    }
    if (getThread(ctx.db, threadId)?.deleted === 0) publishThread(ctx.deps, threadId, 'thread.updated');
    return true;
  });
  if (applied && long) {
    return !older || recheckOlderComments(ctx, t, threadId, localChannelId, rows);
  }
  // What an incomplete read left out lies before the newest reply, so history.ts reads it.
  const newest = Math.max(-1, ...comments.map((c) => c.obj_index).filter(num));
  if (applied && !complete && num(t.last_obj_index) && newest >= t.last_obj_index
    && explains(ctx.db, ctx.wsId, 'comment', threadId, (t.comment_count ?? 0) - rows.length)) return true;
  if (applied && !complete) {
    const before = (t.last_updated_ts ?? 1) - 1;
    ctx.threadCap = Math.min(ctx.threadCap ?? Infinity, before);
    noteIncomplete(ctx, 'replies of thread ' + threadId);
    applyTx(ctx, () => {
      const seen = mapBySource(ctx.db, ctx.wsId, 'thread', t.id)?.remote_updated_at;
      setMap(ctx.db, ctx.wsId, 'thread', t.id, { remote_updated_at: Math.min(seen ?? before, before) });
      syncLog(ctx.db, ctx.wsId, 'error', "A Twist thread's replies could not all be read; reading them again next time", { kind: 'thread', localId: threadId, twistId: t.id });
    });
  }
  return applied && complete;
}

// Edits, reactions and deletes on the older replies of a long thread, a page at a time.
// False when the thread stopped syncing on the way.
async function recheckOlderComments(ctx: SyncCtx, t: Any, threadId: number, localChannelId: number, newest: Any[]): Promise<boolean> {
  let from = Math.min(...newest.map((c) => c.obj_index).filter(num));
  while (from > 0 && Number.isFinite(from)) {
    const rows = await readByIndex((p, q) => ctx.api.get(p, q), 'comment', t.id, [0, from - 1]);
    await ensureUsers(ctx, rows.flatMap((c) => reactionUsers(c)));
    const remoteChannel = await stillInPlace(ctx, t, localChannelId);
    if (!remoteChannel) return false;
    const applied = applyTx(ctx, () => {
      if (threadChanged(ctx, t.id, threadId, localChannelId, remoteChannel)) return false;
      for (const c of rows) if (mapBySource(ctx.db, ctx.wsId, 'comment', c.id)) applyComment(ctx, c, threadId);
      return true;
    });
    if (!applied) return false;
    from = rows[0]?.obj_index ?? 0;
  }
  return true;
}

async function confirmGoneComments(ctx: SyncCtx, threadId: number, listed: Set<number>): Promise<number[]> {
  const missing = all<{ source_id: number; local_id: number }>(ctx.db,
    "SELECT m.source_id, m.local_id FROM import_id_map m JOIN comments x ON x.id = m.local_id WHERE m.source = 'twist' AND m.workspace_id = ? AND m.kind = 'comment' AND x.thread_id = ? AND x.deleted = 0",
    ctx.wsId, threadId).filter((r) => !listed.has(r.source_id)).slice(0, 50);
  const gone: number[] = [];
  for (const r of missing) {
    try {
      if (await goneFromParent(ctx, 'comments/getone', r.source_id, 'thread', r.local_id)) gone.push(r.local_id);
    } catch (err) {
      if (err instanceof TwistFencedError) throw err;
      tx(ctx.db, () => syncLog(ctx.db, ctx.wsId, 'error', "A Twist reply was missing from its thread's history and could not be read again; keeping it here: " + (err as Error).message, { kind: 'comment', twistId: r.source_id }));
    }
  }
  return gone;
}

export async function pullThreadObject(ctx: SyncCtx, t: Any, opts: { comments: boolean }) {
  if (t.workspace_id !== undefined && t.workspace_id !== ctx.twistWs) return;
  const m = mapBySource(ctx.db, ctx.wsId, 'thread', t.id);
  if (m?.suspended || mapBySource(ctx.db, ctx.wsId, 'channel', t.channel_id)?.suspended) return;
  const channelId = localIdOf(ctx.db, ctx.wsId, 'channel', t.channel_id);
  if (channelId === undefined || !inScope(ctx.db, ctx.wsId, { channelId })) {
    const here = m && getThread(ctx.db, m.local_id);
    if (m && here && !here.deleted && inScope(ctx.db, ctx.wsId, { channelId: here.channel_id })) applyTx(ctx, () => suspendMap(ctx.db, ctx.wsId, 'thread', t.id, MOVED_OUT));
    return;
  }
  if (m) {
    const here = getThread(ctx.db, m.local_id);
    if (here && !inScope(ctx.db, ctx.wsId, { channelId: here.channel_id })) return;
  }
  if (t.deleted) {
    if (m) applyTx(ctx, () => deleteLocalThread(ctx, m.local_id));
    return;
  }
  const newActivity = !m || (t.last_updated_ts ?? 0) > (m.remote_updated_at ?? 0);
  const remoteChannel = await channelAudience(ctx, t.channel_id, channelId);
  if (!remoteChannel) return;
  await ensureUsers(ctx, [t.creator, ...ids(t.recipients), ...reactionUsers(t)]);
  const localId = applyTx(ctx, () => {
    if (mapBySource(ctx.db, ctx.wsId, 'thread', t.id)?.suspended || mapBySource(ctx.db, ctx.wsId, 'channel', t.channel_id)?.suspended) return undefined;
    if (!inScope(ctx.db, ctx.wsId, { channelId }) || audienceDiff(ctx, channelId, remoteChannel)) return undefined;
    return applyThread(ctx, t, one<ChannelRow>(ctx.db, 'SELECT * FROM channels WHERE id = ?', channelId)!);
  });
  if (localId === undefined) return;
  if ((opts.comments || (newActivity && (m || (t.comment_count ?? 0) > 0))) && !(await pullComments(ctx, t, localId, channelId, opts.comments))) return;
  applyTx(ctx, () => setMap(ctx.db, ctx.wsId, 'thread', t.id, { remote_updated_at: Math.max(t.last_updated_ts ?? 0, m?.remote_updated_at ?? 0) || null }));
}

function threadInScope(ctx: SyncCtx, localThreadId: number): boolean {
  const t = getThread(ctx.db, localThreadId);
  return !!t && inScope(ctx.db, ctx.wsId, { channelId: t.channel_id });
}

function holdMissingThread(ctx: SyncCtx, twistId: number) {
  applyTx(ctx, () => suspendMap(ctx.db, ctx.wsId, 'thread', twistId, MISSING_THREAD));
}

// threads/getone answers 404 both for a deleted thread and for one this account can't see, but the
// thread's replies tell them apart: a deleted thread answers 404 "Thread not found" (error_code 108),
// a thread in a channel the account isn't in answers 403, and an id that never existed 404 with 110.
const TWIST_THREAD_DELETED = 108;

export async function threadDeletedInTwist(ctx: SyncCtx, twistId: number, api: TwistApi = ctx.api): Promise<boolean> {
  try {
    await api.get('comments/get', { thread_id: twistId, limit: 1 });
    return false;
  } catch (err: any) {
    return err?.status === 404 && err?.code === TWIST_THREAD_DELETED;
  }
}

export function removeDeletedThread(ctx: SyncCtx, twistId: number, localId: number) {
  applyTx(ctx, () => {
    deleteLocalThread(ctx, localId);
    setMap(ctx.db, ctx.wsId, 'thread', twistId, { suspended: null, suspended_at: null });
    syncLog(ctx.db, ctx.wsId, 'info', 'The thread was deleted in Twist, so it was removed here too', { kind: 'thread', localId, twistId });
  });
}

export async function settleMissingThread(ctx: SyncCtx, twistId: number, localId: number) {
  if (await threadDeletedInTwist(ctx, twistId)) removeDeletedThread(ctx, twistId, localId);
  else holdMissingThread(ctx, twistId);
}

export async function pullThreads(ctx: SyncCtx): Promise<number> {
  const cursor = ctx.row.threads_cursor ?? now();
  const since = ctx.sweep ? Math.min(cursor, now() - ctx.sweepWindow) : cursor - 2;
  const page = (extra: Any) => (older: number | undefined, limit: number) =>
    ctx.api.get<Any[]>('threads/get', { workspace_id: ctx.twistWs, ...extra, newer_than_ts: since, older_than_ts: older, limit });
  const paged = await pagedNewer(page({}), 'last_updated_ts', since);
  const byId = new Map(paged.rows.map((t) => [t.id as number, t]));
  let stuckAt: number | null = null;
  let left: number | null = paged.complete ? null : 0;
  if (!paged.complete) {
    for (const local of scopeChannelIds(ctx.db, ctx.wsId)) {
      const channel = twistIdOf(ctx.db, ctx.wsId, 'channel', local);
      if (channel === undefined) continue;
      const part = await pagedNewer(page({ channel_id: channel }), 'last_updated_ts', since);
      for (const t of part.rows) byId.set(t.id, t);
      if (part.complete) continue;
      left = Math.max(left!, part.stuckAt ?? 0);
      if (!part.full) stuckAt = Math.min(stuckAt ?? Infinity, part.stuckAt ?? since + 1);
    }
    if (left) saveBacklog(ctx, { since, before: left });
  }
  const list = [...byId.values()].filter((t) => t.workspace_id === undefined || t.workspace_id === ctx.twistWs);
  let max = Math.max(cursor, ...list.map((t) => t.last_updated_ts ?? 0));
  if (stuckAt !== null) {
    if (stuckAt - 1 >= cursor - 2) max = Math.min(max, stuckAt - 1);
    noteIncomplete(ctx, 'thread list');
    syncLog(ctx.db, ctx.wsId, 'error', 'More Twist threads in a synced channel changed in one second than one page holds; holding the read position there until they can all be read');
  }
  const seen = new Set(list.map((t) => t.id as number));
  for (const id of ctx.dirty.threads) {
    if (seen.has(id)) continue;
    try {
      list.push(await ctx.api.get<Any>('threads/getone', { id }));
      seen.add(id);
    } catch (err: any) {
      const local = err?.status === 404 ? localIdOf(ctx.db, ctx.wsId, 'thread', id) : undefined;
      if (local !== undefined && threadInScope(ctx, local)) await settleMissingThread(ctx, id, local);
    }
  }
  const dirty = new Set(ctx.dirty.threads);
  ctx.dirty.threads.clear();
  await checkDirtyComments(ctx);
  list.sort((a, b) => (a.last_updated_ts ?? 0) - (b.last_updated_ts ?? 0));
  for (const t of list) await pullThreadObject(ctx, t, { comments: ctx.sweep || dirty.has(t.id) });
  if (ctx.sweep) {
    await sweepDeletedThreads(ctx, seen, now() - ctx.sweepWindow);
    await reconcileRotating(ctx);
  }
  return ctx.threadCap === undefined ? max : Math.min(max, ctx.threadCap);
}

// More threads changed than one cycle reads: the newest came over at once, and the ones before them follow
// a few pages at a time, down to where the read position was.
type Backlog = { since: number; before: number };
const BACKLOG_PAGES = 3;

const backlogOf = (ctx: SyncCtx) => jsonParse<Backlog | null>(one<{ b: string | null }>(ctx.db, 'SELECT threads_backlog AS b FROM twist_sync WHERE workspace_id = ?', ctx.wsId)?.b ?? 'null', null);

function saveBacklog(ctx: SyncCtx, next: Backlog) {
  applyTx(ctx, () => {
    const cur = backlogOf(ctx);
    const merged = cur ? { since: Math.min(cur.since, next.since), before: Math.max(cur.before, next.before) } : next;
    run(ctx.db, 'UPDATE twist_sync SET threads_backlog = ? WHERE workspace_id = ?', JSON.stringify(merged), ctx.wsId);
  });
}

export async function pullThreadBacklog(ctx: SyncCtx): Promise<void> {
  const backlog = backlogOf(ctx);
  if (!backlog) return;
  const { since } = backlog;
  const paged = await pagedNewer((older, limit) =>
    ctx.api.get<Any[]>('threads/get', { workspace_id: ctx.twistWs, newer_than_ts: since, older_than_ts: older, limit }), 'last_updated_ts', since, { before: backlog.before, pages: BACKLOG_PAGES });
  // Who can see the channels is asked again, since what this cycle knew is older than these threads.
  ctx.remoteChannels = undefined;
  for (const t of paged.rows.filter((r) => r.workspace_id === undefined || r.workspace_id === ctx.twistWs)) await pullThreadObject(ctx, t, { comments: false });
  if (!paged.complete && !paged.full) {
    tx(ctx.db, () => syncLog(ctx.db, ctx.wsId, 'error', 'More Twist threads changed in one second than one page holds, so some may not have come over; rechecking synced threads finds changes to those that are here'));
  }
  applyTx(ctx, () => run(ctx.db, 'UPDATE twist_sync SET threads_backlog = ? WHERE workspace_id = ? AND threads_backlog = ?',
    paged.complete ? null : JSON.stringify({ since, before: paged.stuckAt! }), ctx.wsId, JSON.stringify(backlog)));
}

async function sweepDeletedThreads(ctx: SyncCtx, seen: Set<number>, from: number) {
  const candidates = all<{ source_id: number; local_id: number }>(ctx.db,
    "SELECT m.source_id, m.local_id FROM import_id_map m JOIN threads x ON x.id = m.local_id WHERE m.source = 'twist' AND m.workspace_id = ? AND m.kind = 'thread' AND x.deleted = 0 AND x.last_updated_at >= ? LIMIT 200",
    ctx.wsId, from).filter((r) => !seen.has(r.source_id)).slice(0, 50);
  for (const r of candidates) {
    if (!threadInScope(ctx, r.local_id)) continue;
    const state = await lookup(ctx, 'threads/getone', r.source_id);
    if (state === 'deleted') applyTx(ctx, () => deleteLocalThread(ctx, r.local_id));
    else if (state === 'missing') await settleMissingThread(ctx, r.source_id, r.local_id);
  }
}

function ensureConversation(ctx: SyncCtx, v: Any): number | null {
  const m = mapBySource(ctx.db, ctx.wsId, 'conversation', v.id);
  const twistMembers = localUsers(ctx, v.user_ids);
  if (m) {
    const local = new Set(all<{ user_id: number }>(ctx.db, 'SELECT user_id FROM conversation_users WHERE conversation_id = ?', m.local_id).map((r) => r.user_id));
    const unmapped = ids(v.user_ids).length !== twistMembers.length;
    if (unmapped || local.size !== twistMembers.length || twistMembers.some((u) => !local.has(u))) {
      suspendMap(ctx.db, ctx.wsId, 'conversation', v.id, 'the people in the Twist conversation differ from the people here');
      return null;
    }
    return m.local_id;
  }
  const id = allocId(ctx.db, 'conversations', v.id);
  const created = v.created_ts ?? now();
  run(ctx.db, 'INSERT INTO conversations (id, workspace_id, title, private, creator, created_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    id, ctx.wsId, v.title || null, v.private === false ? 0 : 1, localUser(ctx, v.creator), created, created);
  putMap(ctx.db, ctx.wsId, 'conversation', v.id, id, { origin: 'twist' });
  for (const uid of twistMembers) run(ctx.db, 'INSERT OR IGNORE INTO conversation_users (conversation_id, user_id) VALUES (?, ?)', id, uid);
  return id;
}

function applyMessage(ctx: SyncCtx, msg: Any, convId: number) {
  const m = mapBySource(ctx.db, ctx.wsId, 'message', msg.id);
  if (!m) {
    if (msg.deleted) return;
    if (quarantineCandidate(ctx, 'message', msg, msg.conversation_id)) return;
    const creator = localUser(ctx, msg.creator);
    if (creator === null) return;
    const attachments = attachmentsIn(msg.attachments);
    const row = postMessage(ctx.deps, {
      conversationId: convId,
      creator,
      content: fromTwistContent(ctx.link, msg.content ?? ''),
      attachments,
      mask: maskOf(ctx, msg.system_message),
      systemMessage: systemOf(ctx, msg.system_message),
    });
    run(ctx.db, 'UPDATE conversation_messages SET posted_at = ?, last_edited_at = ? WHERE id = ?', msg.posted_ts ?? row.posted_at, msg.last_edited_ts ?? null, row.id);
    keepUploadMark(ctx, 'conversation_messages', row.id, attachments);
    settleLastActive(ctx.db, convId);
    putMap(ctx.db, ctx.wsId, 'message', msg.id, row.id, {
      origin: 'twist', remote_hash: remoteHash(msg), local_hash: localHash(one<Any>(ctx.db, 'SELECT * FROM conversation_messages WHERE id = ?', row.id)!),
      remote_edited_at: msg.last_edited_ts ?? null, remote_index: msg.obj_index ?? null, remote_reactions: '{}',
    });
    keepMaskPicture(ctx.db, ctx.wsId, 'message', row.id);
    queueTwistFiles(ctx.db, ctx.wsId, 'message', row.id);
    if (mergeReactions(ctx, 'message', mapBySource(ctx.db, ctx.wsId, 'message', msg.id)!, row.id, msg.reactions)) {
      publishReactions(ctx, 'message', row.id, null, convId);
    }
    ctx.stats.created++;
    noteLag(ctx, msg.posted_ts);
    return;
  }
  const row = one<MessageRow>(ctx.db, 'SELECT * FROM conversation_messages WHERE id = ?', m.local_id);
  if (!row) return;
  if (msg.deleted) {
    deleteLocalMessage(ctx, row);
    return;
  }
  if (applyRemoteEdit(ctx, 'message', m, row, msg)) {
    const fresh = one<MessageRow>(ctx.db, 'SELECT * FROM conversation_messages WHERE id = ?', row.id)!;
    indexMessage(ctx.db, fresh);
    ctx.deps.events.toConversation(row.conversation_id, 'message.updated', loadMessageJson(ctx.db, fresh));
    queueMessagePreview(ctx.deps, row.id);
  }
  if (!row.deleted && mergeReactions(ctx, 'message', mapBySource(ctx.db, ctx.wsId, 'message', msg.id)!, row.id, msg.reactions)) {
    publishReactions(ctx, 'message', row.id, null, row.conversation_id);
  }
}

// The conversations active since then; on a sweep all of them, which finds one that never came over.
async function listActive(ctx: SyncCtx, api: TwistApi, since: number): Promise<Any[]> {
  const { rows, complete } = await listConversations(api, ctx.twistWs, undefined, 500, ctx.sweep ? undefined : since);
  if (!complete) noteIncomplete(ctx, 'conversation list');
  return rows;
}

export async function pullConversations(ctx: SyncCtx): Promise<number> {
  const cursor = ctx.row.conversations_cursor ?? 0;
  if (!one(ctx.db, 'SELECT 1 FROM twist_sync WHERE workspace_id = ? AND sync_dms = 1', ctx.wsId)) {
    ctx.dirty.conversations.clear();
    ctx.dirty.messages.clear();
    return cursor;
  }
  const since = ctx.sweep ? Math.min(cursor, now() - ctx.sweepWindow) : cursor - 2;
  const readers = [
    { api: ctx.api, userId: null as number | null },
    ...ctx.connected.filter((u) => u.twistUserId !== ctx.row.sync_twist_user_id).map((u) => ({ api: u.api, userId: u.userId as number | null })),
  ];
  // v is null for one that's still to be asked for.
  const convs = new Map<number, { v: Any | null; api: TwistApi }>();
  for (const reader of readers) {
    let list: Any[];
    try {
      list = await listActive(ctx, reader.api, since);
    } catch (err: any) {
      if (reader.userId === null) throw err;
      if (err?.status === 401 || err?.status === 403) markReauth(ctx, reader.userId, err.message);
      else tx(ctx.db, () => syncLog(ctx.db, ctx.wsId, 'error', "Could not list one connected account's conversations: " + err.message, { kind: 'user', localId: reader.userId }));
      continue;
    }
    for (const v of list) {
      if (convs.has(v.id)) continue;
      const mapped = mapBySource(ctx.db, ctx.wsId, 'conversation', v.id);
      if (mapped && !inScope(ctx.db, ctx.wsId, { conversationId: mapped.local_id })) continue;
      const seenUpTo = mapped?.remote_updated_at ?? 0;
      const active = !mapped || ((v.last_active_ts ?? 0) > since && (ctx.sweep || (v.last_active_ts ?? 0) > seenUpTo))
        || (seenUpTo > 0 && (v.last_active_ts ?? 0) > seenUpTo);
      if (active || ctx.dirty.conversations.has(v.id)) convs.set(v.id, { v, api: reader.api });
    }
  }
  const dirty = new Set(ctx.dirty.conversations);
  ctx.dirty.conversations.clear();
  // Between sweeps the list ends before the quiet ones, so those are asked for by id.
  for (const id of dirty) {
    const local = convs.has(id) ? undefined : localIdOf(ctx.db, ctx.wsId, 'conversation', id);
    const api = local !== undefined && inScope(ctx.db, ctx.wsId, { conversationId: local }) ? conversationReader(ctx, local) : undefined;
    if (api) convs.set(id, { v: null, api });
  }
  let max = cursor;
  for (const [id, { v, api }] of convs) {
    try {
      const cap = ctx.convCap;
      max = Math.max(max, await pullOneConversation(ctx, v ?? await api.get<Any>('conversations/getone', { id }), api, since, dirty));
      // A quiet one that has to wait is marked again by whoever marked it, so the list doesn't go back to its last activity.
      if (!v) ctx.convCap = cap;
    } catch (err) {
      if (err instanceof TwistFencedError) throw err;
      tx(ctx.db, () => syncLog(ctx.db, ctx.wsId, 'error', 'Could not read one Twist conversation: ' + (err as Error).message, { kind: 'conversation', twistId: id }));
    }
  }
  await checkDirtyMessages(ctx);
  return ctx.convCap === undefined ? max : Math.min(max, ctx.convCap);
}

function seenUpTo(ctx: SyncCtx, m: MapRow): number {
  const newest = one<{ t: number | null }>(ctx.db,
    `SELECT max(x.posted_at) AS t FROM conversation_messages x JOIN import_id_map i ON i.source = 'twist' AND i.workspace_id = ? AND i.kind = 'message' AND i.local_id = x.id
     WHERE x.conversation_id = ?`, ctx.wsId, m.local_id)?.t ?? 0;
  return Math.max(m.remote_updated_at ?? 0, newest);
}

function missingMessages(ctx: SyncCtx, localConvId: number, v: Any, rows: Any[]): boolean {
  if (!num(v.last_obj_index)) return false;
  const known = one<{ i: number | null }>(ctx.db,
    `SELECT max(i.remote_index) AS i FROM import_id_map i JOIN conversation_messages x ON x.id = i.local_id
     WHERE i.source = 'twist' AND i.workspace_id = ? AND i.kind = 'message' AND x.conversation_id = ?`, ctx.wsId, localConvId)?.i ?? -1;
  return v.last_obj_index > Math.max(known, ...rows.map((x) => (num(x.obj_index) ? x.obj_index : -1)));
}

const ACTIVITY_SKEW = 2;

function activityUnread(v: Any, seen: number, rows: Any[]): boolean {
  const active = num(v.last_active_ts) ? v.last_active_ts : 0;
  const newest = Math.max(seen, ...rows.map((x) => Math.max(x.posted_ts ?? 0, x.last_edited_ts ?? 0)));
  return active > newest + ACTIVITY_SKEW;
}

export async function pullOneConversation(ctx: SyncCtx, v: Any, api: TwistApi, since: number, dirty: Set<number>): Promise<number> {
  let max = 0;
  {
    await ensureUsers(ctx, [v.creator, ...ids(v.user_ids)]);
    await ensureMembers(ctx, v.user_ids);
    const m = mapBySource(ctx.db, ctx.wsId, 'conversation', v.id);
    if (m?.suspended) return 0;
    const seen = m ? seenUpTo(ctx, m) : 0;
    const from = !m ? 0 : ctx.sweep || dirty.has(v.id) ? Math.min(now() - ctx.sweepWindow, (seen || since) - 2) : (seen || since) - 2;
    const read = (after: number) => pagedNewer((older, limit) => api.get<Any[]>('conversation_messages/get', { conversation_id: v.id, older_than_ts: older, limit }),
      'posted_ts', after, after === 0 ? { pages: NEWEST_PAGES } : {});
    let paged = await read(from);
    const whole = !!m && from > 0 && (missingMessages(ctx, m.local_id, v, paged.rows) || activityUnread(v, seen, paged.rows));
    if (whole) paged = await read(0);
    const messages = paged.rows;
    // What an incomplete read left out lies before the newest message, so history.ts reads it.
    const newest = Math.max(-1, ...messages.map((x) => x.obj_index).filter(num));
    const older = !paged.complete && num(v.last_obj_index) && newest >= v.last_obj_index;
    const stuck = paged.complete ? null : paged.stuckAt ?? from + 1;
    const cap = stuck !== null && stuck - 1 > seen ? stuck - 1 : null;
    const reportStuck = () => {
      if (stuck === null) return;
      noteIncomplete(ctx, 'messages of conversation ' + (m?.local_id ?? 'new'));
      if (cap !== null) {
        ctx.convCap = Math.min(ctx.convCap ?? cap, cap);
        tx(ctx.db, () => syncLog(ctx.db, ctx.wsId, 'error', 'More Twist messages share one second than one page holds; reading them again next time', { kind: 'conversation', twistId: v.id }));
      } else {
        tx(ctx.db, () => syncLog(ctx.db, ctx.wsId, 'info', 'More Twist messages share one second than one page holds, in history already synced; left as is', { kind: 'conversation', twistId: v.id }));
      }
    };
    messages.sort((a, b) => (a.obj_index ?? 0) - (b.obj_index ?? 0));
    await ensureUsers(ctx, messages.flatMap((x) => [x.creator, ...reactionUsers(x)]));
    const fresh = await api.get<Any>('conversations/getone', { id: v.id }).catch(() => null);
    const was = new Set(ids(v.user_ids));
    const members = new Set(ids(fresh?.user_ids));
    if (!fresh || members.size !== was.size || [...members].some((u) => !was.has(u))) {
      reportStuck();
      ctx.convCap = Math.min(ctx.convCap ?? Infinity, (v.last_active_ts ?? since) - 1);
      return 0;
    }
    const known = applyTx(ctx, () => {
      if (mapBySource(ctx.db, ctx.wsId, 'conversation', v.id)?.suspended) return false;
      const convId = ensureConversation(ctx, v);
      if (convId === null || !inScope(ctx.db, ctx.wsId, { conversationId: convId })) return false;
      const { rows: current, late } = splitLate(ctx, 'message', convId, messages);
      for (const msg of current) applyMessage(ctx, msg, convId);
      if (!m || !paged.complete || late || whole) openIfShort(ctx.db, ctx.wsId, 'message', convId);
      const last = Math.max(seen, ...messages.map((x) => x.posted_ts ?? 0));
      const covered = older && explains(ctx.db, ctx.wsId, 'message', convId, 0);
      const next = cap === null || covered ? Math.max(last, v.last_active_ts ?? 0) : Math.min(last, cap);
      setMap(ctx.db, ctx.wsId, 'conversation', v.id, { remote_updated_at: Math.max(m?.remote_updated_at ?? 0, next) || null });
      return covered;
    });
    if (!known) reportStuck();
    if ((ctx.sweep || dirty.has(v.id)) && m) await sweepDeletedMessages(ctx, api, m.local_id, new Set(messages.map((x) => x.id as number)), from);
    max = Math.max(max, v.last_active_ts ?? 0);
  }
  return max;
}

export function applyFresh(ctx: SyncCtx, kind: EditKind, o: Any, local: Any) {
  if (kind === 'comment') return applyComment(ctx, o, local.thread_id);
  if (kind === 'message') return void applyMessage(ctx, o, local.conversation_id);
  const channel = one<ChannelRow>(ctx.db, 'SELECT * FROM channels WHERE id = ?', local.channel_id);
  if (channel) applyThread(ctx, o, channel);
}

export async function lookup(ctx: SyncCtx, path: string, id: number, api: TwistApi = ctx.api): Promise<'present' | 'deleted' | 'missing'> {
  try {
    const o = await api.get<Any>(path, { id });
    const obj = o && typeof o === 'object' ? (o.comment ?? o.message ?? o) : o;
    return obj?.deleted ? 'deleted' : 'present';
  } catch (err: any) {
    if (err?.status === 404) return 'missing';
    throw err;
  }
}

async function goneFromParent(ctx: SyncCtx, path: string, id: number, parent: 'thread' | 'conversation', localId: number, api: TwistApi = ctx.api): Promise<boolean> {
  const state = await lookup(ctx, path, id, api);
  return state === 'deleted' || (state === 'missing' && await containerReadable(ctx, parent, localId, api));
}

async function containerReadable(ctx: SyncCtx, kind: 'thread' | 'conversation', localChildId: number, api: TwistApi = ctx.api): Promise<boolean> {
  const sql = kind === 'thread' ? 'SELECT thread_id AS c FROM comments WHERE id = ?' : 'SELECT conversation_id AS c FROM conversation_messages WHERE id = ?';
  const parent = one<{ c: number }>(ctx.db, sql, localChildId)?.c;
  const twistParent = parent === undefined ? undefined : mapByLocal(ctx.db, ctx.wsId, kind, parent)?.source_id;
  if (twistParent === undefined) return false;
  try {
    await api.get(kind === 'thread' ? 'threads/getone' : 'conversations/getone', { id: twistParent });
    return true;
  } catch {
    return false;
  }
}

async function checkDirtyComments(ctx: SyncCtx) {
  const list = [...ctx.dirty.comments].slice(0, 50);
  ctx.dirty.comments.clear();
  for (const id of list) {
    const local = localIdOf(ctx.db, ctx.wsId, 'comment', id);
    const row = local === undefined ? undefined : one<CommentRow>(ctx.db, 'SELECT * FROM comments WHERE id = ?', local);
    if (!row || !threadInScope(ctx, row.thread_id)) continue;
    if (await goneFromParent(ctx, 'comments/getone', id, 'thread', row.id)) applyTx(ctx, () => deleteLocalComment(ctx, row));
  }
}

export const readerFor = (ctx: SyncCtx, localConvId: number): TwistApi => conversationReader(ctx, localConvId) ?? ctx.api;

// A connection of someone who's in the conversation: nobody else's can read it.
export function conversationReader(ctx: SyncCtx, localConvId: number): TwistApi | undefined {
  const members = new Set(all<{ user_id: number }>(ctx.db, 'SELECT user_id FROM conversation_users WHERE conversation_id = ?', localConvId).map((r) => r.user_id));
  const owner = ctx.row.sync_twist_user_id === null ? undefined : localIdOf(ctx.db, ctx.wsId, 'user', ctx.row.sync_twist_user_id);
  if (owner !== undefined && members.has(owner)) return ctx.api;
  return ctx.connected.find((u) => members.has(u.userId))?.api;
}

async function checkDirtyMessages(ctx: SyncCtx) {
  const list = [...ctx.dirty.messages].slice(0, 50);
  ctx.dirty.messages.clear();
  for (const id of list) {
    const local = localIdOf(ctx.db, ctx.wsId, 'message', id);
    if (local === undefined) continue;
    const conv = one<{ conversation_id: number }>(ctx.db, 'SELECT conversation_id FROM conversation_messages WHERE id = ?', local)!.conversation_id;
    const api = readerFor(ctx, conv);
    if (!inScope(ctx.db, ctx.wsId, { conversationId: conv })) continue;
    if (await goneFromParent(ctx, 'conversation_messages/getone', id, 'conversation', local, api)) {
      applyTx(ctx, () => deleteLocalMessage(ctx, one<MessageRow>(ctx.db, 'SELECT * FROM conversation_messages WHERE id = ?', local)!));
    }
  }
}

async function sweepDeletedMessages(ctx: SyncCtx, api: TwistApi, localConvId: number, seen: Set<number>, from: number) {
  const candidates = all<{ source_id: number; local_id: number }>(ctx.db,
    "SELECT m.source_id, m.local_id FROM import_id_map m JOIN conversation_messages x ON x.id = m.local_id WHERE m.source = 'twist' AND m.workspace_id = ? AND m.kind = 'message' AND x.conversation_id = ? AND x.deleted = 0 AND x.posted_at >= ?",
    ctx.wsId, localConvId, from).filter((r) => !seen.has(r.source_id)).slice(0, 50);
  for (const r of candidates) {
    if (await goneFromParent(ctx, 'conversation_messages/getone', r.source_id, 'conversation', r.local_id, api)) {
      applyTx(ctx, () => deleteLocalMessage(ctx, one<MessageRow>(ctx.db, 'SELECT * FROM conversation_messages WHERE id = ?', r.local_id)!));
    }
  }
}

export function audienceDiff(ctx: Pick<SyncCtx, 'db' | 'wsId'>, localChannelId: number, remote: Any): string | null {
  const local = one<{ public: number }>(ctx.db, 'SELECT public FROM channels WHERE id = ?', localChannelId);
  if (!local) return 'the channel is gone here';
  const remotePublic = remote.public !== false && remote.public !== 0;
  if (!!local.public !== remotePublic) return local.public ? 'the channel is public here but private in Twist' : 'the channel is private here but public in Twist';
  if (local.public) return null;
  if (!Array.isArray(remote.user_ids)) return 'Twist did not say who is in the channel';
  const remoteIds = ids(remote.user_ids);
  const mapped = remoteIds.map((u) => localIdOf(ctx.db, ctx.wsId, 'user', u));
  if (mapped.some((u) => u === undefined)) return 'the Twist channel has members who are not here';
  const want = new Set(mapped as number[]);
  const have = new Set(all<{ user_id: number }>(ctx.db, 'SELECT user_id FROM channel_members WHERE channel_id = ?', localChannelId).map((r) => r.user_id));
  return have.size !== want.size || [...want].some((u) => !have.has(u)) ? 'the people in the Twist channel differ from the people here' : null;
}

export async function channelAudience(ctx: SyncCtx, twistChannelId: number, localChannelId: number, fresh = false): Promise<Any | null> {
  ctx.remoteChannels ??= new Map();
  let remote = fresh ? undefined : ctx.remoteChannels.get(twistChannelId);
  if (remote === undefined) {
    try {
      remote = await ctx.api.get<Any>('channels/getone', { id: twistChannelId });
    } catch {
      remote = null;
    }
    if (remote && remote.workspace_id !== undefined && remote.workspace_id !== ctx.twistWs) remote = null;
    if (remote && remote.public === false && Array.isArray(remote.user_ids)) await ensureUsers(ctx, remote.user_ids);
    ctx.remoteChannels.set(twistChannelId, remote);
  }
  if (!remote) return null;
  const reason = audienceDiff(ctx, localChannelId, remote);
  if (reason) {
    applyTx(ctx, () => suspendMap(ctx.db, ctx.wsId, 'channel', twistChannelId, reason));
    return null;
  }
  return remote;
}

const ROTATE = 30;

async function reconcileRotating(ctx: SyncCtx) {
  const row = one<{ reconcile_cursor: string }>(ctx.db, 'SELECT reconcile_cursor FROM twist_sync WHERE workspace_id = ?', ctx.wsId);
  const cursor = jsonParse<Record<string, number>>(row?.reconcile_cursor ?? '{}', {});
  const plan: [MapKindLike, string, string][] = [
    ['thread', 'threads', 'threads/getone'],
    ['comment', 'comments', 'comments/getone'],
    ['message', 'conversation_messages', 'conversation_messages/getone'],
  ];
  for (const [kind, table, path] of plan) {
    const batch = all<{ source_id: number; local_id: number }>(ctx.db,
      `SELECT m.source_id, m.local_id FROM import_id_map m JOIN ${table} x ON x.id = m.local_id
       WHERE m.source = 'twist' AND m.workspace_id = ? AND m.kind = ? AND x.deleted = 0 AND m.local_id > ? AND m.suspended IS NULL
       ORDER BY m.local_id LIMIT ?`, ctx.wsId, kind, cursor[kind] ?? 0, ROTATE);
    for (const r of batch) {
      const api = kind === 'message'
        ? readerFor(ctx, one<{ conversation_id: number }>(ctx.db, 'SELECT conversation_id FROM conversation_messages WHERE id = ?', r.local_id)!.conversation_id)
        : ctx.api;
      const comment = kind === 'comment' ? one<CommentRow>(ctx.db, 'SELECT * FROM comments WHERE id = ?', r.local_id)! : undefined;
      const inside = kind === 'thread' ? threadInScope(ctx, r.local_id) : comment ? threadInScope(ctx, comment.thread_id)
        : inScope(ctx.db, ctx.wsId, { conversationId: one<{ conversation_id: number }>(ctx.db, 'SELECT conversation_id FROM conversation_messages WHERE id = ?', r.local_id)!.conversation_id });
      if (!inside) continue;
      let state: 'present' | 'deleted' | 'missing' | 'gone' = 'present';
      try {
        state = kind === 'thread' ? await lookup(ctx, path, r.source_id, api)
          : await goneFromParent(ctx, path, r.source_id, kind === 'comment' ? 'thread' : 'conversation', r.local_id, api) ? 'gone' : 'present';
      } catch (err) {
        if (err instanceof TwistFencedError) throw err;
      }
      if (state === 'missing') await settleMissingThread(ctx, r.source_id, r.local_id);
      if (state !== 'deleted' && state !== 'gone') continue;
      applyTx(ctx, () => {
        if (kind === 'thread') deleteLocalThread(ctx, r.local_id);
        else if (comment) deleteLocalComment(ctx, comment);
        else deleteLocalMessage(ctx, one<MessageRow>(ctx.db, 'SELECT * FROM conversation_messages WHERE id = ?', r.local_id)!);
      });
    }
    cursor[kind] = batch.length < ROTATE ? 0 : batch[batch.length - 1]!.local_id;
  }
  applyTx(ctx, () => run(ctx.db, 'UPDATE twist_sync SET reconcile_cursor = ? WHERE workspace_id = ?', JSON.stringify(cursor), ctx.wsId));
}

type MapKindLike = 'thread' | 'comment' | 'message';
