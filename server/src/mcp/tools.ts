import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { timeParam } from '../api/lists.ts';
import { PROBLEM_TYPE_BASE } from '../api/problems.ts';
import type { Method, RouteEntry } from '../api/registry.ts';
import { hasScope, type Credential } from '../auth/credentials.ts';
import { RUN_HEADER } from '../routes/runs.ts';
import { cancelScheduledPost, deleteComment, deleteMessage, leaveChannel, removeParticipant, type Confirm } from './confirm.ts';

// The Phase 1 tool set (API-SPEC 3.11), generated from registry entries marked `mcp`. This table
// only names each tool and the route behind it; schemas, scopes and behaviour come from the
// registry, and every call re-enters the REST API, so the boundary does all authorization.

// raw: answer with the response's bytes and content type, for a file download.
export type Dispatched = { status: number; body: any; bytes?: Uint8Array; contentType?: string };
export type Dispatch = (req: { method: Method; path: string; query?: Record<string, string>; body?: unknown; headers?: Record<string, string>; raw?: boolean }) => Promise<Dispatched>;

type JsonSchema = Record<string, any>;
export type Caller = { credential: Credential; agent: boolean };
type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
export type ToolResult = { content: Content[]; structuredContent: Record<string, unknown>; isError?: true };

export type Tool = {
  name: string;
  definition: { name: string; title: string; description: string; inputSchema: JsonSchema; outputSchema: JsonSchema; annotations: Record<string, boolean> };
  allowed(caller: Caller): boolean;
  // The scopes to ask for when the caller can't use the tool, for an insufficient_scope step-up.
  missingScopes(caller: Caller): string[];
  run(args: unknown, dispatch: Dispatch, caller: Caller): Promise<ToolResult>;
  // A destructive tool's confirmation question (API-SPEC 3.11): UX only, the route still decides.
  confirm?: Confirm;
};

type Route = { method: Method; path: string };
// args: task-shaped arguments in place of the route's body fields named in replaces; build turns
// them into those fields. A route marked peopleOnly gives no tool to an agent.
// confirm: a destructive tool's question, asked by form elicitation when the client declares it.
type Args = { replaces: string[]; args: Record<string, z.ZodType>; build(args: Record<string, unknown>): Record<string, unknown> };
// anyScope: for a route whose scope depends on its input (a scheduled post needs threads:write
// for a thread or comment, messages:write for a message), the tool shows when one of these is held.
type Single = Route & { name: string; title: string; rename?: Record<string, string>; runLinked?: boolean; args?: Args; confirm?: Confirm; anyScope?: readonly string[] };
// all: sources for anyone's inbox, read or unread; agent: the agent inbox, which adds an agent's open
// runs, unread mentions and unread DMs.
type Inbox = { name: string; title: string; sources: (Route & { key: string; for: 'all' | 'agent' })[] };
// A file's bytes as MCP content, behind the route that gives its details.
type FileRead = { name: string; title: string; reads: Route };

// Run-linked writes name the run and its lease generation (API-SPEC 3.12). The runId and generation
// arguments travel as the run header, which P9's runDelegation turns into the request's delegation.
export { RUN_HEADER };

// Fixed order: tools/list returns them in this order, minus the ones the caller can't use and the
// ones whose route isn't in the registry yet.
// Body fields a tool always sends, so they leave its arguments.
const fixed = (body: Record<string, unknown>): Args => ({ replaces: Object.keys(body), args: {}, build: () => body });

// What the clients send for "Indefinitely" (web store/text.ts MUTE_INDEFINITELY).
export const MUTE_INDEFINITELY = 4_102_444_800;
const muteFor: Args = {
  replaces: ['until'],
  args: { minutes: z.number().int().min(1).max(525_600).optional().describe('How long to mute for, in minutes; leave it out to mute indefinitely') },
  build: ({ minutes }) => ({ until: typeof minutes === 'number' ? Math.floor(Date.now() / 1000) + minutes * 60 : MUTE_INDEFINITELY }),
};
const unmute = fixed({ until: null });

const WRITE_ANY = ['threads:write', 'messages:write'];
const READ_ANY = ['threads:read', 'messages:read'];

// Remind me: only the reminder, which also saves the item.
const remindAt: Args = {
  replaces: ['state', 'dueAt', 'remindAt'],
  args: { remindAt: z.number().int().positive().describe('When to remind you, in epoch seconds: more than a minute and less than a year ahead') },
  build: ({ remindAt: at }) => ({ remindAt: at }),
};
const FOLLOW_UP_READ = [...READ_ANY, ...WRITE_ANY];
const complete: Args = { replaces: ['state', 'dueOn', 'assigneeId', 'note'], args: {}, build: () => ({ state: 'done' }) };

