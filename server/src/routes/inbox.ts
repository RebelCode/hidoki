import { blockedBy } from '../services/blocks.ts';
import { z } from 'zod';
import { cursorParam, decodeCursor, encodeCursor, isLegacy, legacyForPlainSessions, legacyTime, limitParam, listSchema, page, parseQuery, timeParam } from '../api/lists.ts';
import { defineRoute, type HandlerContext } from '../api/registry.ts';
import { hasScope } from '../auth/credentials.ts';
import { all, now, one, run } from '../db/db.ts';
import { badRequest } from '../errors.ts';
import { ok } from '../http.ts';
import { requireChannel, requireRole } from '../permissions.ts';
import { attachmentSummary } from '../services/content.ts';
import { postSnippet } from '../services/parts.ts';
import { advanceRead, publishThreadStates, publishUnread, unreadCounts } from '../services/notify.ts';
import { VISIBLE_CHANNELS_SQL, VISIBLE_CONVERSATIONS_SQL } from '../services/search-index.ts';
import { inChunks } from '../services/bulk.ts';
import { refineInBackground, needsModel } from '../services/inbox-model.ts';
import { BUCKETS, GROUP_BY, QUIET_SQL, REASONS, getInboxSettings, groupThreads, quietCutoff, threadFacts, triageThreads, type Bucket, type GroupBy, type Triage } from '../services/inbox-triage.ts';
import { butlerProvider, personal } from './butler.ts';
import { followUpSchema } from './follow-up-schema.ts';
import { triageSchema } from './triage-schema.ts';
import { assignedInThreads } from '../services/follow-ups.ts';
import { enqueueTwist } from '../sync/twist/outbox.ts';
import { reactionsForTargets } from './reactions.ts';
import { channelTarget, cursorClause, limitParam as legacyLimit, numberParam, threadJson, type ThreadRow } from './threads.ts';

type MentionRow = {
  parts: string | null;
  attachments: string | null;
  id: number;
  target_type: 'thread' | 'comment' | 'message';
  target_id: number;
  created_at: number;
  thread_id: number | null;
  channel_id: number | null;
  conversation_id: number | null;
  title: string | null;
  content: string;
  creator: number | null;
  posted_at: number;
};

type Ctx = HandlerContext<any, any, any>;

const wsParams = z.object({ ws: z.coerce.number().int().positive() });
const flag = z.enum(['0', '1']).optional();
const strings = (...keys: string[]) => z.looseObject(Object.fromEntries(keys.map((k) => [k, z.string().optional()])));

const threadSchema = z.looseObject({ object: z.literal('thread').optional(), id: z.number(), channelId: z.number(), title: z.string() });
// assignedFollowUps: the open follow-ups in the thread assigned to the caller, soonest due first, for
// the row's "Assigned to you by …" line.
const inboxThreadSchema = threadSchema.extend({ triage: triageSchema().optional(), assignedFollowUps: z.array(followUpSchema()).optional() });
const groupSchema = z.object({ key: z.string(), label: z.string(), threadIds: z.array(z.number()) });
const mentionSchema = z.object({
  object: z.literal('mention').optional(),
  id: z.number(),
  targetType: z.enum(['thread', 'comment', 'message']),
  targetId: z.number(),
  threadId: z.number().nullable(),
  channelId: z.number().nullable(),
  conversationId: z.number().nullable(),
  title: z.string(),
  snippet: z.string(),
  snippetAttachments: z.array(z.unknown()),
  creator: z.number().nullable(),
  postedAt: z.number(),
  createdAt: z.number(),
  reactions: z.record(z.string(), z.array(z.number())).optional(),
});

// The caller's workspace, checked against the credential's workspace binding.
function member(ctx: Ctx) {
  const wsId = ctx.input.params.ws as number;
  ctx.authorize({ workspaceId: wsId });
  requireRole(ctx.deps.db, wsId, ctx.user!.id);
  return { user: ctx.user!, wsId };
}

