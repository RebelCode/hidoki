import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { all, jsonParse, now, one, run, tx } from '../../db/db.ts';
import type { FileRow } from '../../db/rows.ts';
import { visibleUserIdsForThread } from '../../permissions.ts';
import { mentionedUserIds } from '../../routes/threads.ts';
import { filePath, getFile } from '../../services/files.ts';
import { isTransient, TwistAmbiguousError, TwistFencedError, TwistRateLimited, TwistRequestError, TwistRevokedError, type TwistApi } from './api.ts';
import { audienceOf, learnTwistOrigins } from '../../importers/twist/files-backfill.ts';
import { fallbackPrefix, hashParts, localHash, remoteHash, toTwistContent, withPrefix } from './content.ts';
import type { OutboxRow } from './outbox.ts';
import { applyFresh, applyTx, audienceDiff, deleteLocalComment, deleteLocalMessage, deleteLocalThread, lookup, MISSING_THREAD, MOVED_OUT, threadDeletedInTwist, type SyncCtx } from './pull.ts';
import { asSync } from './outbox.ts';
import { holdObject, inScope, LOCAL_ORIGIN, mergeBaseline, mapByLocal, mapBySource, MappingCollision, objectInScope, putMap, resumePaused, scopeTarget, setMap, suspendMap, syncLog, twistIdOf, WHOLE_THREAD_UNREAD, type MapKind } from './store.ts';

type Any = Record<string, any>;
type ObjKind = 'thread' | 'comment' | 'message';

const TABLE: Record<ObjKind, string> = { thread: 'threads', comment: 'comments', message: 'conversation_messages' };
const MAX_ATTEMPTS = 8;
const MAX_DEFER_SECONDS = 3 * 86400;
const NOT_NATIVE = "(x.system_message IS NULL OR json_extract(x.system_message, '$.native') IS NOT 1)";
const OUT_OF_SCOPE = "outside what syncs with Twist; not sent";
export const LEASE_SECONDS = 120;

export type Actor = { api: TwistApi; twistUserId: number | null; prefix: string | null; connected: boolean; userId: number | null; own: boolean };

class Defer extends Error {
  readonly seconds: number;
  constructor(message: string, seconds = 5) {
    super(message);
    this.seconds = seconds;
  }
}
class Skip extends Error {}
class Pause extends Error {}
class Fail extends Error {}

const userName = (ctx: SyncCtx, id: number | null) =>
  id === null ? '' : one<{ name: string }>(ctx.db, 'SELECT name FROM users WHERE id = ?', id)?.name ?? '';

const isOwner = (ctx: SyncCtx, localUserId: number | null) =>
  localUserId !== null && ctx.row.sync_twist_user_id !== null && twistIdOf(ctx.db, ctx.wsId, 'user', localUserId) === ctx.row.sync_twist_user_id;

export function prefixFor(ctx: SyncCtx, localUserId: number | null): string | null {
  if (isOwner(ctx, localUserId)) return null;
  return fallbackPrefix(ctx.row.fallback_prefix, userName(ctx, localUserId));
}

function connectedActor(ctx: SyncCtx, localUserId: number | null): Actor | null {
  const own = ctx.connected.find((u) => u.userId === localUserId);
  if (own) return { api: own.api, twistUserId: own.twistUserId, prefix: null, connected: true, userId: own.userId, own: true };
  if (isOwner(ctx, localUserId)) return { api: ctx.api, twistUserId: ctx.row.sync_twist_user_id, prefix: null, connected: true, userId: localUserId, own: false };
  if (localUserId !== null && ctx.reauth.has(localUserId)) throw new Defer(userName(ctx, localUserId) + ' needs to reconnect Twist', 300);
  return null;
}

export function actorFor(ctx: SyncCtx, localUserId: number | null): Actor {
  return connectedActor(ctx, localUserId)
    ?? { api: ctx.api, twistUserId: ctx.row.sync_twist_user_id, prefix: prefixFor(ctx, localUserId), connected: false, userId: localUserId, own: false };
}

function initiator(ctx: SyncCtx, localUserId: number | null, what: string): Actor {
  const actor = connectedActor(ctx, localUserId);
  if (!actor) throw new Skip(`${what} not done in Twist: ${userName(ctx, localUserId) || 'the user'} hasn't connected Twist`);
  return actor;
}

async function as<T>(ctx: SyncCtx, actor: Actor, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (actor.own && actor.userId !== null && err instanceof TwistRequestError && err.status === 401) {
      markReauth(ctx, actor.userId, err.message);
      throw new Defer(userName(ctx, actor.userId) + ' needs to reconnect Twist', 300);
    }
    throw err;
  }
}

export function markReauth(ctx: SyncCtx, userId: number, error: string) {
  tx(ctx.db, () => {
    run(ctx.db, "UPDATE twist_user_tokens SET status = 'needs_reauth', last_error = ? WHERE workspace_id = ? AND user_id = ?", error.slice(0, 300), ctx.wsId, userId);
    syncLog(ctx.db, ctx.wsId, 'error', userName(ctx, userId) + "'s Twist connection stopped working; they need to reconnect", { kind: 'user', localId: userId });
  });
  ctx.connected = ctx.connected.filter((u) => u.userId !== userId);
  ctx.reauth.add(userId);
}

export function outgoingContent(ctx: SyncCtx, kind: ObjKind, row: Any, actor: Actor): string {
  return withPrefix(actor.prefix, toTwistContent(ctx.link, row.content ?? '', audienceOf(kind, row)));
}

function suspend(ctx: SyncCtx, kind: MapKind, sourceId: number, reason: string): never {
  tx(ctx.db, () => suspendMap(ctx.db, ctx.wsId, kind, sourceId, reason));
  throw new Pause(reason);
}

const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is number => typeof x === 'number') : []);

export async function channelTarget(ctx: SyncCtx, localChannelId: number): Promise<number> {
  const m = mapByLocal(ctx.db, ctx.wsId, 'channel', localChannelId);
  if (!m) throw new Skip('channel ' + localChannelId + ' is not linked to Twist');
  if (m.suspended) throw new Pause('channel paused: ' + m.suspended);
  let remote: Any;
  try {
    remote = await ctx.api.get<Any>('channels/getone', { id: m.source_id });
  } catch {
    return suspend(ctx, 'channel', m.source_id, "the Twist channel can't be read, so who can see it is unknown");
  }
  if (remote.workspace_id !== undefined && remote.workspace_id !== ctx.twistWs) suspend(ctx, 'channel', m.source_id, 'the Twist channel belongs to another workspace');
  const reason = audienceDiff(ctx, localChannelId, remote);
  if (reason) suspend(ctx, 'channel', m.source_id, reason);
  return m.source_id;
}

function threadTarget(ctx: SyncCtx, localThreadId: number): number {
  const id = mappedOrWait(ctx, 'thread', localThreadId);
  const m = mapByLocal(ctx.db, ctx.wsId, 'thread', localThreadId)!;
  if (m.suspended) throw new Pause('thread paused: ' + m.suspended);
  return id;
}