const TABLE: (Single | Inbox | FileRead)[] = [
  { name: 'search', title: 'Search', method: 'GET', path: '/workspaces/:ws/search' },
  { name: 'read_thread', title: 'Read a thread', method: 'GET', path: '/threads/:id/transcript', rename: { id: 'threadId' } },
  { name: 'read_conversation', title: 'Read a conversation', method: 'GET', path: '/conversations/:id/transcript', rename: { id: 'conversationId' } },
  {
    name: 'list_inbox', title: 'List inbox, mentions, DMs and open runs', sources: [
      { key: 'threads', method: 'GET', path: '/workspaces/:ws/inbox', for: 'all' },
      { key: 'mentions', method: 'GET', path: '/workspaces/:ws/mentions', for: 'all' },
      { key: 'conversations', method: 'GET', path: '/workspaces/:ws/conversations', for: 'all' },
      { key: 'agent', method: 'GET', path: '/agents/me/inbox', for: 'agent' },
    ],
  },
  { name: 'list_channels', title: 'List channels', method: 'GET', path: '/workspaces/:ws/channels' },
  { name: 'post_thread', title: 'Start a thread', method: 'POST', path: '/channels/:id/threads', rename: { id: 'channelId' }, runLinked: true },
  { name: 'post_comment', title: 'Comment on a thread', method: 'POST', path: '/threads/:id/comments', rename: { id: 'threadId' }, runLinked: true },
  { name: 'send_message', title: 'Send a message', method: 'POST', path: '/conversations/:id/messages', rename: { id: 'conversationId' }, runLinked: true },
  { name: 'react', title: 'React to a post', method: 'POST', path: '/reactions', runLinked: true },
  { name: 'update_run', title: 'Report run progress', method: 'POST', path: '/runs/:id/progress', rename: { id: 'runId' } },
  { name: 'schedule_post', title: 'Schedule a thread, comment or message to send later', method: 'POST', path: '/workspaces/:ws/scheduled-posts', anyScope: WRITE_ANY },
  { name: 'list_scheduled_posts', title: 'List your scheduled posts', method: 'GET', path: '/workspaces/:ws/scheduled-posts', anyScope: WRITE_ANY },
  { name: 'cancel_scheduled_post', title: 'Delete a scheduled post', method: 'DELETE', path: '/scheduled-posts/:id', rename: { id: 'scheduledPostId' }, confirm: cancelScheduledPost, anyScope: WRITE_ANY },
  { name: 'get_poll', title: 'Read a poll and its results', method: 'GET', path: '/polls/:id', rename: { id: 'pollId' }, anyScope: READ_ANY },
  { name: 'vote_poll', title: 'Vote in a poll', method: 'PUT', path: '/polls/:id/votes', rename: { id: 'pollId' }, runLinked: true, anyScope: WRITE_ANY },
  { name: 'list_thread_templates', title: "List a channel's thread templates", method: 'GET', path: '/channels/:id/templates', rename: { id: 'channelId' } },
  { name: 'post_from_template', title: 'Start a thread from a template now', method: 'POST', path: '/templates/:id/threads', rename: { id: 'templateId' }, runLinked: true },
  // Follow-ups. An agent's create and complete are held by agent_post approval policies, like a post.
  { name: 'create_follow_up', title: 'Ask someone to follow up on a post, with an optional due day', method: 'POST', path: '/follow-ups', anyScope: WRITE_ANY },
  { name: 'list_follow_ups', title: 'List follow-ups assigned to you or asked by you', method: 'GET', path: '/workspaces/:ws/follow-ups', anyScope: FOLLOW_UP_READ },
  { name: 'complete_follow_up', title: 'Mark a follow-up complete', method: 'PATCH', path: '/follow-ups/:id', rename: { id: 'followUpId' }, args: complete, anyScope: WRITE_ANY },
  { name: 'request_approval', title: 'Ask a person to approve an action', method: 'POST', path: '/workspaces/:ws/approvals', runLinked: true },
  { name: 'get_approval', title: 'Check an approval', method: 'GET', path: '/approvals/:id', rename: { id: 'approvalId' } },
  // Phase 2: the rest of what a person does in the apps.
  { name: 'get_thread', title: 'Get a thread', method: 'GET', path: '/threads/:id', rename: { id: 'threadId' } },
  { name: 'list_channel_threads', title: "List a channel's threads", method: 'GET', path: '/channels/:id/threads', rename: { id: 'channelId' } },
  { name: 'list_conversations', title: 'List conversations', method: 'GET', path: '/workspaces/:ws/conversations' },
  { name: 'get_conversation', title: 'Get a conversation', method: 'GET', path: '/conversations/:id', rename: { id: 'conversationId' } },
  { name: 'list_saved', title: 'List saved threads', method: 'GET', path: '/workspaces/:ws/starred' },
  { name: 'list_saved_items', title: 'List your saved threads, comments and messages', method: 'GET', path: '/workspaces/:ws/saved' },
  { name: 'save_item', title: 'Save a thread, comment or message, or set its state or due date', method: 'PUT', path: '/saved-items/:targetType/:targetId' },
  { name: 'remind_me', title: 'Remind me about a thread, comment or message', method: 'PUT', path: '/saved-items/:targetType/:targetId', args: remindAt },
  { name: 'unsave_item', title: 'Remove a thread, comment or message from Saved', method: 'DELETE', path: '/saved-items/:targetType/:targetId' },
  { name: 'list_users', title: 'List people', method: 'GET', path: '/workspaces/:ws/users' },
  { name: 'list_groups', title: 'List groups', method: 'GET', path: '/workspaces/:ws/groups' },
  { name: 'get_me', title: 'Get my profile', method: 'GET', path: '/auth/me' },
  { name: 'get_file', title: 'Get file details', method: 'GET', path: '/files/:id', rename: { id: 'fileId' } },
  { name: 'read_file', title: 'Open a file or image', reads: { method: 'GET', path: '/files/:id' } },
  { name: 'start_conversation', title: 'Start a conversation', method: 'POST', path: '/workspaces/:ws/conversations' },
  { name: 'edit_thread', title: 'Edit a thread', method: 'PATCH', path: '/threads/:id', rename: { id: 'threadId' } },
  { name: 'edit_comment', title: 'Edit a comment', method: 'PATCH', path: '/comments/:id', rename: { id: 'commentId' } },
  { name: 'delete_comment', title: 'Delete a comment', method: 'DELETE', path: '/comments/:id', rename: { id: 'commentId' }, confirm: deleteComment },
  { name: 'edit_message', title: 'Edit a message', method: 'PATCH', path: '/messages/:id', rename: { id: 'messageId' } },
  { name: 'delete_message', title: 'Delete a message', method: 'DELETE', path: '/messages/:id', rename: { id: 'messageId' }, confirm: deleteMessage },
  { name: 'remove_reaction', title: 'Remove your reaction', method: 'DELETE', path: '/reactions' },
  { name: 'rename_conversation', title: 'Rename a conversation', method: 'PATCH', path: '/conversations/:id', rename: { id: 'conversationId' } },
  { name: 'add_participants', title: 'Add people to a conversation', method: 'POST', path: '/conversations/:id/users', rename: { id: 'conversationId' } },
  { name: 'remove_participant', title: 'Remove someone from a conversation', method: 'DELETE', path: '/conversations/:id/users/:uid', rename: { id: 'conversationId', uid: 'userId' }, confirm: removeParticipant },
  { name: 'pin_thread', title: 'Pin a thread', method: 'POST', path: '/threads/:id/pin', rename: { id: 'threadId' } },
  { name: 'unpin_thread', title: 'Unpin a thread', method: 'POST', path: '/threads/:id/unpin', rename: { id: 'threadId' } },
  { name: 'close_thread', title: 'Close a thread', method: 'POST', path: '/threads/:id/close', rename: { id: 'threadId' } },
  { name: 'summarize_thread', title: 'Draft a summary of a thread, to post when closing it', method: 'POST', path: '/threads/:id/summary', rename: { id: 'threadId' } },
  { name: 'reopen_thread', title: 'Reopen a thread', method: 'POST', path: '/threads/:id/reopen', rename: { id: 'threadId' } },
  { name: 'move_thread', title: 'Move a thread to another channel', method: 'POST', path: '/threads/:id/move', rename: { id: 'threadId' } },
  { name: 'mark_thread_read', title: 'Mark a thread read', method: 'POST', path: '/threads/:id/read', rename: { id: 'threadId' } },
  { name: 'mark_thread_unread', title: 'Mark a thread unread', method: 'POST', path: '/threads/:id/unread', rename: { id: 'threadId' } },
  { name: 'mark_done', title: 'Mark a thread done', method: 'POST', path: '/threads/:id/done', rename: { id: 'threadId' } },
  { name: 'mark_not_done', title: 'Move a thread back to the inbox', method: 'POST', path: '/threads/:id/undone', rename: { id: 'threadId' } },
  { name: 'save_thread', title: 'Save a thread', method: 'POST', path: '/threads/:id/star', rename: { id: 'threadId' } },
  { name: 'unsave_thread', title: 'Unsave a thread', method: 'POST', path: '/threads/:id/unstar', rename: { id: 'threadId' } },
  { name: 'mute_thread', title: 'Mute a thread', method: 'POST', path: '/threads/:id/mute', rename: { id: 'threadId' }, args: muteFor },
  { name: 'unmute_thread', title: 'Unmute a thread', method: 'POST', path: '/threads/:id/mute', rename: { id: 'threadId' }, args: unmute },
  { name: 'mark_conversation_read', title: 'Mark a conversation read', method: 'POST', path: '/conversations/:id/read', rename: { id: 'conversationId' } },
  { name: 'mark_conversation_unread', title: 'Mark a conversation unread', method: 'POST', path: '/conversations/:id/unread', rename: { id: 'conversationId' } },
  { name: 'archive_conversation', title: 'Mark a conversation done', method: 'POST', path: '/conversations/:id/archive', rename: { id: 'conversationId' } },
  { name: 'unarchive_conversation', title: 'Move a conversation back to the inbox', method: 'POST', path: '/conversations/:id/unarchive', rename: { id: 'conversationId' } },
  { name: 'mute_conversation', title: 'Mute a conversation', method: 'POST', path: '/conversations/:id/mute', rename: { id: 'conversationId' }, args: muteFor },
  { name: 'unmute_conversation', title: 'Unmute a conversation', method: 'POST', path: '/conversations/:id/mute', rename: { id: 'conversationId' }, args: unmute },
  { name: 'join_channel', title: 'Join a channel', method: 'POST', path: '/channels/:id/join', rename: { id: 'channelId' } },
  { name: 'leave_channel', title: 'Leave a channel', method: 'POST', path: '/channels/:id/leave', rename: { id: 'channelId' }, confirm: leaveChannel },
  { name: 'mute_channel', title: 'Mute a channel', method: 'POST', path: '/channels/:id/mute', rename: { id: 'channelId' }, args: muteFor },
  { name: 'unmute_channel', title: 'Unmute a channel', method: 'POST', path: '/channels/:id/mute', rename: { id: 'channelId' }, args: unmute },
  { name: 'mark_all_read', title: 'Mark every inbox thread read', method: 'POST', path: '/workspaces/:ws/inbox/mark-all-read' },
  { name: 'mark_all_done', title: 'Mark every inbox thread done', method: 'POST', path: '/workspaces/:ws/inbox/mark-all-done' },
  { name: 'bulk_update_inbox', title: 'Mark several inbox threads at once', method: 'POST', path: '/workspaces/:ws/inbox/bulk' },
  { name: 'bulk_move_threads', title: 'Move several threads to another channel', method: 'POST', path: '/threads/bulk-move' },
  { name: 'mark_all_conversations_read', title: 'Mark every conversation read', method: 'POST', path: '/workspaces/:ws/conversations/mark-all-read' },
  { name: 'mark_channel_read', title: 'Mark every thread in a channel read', method: 'POST', path: '/channels/:id/mark-all-read', rename: { id: 'channelId' } },
  { name: 'snooze', title: 'Snooze notifications', method: 'PUT', path: '/me/snooze' },
  { name: 'clear_snooze', title: 'Turn snooze off', method: 'DELETE', path: '/me/snooze' },
  { name: 'set_away', title: 'Set an away status', method: 'PUT', path: '/me/away' },
  { name: 'clear_away', title: 'Clear your away status', method: 'DELETE', path: '/me/away' },
  // GitHub and Notion, through the workspace's connections.
  { name: 'list_github_repos', title: 'List GitHub repositories', method: 'GET', path: '/workspaces/:ws/integrations/github/repos' },
  { name: 'draft_github_issue', title: 'Draft a GitHub issue from a thread or comment', method: 'POST', path: '/threads/:id/github-issues/draft', rename: { id: 'threadId' } },
  { name: 'list_thread_github_issues', title: 'List the GitHub issues filed from a thread', method: 'GET', path: '/threads/:id/github-issues', rename: { id: 'threadId' } },
  { name: 'create_github_issue', title: 'File a GitHub issue from a thread', method: 'POST', path: '/threads/:id/github-issues', rename: { id: 'threadId' }, runLinked: true },
  { name: 'save_thread_to_notion', title: 'Save thread notes to Notion', method: 'POST', path: '/threads/:id/notion', rename: { id: 'threadId' }, runLinked: true },
];