// SQL that keeps threads inside the credential's channel list, if it has one.
function channelLimit(ctx: Ctx, column: string): { sql: string; params: string[] } {
  const allowed = ctx.credential?.channelIds;
  if (!allowed) return { sql: '1', params: [] };
  return { sql: `${column} IN (SELECT value FROM json_each(?))`, params: [JSON.stringify(allowed)] };
}

const threadOut = (ctx: Ctx, t: ThreadRow) => {
  const json = threadJson(ctx.deps.db, t, ctx.user!.id);
  return isLegacy(ctx) ? json : { object: 'thread', ...json };
};

const bucketList = z.string().max(100).transform((v, ctx) => {
  const list = [...new Set(v.split(',').map((s) => s.trim()).filter(Boolean))];
  if (!list.length || list.some((b) => !(BUCKETS as readonly string[]).includes(b))) {
    ctx.addIssue({ code: 'custom', message: `A comma-separated list of ${BUCKETS.join(', ')}` });
    return z.NEVER;
  }
  return list as Bucket[];
});

const inboxQuery = z.object({
  filter: z.enum(['active', 'done', 'all']).default('active'),
  scope: z.enum(['inbox', 'channels', 'alerts']).default('inbox'),
  unreadOnly: flag,
  favorites: flag,
  mentionsOnly: flag,
  quiet: z.enum(['include', 'exclude', 'only']).default('include'),
  priority: bucketList.optional(),
  groupBy: z.enum(GROUP_BY).optional(),
  since: timeParam.optional(),
  until: timeParam.optional(),
  limit: limitParam,
  cursor: cursorParam,
});

// A time window on an activity column: since is inclusive, until exclusive.
function windowed(ctx: Ctx, q: { since?: number; until?: number } | null, column: string, where: string[], params: (number | string)[]) {
  const since = q ? q.since : legacyTime(ctx.c.req.query('since'), 'since');
  const until = q ? q.until : legacyTime(ctx.c.req.query('until'), 'until');
  if (since !== undefined) (where.push(`${column} >= ?`), params.push(since));
  if (until !== undefined) (where.push(`${column} < ?`), params.push(until));
  return { since, until };
}

// How far a priority filter scans for matches before it hands back a short page, and how many rows it
// triages at a time (about a dozen queries per batch, whatever its size).
export const PRIORITY_SCAN = 5000;
const PRIORITY_CHUNK = 1000;

