import { z } from 'zod';
import { badCursor, cursorParam, decodeCursor, isLegacy, legacyForPlainSessions, limitParam, listSchema, page, parseQuery } from '../api/lists.ts';
import { defineRoute } from '../api/registry.ts';
import { channelFenced, hasScope, type Credential } from '../auth/credentials.ts';
import { requireRole } from '../permissions.ts';
import { MAX_RELEVANT, searchContent, type SearchKind } from '../services/search-index.ts';
import { reactionsForTargets } from './reactions.ts';
import { limitParam as legacyLimit, numberParam } from './threads.ts';

const idList = (raw: string | undefined) =>
  (raw ?? '').split(',').map(Number).filter((n) => Number.isSafeInteger(n) && n > 0).slice(0, 200);

const KINDS = ['thread', 'comment', 'message'] as const;
const positive = z.coerce.number().int().positive();
const split = z.string().max(2000).transform((s) => s.split(',').map((x) => x.trim()).filter(Boolean));
const csvKinds = split.pipe(z.array(z.enum(KINDS)).max(3));
const csvIds = split.pipe(z.array(z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().positive())).max(200));

const searchQuery = z.object({
  q: z.string().default('').transform((s) => s.slice(0, 500)),
  mode: z.enum(['keyword']).default('keyword'),
  kinds: csvKinds.optional(),
  channelId: positive.optional(),
  conversationId: positive.optional(),
  authorId: positive.optional(),
  channelIds: csvIds.optional(),
  authorIds: csvIds.optional(),
  title: z.string().max(200).optional(),
  toId: positive.optional(),
  before: z.coerce.number().optional(),
  after: z.coerce.number().optional(),
  highlight: z.enum(['mark', 'none']).default('mark'),
  sort: z.enum(['relevance', 'newest']).default('relevance'),
  limit: limitParam,
  cursor: cursorParam,
});

export const searchResultSchema = z.object({
  object: z.literal('search_result').optional(),
  kind: z.enum(KINDS),
  id: z.number(),
  threadId: z.number().optional(),
  conversationId: z.number().optional(),
  channelId: z.number().optional(),
  title: z.string(),
  snippet: z.string(),
  postedAt: z.number(),
  creator: z.number().nullable(),
  reactions: z.record(z.string(), z.array(z.number())).optional(),
});

// Scopes apply to indirect reads (API-SPEC 3.9): thread and comment hits need threads:read,
// message hits messages:read, and a channel list keeps hits inside its channels, so no DMs.
function reach(credential: Credential, asked: { kinds?: SearchKind[]; channelId?: number; channelIds?: number[] }) {
  const readable: SearchKind[] = [];
  if (hasScope(credential, 'threads:read')) readable.push('thread', 'comment');
  if (hasScope(credential, 'messages:read') && !channelFenced(credential)) readable.push('message');
  let kinds = asked.kinds ? asked.kinds.filter((k) => readable.includes(k)) : readable;
  let channelIds = asked.channelIds;
  const allowed = credential.channelIds;
  if (allowed) {
    channelIds = (asked.channelIds?.length ? asked.channelIds : [...allowed]).filter((c) => allowed.includes(c));
    if (!channelIds.length || (asked.channelId != null && !allowed.includes(asked.channelId))) kinds = [];
  }
  return { kinds: kinds.length === KINDS.length ? undefined : kinds, channelIds };
}

const search = defineRoute({
  operationId: 'search',
  method: 'GET',
  path: '/workspaces/:ws/search',
  summary: 'Search threads, comments and messages the caller can read, best match first (sort=newest for newest first)',
  tags: ['search'],
  scopes: ['search:read'],
  cost: 5,
  params: z.object({ ws: positive }),
  query: z.looseObject(Object.fromEntries(Object.keys(searchQuery.shape).map((k) => [k, z.string().optional()]))),
  responses: { 200: z.union([listSchema(searchResultSchema), z.object({ results: z.array(searchResultSchema) })]) },
  mcp: true,
  handler: (ctx) => {
    const { db } = ctx.deps;
    const user = ctx.user!;
    const wsId = ctx.input.params.ws;
    ctx.authorize({ workspaceId: wsId });
    requireRole(db, wsId, user.id);
    const c = ctx.c;
    if (isLegacy(ctx)) {
      const askedKinds = (c.req.query('kinds') ?? '').split(',').map((k) => k.trim()).filter((k): k is SearchKind => (KINDS as readonly string[]).includes(k));
      const r = reach(ctx.credential!, { kinds: askedKinds.length ? askedKinds : undefined, channelId: numberParam(c, 'channelId'), channelIds: idList(c.req.query('channelIds')) });
      const results = searchContent(db, {
        userId: user.id,
        workspaceId: wsId,
        q: (c.req.query('q') ?? '').slice(0, 500),
        channelId: numberParam(c, 'channelId'),
        conversationId: numberParam(c, 'conversationId'),
        authorId: numberParam(c, 'authorId'),
        channelIds: r.channelIds,
        authorIds: idList(c.req.query('authorIds')),
        title: c.req.query('title')?.slice(0, 200),
        toId: numberParam(c, 'toId'),
        kinds: r.kinds,
        offset: Math.max(0, Math.trunc(numberParam(c, 'offset') ?? 0)),
        before: numberParam(c, 'before'),
        after: numberParam(c, 'after'),
        sort: c.req.query('sort') === 'newest' ? 'newest' : 'relevance',
        limit: legacyLimit(c, 50),
      });
      const reacted = reactionsForTargets(db, results.map((h) => ({ type: h.kind, id: h.id })));
      return { body: { results: results.map((h) => ({ ...h, reactions: reacted(h.kind, h.id) })) } };
    }
    const q = parseQuery(searchQuery, c.req.query());
    const r = reach(ctx.credential!, { kinds: q.kinds, channelId: q.channelId, channelIds: q.channelIds });
    const { cursor: _cursor, limit: _limit, ...filters } = q;
    // Newest first pages by the last hit; best match first by position, since scores shift as posts change.
    const newest = q.sort === 'newest';
    const start = decodeCursor(q.cursor, filters, newest ? ['number', 'number', 'string'] : ['number']);
    const offset = !newest && start ? (start[0] as number) : 0;
    if (offset < 0 || offset >= MAX_RELEVANT) throw badCursor("This cursor isn't valid");
    const rows = searchContent(db, {
      userId: user.id,
      workspaceId: wsId,
      q: q.q,
      channelId: q.channelId,
      conversationId: q.conversationId,
      authorId: q.authorId,
      channelIds: r.channelIds,
      authorIds: q.authorIds,
      title: q.title,
      toId: q.toId,
      kinds: r.kinds,
      before: q.before,
      after: q.after,
      sort: q.sort,
      startAfter: newest && start ? { postedAt: start[0] as number, id: start[1] as number, kind: start[2] as SearchKind } : undefined,
      offset,
      limit: q.limit + 1,
    });
    const reacted = reactionsForTargets(db, rows.map((h) => ({ type: h.kind, id: h.id })));
    const plain = (s: string) => (q.highlight === 'none' ? s.replaceAll('<mark>', '').replaceAll('</mark>', '') : s);
    return { body: page(rows, q.limit, (h) => (newest ? [h.postedAt, h.id, h.kind] : [offset + q.limit]), filters, (h) => ({ object: 'search_result', ...h, snippet: plain(h.snippet), reactions: reacted(h.kind, h.id) })) };
  },
});

export default legacyForPlainSessions([search]);