const RENAME_ALWAYS: Record<string, string> = { ws: 'workspaceId' };

// The route behind each single-route tool and its path-parameter names, for the OpenAPI document
// and the SDK. Tools that rebuild their body from task-shaped arguments are left out.
export const mcpToolRoutes = (): { name: string; method: Method; path: string; rename: Record<string, string> }[] =>
  TABLE.flatMap((s) => ('sources' in s || 'reads' in s || s.args ? [] : [{ name: s.name, method: s.method, path: s.path, rename: { ...RENAME_ALWAYS, ...s.rename } }]));

const PENDING_SCHEMA: JsonSchema = {
  type: 'object',
  properties: { status: { const: 'pending_approval' }, approvalId: { type: 'integer' } },
  required: ['status', 'approvalId'],
};

const invalid = (message: string, data?: unknown) => new ProtocolError(ProtocolErrorCode.InvalidParams, message, data);

function shapeOf(schema: z.ZodType | undefined, where: string): Record<string, z.ZodType> {
  if (!schema) return {};
  const shape = (schema as { shape?: Record<string, z.ZodType> }).shape;
  if (!shape) throw new Error(`MCP tools need object schemas; ${where} isn't one`);
  return shape;
}

// Clients ignore fields they don't know (API-SPEC 3.1), so an output schema never forbids them.
function loosen(node: unknown): void {
  if (Array.isArray(node)) return node.forEach(loosen);
  if (!node || typeof node !== 'object') return;
  const o = node as Record<string, unknown>;
  if (o.additionalProperties === false) delete o.additionalProperties;
  for (const v of Object.values(o)) loosen(v);
}