const listInbox = defineRoute({
  operationId: 'listInbox',
  method: 'GET',
  path: '/workspaces/:ws/inbox',
  summary: "The caller's inbox threads, read or unread, most recently updated first; scope=channels widens it to every thread in the caller's channels; scope=alerts lists every thread in the alerts channels the caller has joined. " +
    'Each thread carries triage: why it is in the inbox (reason), its priority bucket and why, and whether it has gone quiet. ' +
    'Filter with unreadOnly, mentionsOnly, quiet (exclude or only) and priority; groupBy adds sections for the page',
  tags: ['inbox'],
  scopes: ['inbox:read', 'threads:read'],
  params: wsParams,
  query: strings('filter', 'scope', 'unreadOnly', 'favorites', 'mentionsOnly', 'quiet', 'priority', 'groupBy', 'since', 'until', 'limit', 'cursor', 'before', 'beforeId'),
  responses: {
    200: z.union([
      listSchema(inboxThreadSchema).extend({ groups: z.array(groupSchema).optional() }),
      z.object({ threads: z.array(inboxThreadSchema), hasMore: z.boolean(), nextBefore: z.number().optional(), nextBeforeId: z.number().optional(), groups: z.array(groupSchema).optional() }),
    ]),
  },
  mcp: true,
  handler: (ctx) => {
    const { db } = ctx.deps;
    const { user, wsId } = member(ctx);
    const c = ctx.c;
    const legacy = isLegacy(ctx);
    const q = legacy ? null : parseQuery(inboxQuery, c.req.query());
    const filter = q?.filter ?? c.req.query('filter') ?? 'active';
    if (!['active', 'done', 'all'].includes(filter)) throw badRequest('filter must be active, done or all');
    const unreadOnly = (q?.unreadOnly ?? c.req.query('unreadOnly')) === '1';
    const favorites = (q?.favorites ?? c.req.query('favorites')) === '1';
    const mentionsOnly = (q?.mentionsOnly ?? c.req.query('mentionsOnly')) === '1';
    const quiet = q?.quiet ?? c.req.query('quiet') ?? 'include';
    if (!['include', 'exclude', 'only'].includes(quiet)) throw badRequest('quiet must be include, exclude or only');
    const rawPriority = c.req.query('priority');
    const priority = q ? q.priority : rawPriority ? bucketList.safeParse(rawPriority).data : undefined;
    if (legacy && rawPriority && !priority) throw badRequest(`priority must be a comma-separated list of ${BUCKETS.join(', ')}`);
    const groupBy = (q?.groupBy ?? c.req.query('groupBy')) as GroupBy | undefined;
    if (groupBy !== undefined && !GROUP_BY.includes(groupBy)) throw badRequest(`groupBy must be one of ${GROUP_BY.join(', ')}`);
    const limit = q?.limit ?? legacyLimit(c, 50);
    const scope = q?.scope ?? c.req.query('scope') ?? 'inbox';
    if (!['inbox', 'channels', 'alerts'].includes(scope)) throw badRequest('scope must be inbox, channels or alerts');
    const wide = scope !== 'inbox';
    const settings = getInboxSettings(db, user.id, wsId);
    const at = now();
    const reach = channelLimit(ctx, 't.channel_id');
    // channels: every thread in a channel the caller has joined, whether it reached their inbox or not.
    // alerts: the same, for the joined alerts channels that aren't archived.
    const whose = scope === 'channels' ? 't.channel_id IN (SELECT channel_id FROM channel_members WHERE user_id = ?)'
      : scope === 'alerts' ? `t.channel_id IN (SELECT m.channel_id FROM channel_members m JOIN channels c ON c.id = m.channel_id
          WHERE m.user_id = ? AND c.alerts = 1 AND c.archived = 0)`
      : 's.in_inbox = 1';
    const where = ['t.workspace_id = ?', 't.deleted = 0', whose, `t.channel_id IN (${VISIBLE_CHANNELS_SQL})`, reach.sql];
    const params: (number | string)[] = [user.id, wsId, ...(wide ? [user.id] : []), user.id, wsId, ...reach.params];
    if (filter === 'active') where.push('coalesce(s.done, 0) = 0');
    if (filter === 'done') where.push('s.done = 1');
    if (unreadOnly) where.push('coalesce(s.last_read_obj_index, -1) < t.last_obj_index');
    if (favorites) {
      where.push('t.channel_id IN (SELECT channel_id FROM channel_members WHERE user_id = ? AND favorited = 1)');
      params.push(user.id);
    }
    if (mentionsOnly) {
      // Threads where the caller is mentioned, in the thread itself or any comment on it.
      where.push(`t.id IN (SELECT CASE mn.target_type WHEN 'thread' THEN mn.target_id ELSE (SELECT thread_id FROM comments WHERE id = mn.target_id AND deleted = 0) END
        FROM mentions mn WHERE mn.user_id = ? AND mn.workspace_id = ? AND mn.target_type IN ('thread', 'comment'))`);
      params.push(user.id, wsId);
    }
    const cutoff = quietCutoff(settings.quietDays, at);
    if (quiet !== 'include') {
      // With quiet off, nothing is quiet: exclude keeps everything and only finds nothing.
      if (cutoff === null) where.push(quiet === 'only' ? '0' : '1');
      else {
        where.push(quiet === 'only' ? QUIET_SQL : `NOT (${QUIET_SQL})`);
        params.push(cutoff);
      }
    }
    const filters = {
      filter, unreadOnly, favorites, ...(wide ? { scope } : {}),
      ...(mentionsOnly ? { mentionsOnly } : {}), ...(quiet !== 'include' ? { quiet } : {}), ...(priority ? { priority: [...priority].sort() } : {}),
      ...windowed(ctx, q, 't.last_updated_at', where, params),
    };
    const start = q && decodeCursor(q.cursor, filters, ['number', 'number']);
    const first = q ? (start ? { sql: '(t.last_updated_at < ? OR (t.last_updated_at = ? AND t.id < ?))', params: [start[0], start[0], start[1]] } : null)
      : cursorClause(c, 't.last_updated_at', 't.id');
    const fetch = (cursor: { sql: string; params: unknown[] } | null, n: number) => all<ThreadRow>(db,
      `SELECT t.* FROM threads t ${wide ? 'LEFT JOIN' : 'JOIN'} thread_user_state s ON s.thread_id = t.id AND s.user_id = ?
       WHERE ${[...where, ...(cursor ? [cursor.sql] : [])].join(' AND ')} ORDER BY t.last_updated_at DESC, t.id DESC LIMIT ?`,
      ...params, ...((cursor?.params ?? []) as number[]), n);
    const triage = new Map<number, Triage>();
    const opts = { quietDays: settings.quietDays, at };
    let rows: ThreadRow[];
    // Where the next page starts when a priority scan stops at its cap before filling this one.
    let resumeAfter: ThreadRow | undefined;
    if (!priority) {
      rows = fetch(first, limit + 1);
      for (const [id, tr] of triageThreads(db, user.id, rows.slice(0, limit), opts)) triage.set(id, tr);
    } else {
      // The bucket comes from the rules and the cached model answers, so it's filtered as the rows stream past.
      const wanted = new Set<Bucket>(priority);
      const chunk = Math.max(limit + 1, PRIORITY_CHUNK);
      rows = [];
      let cursor = first;
      let tail: ThreadRow | undefined;
      let ended = false;
      for (let scanned = 0; rows.length <= limit && scanned < PRIORITY_SCAN;) {
        const batch = fetch(cursor, chunk);
        scanned += batch.length;
        for (const [id, tr] of triageThreads(db, user.id, batch, opts)) triage.set(id, tr);
        rows.push(...batch.filter((t) => wanted.has(triage.get(t.id)!.bucket)));
        if (batch.length < chunk) {
          ended = true;
          break;
        }
        tail = batch[batch.length - 1]!;
        cursor = { sql: '(t.last_updated_at < ? OR (t.last_updated_at = ? AND t.id < ?))', params: [tail.last_updated_at, tail.last_updated_at, tail.id] };
      }
      // Stopped at the cap with room left on the page: older threads may still match, so the caller gets
      // a short (maybe empty) page and a cursor past the last row looked at, not the last match.
      if (!ended && rows.length <= limit) resumeAfter = tail;
      rows = rows.slice(0, limit + 1);
    }
    const shown = rows.slice(0, limit);
    refine(ctx, user.id, wsId, shown, settings.quietDays);
    const assigned = assignedInThreads(db, user.id, shown.filter((t) => triage.get(t.id)?.reason === 'assigned').map((t) => t.id), at);
    const out = (t: ThreadRow) => ({ ...threadOut(ctx, t), triage: triage.get(t.id), ...(assigned.has(t.id) ? { assignedFollowUps: assigned.get(t.id) } : {}) });
    const groups = groupBy ? groupThreads(shown, triage, groupBy, {
      timezone: user.timezone || 'UTC',
      at,
      channelNames: new Map(all<{ id: number; name: string }>(db, 'SELECT id, name FROM channels WHERE id IN (SELECT value FROM json_each(?))',
        JSON.stringify([...new Set(shown.map((t) => t.channel_id))])).map((ch) => [ch.id, ch.name] as const)),
    }) : undefined;
    if (!q) return { body: { threads: shown.map(out), hasMore: rows.length > limit || !!resumeAfter,
      ...(resumeAfter ? { nextBefore: resumeAfter.last_updated_at, nextBeforeId: resumeAfter.id } : {}), ...(groups ? { groups } : {}) } };
    const body = resumeAfter
      ? { object: 'list' as const, data: shown.map(out), nextCursor: encodeCursor([resumeAfter.last_updated_at, resumeAfter.id], filters) }
      : page(rows, limit, (t) => [t.last_updated_at, t.id], filters, out);
    return { body: { ...body, ...(groups ? { groups } : {}) } };
  },
});