async function conversationTarget(ctx: SyncCtx, convId: number, actor: Actor): Promise<number> {
  const members = all<{ user_id: number }>(ctx.db, 'SELECT user_id FROM conversation_users WHERE conversation_id = ?', convId)
    .map((r) => twistIdOf(ctx.db, ctx.wsId, 'user', r.user_id));
  if (members.some((u) => u === undefined)) throw new Pause('conversation ' + convId + ' has members without a Twist account');
  const want = new Set(members as number[]);
  let m = mapByLocal(ctx.db, ctx.wsId, 'conversation', convId);
  if (m?.suspended) throw new Pause('conversation paused: ' + m.suspended);
  const syncMember = ctx.row.sync_twist_user_id !== null && want.has(ctx.row.sync_twist_user_id);
  const reader: Actor | null = actor.connected ? actor : syncMember
    ? { api: ctx.api, twistUserId: ctx.row.sync_twist_user_id, prefix: null, connected: true, userId: null, own: false } : null;
  if (!m) {
    if (!reader) throw new Skip('conversation ' + convId + " is not on Twist and its author hasn't connected Twist");
    const v = await as(ctx, reader, () => reader.api.post<Any>('conversations/get_or_create', { workspace_id: ctx.twistWs, user_ids: [...want] }));
    const taken = mapBySource(ctx.db, ctx.wsId, 'conversation', v.id);
    if (taken && taken.local_id !== convId) {
      const msg = `it has the same people as conversation ${taken.local_id}, and Twist keeps one conversation per set of people`;
      tx(ctx.db, () => holdObject(ctx.db, ctx.wsId, 'conversation', convId, msg));
      throw new Pause('conversation ' + convId + ' is held: ' + msg);
    }
    tx(ctx.db, () => putMap(ctx.db, ctx.wsId, 'conversation', v.id, convId, { origin: LOCAL_ORIGIN, remote_updated_at: v.last_active_ts ?? null }));
    m = mapByLocal(ctx.db, ctx.wsId, 'conversation', convId)!;
  }
  let remote: Any;
  try {
    if (!reader) throw new Skip("message author hasn't connected Twist and the sync account is not in the conversation");
    remote = await as(ctx, reader, () => reader.api.get<Any>('conversations/getone', { id: m!.source_id }));
  } catch (err) {
    if (err instanceof Defer || err instanceof TwistFencedError || err instanceof TwistRevokedError) throw err;
    if (!(err instanceof Skip) && isTransient(err)) throw new Defer("the Twist conversation can't be read right now to check its members; checking again", 60);
    return suspend(ctx, 'conversation', m.source_id, "the Twist conversation can't be read, so its members are unknown");
  }
  const got = new Set(ids(remote.user_ids));
  if (got.size !== want.size || [...got].some((u) => !want.has(u))) suspend(ctx, 'conversation', m.source_id, 'the people in the Twist conversation differ from the people here');
  return m.source_id;
}

async function threadLocation(ctx: SyncCtx, localThreadId: number, opts: { gone?: boolean } = {}): Promise<number | null> {
  const tw = threadTarget(ctx, localThreadId);
  const thread = one<{ channel_id: number }>(ctx.db, 'SELECT channel_id FROM threads WHERE id = ?', localThreadId)!;
  const channel = mapByLocal(ctx.db, ctx.wsId, 'channel', thread.channel_id);
  if (!channel) throw new Skip('channel ' + thread.channel_id + ' is not linked to Twist');
  if (channel.suspended) throw new Pause('channel paused: ' + channel.suspended);
  const placed = async () => {
    let remote: Any;
    try {
      remote = await ctx.api.get<Any>('threads/getone', { id: tw });
    } catch {
      return suspend(ctx, 'thread', tw, "the Twist thread can't be read, so where it lives is unknown");
    }
    if (opts.gone && remote?.deleted) return false;
    if (remote?.channel_id !== channel.source_id) {
      const there = typeof remote?.channel_id === 'number' ? mapBySource(ctx.db, ctx.wsId, 'channel', remote.channel_id) : undefined;
      suspend(ctx, 'thread', tw, there && inScope(ctx.db, ctx.wsId, { channelId: there.local_id }) ? 'the Twist thread is in a different channel than here' : MOVED_OUT);
    }
    return true;
  };
  if (!(await placed())) return null;
  await channelTarget(ctx, thread.channel_id);
  if (!(await placed())) return null;
  return tw;
}

async function containerFor(ctx: SyncCtx, kind: ObjKind, row: Any, actor: Actor): Promise<number> {
  if (kind === 'thread') {
    if (twistIdOf(ctx.db, ctx.wsId, 'thread', row.id) === undefined) return channelTarget(ctx, row.channel_id);
    await threadLocation(ctx, row.id);
    return mapByLocal(ctx.db, ctx.wsId, 'channel', row.channel_id)!.source_id;
  }
  if (kind === 'comment') return (await threadLocation(ctx, row.thread_id))!;
  if (kind === 'message' && !actor.connected) {
    const members = all<{ user_id: number }>(ctx.db, 'SELECT user_id FROM conversation_users WHERE conversation_id = ?', row.conversation_id)
      .map((r) => twistIdOf(ctx.db, ctx.wsId, 'user', r.user_id));
    if (!members.includes(ctx.row.sync_twist_user_id ?? -1)) throw new Skip("message author hasn't connected Twist and the sync account is not in the conversation");
  }
  return conversationTarget(ctx, row.conversation_id, actor);
}

const same = (a: unknown, b: unknown) => String(a ?? '').trim() === String(b ?? '').trim();

export function describeRemote(kind: ObjKind, o: Any, containerTwistId: number | null): Any {
  return {
    id: o?.id ?? null, creator: o?.creator ?? null, postedAt: o?.posted_ts ?? null, container: containerTwistId,
    title: kind === 'thread' ? o?.title ?? null : null, content: typeof o?.content === 'string' ? o.content.slice(0, 2000) : null,
  };
}

export const sentBy = (s: Any, o: Any) =>
  s.actor_twist_id !== null && typeof o?.creator === 'number' && o.creator === s.actor_twist_id
  && typeof o.posted_ts === 'number' && o.posted_ts >= s.created_at - 5 && o.posted_ts <= s.created_at + LEASE_SECONDS;

export function quarantineCandidate(ctx: SyncCtx, kind: ObjKind, o: Any, containerTwistId: number): boolean {
  const sends = all<Any>(ctx.db,
    "SELECT id, title, content, actor_twist_id, created_at, candidates, candidate_info FROM twist_sends WHERE workspace_id = ? AND kind = ? AND container_id = ? AND status IN ('attempting', 'quarantined', 'reviewing')",
    ctx.wsId, kind, containerTwistId);
  let hit = false;
  for (const s of sends) {
    const list = new Set(jsonParse<number[]>(s.candidates, []));
    if (!list.has(o.id) && !sentBy(s, o)) continue;
    const info = jsonParse<Record<string, Any>>(s.candidate_info, {});
    const seen = describeRemote(kind, o, containerTwistId);
    if (!list.has(o.id) || JSON.stringify(info[o.id]) !== JSON.stringify(seen)) {
      list.add(o.id);
      info[o.id] = seen;
      run(ctx.db, 'UPDATE twist_sends SET candidates = ?, candidate_info = ? WHERE id = ?', JSON.stringify([...list]), JSON.stringify(info), s.id);
    }
    hit = true;
  }
  return hit;
}