// A $ref like #/$defs/X resolves against the document root, so definitions nested inside a
// composed schema (a property, an anyOf branch) are lifted to the root, renamed on a clash.
function hoistDefs(root: JsonSchema): JsonSchema {
  const defs: Record<string, unknown> = {};
  const lift = (node: unknown, local: Map<string, string>): void => {
    if (Array.isArray(node)) return node.forEach((n) => lift(n, local));
    if (!node || typeof node !== 'object') return;
    const o = node as Record<string, unknown>;
    let scope = local;
    if (o.$defs && typeof o.$defs === 'object') {
      scope = new Map(local);
      const own = o.$defs as Record<string, unknown>;
      for (const name of Object.keys(own)) {
        let target = name;
        for (let i = 2; target in defs && JSON.stringify(defs[target]) !== JSON.stringify(own[name]); i++) target = `${name}${i}`;
        scope.set(name, target);
        defs[target] = own[name];
      }
      delete o.$defs;
      for (const name of Object.keys(own)) lift(own[name], scope);
    }
    for (const [k, v] of Object.entries(o)) {
      if (k === '$ref' && typeof v === 'string') {
        const m = /^#\/\$defs\/(.+)$/.exec(v);
        if (m && scope.has(m[1]!)) o.$ref = `#/$defs/${scope.get(m[1]!)}`;
      } else lift(v, scope);
    }
  };
  lift(root, new Map());
  if (Object.keys(defs).length) root.$defs = defs;
  return root;
}