// Sends the page's unsorted threads to the butler model in the background, for a person using their
// own session or token while a model is configured and the workspace has AI on. Agents, apps and the butler itself never spend it.
function refine(ctx: Ctx, userId: number, wsId: number, rows: ThreadRow[], quietDays: number) {
  const provider = butlerProvider(ctx.deps, wsId);
  const auth = ctx.c.get('auth');
  if (!provider || !auth || !personal(auth) || !rows.length) return;
  const facts = threadFacts(ctx.deps.db, userId, rows, { quietDays });
  refineInBackground(ctx.deps, provider, { userId, workspaceId: wsId, rows: needsModel(ctx.deps.db, userId, rows, facts), quietDays });
}

const bulk = (operationId: string, path: string, summary: string, set: string, extra: string, twist: (lastObjIndex: number) => Record<string, unknown>) =>
  defineRoute({
    operationId,
    method: 'POST',
    path: `/workspaces/:ws/inbox/${path}`,
    summary,
    tags: ['inbox', 'state'],
    mcp: true,
    scopes: ['inbox:write'],
    idempotent: true,
    params: wsParams,
    responses: { 200: z.object({ ok: z.literal(true), count: z.number() }) },
    handler: async (ctx) => {
      const { deps } = ctx;
      const { db } = deps;
      const { user, wsId } = member(ctx);
      const reach = channelLimit(ctx, 't.channel_id');
      const count = await inChunks(ctx, { workspaceId: wsId },
        (after, limit) => all<{ id: number; last_obj_index: number }>(db,
          `SELECT s.thread_id AS id, t.last_obj_index FROM thread_user_state s JOIN threads t ON t.id = s.thread_id
           WHERE s.user_id = ? AND t.workspace_id = ? AND t.deleted = 0 AND s.in_inbox = 1 AND s.done = 0 ${extra}
           AND t.channel_id IN (${VISIBLE_CHANNELS_SQL}) AND ${reach.sql} AND s.thread_id > ?
           ORDER BY s.thread_id LIMIT ?`, user.id, wsId, user.id, wsId, ...reach.params, after, limit),
        (rows) => {
          const ids = rows.map((r) => r.id);
          run(db,
            `UPDATE thread_user_state SET ${set}, updated_at = ?
             WHERE user_id = ? AND thread_id IN (SELECT value FROM json_each(?))`, now(), user.id, JSON.stringify(ids));
          for (const r of rows) enqueueTwist(db, wsId, { kind: 'thread_state', localId: r.id, op: 'set', userId: user.id, payload: twist(r.last_obj_index) });
          publishThreadStates(deps, wsId, ids, user.id);
        },
        () => publishUnread(deps, wsId, [user.id]));
      return { body: { ...ok, count } };
    },
  });