function quarantine(ctx: SyncCtx, outboxId: number, reason: string, remote?: Any) {
  tx(ctx.db, () => {
    const item = one<OutboxRow>(ctx.db, 'SELECT * FROM twist_outbox WHERE id = ?', outboxId)!;
    const send = one<{ id: number; kind: ObjKind; container_id: number; candidates: string; candidate_info: string }>(ctx.db,
      "SELECT id, kind, container_id, candidates, candidate_info FROM twist_sends WHERE outbox_id = ? AND status = 'attempting' ORDER BY id DESC", outboxId);
    if (!send) {
      run(ctx.db, "UPDATE twist_outbox SET status = 'pending', lease_until = NULL, next_at = 0, error = ? WHERE id = ?", 'requeued: it never reached Twist', outboxId);
      return;
    }
    run(ctx.db, "UPDATE twist_outbox SET status = 'quarantined', lease_until = NULL, error = ? WHERE id = ?", reason, outboxId);
    if (remote && typeof remote.id === 'number') {
      const list = new Set(jsonParse<number[]>(send.candidates, []));
      const info = jsonParse<Record<string, Any>>(send.candidate_info, {});
      list.add(remote.id);
      info[remote.id] = describeRemote(send.kind, remote, send.container_id);
      run(ctx.db, 'UPDATE twist_sends SET candidates = ?, candidate_info = ?, remote = ?, twist_id = ? WHERE id = ?',
        JSON.stringify([...list]), JSON.stringify(info), JSON.stringify(remote).slice(0, 20000), remote.id, send.id);
    } else if (remote !== undefined) {
      run(ctx.db, 'UPDATE twist_sends SET remote = ? WHERE id = ?', JSON.stringify(remote ?? null).slice(0, 20000), send.id);
    }
    run(ctx.db, "UPDATE twist_sends SET status = 'quarantined' WHERE id = ?", send.id);
    syncLog(ctx.db, ctx.wsId, 'error', `Not sure whether Twist received this ${item.kind}; held for an admin to review (${reason})`, { kind: item.kind, localId: item.local_id });
  });
}

async function uploadAll(ctx: SyncCtx, actor: Actor, attachments: string, recheck: () => Promise<void>): Promise<Any[]> {
  const out: Any[] = [];
  for (const a of jsonParse<Any[]>(attachments, [])) {
    if (!a.fileId) continue;
    const f: FileRow | undefined = getFile(ctx.db, a.fileId);
    if (!f) throw new Fail(`attachment ${a.fileName ?? a.fileId} is missing here; not sent to Twist without it`);
    if (out.length) await recheck();
    out.push(await as(ctx, actor, async () => actor.api.upload(await readFile(filePath(ctx.deps.config, f)), f.file_name, f.mime)));
  }
  return out;
}

const twistUsers = (ctx: SyncCtx, users: number[]) =>
  users.map((id) => twistIdOf(ctx.db, ctx.wsId, 'user', id)).filter((x): x is number => x !== undefined);

// Who Twist notifies about a post. A comment without a recipients field goes to everyone in the thread
// there, so the list is always sent, empty included. One that reaches only the people it mentions names them.
function twistRecipients(ctx: SyncCtx, kind: ObjKind, row: Any): number[] {
  const audience = twistUsers(ctx, jsonParse<number[]>(row.recipients, []));
  if (kind !== 'comment' || audience.length) return audience;
  const visible = new Set(visibleUserIdsForThread(ctx.db, row.thread_id));
  return twistUsers(ctx, mentionedUserIds(ctx.db, ctx.wsId, row.content ?? '').filter((id) => id !== row.creator && visible.has(id)));
}

function settle(ctx: SyncCtx, kind: ObjKind, row: Any, o: Any, outboxId: number) {
  putMap(ctx.db, ctx.wsId, kind, o.id, row.id, {
    origin: LOCAL_ORIGIN, remote_hash: remoteHash(o), local_hash: localHash(row), remote_edited_at: o.last_edited_ts ?? null,
    remote_updated_at: o.last_updated_ts ?? o.posted_ts ?? null, remote_index: o.obj_index ?? null, remote_reactions: JSON.stringify(o.reactions ?? {}),
  });
  run(ctx.db, "UPDATE twist_outbox SET status = 'done', twist_id = ?, lease_until = NULL, error = NULL WHERE id = ?", o.id, outboxId);
  run(ctx.db, "UPDATE twist_sends SET status = 'sent', twist_id = ? WHERE outbox_id = ? AND status = 'attempting'", o.id, outboxId);
}

function fingerprint(ctx: SyncCtx, item: OutboxRow): string {
  const payload = jsonParse<Any>(item.payload, {});
  const kind = item.kind === 'reaction' ? payload.targetType : item.kind === 'thread_state' ? 'thread' : item.kind;
  const scoped = inScope(ctx.db, ctx.wsId, scopeTarget(ctx.db, item.kind, item.local_id, payload));
  return JSON.stringify([scoped, printOf(ctx, kind, item.local_id)]);
}

function printOf(ctx: SyncCtx, kind: string, localId: number): string {
  const threadPrint = (threadId: number) => {
    const t = one<{ channel_id: number; deleted: number }>(ctx.db, 'SELECT channel_id, deleted FROM threads WHERE id = ?', threadId);
    if (!t) return 'gone';
    const ch = one<{ public: number }>(ctx.db, 'SELECT public FROM channels WHERE id = ?', t.channel_id);
    const members = all<{ user_id: number }>(ctx.db, 'SELECT user_id FROM channel_members WHERE channel_id = ? ORDER BY user_id', t.channel_id).map((r) => r.user_id);
    return JSON.stringify([t.channel_id, ch?.public, members, mapByLocal(ctx.db, ctx.wsId, 'thread', threadId)?.suspended ?? null,
      mapByLocal(ctx.db, ctx.wsId, 'channel', t.channel_id)?.suspended ?? null, t.deleted]);
  };
  const convPrint = (convId: number) => JSON.stringify([
    all<{ user_id: number }>(ctx.db, 'SELECT user_id FROM conversation_users WHERE conversation_id = ? ORDER BY user_id', convId).map((r) => r.user_id),
    mapByLocal(ctx.db, ctx.wsId, 'conversation', convId)?.suspended ?? null,
  ]);
  if (kind === 'thread') return threadPrint(localId);
  if (kind === 'comment') return threadPrint(one<{ thread_id: number }>(ctx.db, 'SELECT thread_id FROM comments WHERE id = ?', localId)?.thread_id ?? -1);
  if (kind === 'message') return convPrint(one<{ conversation_id: number }>(ctx.db, 'SELECT conversation_id FROM conversation_messages WHERE id = ?', localId)?.conversation_id ?? -1);
  if (kind === 'conversation_state') return convPrint(localId);
  return '';
}