function jsonSchema(schema: z.ZodType, io: 'input' | 'output'): JsonSchema {
  const out = z.toJSONSchema(schema, { io, target: 'draft-2020-12', unrepresentable: 'any' }) as JsonSchema;
  delete out.$schema;
  return out;
}

// The response the current version sends. Registry unions list the newest shape first and the
// legacy one after it, and MCP always speaks the newest.
function responseSchema(entry: RouteEntry): JsonSchema {
  const responses = (entry.spec.responses ?? {}) as Record<number, z.ZodType>;
  const ok = Object.keys(responses).map(Number).filter((s) => s >= 200 && s < 300).sort()[0];
  if (ok === undefined) return { type: 'object' };
  let schema = jsonSchema(responses[ok]!, 'output');
  const defs = schema.$defs;
  if (!schema.type && Array.isArray(schema.anyOf)) schema = { ...schema.anyOf[0] };
  if (schema.type !== 'object') schema = { type: 'object' };
  if (defs) schema.$defs = defs;
  loosen(schema);
  return schema;
}

function problemOf(res: Dispatched): Record<string, unknown> {
  const b = res.body;
  if (b && typeof b === 'object' && typeof b.type === 'string' && typeof b.status === 'number') return b;
  return {
    type: PROBLEM_TYPE_BASE + (res.status >= 500 ? 'internal' : 'bad-request'),
    title: 'The request failed',
    status: res.status,
    detail: b?.error?.message ?? 'The request failed',
    code: b?.error?.code ?? 'internal',
    retryable: res.status >= 500,
  };
}

// A domain failure is a tool result marked isError whose structuredContent is the problem object;
// an approval-gated call returns pending_approval for the client to poll with get_approval.
export function toolResult(res: Dispatched): ToolResult {
  if (res.status === 202 && res.body?.object === 'approval') {
    const approvalId = res.body.id;
    return {
      content: [{ type: 'text', text: `This needs a person's approval first (approval ${approvalId}). Poll get_approval for the decision.` }],
      structuredContent: { status: 'pending_approval', approvalId },
    };
  }
  if (res.status >= 400) {
    const p = problemOf(res);
    return { isError: true, content: [{ type: 'text', text: `${p.title}: ${p.detail}` }], structuredContent: p };
  }
  const body = res.body && typeof res.body === 'object' && !Array.isArray(res.body) ? res.body : { data: res.body };
  return { content: [{ type: 'text', text: typeof body.markdown === 'string' ? body.markdown : JSON.stringify(body) }], structuredContent: body };
}

function issuesData(error: z.ZodError) {
  return { errors: error.issues.map((i) => ({ pointer: '/' + i.path.map(String).join('/'), detail: i.message, code: i.code })) };
}

function parseArgs(tool: string, schema: z.ZodType, args: unknown, stringy: Record<string, z.ZodType>): Record<string, unknown> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw invalid(`${tool} takes an object of arguments`);
  const raw = { ...(args as Record<string, unknown>) };
  // Query parameters travel as strings, so a number or boolean is accepted where its string is.
  for (const [k, field] of Object.entries(stringy)) {
    const v = raw[k];
    if ((typeof v === 'number' || typeof v === 'boolean') && !field.safeParse(v).success && field.safeParse(String(v)).success) raw[k] = String(v);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const where = first?.path.length ? `${first.path.join('.')}: ` : '';
    throw invalid(`Invalid arguments for ${tool}: ${where}${first?.message ?? 'invalid'}`, issuesData(parsed.error));
  }
  return parsed.data as Record<string, unknown>;
}

const renderPath = (path: string, params: Record<string, unknown>) =>
  path.replace(/:([A-Za-z_]+)/g, (_, k: string) => encodeURIComponent(String(params[k])));

const findEntry = (entries: readonly RouteEntry[], r: Route) =>
  entries.find((e) => e.spec.mcp && e.spec.method === r.method && e.spec.path === r.path);

const holdsAll = (c: Credential, scopes: readonly string[]) => scopes.every((s) => hasScope(c, s));