const markAllInboxRead = bulk('markAllInboxRead', 'mark-all-read', 'Mark every inbox thread read',
  'last_read_obj_index = (SELECT last_obj_index FROM threads WHERE id = thread_id)',
  'AND s.last_read_obj_index < t.last_obj_index', (objIndex) => ({ read: true, objIndex }));
const markAllInboxDone = bulk('markAllInboxDone', 'mark-all-done', 'Mark every inbox thread done', 'done = 1, reminder_at = NULL', '', () => ({ done: true }));

// Every unread thread in one channel, inbox or not: what Twist's threads/mark_all_read does for a
// channel, as one operation, so a compat caller spends one write per channel.
const markChannelRead = defineRoute({
  operationId: 'markChannelRead',
  method: 'POST',
  path: '/channels/:id/mark-all-read',
  summary: 'Mark every thread in a channel read',
  tags: ['inbox', 'state'],
  mcp: true,
  scopes: ['inbox:write', 'threads:read'],
  idempotent: true,
  params: z.object({ id: z.coerce.number().int().positive() }),
  responses: { 200: z.object({ ok: z.literal(true), count: z.number() }) },
  handler: async (ctx) => {
    const { deps } = ctx;
    const { db } = deps;
    const user = ctx.user!;
    const channel = requireChannel(db, user.id, ctx.input.params.id);
    const target = channelTarget(channel);
    ctx.authorize(target);
    const wsId = channel.workspace_id;
    const count = await inChunks(ctx, target,
      (after, limit) => all<{ id: number; last_obj_index: number }>(db,
        `SELECT t.id, t.last_obj_index FROM threads t LEFT JOIN thread_user_state s ON s.thread_id = t.id AND s.user_id = ?
         WHERE t.channel_id = ? AND t.deleted = 0 AND coalesce(s.last_read_obj_index, -1) < t.last_obj_index AND t.id > ?
         ORDER BY t.id LIMIT ?`, user.id, channel.id, after, limit),
      (rows) => {
        for (const r of rows) {
          advanceRead(db, r.id, user.id, r.last_obj_index);
          enqueueTwist(db, wsId, { kind: 'thread_state', localId: r.id, op: 'set', userId: user.id, payload: { read: true, objIndex: r.last_obj_index } });
        }
        publishThreadStates(deps, wsId, rows.map((r) => r.id), user.id);
      },
      () => publishUnread(deps, wsId, [user.id]));
    return { body: { ...ok, count } };
  },
});