async function create(ctx: SyncCtx, item: OutboxRow, kind: ObjKind) {
  const row = one<Any>(ctx.db, `SELECT * FROM ${TABLE[kind]} WHERE id = ?`, item.local_id);
  if (!row || row.deleted) return 'superseded';
  if (mapByLocal(ctx.db, ctx.wsId, kind, row.id)) return 'done';
  const actor = actorFor(ctx, row.creator);
  const container = await containerFor(ctx, kind, row, actor);
  const recheck = async () => {
    if (await containerFor(ctx, kind, row, actor) !== container) throw new Defer('where this goes in Twist changed during the upload; checking again');
  };
  const attachments = await uploadAll(ctx, actor, row.attachments, recheck);
  if (attachments.length) await recheck();
  const content = outgoingContent(ctx, kind, row, actor);
  const endpoint = kind === 'thread' ? 'threads/add' : kind === 'comment' ? 'comments/add' : 'conversation_messages/add';
  const body: Any = kind === 'thread'
    ? { channel_id: container, title: row.title, content, recipients: twistRecipients(ctx, kind, row) }
    : kind === 'comment'
      ? { thread_id: container, content, recipients: twistRecipients(ctx, kind, row) }
      : { conversation_id: container, content };
  if (attachments.length) body.attachments = attachments;
  ctx.fence();
  const t = now();
  tx(ctx.db, () => {
    run(ctx.db,
      "INSERT INTO twist_sends (workspace_id, outbox_id, correlation, kind, local_id, endpoint, container_id, actor_twist_id, title, content, local_hash, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'attempting', ?)",
      ctx.wsId, item.id, randomUUID(), kind, row.id, endpoint, container, actor.twistUserId, kind === 'thread' ? row.title : null, content, localHash(row), t);
    run(ctx.db, 'UPDATE twist_outbox SET sent_at = ?, lease_until = ?, attempts = attempts + 1 WHERE id = ?', t, t + LEASE_SECONDS, item.id);
  });
  let o: Any;
  try {
    o = await as(ctx, actor, () => actor.api.post<Any>(endpoint, body));
  } catch (err) {
    if (err instanceof TwistAmbiguousError) {
      quarantine(ctx, item.id, err.message);
      return 'quarantined';
    }
    tx(ctx.db, () => run(ctx.db, "UPDATE twist_sends SET status = ? WHERE outbox_id = ? AND status = 'attempting'", err instanceof TwistRequestError ? 'failed' : 'not_sent', item.id));
    throw err;
  }
  if (!o || typeof o !== 'object' || typeof o.id !== 'number') {
    quarantine(ctx, item.id, 'Twist accepted the post but its answer had no id', o ?? null);
    return 'quarantined';
  }
  try {
    tx(ctx.db, () => settle(ctx, kind, row, o, item.id));
  } catch (err) {
    quarantine(ctx, item.id, 'Twist accepted the post but it could not be recorded here: ' + (err as Error).message, o);
    return 'quarantined';
  }
  return 'sent';
}

const GETONE: Record<ObjKind, [string, string]> = {
  thread: ['threads/getone', 'channels/getone'],
  comment: ['comments/getone', 'threads/getone'],
  message: ['conversation_messages/getone', 'conversations/getone'],
};

async function goneRemotely(ctx: SyncCtx, kind: ObjKind, twistId: number, containerId: number, api: TwistApi): Promise<boolean> {
  const [objPath, containerPath] = GETONE[kind];
  const state = await lookup(ctx, objPath, twistId, api);
  if (state !== 'missing') return state === 'deleted';
  if (kind === 'thread') return threadDeletedInTwist(ctx, twistId, api);
  try {
    await api.get(containerPath, { id: containerId });
    return true;
  } catch {
    return false;
  }
}

function dropLocal(ctx: SyncCtx, kind: ObjKind, localId: number) {
  tx(ctx.db, () => asSync(() => {
    run(ctx.db, "UPDATE twist_outbox SET status = 'superseded' WHERE workspace_id = ? AND kind = ? AND local_id = ? AND status IN ('pending', 'paused')", ctx.wsId, kind, localId);
    if (kind === 'thread') deleteLocalThread(ctx, localId);
    else if (kind === 'comment') deleteLocalComment(ctx, one<Any>(ctx.db, 'SELECT * FROM comments WHERE id = ?', localId) as never);
    else deleteLocalMessage(ctx, one<Any>(ctx.db, 'SELECT * FROM conversation_messages WHERE id = ?', localId) as never);
    syncLog(ctx.db, ctx.wsId, 'info', `The ${kind} was deleted in Twist, so it was removed here too`, { kind, localId });
  }));
}

function mappedOrWait(ctx: SyncCtx, kind: ObjKind, localId: number): number {
  const id = twistIdOf(ctx.db, ctx.wsId, kind, localId);
  if (id !== undefined) return id;
  const open = one<{ status: string }>(ctx.db,
    "SELECT status FROM twist_outbox WHERE workspace_id = ? AND kind = ? AND local_id = ? AND op = 'create' AND status IN ('pending', 'sending', 'paused', 'quarantined') ORDER BY id DESC",
    ctx.wsId, kind, localId);
  if (open?.status === 'quarantined') throw new Pause(kind + ' ' + localId + ' is waiting for an admin to review its first send');
  if (open) throw new Defer(kind + ' ' + localId + ' is not on Twist yet');
  throw new Skip(kind + ' ' + localId + ' is not linked to Twist');
}

async function freshRemote(ctx: SyncCtx, kind: ObjKind, twistId: number, container: number, actor: Actor): Promise<Any | 'gone'> {
  const api = kind === 'message' ? actor.api : ctx.api;
  const wait = () => new Defer(`the ${kind} can't be read from Twist to check for a newer edit there; the edit waits`, 60);
  let raw: Any;
  try {
    raw = kind === 'message' ? await as(ctx, actor, () => api.get<Any>(GETONE[kind][0], { id: twistId })) : await api.get<Any>(GETONE[kind][0], { id: twistId });
  } catch (err: any) {
    if (err instanceof Defer || err instanceof TwistFencedError || err instanceof TwistRevokedError) throw err;
    if (err?.status === 404 && await goneRemotely(ctx, kind, twistId, container, api).catch(() => false)) return 'gone';
    throw wait();
  }
  const o = raw && typeof raw === 'object' ? (raw.comment ?? raw.message ?? raw) : null;
  if (o?.deleted) return 'gone';
  if (!o || o.id !== twistId || typeof o.content !== 'string') throw wait();
  return o;
}