function singleTool(spec: Single, entry: RouteEntry): Tool {
  const { method, path } = spec;
  const mutating = method !== 'GET';
  const rename = (k: string) => spec.rename?.[k] ?? RENAME_ALWAYS[k] ?? k;
  const params = shapeOf(entry.spec.params, `${entry.spec.operationId} params`);
  const query = shapeOf(entry.spec.query, `${entry.spec.operationId} query`);
  const body = shapeOf(entry.spec.body, `${entry.spec.operationId} body`);
  const fields: Record<string, z.ZodType> = {};
  const origin = new Map<string, ['param' | 'query' | 'body' | 'extra', string]>();
  const add = (kind: 'param' | 'query' | 'body' | 'extra', key: string, name: string, schema: z.ZodType) => {
    if (origin.has(name)) throw new Error(`MCP tool ${spec.name}: argument ${name} is defined twice`);
    origin.set(name, [kind, key]);
    fields[name] = schema;
  };
  for (const [k, s] of Object.entries(params)) add('param', k, rename(k), s);
  for (const [k, s] of Object.entries(query)) add('query', k, k, s);
  const replaced = new Set(spec.args?.replaces);
  for (const [k, s] of Object.entries(body)) if (!replaced.has(k)) add('body', k, k, s);
  for (const k of replaced) if (!(k in body)) throw new Error(`MCP tool ${spec.name}: ${k} isn't a body field of ${entry.spec.operationId}`);
  for (const [k, s] of Object.entries(spec.args?.args ?? {})) add('extra', k, k, s);
  if (mutating) {
    add('extra', 'idempotencyKey', 'idempotencyKey', z.string().min(1).max(255).optional()
      .describe('Reuse the same key when retrying this call so it runs at most once'));
  }
  if (spec.runLinked) {
    add('extra', 'runId', 'runId', z.number().int().positive().optional().describe('The run this write belongs to, with generation'));
    add('extra', 'generation', 'generation', z.number().int().nonnegative().optional().describe("The run's lease generation from its claim"));
  }
  const input = z.strictObject(fields);
  const output = responseSchema(entry);
  const scopes = entry.spec.scopes ?? [];
  const notes = [entry.spec.summary + '.'];
  const destructive = method === 'DELETE' || !!spec.confirm;
  if (mutating) notes.push('Writes go out under your name with the AI badge. If a policy needs a person to approve it, the result is pending_approval: poll get_approval.');
  return {
    name: spec.name,
    definition: {
      name: spec.name,
      title: spec.title,
      description: notes.join(' '),
      inputSchema: jsonSchema(input, 'input'),
      outputSchema: hoistDefs(mutating ? { type: 'object', anyOf: [output, PENDING_SCHEMA] } : output),
      annotations: { readOnlyHint: !mutating, destructiveHint: destructive, idempotentHint: method === 'PUT' || method === 'GET' || !!entry.spec.idempotent, openWorldHint: false },
    },
    confirm: spec.confirm,
    allowed: ({ credential, agent }) => !(entry.spec.peopleOnly && agent) && holdsAll(credential, scopes)
      && (!spec.anyScope || spec.anyScope.some((s) => hasScope(credential, s))),
    missingScopes: ({ credential }) => [
      ...scopes.filter((s) => !hasScope(credential, s)),
      ...(spec.anyScope && !spec.anyScope.some((s) => hasScope(credential, s)) ? spec.anyScope : []),
    ],
    run: async (args, dispatch) => {
      const parsed = parseArgs(spec.name, input, args, query);
      const p: Record<string, unknown> = {};
      const q: Record<string, string> = {};
      const b: Record<string, unknown> = {};
      for (const [name, value] of Object.entries(parsed)) {
        if (value === undefined) continue;
        const [kind, key] = origin.get(name)!;
        if (kind === 'param') p[key] = value;
        else if (kind === 'query') q[key] = Array.isArray(value) ? value.join(',') : String(value);
        else if (kind === 'body') b[key] = value;
      }
      if (spec.args) Object.assign(b, spec.args.build(parsed));
      const headers: Record<string, string> = {};
      if (typeof parsed.idempotencyKey === 'string') headers['idempotency-key'] = parsed.idempotencyKey;
      if ((parsed.runId == null) !== (parsed.generation == null)) throw invalid(`${spec.name}: runId and generation go together`);
      if (parsed.runId != null) headers[RUN_HEADER.toLowerCase()] = `${parsed.runId};gen=${parsed.generation}`;
      return toolResult(await dispatch({ method, path: renderPath(path, p), query: q, body: mutating ? b : undefined, headers }));
    },
  };
}

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_TEXT_BYTES = 512 * 1024;
const textual = (mime: string) => mime.startsWith('text/') || /\b(json|xml|csv|yaml|markdown)\b/.test(mime);
const USERS: Route = { method: 'GET', path: '/workspaces/:ws/users' };
const MAX_PEOPLE_PAGES = 25;

// Names for the people an inbox mentions, so the result reads on its own. Best effort: a caller
// without users:read, or a failed page, just gets fewer names.
async function peopleNames(dispatch: Dispatch, workspaceId: number, wanted: Set<number>): Promise<Record<string, string>> {
  const names: Record<string, string> = {};
  let cursor: string | null = null;
  for (let i = 0; i < MAX_PEOPLE_PAGES && wanted.size > Object.keys(names).length; i++) {
    const res = await dispatch({ method: 'GET', path: renderPath(USERS.path, { ws: workspaceId }), query: { limit: '200', ...(cursor ? { cursor } : {}) } });
    if (res.status >= 400 || !Array.isArray(res.body?.data)) break;
    for (const u of res.body.data as { id: number; name: string }[]) if (wanted.has(u.id)) names[String(u.id)] = u.name;
    cursor = res.body.nextCursor ?? null;
    if (!cursor) break;
  }
  return names;
}

