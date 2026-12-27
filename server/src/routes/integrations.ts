import { z } from 'zod';
import { noteAudit } from '../api/audit.ts';
import { defineRoute, type HandlerContext, type RouteEntry } from '../api/registry.ts';
import { all, now, run } from '../db/db.ts';
import { canSeeChannel, requireChannel, requireRole } from '../permissions.ts';
import { connectionJson, deleteConnection, PROVIDERS, saveConnection, tokenFor } from '../integrations/connections.ts';
import { githubAccount, isRepoName } from '../integrations/github.ts';
import { IntegrationError } from '../integrations/http.ts';
import { guarded, limit, tryLimit } from './integrationGuard.ts';
import { NOTION_ID, notionAccount, notionDestination, notionDestinations } from '../integrations/notion.ts';
import {
  createIssueFromThread, destinationJson, destinationRow, draftIssueFor, forgetRepos, issueLinkJson, issueLinks, refreshIssueStates, reposFor,
  saveThreadToNotion, type DestinationRow,
} from '../integrations/service.ts';
import { byPerson } from './butler.ts';
import { channelTarget, idParams, requireThread, threadTarget } from './threads.ts';

// Workspace connections to GitHub and Notion (set up by an admin with a token), issues filed from
// threads and comments, and notes saved from threads to Notion. Tokens go in and never come out.

type Ctx = HandlerContext<any, any, any>;

const wsParams = z.object({ ws: z.coerce.number().int().positive() });
const providerParams = wsParams.extend({ provider: z.enum(PROVIDERS) });
const int = () => z.number().int();

const integrationSchema = z.object({
  object: z.literal('integration'), provider: z.enum(PROVIDERS), connected: z.boolean(), account: z.string().nullable(),
  connectedAt: int().nullable(), connectedBy: int().nullable(),
});
const issueSchema = z.object({
  object: z.literal('github_issue'), id: int(), threadId: int(), commentId: int().nullable(), repo: z.string(), number: int(), url: z.string(),
  title: z.string(), state: z.enum(['open', 'closed']), stateReason: z.string().nullable(), checkedAt: int(), createdBy: int().nullable(), createdAt: int(),
});
const destinationSchema = z.object({
  object: z.literal('notion_destination'), channelId: int(), kind: z.enum(['page', 'data_source']), id: z.string(), title: z.string(),
  setBy: int().nullable(), setAt: int(),
});

const wsTarget = (ws: number) => ({ type: 'workspace', id: ws, workspaceId: ws });

function loadThread(ctx: Ctx, id: number) {
  const thread = requireThread(ctx.deps.db, ctx.user!.id, id);
  ctx.authorize(threadTarget(thread));
  return thread;
}

const listIntegrations = defineRoute({
  operationId: 'listIntegrations',
  method: 'GET',
  path: '/workspaces/:ws/integrations',
  summary: "The workspace's GitHub and Notion connections; tokens are never returned",
  tags: ['integrations'],
  scopes: ['workspace:read'],
  params: wsParams,
  responses: { 200: z.object({ object: z.literal('list'), data: z.array(integrationSchema), nextCursor: z.null() }) },
  handler: (ctx) => {
    const ws = ctx.input.params.ws;
    requireRole(ctx.deps.db, ws, ctx.user!.id);
    ctx.authorize(wsTarget(ws));
    return { body: { object: 'list', data: connectionJson(ctx.deps.db, ws), nextCursor: null } };
  },
});