async function update(ctx: SyncCtx, item: OutboxRow, kind: ObjKind) {
  const before = one<Any>(ctx.db, `SELECT * FROM ${TABLE[kind]} WHERE id = ?`, item.local_id);
  if (!before || before.deleted) return 'superseded';
  const twistId = mappedOrWait(ctx, kind, before.id);
  const held = mapByLocal(ctx.db, ctx.wsId, kind, before.id)!.suspended;
  if (held) throw new Pause(kind + ' paused: ' + held);
  const actor = initiator(ctx, item.user_id, 'Edit');
  if (ctx.pullFailed) throw new Defer('the last read from Twist failed, so edits wait until conflicts can be checked', 60);
  const container = await containerFor(ctx, kind, before, actor);
  const fresh = await freshRemote(ctx, kind, twistId, container, actor);
  if (fresh === 'gone') {
    dropLocal(ctx, kind, before.id);
    return 'superseded';
  }
  applyTx(ctx, () => applyFresh(ctx, kind, fresh, before));
  if (one<{ status: string }>(ctx.db, 'SELECT status FROM twist_outbox WHERE id = ?', item.id)?.status !== 'sending') return 'superseded';
  const row = one<Any>(ctx.db, `SELECT * FROM ${TABLE[kind]} WHERE id = ?`, item.local_id);
  if (!row || row.deleted) return 'superseded';
  const m = mapByLocal(ctx.db, ctx.wsId, kind, row.id)!;
  if (m.suspended) throw new Pause(kind + ' paused: ' + m.suspended);
  // Copies of the Twist uploads in the post as Twist has it, so the edit sends their Twist links back;
  // the same audience the links are mapped with below.
  tx(ctx.db, () => learnTwistOrigins(ctx.db, ctx.wsId, audienceOf(kind, row), fresh));
  const content = outgoingContent(ctx, kind, row, actor);
  const change = await changeOf(ctx, kind, m, row, content);
  const carry = change.files && kind === 'message' && jsonParse<Any[]>(row.attachments, []).every((a) => a?.fileId);
  const path = kind === 'thread' ? 'threads/update' : kind === 'comment' ? 'comments/update' : 'conversation_messages/update';
  const body: Any = { id: twistId, content, ...(kind === 'thread' ? { title: row.title } : {}) };
  if (carry) {
    const recheck = async () => {
      if (await containerFor(ctx, kind, row, actor) !== container) throw new Defer('where this goes in Twist changed during the upload; checking again');
    };
    body.attachments = await uploadAll(ctx, actor, row.attachments, recheck);
    if (body.attachments.length) await recheck();
  }
  const unsent = change.files && !carry
    ? `the file change on this ${kind} was not sent: Twist can't change the files of an existing ${kind === 'message' ? 'message that has files from Twist' : kind}, so Twist still shows the old files`
    : null;
  let res: Any | null = null;
  if (!unsent || change.text) {
    try {
      res = await as(ctx, actor, () => actor.api.post<Any>(path, body));
    } catch (err) {
      if (err instanceof TwistRequestError && err.status === 404) {
        if (await goneRemotely(ctx, kind, twistId, container, actor.api)) {
          dropLocal(ctx, kind, row.id);
          return 'superseded';
        }
        suspend(ctx, kind, twistId, kind === 'thread' ? MISSING_THREAD : "Twist says the post is missing but it can't confirm a delete");
      }
      throw err;
    }
    const sent = res && typeof res === 'object' && typeof res.content === 'string' ? res : body;
    const text = remoteHash({ title: sent.title ?? (kind === 'thread' ? row.title : undefined), content: sent.content, deleted: false });
    const files = carry ? hashParts(remoteHash({ attachments: Array.isArray(res?.attachments) ? res.attachments : body.attachments })).files : hashParts(m.remote_hash).files;
    const mine = localHash(row);
    tx(ctx.db, () => setMap(ctx.db, ctx.wsId, kind, m.source_id, {
      remote_hash: hashParts(text).text + ':' + files, remote_edited_at: sent.last_edited_ts ?? now(),
      local_hash: !unsent ? mine : m.local_hash === null ? null : hashParts(mine).text + ':' + hashParts(m.local_hash).files,
    }));
  }
  if (unsent) throw new Fail(unsent + (res ? '; the text edit was sent' : ''));
  return 'sent';
}

const sameRemoteLinks = (local: Any[], remote: unknown) => {
  const there = (Array.isArray(remote) ? remote : []).map((a: Any) => String(a?.url ?? '')).sort();
  const here = local.map((a) => (a?.fileId || typeof a?.url !== 'string' ? null : a.url)).sort();
  return here.every((u) => u !== null) && JSON.stringify(here) === JSON.stringify(there);
};

async function changeOf(ctx: SyncCtx, kind: ObjKind, m: { source_id: number; local_hash: string | null }, row: Any, content: string): Promise<{ text: boolean; files: boolean }> {
  const mine = localHash(row);
  if (m.local_hash !== null) {
    const was = hashParts(m.local_hash);
    return { text: was.text !== hashParts(mine).text, files: was.files !== hashParts(mine).files };
  }
  let o: Any;
  try {
    const raw = await ctx.api.get<Any>(GETONE[kind][0], { id: m.source_id });
    o = raw?.comment ?? raw?.message ?? raw;
  } catch (err: any) {
    if (err?.status === 404) return { text: true, files: false };
    throw new Defer("the Twist post can't be read to compare its files", 60);
  }
  return {
    text: !same(o?.content, content) || (kind === 'thread' && !same(o?.title, row.title)),
    files: !sameRemoteLinks(jsonParse<Any[]>(row.attachments, []), o?.attachments),
  };
}

async function remove(ctx: SyncCtx, item: OutboxRow, kind: ObjKind) {
  const twistId = mappedOrWait(ctx, kind, item.local_id);
  const actor = initiator(ctx, item.user_id, 'Delete');
  const row = one<Any>(ctx.db, `SELECT * FROM ${TABLE[kind]} WHERE id = ?`, item.local_id);
  if (!row) throw new Skip(kind + ' ' + item.local_id + ' is gone here');
  const gone = () => {
    tx(ctx.db, () => setMap(ctx.db, ctx.wsId, kind, twistId, { remote_hash: remoteHash({ deleted: true }) }));
    return 'superseded';
  };
  if (kind === 'message') await conversationTarget(ctx, row.conversation_id, actor);
  else if (await threadLocation(ctx, kind === 'thread' ? row.id : row.thread_id, { gone: true }) === null) return gone();
  const path = kind === 'thread' ? 'threads/remove' : kind === 'comment' ? 'comments/remove' : 'conversation_messages/remove';
  try {
    await as(ctx, actor, () => actor.api.post(path, { id: twistId }));
  } catch (err) {
    if (!(err instanceof TwistRequestError && err.status === 404)) throw err;
  }
  tx(ctx.db, () => setMap(ctx.db, ctx.wsId, kind, twistId, { remote_hash: remoteHash({ deleted: true }) }));
  return 'sent';
}