function idsIn(out: Record<string, unknown>): Set<number> {
  const ids = new Set<number>();
  const add = (v: unknown) => {
    if (typeof v === 'number') ids.add(v);
    else if (Array.isArray(v)) v.forEach(add);
  };
  for (const key of ['threads', 'mentions', 'conversations']) {
    const rows = (out[key] as { data?: Record<string, unknown>[] } | undefined)?.data ?? [];
    for (const r of rows) for (const f of ['creator', 'snippetCreator', 'participants', 'userIds']) add(r[f]);
  }
  return ids;
}

function inboxTool(spec: Inbox, entries: readonly RouteEntry[]): Tool | null {
  const sources = spec.sources.flatMap((s) => {
    const entry = findEntry(entries, s);
    return entry ? [{ ...s, entry, scopes: entry.spec.scopes ?? [] }] : [];
  });
  if (!sources.length) return null;
  const users = findEntry(entries, USERS);
  const input = z.strictObject({
    workspaceId: z.number().int().positive(),
    since: timeParam.optional().describe('Only items active at or after this time: unix seconds or an ISO 8601 date'),
    until: timeParam.optional().describe('Only items active before this time: unix seconds or an ISO 8601 date'),
    unreadOnly: z.boolean().default(false).describe('Only unread threads and conversations (mentions are listed read or not)'),
    includeDone: z.boolean().default(false).describe('Also list threads marked done and archived conversations'),
    scope: z.enum(['inbox', 'channels']).default('inbox')
      .describe("inbox: threads that reached your inbox; channels: every thread in the channels you've joined, for what was reported anywhere"),
    limit: z.number().int().min(1).max(200).default(20).describe('How many items of each kind'),
    mentionsOnly: z.boolean().default(false).describe('Only threads that mention you'),
    quiet: z.enum(['include', 'exclude', 'only']).default('include')
      .describe("Read threads with nothing new for a while are quiet: exclude leaves them out, only lists just them"),
    priority: z.array(z.enum(['needs_you', 'worth_reading', 'skim', 'low'])).min(1).max(4).optional()
      .describe('Only threads in these priority buckets: needs_you, worth_reading, skim, low'),
    groupBy: z.enum(['date', 'channel', 'reason', 'priority']).optional()
      .describe('Adds groups to threads: sections by date (today, yesterday, this week, earlier), channel, reason or priority bucket'),
  });
  type Parsed = {
    workspaceId: number; since?: number; until?: number; unreadOnly: boolean; includeDone: boolean; scope: 'inbox' | 'channels'; limit: number;
    mentionsOnly: boolean; quiet: 'include' | 'exclude' | 'only'; priority?: string[]; groupBy?: string;
  };
  const queryFor = (key: string, p: Parsed): Record<string, string> => {
    const q: Record<string, string> = { limit: String(p.limit) };
    if (p.since !== undefined) q.since = String(p.since);
    if (p.until !== undefined) q.until = String(p.until);
    if (key === 'threads') {
      Object.assign(q, { filter: p.includeDone ? 'all' : 'active' }, p.scope === 'channels' ? { scope: 'channels' } : {});
      if (p.mentionsOnly) q.mentionsOnly = '1';
      if (p.quiet !== 'include') q.quiet = p.quiet;
      if (p.priority) q.priority = p.priority.join(',');
      if (p.groupBy) q.groupBy = p.groupBy;
    }
    if (key === 'conversations') q.archived = p.includeDone ? 'all' : '0';
    if (p.unreadOnly && key !== 'mentions') q.unreadOnly = '1';
    return q;
  };
  const usable = (c: Caller) => sources.filter((s) => (s.for === 'all' || c.agent) && holdsAll(c.credential, s.scopes));
  return {
    name: spec.name,
    definition: {
      name: spec.name,
      title: spec.title,
      description: "What needs your attention, read or unread: recently active inbox threads, posts that mention you, and direct and group conversations, " +
        'newest first. Each thread and conversation has unread, its last activity, participants and the latest snippet; people maps their ids to names. ' +
        'Each thread also has triage: why it reached you (reason), its priority bucket (needs_you, worth_reading, skim, low) and why, and whether it has gone quiet. ' +
        'Narrow threads with mentionsOnly, quiet and priority, and groupBy adds sections. ' +
        'Narrow it with since and until (unix seconds or ISO 8601 dates); scope channels adds threads that never reached your inbox. Each kind is left out without its read scope. An agent also gets its open runs and ' +
        'unread items under agent. Open an item with read_thread or read_conversation, which take since too.',
      inputSchema: jsonSchema(input, 'input'),
      outputSchema: hoistDefs({
        type: 'object',
        properties: {
          object: { const: 'inbox' },
          ...Object.fromEntries(sources.map((s) => [s.key, responseSchema(s.entry)])),
          people: { type: 'object', additionalProperties: { type: 'string' } },
          problems: { type: 'object' },
        },
        required: ['object'],
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    allowed: (c) => usable(c).length > 0,
    missingScopes: (c) => (sources.find((s) => (s.for === 'agent') === c.agent) ?? sources[0]!).scopes.filter((s) => !hasScope(c.credential, s)),
    run: async (args, dispatch, caller) => {
      const parsed = parseArgs(spec.name, input, args, {}) as Parsed;
      const parts = await Promise.all(usable(caller).map(async (s) => {
        const path = renderPath(s.path, { ws: parsed.workspaceId });
        const query = s.entry.spec.query ? queryFor(s.key, parsed) : undefined;
        return [s.key, toolResult(await dispatch({ method: s.method, path, query }))] as const;
      }));
      const out: Record<string, unknown> = { object: 'inbox' };
      const problems: Record<string, unknown> = {};
      for (const [key, r] of parts) (r.isError ? problems : out)[key] = r.structuredContent;
      if (Object.keys(problems).length) out.problems = problems;
      if (Object.keys(out).length === 1 && parts.length) {
        const first = parts[0]![1];
        return first;
      }
      const wanted = idsIn(out);
      if (users && wanted.size && holdsAll(caller.credential, users.spec.scopes ?? [])) out.people = await peopleNames(dispatch, parsed.workspaceId, wanted);
      return { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out };
    },
  };
}

// The file id in a link Hidoki hands out (/api/v1/files/<id>/<name>), relative or absolute.
function fileIdFromUrl(url: string): string | null {
  let path: string;
  try {
    path = new URL(url, 'http://localhost').pathname;
  } catch {
    return null;
  }
  const id = /^\/api\/v1\/files\/([^/]{1,64})(?:\/|$)/.exec(path)?.[1];
  return id ? decodeURIComponent(id) : null;
}

function fileTool(spec: FileRead, entries: readonly RouteEntry[]): Tool | null {
  const entry = findEntry(entries, spec.reads);
  if (!entry) return null;
  const scopes = entry.spec.scopes ?? [];
  const input = z.strictObject({
    fileId: z.string().min(1).max(64).optional().describe("An attachment's fileId"),
    url: z.string().min(1).max(2000).optional().describe("An attachment's link, as a transcript or message shows it"),
  });
  return {
    name: spec.name,
    definition: {
      name: spec.name,
      title: spec.title,
      description: "Open an attachment by its fileId or its link: an image comes back as an image to look at, a text file as text (up to 512 KB), " +
        'anything else as its details.',
      inputSchema: jsonSchema(input, 'input'),
      outputSchema: hoistDefs(responseSchema(entry)),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    allowed: ({ credential }) => holdsAll(credential, scopes),
    missingScopes: ({ credential }) => scopes.filter((s) => !hasScope(credential, s)),
    run: async (args, dispatch) => {
      const parsed = parseArgs(spec.name, input, args, {}) as { fileId?: string; url?: string };
      const fromUrl = parsed.url === undefined ? undefined : fileIdFromUrl(parsed.url);
      if (fromUrl === null) throw invalid(`${spec.name}: url isn't a file link (/api/v1/files/<id>/<name>)`);
      if (parsed.fileId && fromUrl && parsed.fileId !== fromUrl) throw invalid(`${spec.name}: fileId and url name different files`);
      const id = parsed.fileId ?? fromUrl;
      if (!id) throw invalid(`${spec.name} needs a fileId or a url`);
      const meta = await dispatch({ method: 'GET', path: renderPath(spec.reads.path, { id }) });
      if (meta.status >= 400) return toolResult(meta);
      const f = meta.body as { fileName: string; mime: string; size: number };
      const mime = String(f.mime).toLowerCase();
      const image = IMAGE_TYPES.has(mime) && f.size <= MAX_IMAGE_BYTES;
      const text = !image && textual(mime) && f.size <= MAX_TEXT_BYTES;
      const details: Content = { type: 'text', text: JSON.stringify(meta.body) };
      if (!image && !text) {
        const note: Content = { type: 'text', text: `${f.fileName} (${mime}, ${f.size} bytes) can't be shown here.` };
        return { content: [details, note], structuredContent: meta.body };
      }
      const raw = await dispatch({ method: 'GET', path: renderPath('/files/:id/:name', { id, name: f.fileName }), raw: true });
      if (raw.status >= 400 || !raw.bytes) return toolResult(raw);
      if (raw.bytes.length > (image ? MAX_IMAGE_BYTES : MAX_TEXT_BYTES)) {
        return { content: [details, { type: 'text', text: `${f.fileName} is too large to show here.` }], structuredContent: meta.body };
      }
      const body: Content = image
        ? { type: 'image', data: Buffer.from(raw.bytes).toString('base64'), mimeType: mime }
        : { type: 'text', text: new TextDecoder().decode(raw.bytes) };
      return { content: [details, body], structuredContent: meta.body };
    },
  };
}

export function buildTools(entries: readonly RouteEntry[]): Tool[] {
  const tools: Tool[] = [];
  for (const spec of TABLE) {
    if ('sources' in spec || 'reads' in spec) {
      const tool = 'sources' in spec ? inboxTool(spec, entries) : fileTool(spec, entries);
      if (tool) tools.push(tool);
      continue;
    }
    const entry = findEntry(entries, spec);
    if (entry) tools.push(singleTool(spec, entry));
  }
  // get_approval's route lets a credential read the approvals its own gated writes made, so a
  // caller that can write is offered it as well as one holding approvals:request.
  const poll = tools.find((t) => t.name === 'get_approval');
  if (poll) {
    const writes = tools.filter((t) => t.definition.annotations?.readOnlyHint === false);
    poll.allowed = (c) => hasScope(c.credential, 'approvals:request') || writes.some((t) => t.allowed(c));
    poll.missingScopes = (c) => (hasScope(c.credential, 'approvals:request') ? [] : ['approvals:request']);
  }
  return tools;
}