const getUnreadCounts = defineRoute({
  operationId: 'getUnreadCounts',
  method: 'GET',
  path: '/workspaces/:ws/unread',
  summary: 'Unread counts for the inbox, messages and each channel',
  tags: ['inbox'],
  scopes: ['inbox:read'],
  params: wsParams,
  responses: { 200: z.object({ inbox: z.number(), messages: z.number(), channels: z.record(z.string(), z.number()) }) },
  handler: (ctx) => {
    const { db } = ctx.deps;
    const { user, wsId } = member(ctx);
    const counts = unreadCounts(db, user.id, wsId);
    const cred = ctx.credential!;
    const allowed = cred.channelIds;
    if (!hasScope(cred, 'messages:read') || allowed) counts.messages = 0;
    if (allowed) {
      counts.channels = Object.fromEntries(Object.entries(counts.channels).filter(([id]) => allowed.includes(Number(id))));
      counts.inbox = one<{ n: number }>(db,
        `SELECT count(*) AS n FROM thread_user_state s JOIN threads t ON t.id = s.thread_id AND t.deleted = 0
         WHERE s.user_id = ? AND t.workspace_id = ? AND s.in_inbox = 1 AND s.done = 0 AND s.last_read_obj_index < t.last_obj_index
         AND t.channel_id IN (${VISIBLE_CHANNELS_SQL}) AND t.channel_id IN (SELECT value FROM json_each(?))`,
        user.id, wsId, user.id, wsId, JSON.stringify(allowed))!.n;
    }
    return { body: counts };
  },
});

const starredQuery = z.object({ limit: limitParam, cursor: cursorParam });