async function move(ctx: SyncCtx, item: OutboxRow) {
  const row = one<Any>(ctx.db, 'SELECT * FROM threads WHERE id = ?', item.local_id);
  if (!row || row.deleted) return 'superseded';
  const m = mapByLocal(ctx.db, ctx.wsId, 'thread', row.id);
  if (!m) {
    const open = one(ctx.db,
      "SELECT 1 FROM twist_outbox WHERE workspace_id = ? AND kind = 'thread' AND local_id = ? AND op = 'create' AND status IN ('pending', 'sending', 'paused', 'quarantined')",
      ctx.wsId, row.id);
    if (open) throw new Pause("waiting for the thread's first send to be settled before moving it");
    return 'superseded';
  }
  const target = jsonParse<Any>(item.payload, {}).channelId;
  const stale = () => target !== one<{ channel_id: number }>(ctx.db, 'SELECT channel_id FROM threads WHERE id = ?', row.id)?.channel_id
    || !!one(ctx.db, "SELECT 1 FROM twist_outbox WHERE workspace_id = ? AND kind = 'thread' AND local_id = ? AND op = 'move' AND id > ?", ctx.wsId, row.id, item.id);
  if (stale()) return 'superseded';
  const actor = initiator(ctx, item.user_id, 'Move');
  let current: Any;
  try {
    current = await ctx.api.get<Any>('threads/getone', { id: m.source_id });
  } catch {
    return suspend(ctx, 'thread', m.source_id, "the Twist thread can't be read, so where it lives is unknown");
  }
  if (!current || current.deleted || typeof current.channel_id !== 'number') return suspend(ctx, 'thread', m.source_id, "the Twist thread can't be read, so where it lives is unknown");
  const wanted = mapByLocal(ctx.db, ctx.wsId, 'channel', target)?.source_id;
  if (current.channel_id !== wanted) {
    const from = localIdOfChannel(ctx, current.channel_id);
    if (from === undefined || !inScope(ctx.db, ctx.wsId, { channelId: from })) return suspend(ctx, 'thread', m.source_id, "the Twist thread is in a channel that doesn't sync; it was not moved");
    await channelTarget(ctx, from);
  }
  const destination = await channelTarget(ctx, target);
  if (stale()) return 'superseded';
  if (current.channel_id !== destination) await as(ctx, actor, () => actor.api.post('threads/move_to_channel', { id: m.source_id, to_channel: destination }));
  tx(ctx.db, () => {
    const here = one<{ channel_id: number }>(ctx.db, 'SELECT channel_id FROM threads WHERE id = ?', row.id);
    const newer = one(ctx.db, "SELECT 1 FROM twist_outbox WHERE workspace_id = ? AND kind = 'thread' AND local_id = ? AND op = 'move' AND id > ? AND status IN ('pending', 'paused', 'sending')",
      ctx.wsId, row.id, item.id);
    if (here?.channel_id !== target || newer) return;
    setMap(ctx.db, ctx.wsId, 'thread', m.source_id, { suspended: null, suspended_at: null });
    syncLog(ctx.db, ctx.wsId, 'info', 'Moved the thread in Twist and resumed syncing it', { kind: 'thread', localId: row.id, twistId: m.source_id });
    ctx.resumeAfterDrain = true;
  });
  return 'sent';
}

const localIdOfChannel = (ctx: SyncCtx, twistChannelId: number) => mapBySource(ctx.db, ctx.wsId, 'channel', twistChannelId)?.local_id;

const REACTION_KEY: Record<string, string> = { thread: 'thread_id', comment: 'comment_id', message: 'message_id' };

async function react(ctx: SyncCtx, item: OutboxRow) {
  const p = jsonParse<Any>(item.payload, {});
  const kind = p.targetType as ObjKind;
  if (typeof p.emoji !== 'string' || p.emoji.startsWith(':')) throw new Skip('shortcode reactions stay here');
  const actor = initiator(ctx, item.user_id, 'Reaction');
  const twistId = mappedOrWait(ctx, kind, item.local_id);
  const m = mapByLocal(ctx.db, ctx.wsId, kind, item.local_id)!;
  if (m.suspended) throw new Pause(kind + ' paused: ' + m.suspended);
  if (kind === 'thread') await threadLocation(ctx, item.local_id);
  else if (kind === 'comment') await threadLocation(ctx, one<{ thread_id: number }>(ctx.db, 'SELECT thread_id FROM comments WHERE id = ?', item.local_id)!.thread_id);
  else {
    const convId = one<{ conversation_id: number }>(ctx.db, 'SELECT conversation_id FROM conversation_messages WHERE id = ?', item.local_id)!.conversation_id;
    mappedConversation(ctx, convId);
    await conversationTarget(ctx, convId, actor);
  }
  await as(ctx, actor, () => actor.api.post(item.op === 'add' ? 'reactions/add' : 'reactions/remove', { [REACTION_KEY[kind]!]: twistId, reaction: p.emoji }));
  tx(ctx.db, () => {
    const base = jsonParse<Record<string, number[]>>(mapByLocal(ctx.db, ctx.wsId, kind, item.local_id)?.remote_reactions ?? null, {});
    const users = new Set(base[p.emoji] ?? []);
    if (item.op === 'add') users.add(actor.twistUserId!);
    else users.delete(actor.twistUserId!);
    if (users.size) base[p.emoji] = [...users];
    else delete base[p.emoji];
    setMap(ctx.db, ctx.wsId, kind, m.source_id, { remote_reactions: JSON.stringify(base) });
  });
  return 'sent';
}