const connect = defineRoute({
  operationId: 'connectIntegration',
  method: 'PUT',
  path: '/workspaces/:ws/integrations/:provider',
  summary: 'Connect GitHub or Notion with a token (admins). The token is checked with the provider, stored encrypted and never shown again',
  tags: ['integrations'],
  scopes: ['apps:admin'],
  peopleOnly: true,
  params: providerParams,
  body: z.object({ token: z.string().trim().min(20).max(400).regex(/^[\x21-\x7e]+$/, 'A token has no spaces') }),
  responses: { 200: integrationSchema },
  problems: ['forbidden', 'conflict', 'bad-request', 'busy'],
  handler: async (ctx) => {
    const { db } = ctx.deps;
    const { ws, provider } = ctx.input.params;
    requireRole(db, ws, ctx.user!.id, 'ADMIN');
    ctx.checkWrite(wsTarget(ws));
    limit(ctx, 'connect');
    const token = ctx.input.body.token;
    const account = await guarded(() => (provider === 'github' ? githubAccount(ctx.deps, token) : notionAccount(ctx.deps, token)));
    ctx.mutate(wsTarget(ws), () => {
      saveConnection(db, { workspaceId: ws, provider, token, account, userId: ctx.user!.id });
      noteAudit(ctx.requestId, { changes: { [provider]: [null, account] } });
    });
    forgetRepos(ctx.deps, ws);
    return { body: connectionJson(db, ws).find((c) => c.provider === provider)! };
  },
});

const disconnect = defineRoute({
  operationId: 'disconnectIntegration',
  method: 'DELETE',
  path: '/workspaces/:ws/integrations/:provider',
  summary: 'Disconnect GitHub or Notion (admins) and delete the stored token. Issue links and Notion destinations stay',
  tags: ['integrations'],
  scopes: ['apps:admin'],
  peopleOnly: true,
  params: providerParams,
  responses: { 200: integrationSchema },
  problems: ['forbidden'],
  handler: (ctx) => {
    const { db } = ctx.deps;
    const { ws, provider } = ctx.input.params;
    requireRole(db, ws, ctx.user!.id, 'ADMIN');
    ctx.mutate(wsTarget(ws), () => {
      deleteConnection(db, ws, provider);
      noteAudit(ctx.requestId, { changes: { [provider]: ['connected', null] } });
    });
    forgetRepos(ctx.deps, ws);
    return { body: connectionJson(db, ws).find((c) => c.provider === provider)! };
  },
});

const repos = defineRoute({
  operationId: 'listGithubRepos',
  method: 'GET',
  path: '/workspaces/:ws/integrations/github/repos',
  summary: 'Repositories the connected GitHub token can file issues in',
  tags: ['integrations'],
  scopes: ['workspace:read'],
  mcp: true,
  params: wsParams,
  responses: { 200: z.object({ object: z.literal('list'), data: z.array(z.object({ fullName: z.string(), private: z.boolean() })), nextCursor: z.null() }) },
  problems: ['forbidden', 'conflict', 'busy'],
  handler: async (ctx) => {
    const ws = ctx.input.params.ws;
    requireRole(ctx.deps.db, ws, ctx.user!.id, 'USER');
    ctx.authorize(wsTarget(ws));
    const list = await guarded(() => reposFor(ctx.deps, ws));
    return { body: { object: 'list', data: list, nextCursor: null } };
  },
});

const commentIdField = z.number().int().positive().nullable().optional();

const draft = defineRoute({
  operationId: 'draftGithubIssue',
  method: 'POST',
  path: '/threads/:id/github-issues/draft',
  summary: "Draft an issue's title and body from a comment, or from the thread's opening post, with the butler's model when the server has one",
  tags: ['integrations'],
  // Drafting leads to filing, and spends a butler request, so it needs both.
  scopes: ['threads:read', 'threads:write'],
  mutating: false,
  mcp: true,
  params: idParams(),
  body: z.object({ commentId: commentIdField }),
  responses: { 200: z.object({ object: z.literal('github_issue_draft'), title: z.string(), body: z.string(), drafted: z.enum(['model', 'text']), note: z.string().nullable() }) },
  problems: ['not-found', 'rate-limited'],
  handler: async (ctx) => {
    const thread = loadThread(ctx, ctx.input.params.id);
    requireRole(ctx.deps.db, thread.workspace_id, ctx.user!.id, 'USER');
    limit(ctx, 'draft');
    const d = await guarded(() => draftIssueFor(ctx.deps, thread, ctx.input.body.commentId ?? null, ctx.user!.id, byPerson(ctx.auth)));
    return { body: { object: 'github_issue_draft', title: d.value.title, body: d.value.body, drafted: d.by, note: d.note } };
  },
});