const listStarred = defineRoute({
  operationId: 'listStarred',
  peopleOnly: true,
  method: 'GET',
  path: '/workspaces/:ws/starred',
  summary: "The caller's starred threads, most recently starred first",
  tags: ['inbox'],
  mcp: true,
  scopes: ['inbox:read', 'threads:read'],
  params: wsParams,
  query: strings('limit', 'cursor'),
  responses: { 200: z.union([listSchema(threadSchema), z.object({ threads: z.array(threadSchema) })]) },
  handler: (ctx) => {
    const { db } = ctx.deps;
    const { user, wsId } = member(ctx);
    const q = isLegacy(ctx) ? null : parseQuery(starredQuery, ctx.c.req.query());
    const reach = channelLimit(ctx, 't.channel_id');
    const start = q && decodeCursor(q.cursor, {}, ['number', 'number']);
    const after = start ? 'AND (s.updated_at < ? OR (s.updated_at = ? AND t.id < ?))' : '';
    const rows = all<ThreadRow & { starred_at: number }>(db,
      `SELECT t.*, s.updated_at AS starred_at FROM thread_user_state s JOIN threads t ON t.id = s.thread_id
       WHERE s.user_id = ? AND s.starred = 1 AND t.workspace_id = ? AND t.deleted = 0 AND t.channel_id IN (${VISIBLE_CHANNELS_SQL})
       AND ${reach.sql} ${after}
       ORDER BY s.updated_at DESC, t.id DESC LIMIT ?`,
      user.id, wsId, user.id, wsId, ...reach.params, ...(start ? [start[0]!, start[0]!, start[1]!] : []), q ? q.limit + 1 : legacyLimit(ctx.c, 100, 500));
    if (!q) return { body: { threads: rows.map(({ starred_at: _, ...t }) => threadOut(ctx, t)) } };
    return { body: page(rows, q.limit, (t) => [t.starred_at, t.id], {}, ({ starred_at: _, ...t }) => threadOut(ctx, t)) };
  },
});

const mentionsQuery = z.object({ since: timeParam.optional(), until: timeParam.optional(), limit: limitParam, cursor: cursorParam });