async function state(ctx: SyncCtx, item: OutboxRow) {
  const p = jsonParse<Any>(item.payload, {});
  const actor = initiator(ctx, item.user_id, 'Read and done state');
  const conv = item.kind === 'conversation_state';
  const twistId = conv ? mappedConversation(ctx, item.local_id) : threadTarget(ctx, item.local_id);
  const upTo = typeof p.objIndex === 'number' ? p.objIndex : -1;
  const readSet = typeof p.read === 'boolean';
  const mapped = one<{ i: number | null }>(ctx.db,
    conv
      ? "SELECT max(m.remote_index) AS i FROM import_id_map m JOIN conversation_messages x ON x.id = m.local_id WHERE m.source = 'twist' AND m.workspace_id = ? AND m.kind = 'message' AND x.conversation_id = ? AND x.obj_index <= ?"
      : "SELECT max(m.remote_index) AS i FROM import_id_map m JOIN comments x ON x.id = m.local_id WHERE m.source = 'twist' AND m.workspace_id = ? AND m.kind = 'comment' AND x.thread_id = ? AND x.obj_index <= ?",
    ctx.wsId, item.local_id, upTo)?.i ?? null;
  const boundary = one<{ id: number; mapped: number | null }>(ctx.db,
    conv
      ? `SELECT x.id, m.source_id AS mapped FROM conversation_messages x LEFT JOIN import_id_map m ON m.local_id = x.id AND m.source = 'twist' AND m.workspace_id = ? AND m.kind = 'message' WHERE x.conversation_id = ? AND x.obj_index <= ? AND x.deleted = 0 AND ${NOT_NATIVE} ORDER BY x.obj_index DESC LIMIT 1`
      : `SELECT x.id, m.source_id AS mapped FROM comments x LEFT JOIN import_id_map m ON m.local_id = x.id AND m.source = 'twist' AND m.workspace_id = ? AND m.kind = 'comment' WHERE x.thread_id = ? AND x.obj_index <= ? AND x.deleted = 0 AND ${NOT_NATIVE} ORDER BY x.obj_index DESC LIMIT 1`,
    ctx.wsId, item.local_id, upTo);
  if (readSet && boundary && boundary.mapped === null) {
    const open = one<{ status: string }>(ctx.db,
      "SELECT status FROM twist_outbox WHERE workspace_id = ? AND kind = ? AND local_id = ? AND op = 'create' AND status IN ('pending', 'sending', 'paused', 'quarantined', 'uncertain') ORDER BY id DESC",
      ctx.wsId, conv ? 'message' : 'comment', boundary.id);
    if (open?.status === 'quarantined') throw new Pause('the read position is on a post waiting for an admin to review its first send');
    if (open) throw new Defer('the read position is on a post that is not on Twist yet', 30);
  }
  const unplaced = readSet && one(ctx.db,
    conv
      ? "SELECT 1 FROM import_id_map m JOIN conversation_messages x ON x.id = m.local_id WHERE m.source = 'twist' AND m.workspace_id = ? AND m.kind = 'message' AND x.conversation_id = ? AND x.obj_index <= ? AND x.deleted = 0 AND m.remote_index IS NULL"
      : "SELECT 1 FROM import_id_map m JOIN comments x ON x.id = m.local_id WHERE m.source = 'twist' AND m.workspace_id = ? AND m.kind = 'comment' AND x.thread_id = ? AND x.obj_index <= ? AND x.deleted = 0 AND m.remote_index IS NULL",
    ctx.wsId, item.local_id, upTo);
  if (unplaced) {
    (conv ? ctx.dirty.conversations : ctx.dirty.threads).add(twistId);
    throw new Defer("waiting to learn where this read position is in Twist", 60);
  }
  const lastIndex = upTo < 0 ? null : mapped ?? (conv ? null : 0);
  if (p.read && upTo >= 0 && lastIndex === null) {
    tx(ctx.db, () => syncLog(ctx.db, ctx.wsId, 'info', 'Read position not sent to Twist: nothing read here is on Twist yet', { kind: item.kind, localId: item.local_id }));
  }
  const baseline = (patch: Any) => {
    if (item.user_id !== null) tx(ctx.db, () => mergeBaseline(ctx.db, ctx.wsId, item.user_id!, conv ? 'conversation' : 'thread', item.local_id, patch));
  };
  const verify = () => (conv ? conversationTarget(ctx, item.local_id, actor) : threadLocation(ctx, item.local_id));
  if (p.read && lastIndex !== null) {
    await verify();
    await as(ctx, actor, () => actor.api.post(conv ? 'conversations/mark_read' : 'threads/mark_read', { id: twistId, obj_index: lastIndex }));
    baseline({ read: mapped ?? -1 });
  }
  if (!conv && p.read === false) {
    let at: number | null = -1;
    if (upTo >= 0) {
      const first = one<{ mid: number | null; ri: number | null }>(ctx.db,
        `SELECT m.source_id AS mid, m.remote_index AS ri FROM comments x LEFT JOIN import_id_map m ON m.local_id = x.id AND m.source = 'twist' AND m.workspace_id = ? AND m.kind = 'comment' WHERE x.thread_id = ? AND x.obj_index > ? AND x.deleted = 0 AND ${NOT_NATIVE} ORDER BY x.obj_index ASC LIMIT 1`,
        ctx.wsId, item.local_id, upTo);
      if (!first) {
        tx(ctx.db, () => syncLog(ctx.db, ctx.wsId, 'info', 'Unread not sent to Twist: nothing after the read position', { kind: item.kind, localId: item.local_id }));
        at = null;
      } else if (first.mid === null || first.ri === null) {
        ctx.dirty.threads.add(twistId);
        throw new Defer('waiting to learn where the first unread reply is in Twist', 60);
      } else at = first.ri;
    }
    if (at !== null) {
      const target = at;
      await verify();
      await as(ctx, actor, () => actor.api.post('threads/mark_unread', { id: twistId, obj_index: target }));
      baseline({ read: target < 0 ? WHOLE_THREAD_UNREAD : target - 1 });
    }
  }
  if (!conv && typeof p.starred === 'boolean') {
    await verify();
    await as(ctx, actor, () => actor.api.post(p.starred ? 'threads/star' : 'threads/unstar', { id: twistId }));
    baseline({ starred: p.starred });
  }
  if (!conv && 'mutedUntil' in p) {
    const until = typeof p.mutedUntil === 'number' && p.mutedUntil > now() ? p.mutedUntil : null;
    await verify();
    const res = await as(ctx, actor, () => (until === null
      ? actor.api.post<Any>('threads/unmute', { id: twistId })
      : actor.api.post<Any>('threads/mute', { id: twistId, minutes: Math.ceil((until - now()) / 60) })));
    baseline({ muted: until === null ? null : typeof res?.muted_until_ts === 'number' ? res.muted_until_ts : until });
  }
  if (!conv && typeof p.done === 'boolean') {
    await verify();
    await as(ctx, actor, () => actor.api.post(p.done ? 'inbox/archive' : 'inbox/unarchive', { id: twistId }));
    baseline({ done: p.done });
  }
  if (conv && typeof p.archived === 'boolean') {
    await verify();
    await as(ctx, actor, () => actor.api.post(p.archived ? 'conversations/archive' : 'conversations/unarchive', { id: twistId }));
    baseline({ archived: p.archived });
  }
  return 'sent';
}

function mappedConversation(ctx: SyncCtx, convId: number): number {
  const m = mapByLocal(ctx.db, ctx.wsId, 'conversation', convId);
  if (!m) throw new Skip('conversation ' + convId + ' is not linked to Twist');
  if (m.suspended) throw new Pause('conversation paused: ' + m.suspended);
  return m.source_id;
}

async function process(ctx: SyncCtx, item: OutboxRow): Promise<string> {
  if (item.kind === 'reaction') return react(ctx, item);
  if (item.kind === 'thread_state' || item.kind === 'conversation_state') return state(ctx, item);
  const kind = item.kind as ObjKind;
  if (item.op === 'create') return create(ctx, item, kind);
  if (item.op === 'update') return update(ctx, item, kind);
  if (item.op === 'move') return move(ctx, item);
  return remove(ctx, item, kind);
}

function recoverLeases(ctx: SyncCtx) {
  const stranded = all<{ id: number; op: string }>(ctx.db,
    "SELECT id, op FROM twist_outbox WHERE workspace_id = ? AND ((status = 'sending' AND coalesce(lease_until, sent_at + ?, 0) < ?) OR status = 'uncertain')",
    ctx.wsId, LEASE_SECONDS, now());
  for (const r of stranded) {
    if (r.op === 'create') quarantine(ctx, r.id, 'the send was interrupted before Twist answered');
    else tx(ctx.db, () => run(ctx.db, "UPDATE twist_outbox SET status = 'pending', lease_until = NULL, next_at = 0 WHERE id = ?", r.id));
  }
}

const isPermanent = (err: unknown) =>
  err instanceof TwistRequestError && err.status >= 400 && err.status < 500 && ![401, 408, 429].includes(err.status);

const FIELD_GROUPS: Record<string, string[]> = { read: ['read', 'objIndex'], done: ['done'], archived: ['archived'], starred: ['starred'], muted: ['mutedUntil'] };
const groupsOf = (p: Any) => Object.keys(FIELD_GROUPS).filter((g) => FIELD_GROUPS[g]!.some((f) => f in p));