const createIssue = defineRoute({
  operationId: 'createThreadGithubIssue',
  method: 'POST',
  path: '/threads/:id/github-issues',
  summary: 'File a GitHub issue from a thread or one of its comments, and add a reference to it in the thread',
  tags: ['integrations'],
  scopes: ['threads:write'],
  mcp: true,
  params: idParams(),
  body: z.object({
    repo: z.string().trim().min(3).max(140).refine(isRepoName, 'owner/name of a repository').meta({ examples: ['acme/web'] }),
    title: z.string().trim().min(1).max(256),
    body: z.string().max(60_000).default(''),
    commentId: commentIdField,
  }),
  responses: { 201: issueSchema },
  problems: ['not-found', 'forbidden', 'conflict', 'bad-request', 'rate-limited', 'busy'],
  handler: async (ctx) => {
    const thread = loadThread(ctx, ctx.input.params.id);
    const user = ctx.user!;
    requireRole(ctx.deps.db, thread.workspace_id, user.id, 'USER');
    ctx.checkWrite(threadTarget(thread));
    limit(ctx, 'issue');
    const b = ctx.input.body;
    const row = await guarded(() => createIssueFromThread(ctx.deps, {
      thread, commentId: b.commentId ?? null, repo: b.repo, title: b.title, body: b.body, actor: { id: user.id, name: user.name },
      commit: (fn) => ctx.mutate(threadTarget(thread), () => {
        noteAudit(ctx.requestId, { targetType: 'thread', targetId: thread.id });
        return fn();
      }),
    }));
    return { status: 201, body: issueLinkJson(row) };
  },
});

const listIssues = defineRoute({
  operationId: 'listThreadGithubIssues',
  method: 'GET',
  mcp: true,
  path: '/threads/:id/github-issues',
  summary: "Issues filed from a thread, with their state as GitHub last reported it (checked again when it's over a minute old)",
  tags: ['integrations'],
  scopes: ['threads:read'],
  params: idParams(),
  responses: { 200: z.object({ object: z.literal('list'), data: z.array(issueSchema), nextCursor: z.null() }) },
  problems: ['not-found'],
  handler: async (ctx) => {
    const thread = loadThread(ctx, ctx.input.params.id);
    // The refresh calls GitHub, so it has its own per-person limit; past it the stored states are returned.
    if (tryLimit(ctx, 'issue-refresh')) {
      try {
        await refreshIssueStates(ctx.deps, thread.id, thread.workspace_id);
      } catch (err) {
        if (!(err instanceof IntegrationError)) throw err;
      }
    }
    return { body: { object: 'list', data: issueLinks(ctx.deps.db, thread.id).map(issueLinkJson), nextCursor: null } };
  },
});

// Notion pages saved from a thread, from its NOTION_SAVED lines, newest first. Only https links, as
// the thread's own line shows only those.
const notionPageSchema = z.object({
  object: z.literal('notion_page_link'), commentId: int(), url: z.string(), title: z.string(), destination: z.string().nullable(),
  savedBy: int().nullable(), savedAt: int(),
});