const listMentions = defineRoute({
  operationId: 'listMentions',
  method: 'GET',
  path: '/workspaces/:ws/mentions',
  summary: 'Posts that mention the caller, newest first, read or not',
  tags: ['inbox'],
  scopes: ['inbox:read'],
  params: wsParams,
  query: strings('since', 'until', 'limit', 'cursor', 'before', 'offset'),
  responses: {
    200: z.union([listSchema(mentionSchema), z.object({ threads: z.array(threadSchema), mentions: z.array(mentionSchema) })]),
  },
  mcp: true,
  handler: (ctx) => {
    const { db } = ctx.deps;
    const { user, wsId } = member(ctx);
    const c = ctx.c;
    const q = isLegacy(ctx) ? null : parseQuery(mentionsQuery, c.req.query());
    // Each mention is an indirect read of its post: threads:read for threads and comments,
    // messages:read for DMs, and a channel list keeps it to those channels.
    const cred = ctx.credential!;
    const kinds = [
      ...(hasScope(cred, 'threads:read') ? ['thread', 'comment'] : []),
      ...(hasScope(cred, 'messages:read') && !cred.channelIds ? ['message'] : []),
    ];
    const reach = channelLimit(ctx, 'coalesce(t.channel_id, ct.channel_id)');
    const start = q && decodeCursor(q.cursor, { since: q.since, until: q.until }, ['number', 'number']);
    const before = q ? null : numberParam(c, 'before');
    const offset = q ? 0 : Math.max(0, Math.trunc(numberParam(c, 'offset') ?? 0));
    const limit = q ? q.limit + 1 : legacyLimit(c, 50);
    const after = start ? 'AND (mn.created_at < ? OR (mn.created_at = ? AND mn.id < ?))' : '';
    const range: string[] = [];
    const rangeParams: (number | string)[] = [];
    const filters = windowed(ctx, q, 'mn.created_at', range, rangeParams);
    const rows = all<MentionRow>(db,
      `SELECT mn.id, mn.target_type, mn.target_id, mn.created_at,
         coalesce(t.id, ct.id) AS thread_id, coalesce(t.channel_id, ct.channel_id) AS channel_id, m.conversation_id,
         coalesce(t.title, ct.title, cv.title) AS title, coalesce(t.content, c.content, m.content) AS content, coalesce(t.parts, c.parts, m.parts) AS parts,
         coalesce(t.attachments, c.attachments, m.attachments) AS attachments,
         coalesce(t.creator, c.creator, m.creator) AS creator, coalesce(t.posted_at, c.posted_at, m.posted_at) AS posted_at
       FROM mentions mn
       LEFT JOIN threads t ON mn.target_type = 'thread' AND t.id = mn.target_id AND t.deleted = 0
       LEFT JOIN comments c ON mn.target_type = 'comment' AND c.id = mn.target_id AND c.deleted = 0
       LEFT JOIN threads ct ON ct.id = c.thread_id AND ct.deleted = 0
       LEFT JOIN conversation_messages m ON mn.target_type = 'message' AND m.id = mn.target_id AND m.deleted = 0
       LEFT JOIN conversations cv ON cv.id = m.conversation_id
       WHERE mn.user_id = ? AND mn.workspace_id = ? AND mn.created_at < ? AND (
         (t.id IS NOT NULL AND t.channel_id IN (${VISIBLE_CHANNELS_SQL}))
         OR (ct.id IS NOT NULL AND ct.channel_id IN (${VISIBLE_CHANNELS_SQL}))
         OR (m.id IS NOT NULL AND m.conversation_id IN (${VISIBLE_CONVERSATIONS_SQL})))
       AND mn.target_type IN (SELECT value FROM json_each(?)) AND (mn.target_type = 'message' OR ${reach.sql}) ${after}
       ${range.map((r) => `AND ${r}`).join(' ')}
       ORDER BY mn.created_at DESC, mn.id DESC LIMIT ? OFFSET ?`,
      user.id, wsId, before ?? Number.MAX_SAFE_INTEGER, user.id, wsId, user.id, wsId, user.id, wsId, JSON.stringify(kinds), ...reach.params,
      ...(start ? [start[0]!, start[0]!, start[1]!] : []), ...rangeParams, limit, offset);
    const reacted = reactionsForTargets(db, rows.map((r) => ({ type: r.target_type, id: r.target_id })));
    const blocked = blockedBy(db, user.id);
    const mention = (r: MentionRow) => ({
      ...(r.creator != null && blocked.has(r.creator) ? { blocked: true } : {}),
      id: r.id,
      targetType: r.target_type,
      targetId: r.target_id,
      threadId: r.thread_id,
      channelId: r.channel_id,
      conversationId: r.conversation_id,
      title: r.creator != null && blocked.has(r.creator) ? '' : r.title ?? '',
      snippet: r.creator != null && blocked.has(r.creator) ? '' : postSnippet(r),
      snippetAttachments: r.creator != null && blocked.has(r.creator) ? [] : attachmentSummary(r.attachments),
      creator: r.creator,
      postedAt: r.posted_at,
      createdAt: r.created_at,
      reactions: reacted(r.target_type, r.target_id),
    });
    if (q) return { body: page(rows, q.limit, (r) => [r.created_at, r.id], filters, (r) => ({ object: 'mention', ...mention(r) })) };
    const threadIds = [...new Set(rows.flatMap((r) => (r.thread_id ? [r.thread_id] : [])))];
    const threads = threadIds.map((id) => one<ThreadRow>(db, 'SELECT * FROM threads WHERE id = ?', id)!);
    return { body: { threads: threads.map((t) => threadOut(ctx, t)), mentions: rows.map(mention) } };
  },
});

export default legacyForPlainSessions([listInbox, markAllInboxRead, markAllInboxDone, markChannelRead, getUnreadCounts, listStarred, listMentions]);