function supersededByNewer(ctx: SyncCtx, item: OutboxRow): boolean {
  if (item.kind !== 'reaction' && item.kind !== 'thread_state' && item.kind !== 'conversation_state') return false;
  const base = "SELECT * FROM twist_outbox WHERE workspace_id = ? AND kind = ? AND local_id = ? AND coalesce(user_id, 0) = ? AND id > ? AND status IN ('pending', 'paused', 'sending', 'done')";
  const supersede = () => {
    run(ctx.db, "UPDATE twist_outbox SET status = 'superseded', lease_until = NULL, error = 'a newer change replaced it' WHERE id = ? AND status = 'sending'", item.id);
    return true;
  };
  if (item.kind === 'reaction') {
    const newer = one<OutboxRow>(ctx.db, base + " AND json_extract(payload, '$.targetType') = json_extract(?, '$.targetType') AND json_extract(payload, '$.emoji') = json_extract(?, '$.emoji') ORDER BY id DESC LIMIT 1",
      ctx.wsId, item.kind, item.local_id, item.user_id ?? 0, item.id, item.payload, item.payload);
    return newer ? supersede() : false;
  }
  const newer = all<OutboxRow>(ctx.db,
    "SELECT * FROM twist_outbox WHERE workspace_id = ? AND kind = ? AND local_id = ? AND coalesce(user_id, 0) = ? AND id > ? AND op = 'set' ORDER BY id DESC",
    ctx.wsId, item.kind, item.local_id, item.user_id ?? 0, item.id);
  if (!newer.length) return false;
  const mine = jsonParse<Any>(item.payload, {});
  const covered = new Set(newer.flatMap((r) => groupsOf(jsonParse<Any>(r.payload, {}))));
  const rest: Any = {};
  for (const g of groupsOf(mine)) if (!covered.has(g)) for (const f of FIELD_GROUPS[g]!) if (f in mine) rest[f] = mine[f];
  const open = newer.find((r) => r.status === 'pending' || r.status === 'paused');
  if (open) {
    if (Object.keys(rest).length) run(ctx.db, 'UPDATE twist_outbox SET payload = ? WHERE id = ?', JSON.stringify({ ...jsonParse(open.payload, {}), ...rest }), open.id);
    return supersede();
  }
  if (!Object.keys(rest).length) return supersede();
  run(ctx.db, 'UPDATE twist_outbox SET payload = ? WHERE id = ?', JSON.stringify(rest), item.id);
  return false;
}

export async function drainOutbox(ctx: SyncCtx, limit = 200): Promise<void> {
  recoverLeases(ctx);
  const due = all<OutboxRow>(ctx.db,
    "SELECT * FROM twist_outbox WHERE workspace_id = ? AND status = 'pending' AND next_at <= ? ORDER BY id LIMIT ?",
    ctx.wsId, now(), limit);
  for (const item of due) {
    const claimed = tx(ctx.db, () => run(ctx.db,
      "UPDATE twist_outbox SET status = 'sending', lease_until = ? WHERE id = ? AND status = 'pending'", now() + LEASE_SECONDS, item.id).changes === 1);
    if (!claimed) continue;
    if (tx(ctx.db, () => supersededByNewer(ctx, one<OutboxRow>(ctx.db, 'SELECT * FROM twist_outbox WHERE id = ?', item.id)!))) continue;
    const current = one<OutboxRow>(ctx.db, 'SELECT * FROM twist_outbox WHERE id = ?', item.id)!;
    const finish = (sql: string, ...params: (string | number | null)[]) =>
      run(ctx.db, `UPDATE twist_outbox SET ${sql} WHERE id = ? AND status = 'sending'`, ...params, item.id).changes === 1;
    const payload = jsonParse<Any>(current.payload, {});
    const before = fingerprint(ctx, current);
    ctx.itemCheck = () => {
      if (one<{ status: string }>(ctx.db, 'SELECT status FROM twist_outbox WHERE id = ?', item.id)?.status !== 'sending') throw new Defer('the change was taken over by a newer one');
      if (fingerprint(ctx, current) === before) return;
      if (!objectInScope(ctx.db, ctx.wsId, current.kind, current.local_id, payload)) throw new Skip(OUT_OF_SCOPE);
      throw new Defer('who can see this changed while it was being prepared; checking again');
    };
    try {
      if (!objectInScope(ctx.db, ctx.wsId, current.kind, current.local_id, payload)) throw new Skip(OUT_OF_SCOPE);
      const result = await process(ctx, current);
      tx(ctx.db, () => {
        if (result !== 'quarantined') finish("status = ?, error = NULL, lease_until = NULL", result === 'superseded' ? 'superseded' : 'done');
      });
      if (result === 'sent') ctx.stats.pushed++;
    } catch (err) {
      const msg = (err as Error).message;
      if (err instanceof TwistFencedError) {
        tx(ctx.db, () => finish("status = CASE WHEN (SELECT enabled FROM twist_sync WHERE workspace_id = ?) = 1 THEN 'pending' ELSE 'paused' END, lease_until = NULL", ctx.wsId));
        break;
      }
      tx(ctx.db, () => {
        if (err instanceof TwistRevokedError) {
          ctx.connected = ctx.connected.filter((u) => u.userId !== err.userId);
          finish("status = 'pending', lease_until = NULL, next_at = ?, error = ?", now(), msg);
        } else if (err instanceof TwistRateLimited) {
          finish("status = 'pending', lease_until = NULL, next_at = ?, error = ?", err.until, msg);
        } else if (err instanceof Defer) {
          if (now() - current.created_at > MAX_DEFER_SECONDS) {
            if (finish("status = 'failed', lease_until = NULL, error = ?", 'Gave up waiting: ' + msg)) {
              syncLog(ctx.db, ctx.wsId, 'error', 'Not sent to Twist after waiting three days: ' + msg, { kind: item.kind, localId: item.local_id });
              ctx.stats.failed++;
            }
          } else finish("status = 'pending', lease_until = NULL, next_at = ?, error = ?", now() + err.seconds, msg);
        } else if (err instanceof Pause) {
          finish("status = 'paused', lease_until = NULL, error = ?", msg);
        } else if (err instanceof Fail) {
          if (finish("status = 'failed', lease_until = NULL, error = ?", msg)) {
            syncLog(ctx.db, ctx.wsId, 'error', 'Not sent to Twist: ' + msg, { kind: item.kind, localId: item.local_id });
            ctx.stats.failed++;
          }
        } else if (err instanceof Skip) {
          if (finish("status = 'skipped', lease_until = NULL, error = ?", msg)) syncLog(ctx.db, ctx.wsId, 'info', msg, { kind: item.kind, localId: item.local_id });
        } else {
          const attempts = current.attempts + 1;
          if (isPermanent(err) || attempts >= MAX_ATTEMPTS) {
            if (finish("status = 'failed', lease_until = NULL, attempts = ?, error = ?", attempts, msg)) {
              syncLog(ctx.db, ctx.wsId, 'error', 'Could not send to Twist: ' + msg, { kind: item.kind, localId: item.local_id });
              ctx.stats.failed++;
            }
          } else {
            finish("status = 'pending', lease_until = NULL, attempts = ?, next_at = ?, error = ?", attempts, now() + Math.min(3600, 15 * 2 ** attempts), msg);
          }
        }
      });
    } finally {
      ctx.itemCheck = undefined;
    }
  }
  if (ctx.resumeAfterDrain) {
    ctx.resumeAfterDrain = false;
    tx(ctx.db, () => resumePaused(ctx.db, ctx.wsId));
  }
}