const listThreadNotionPages = defineRoute({
  operationId: 'listThreadNotionPages',
  method: 'GET',
  mcp: true,
  path: '/threads/:id/notion-pages',
  summary: 'Notion pages saved from a thread, newest first',
  tags: ['integrations'],
  scopes: ['threads:read'],
  params: idParams(),
  responses: { 200: z.object({ object: z.literal('list'), data: z.array(notionPageSchema), nextCursor: z.null() }) },
  problems: ['not-found'],
  handler: (ctx) => {
    const thread = loadThread(ctx, ctx.input.params.id);
    const rows = all<{ id: number; creator: number | null; posted_at: number; system_message: string }>(ctx.deps.db,
      `SELECT id, creator, posted_at, system_message FROM comments
       WHERE thread_id = ? AND deleted = 0 AND json_valid(system_message) AND json_extract(system_message, '$.type') = 'NOTION_SAVED'
       ORDER BY posted_at DESC, id DESC`, thread.id);
    const data = rows.flatMap((r) => {
      const m = JSON.parse(r.system_message) as { url?: unknown; title?: unknown; destination?: unknown; initiatorId?: unknown };
      if (typeof m.url !== 'string' || !/^https:\/\//i.test(m.url)) return [];
      return [{
        object: 'notion_page_link' as const, commentId: r.id, url: m.url, title: typeof m.title === 'string' ? m.title : '',
        destination: typeof m.destination === 'string' ? m.destination : null,
        savedBy: typeof m.initiatorId === 'number' ? m.initiatorId : r.creator, savedAt: r.posted_at,
      }];
    });
    return { body: { object: 'list' as const, data, nextCursor: null } };
  },
});

const notionSearch = defineRoute({
  operationId: 'listNotionDestinations',
  method: 'GET',
  path: '/workspaces/:ws/integrations/notion/destinations',
  summary: 'Notion pages and databases shared with the connected integration, to pick a destination from (admins)',
  tags: ['integrations'],
  scopes: ['apps:admin'],
  peopleOnly: true,
  params: wsParams,
  query: z.object({ query: z.string().trim().max(100).optional() }),
  responses: { 200: z.object({ object: z.literal('list'), data: z.array(z.object({ kind: z.enum(['page', 'data_source']), id: z.string(), title: z.string() })), nextCursor: z.null() }) },
  problems: ['forbidden', 'conflict', 'busy'],
  handler: async (ctx) => {
    const ws = ctx.input.params.ws;
    requireRole(ctx.deps.db, ws, ctx.user!.id, 'ADMIN');
    ctx.authorize(wsTarget(ws));
    limit(ctx, 'notion-search');
    const list = await guarded(() => notionDestinations(ctx.deps, tokenFor(ctx.deps, ws, 'notion'), ctx.input.query?.query ?? ''));
    return { body: { object: 'list', data: list.map((d) => ({ kind: d.kind, id: d.id, title: d.title })), nextCursor: null } };
  },
});

const channelDestinations = defineRoute({
  operationId: 'listChannelNotionDestinations',
  method: 'GET',
  path: '/workspaces/:ws/integrations/notion/channels',
  summary: 'Where "Save to Notion" writes for each channel that has a destination',
  tags: ['integrations'],
  scopes: ['workspace:read'],
  params: wsParams,
  responses: { 200: z.object({ object: z.literal('list'), data: z.array(destinationSchema), nextCursor: z.null() }) },
  handler: (ctx) => {
    const ws = ctx.input.params.ws;
    const { db } = ctx.deps;
    requireRole(db, ws, ctx.user!.id);
    ctx.authorize(wsTarget(ws));
    const rows = all<DestinationRow>(db, 'SELECT * FROM channel_notion_destinations WHERE workspace_id = ? ORDER BY channel_id', ws)
      .filter((r) => canSeeChannel(db, ctx.user!.id, r.channel_id));
    return { body: { object: 'list', data: rows.map(destinationJson), nextCursor: null } };
  },
});

const setDestination = defineRoute({
  operationId: 'setChannelNotionDestination',
  method: 'PUT',
  path: '/channels/:id/notion-destination',
  summary: 'Choose the Notion page or database that "Save to Notion" writes to for this channel (admins)',
  tags: ['integrations'],
  scopes: ['apps:admin'],
  peopleOnly: true,
  params: idParams(),
  body: z.object({ kind: z.enum(['page', 'data_source']), id: z.string().trim().regex(NOTION_ID, 'A Notion page or data source id').meta({ examples: ['1429989fe8ac4effbc8f57f56486db54'] }) }),
  responses: { 200: destinationSchema },
  problems: ['not-found', 'forbidden', 'conflict', 'busy'],
  handler: async (ctx) => {
    const { db } = ctx.deps;
    const ch = requireChannel(db, ctx.user!.id, ctx.input.params.id);
    requireRole(db, ch.workspace_id, ctx.user!.id, 'ADMIN');
    ctx.checkWrite(channelTarget(ch));
    limit(ctx, 'notion-destination');
    const { kind, id } = ctx.input.body;
    const d = await guarded(() => notionDestination(ctx.deps, tokenFor(ctx.deps, ch.workspace_id, 'notion'), kind, id));
    ctx.mutate(channelTarget(ch), () => {
      run(db,
        `INSERT INTO channel_notion_destinations (channel_id, workspace_id, kind, target_id, title, title_property, set_by, set_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(channel_id) DO UPDATE SET kind = excluded.kind, target_id = excluded.target_id, title = excluded.title,
           title_property = excluded.title_property, set_by = excluded.set_by, set_at = excluded.set_at`,
        ch.id, ch.workspace_id, d.kind, d.id, d.title.slice(0, 200), d.titleProperty, ctx.user!.id, now());
      noteAudit(ctx.requestId, { targetType: 'channel', targetId: ch.id });
    });
    return { body: destinationJson(destinationRow(db, ch.id)!) };
  },
});

const clearDestination = defineRoute({
  operationId: 'clearChannelNotionDestination',
  method: 'DELETE',
  path: '/channels/:id/notion-destination',
  summary: 'Stop saving this channel\'s threads to Notion (admins)',
  tags: ['integrations'],
  scopes: ['apps:admin'],
  peopleOnly: true,
  params: idParams(),
  responses: { 200: z.object({ object: z.literal('notion_destination'), channelId: int(), deleted: z.literal(true) }) },
  problems: ['not-found', 'forbidden'],
  handler: (ctx) => {
    const { db } = ctx.deps;
    const ch = requireChannel(db, ctx.user!.id, ctx.input.params.id);
    requireRole(db, ch.workspace_id, ctx.user!.id, 'ADMIN');
    ctx.mutate(channelTarget(ch), () => {
      run(db, 'DELETE FROM channel_notion_destinations WHERE channel_id = ?', ch.id);
      noteAudit(ctx.requestId, { targetType: 'channel', targetId: ch.id });
    });
    return { body: { object: 'notion_destination', channelId: ch.id, deleted: true } };
  },
});

const saveNotion = defineRoute({
  operationId: 'saveThreadToNotion',
  method: 'POST',
  path: '/threads/:id/notion',
  summary: "Save notes for a thread (summary, decisions, follow-ups and owners, a link back) to its channel's Notion destination",
  tags: ['integrations'],
  scopes: ['threads:write'],
  mcp: true,
  params: idParams(),
  responses: { 201: z.object({ object: z.literal('notion_page'), pageId: z.string(), url: z.string(), title: z.string(), drafted: z.enum(['model', 'text']), note: z.string().nullable() }) },
  problems: ['not-found', 'forbidden', 'conflict', 'rate-limited', 'busy'],
  handler: async (ctx) => {
    const thread = loadThread(ctx, ctx.input.params.id);
    const user = ctx.user!;
    requireRole(ctx.deps.db, thread.workspace_id, user.id, 'USER');
    ctx.checkWrite(threadTarget(thread));
    limit(ctx, 'notion');
    const saved = await guarded(() => saveThreadToNotion(ctx.deps, {
      threadId: thread.id, actor: { id: user.id, name: user.name }, credential: ctx.credential, model: byPerson(ctx.auth),
      commit: (fn) => ctx.mutate(threadTarget(thread), () => {
        noteAudit(ctx.requestId, { targetType: 'thread', targetId: thread.id });
        return fn();
      }),
    }));
    return { status: 201, body: { object: 'notion_page', ...saved } };
  },
});

const integrations: RouteEntry[] = [listIntegrations, connect, disconnect, repos, draft, createIssue, listIssues, listThreadNotionPages, notionSearch, channelDestinations, setDestination, clearDestination, saveNotion];
export default integrations;
