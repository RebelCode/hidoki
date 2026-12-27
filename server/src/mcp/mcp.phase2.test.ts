import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { now, one, type DB } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { newThread } from '../routes/threads.testkit.ts';
import { inviteUser, setupAdmin } from '../testing.ts';
import { MUTE_INDEFINITELY } from './tools.ts';

type App = { request(input: string, init?: RequestInit): Response | Promise<Response> };

const MODERN = '2026-07-28';
const meta = (caps: Record<string, unknown> = {}) => ({
  'io.modelcontextprotocol/protocolVersion': MODERN,
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': caps,
});

async function rpc(app: App, token: string, method: string, params: Record<string, unknown> = {}, caps: Record<string, unknown> = {}) {
  const headers: Record<string, string> = {
    'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': MODERN, 'mcp-method': method,
    authorization: `Bearer ${token}`,
  };
  if (typeof params.name === 'string') headers['mcp-name'] = params.name;
  const res = await app.request('/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: meta(caps) } }) });
  const text = await res.text();
  const data = (res.headers.get('content-type') ?? '').includes('text/event-stream')
    ? text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean).at(-1)!
    : text;
  return { status: res.status, body: JSON.parse(data) };
}

const listed = async (app: App, token: string) => ((await rpc(app, token, 'tools/list')).body.result.tools as { name: string; annotations: any }[]);
const names = async (app: App, token: string) => (await listed(app, token)).map((t) => t.name);
async function call(app: App, token: string, name: string, args: Record<string, unknown>, extra: { caps?: Record<string, unknown>; inputResponses?: unknown } = {}) {
  const params: Record<string, unknown> = { name, arguments: args };
  if (extra.inputResponses) params.inputResponses = extra.inputResponses;
  const r = await rpc(app, token, 'tools/call', params, extra.caps);
  return r.body.result ?? r.body;
}

const PERSON = ['workspace:read', 'users:read', 'channels:read', 'channels:write', 'threads:read', 'threads:write', 'messages:read', 'messages:write',
  'reactions:write', 'inbox:read', 'inbox:write', 'files:read', 'search:read'];

const PHASE2 = ['get_thread', 'list_channel_threads', 'list_conversations', 'get_conversation', 'list_saved', 'list_users', 'list_groups', 'get_me', 'get_file', 'start_conversation',
  'edit_thread', 'edit_comment', 'delete_comment', 'edit_message', 'delete_message', 'remove_reaction', 'rename_conversation', 'add_participants',
  'remove_participant', 'pin_thread', 'unpin_thread', 'close_thread', 'reopen_thread', 'move_thread', 'mark_thread_read', 'mark_thread_unread',
  'mark_done', 'mark_not_done', 'save_thread', 'unsave_thread', 'mute_thread', 'unmute_thread', 'mark_conversation_read', 'mark_conversation_unread',
  'archive_conversation', 'unarchive_conversation', 'mute_conversation', 'unmute_conversation', 'join_channel', 'leave_channel', 'mute_channel',
  'unmute_channel', 'mark_all_read', 'mark_all_done', 'bulk_update_inbox', 'bulk_move_threads', 'mark_all_conversations_read', 'mark_channel_read', 'snooze', 'clear_snooze', 'set_away', 'clear_away'];
const PEOPLE_ONLY = ['list_saved', 'snooze', 'clear_snooze', 'set_away', 'clear_away'];

async function setup() {
  const t = makeApiApp();
  const { admin, user, workspace } = await setupAdmin(t as any);
  const ws = workspace.id as number;
  const channel = async (name: string, extra: Record<string, unknown> = {}) => (await admin.post(`/workspaces/${ws}/channels`, { name, ...extra })).json.channel.id as number;
  const main = await channel('Main');
  const other = await channel('Other');
  const bo = await inviteUser(t as any, admin, ws, 'bo@example.com');
  const mint = (scopes: string[], o: Record<string, unknown> = {}) => t.mint(user.id, { kind: 'pat', scopes, resources: ['mcp'], ...o });
  return { t, app: t.app as App, db: t.db as DB, admin, me: user.id as number, bo, ws, main, other, channel, mint };
}

function fileForm(data: string, name: string, type: string, workspaceId: number) {
  const f = new FormData();
  f.append('workspaceId', String(workspaceId));
  f.append('file', new Blob([data], { type }), name);
  return f;
}

const state = (db: DB, threadId: number, userId: number) =>
  one<{ starred: number; done: number; muted_until: number | null; last_read_obj_index: number }>(db,
    'SELECT starred, done, muted_until, last_read_obj_index FROM thread_user_state WHERE thread_id = ? AND user_id = ?', threadId, userId)!;

test('tools/list: the Phase 2 tools follow the Phase 1 ones in a fixed order, each behind its route scopes', async () => {
  const s = await setup();
  try {
    const all = await names(s.app, s.mint(PERSON));
    assert.deepEqual(all.filter((n) => PHASE2.includes(n)), PHASE2, 'every Phase 2 tool, in table order');
    assert.ok(all.indexOf('get_approval') < 0 || all.indexOf('get_approval') < all.indexOf('list_conversations'));
    assert.ok(all.indexOf('read_thread') < all.indexOf('list_conversations'), 'Phase 1 tools come first');
    const [read, poll, firstPhase2] = ['read_thread', 'get_approval', 'list_conversations'].map((n) => all.indexOf(n));
    assert.ok(read >= 0 && poll >= 0 && firstPhase2 >= 0, `all three are listed: ${all.join(', ')}`);
    assert.ok(read < firstPhase2 && poll < firstPhase2, 'Phase 1 tools come first');
    const dms = await names(s.app, s.mint(['messages:read']));
    assert.deepEqual(dms, ['read_conversation', 'list_inbox', 'get_poll', 'list_follow_ups', 'list_conversations', 'get_conversation']);
    const marks = await names(s.app, s.mint(['inbox:write']));
    assert.ok(marks.includes('mark_all_read') && marks.includes('snooze') && marks.includes('archive_conversation'));
    assert.ok(!marks.includes('mark_done'), 'thread marks answer with the thread, so they need threads:read too');
    const files = await names(s.app, s.mint(['files:read']));
    assert.deepEqual(files, ['get_file', 'read_file']);
  } finally {
    s.t.cleanup();
  }
});

test('a threads:read token sees no write tool', async () => {
  const s = await setup();
  try {
    const tools = await listed(s.app, s.mint(['threads:read']));
    assert.ok(tools.length > 0);
    for (const t of tools) assert.equal(t.annotations.readOnlyHint, true, `${t.name} is read-only`);
    const thread = (await newThread(s.admin, s.main)).id;
    const got = await call(s.app, s.mint(['threads:read']), 'get_thread', { threadId: thread });
    assert.equal(got.structuredContent.id, thread);
    const listedThreads = await call(s.app, s.mint(['threads:read']), 'list_channel_threads', { channelId: s.main });
    assert.deepEqual((listedThreads.structuredContent.data as any[]).map((t) => t.id), [thread]);
  } finally {
    s.t.cleanup();
  }
});

test('an agent key gets the same tools minus the people-only ones', async () => {
  const s = await setup();
  try {
    const agentId = createAgentRecord(s.db, { workspaceId: s.ws, ownerId: s.me, name: 'Docs Bot', channelIds: [s.main] });
    const agent = s.t.mint(agentId, { kind: 'agk', workspaceId: s.ws, scopes: PERSON, resources: ['mcp'] });
    const person = await names(s.app, s.mint(PERSON));
    const agentTools = await names(s.app, agent);
    assert.deepEqual(agentTools, person.filter((n) => !PEOPLE_ONLY.includes(n)));
    for (const n of PEOPLE_ONLY) assert.ok(person.includes(n), `${n} is listed for a person`);
    const refused = await rpc(s.app, agent, 'tools/call', { name: 'snooze', arguments: { until: now() + 600 } });
    assert.equal(refused.body.error?.code, -32602, 'an agent calling a people-only tool gets Unknown tool');
    assert.equal(refused.body.error?.message, 'Unknown tool: snooze', 'refused as unknown, not for its arguments');
    const ok = await call(s.app, agent, 'mark_all_read', { workspaceId: s.ws });
    assert.equal(ok.isError, undefined, 'agents keep the shared marks');
  } finally {
    s.t.cleanup();
  }
});

test('destructive tools carry destructiveHint; state marks are idempotent', async () => {
  const s = await setup();
  try {
    const tools = await listed(s.app, s.mint(PERSON));
    const hint = (n: string) => tools.find((t) => t.name === n)!.annotations;
    for (const n of ['delete_comment', 'delete_message', 'remove_participant', 'leave_channel', 'remove_reaction', 'clear_snooze', 'clear_away']) {
      assert.equal(hint(n).destructiveHint, true, `${n} is destructive`);
    }
    for (const n of ['join_channel', 'edit_comment', 'mark_done', 'mute_thread']) assert.equal(hint(n).destructiveHint, false, `${n} isn't`);
    assert.equal(hint('archive_conversation').idempotentHint, true);
    assert.equal(hint('list_users').readOnlyHint, true);
    const mute = tools.find((t) => t.name === 'mute_thread') as any;
    assert.ok(mute.inputSchema.properties.minutes && !mute.inputSchema.properties.until, 'mute takes minutes, not a raw timestamp');
    const unmute = tools.find((t) => t.name === 'unmute_thread') as any;
    assert.deepEqual(Object.keys(unmute.inputSchema.properties).sort(), ['idempotencyKey', 'threadId']);
  } finally {
    s.t.cleanup();
  }
});

test('every thread tool runs through its route', async () => {
  const s = await setup();
  try {
    const tok = s.mint(PERSON);
    const thread = (await newThread(s.admin, s.main)).id;
    const c = async (name: string, args: Record<string, unknown>) => {
      const r = await call(s.app, tok, name, args);
      assert.equal(r.isError, undefined, `${name}: ${JSON.stringify(r.structuredContent)}`);
      return r.structuredContent;
    };
    const posted = await c('post_comment', { threadId: thread, content: 'first' });
    const commentId = posted.id as number;
    assert.equal((await c('edit_comment', { commentId, content: 'edited' })).content, 'edited');
    assert.equal(one<{ content: string }>(s.db, 'SELECT content FROM comments WHERE id = ?', commentId)!.content, 'edited');
    assert.equal((await c('edit_thread', { threadId: thread, title: 'Renamed' })).title, 'Renamed');
    assert.equal((await c('pin_thread', { threadId: thread })).pinned, true);
    assert.equal((await c('unpin_thread', { threadId: thread })).pinned, false);
    assert.equal((await c('close_thread', { threadId: thread })).closed, true);
    assert.equal((await c('reopen_thread', { threadId: thread })).closed, false);
    await c('save_thread', { threadId: thread });
    assert.equal(state(s.db, thread, s.me).starred, 1);
    const saved = await c('list_saved', { workspaceId: s.ws });
    assert.deepEqual((saved.data as any[]).map((t) => t.id), [thread]);
    await c('unsave_thread', { threadId: thread });
    assert.equal(state(s.db, thread, s.me).starred, 0);
    await c('mark_done', { threadId: thread });
    assert.equal(state(s.db, thread, s.me).done, 1);
    await c('mark_not_done', { threadId: thread });
    assert.equal(state(s.db, thread, s.me).done, 0);
    await c('mark_thread_unread', { threadId: thread, objIndex: 1 });
    assert.equal(state(s.db, thread, s.me).last_read_obj_index, 0);
    await c('mark_thread_read', { threadId: thread });
    assert.ok(state(s.db, thread, s.me).last_read_obj_index >= 1);
    const before = now();
    await c('mute_thread', { threadId: thread, minutes: 30 });
    const until = state(s.db, thread, s.me).muted_until!;
    assert.ok(until >= before + 1800 && until <= now() + 1800, 'muted for 30 minutes');
    await c('mute_thread', { threadId: thread });
    assert.equal(state(s.db, thread, s.me).muted_until, MUTE_INDEFINITELY);
    await c('unmute_thread', { threadId: thread });
    assert.equal(state(s.db, thread, s.me).muted_until, null);
    await c('react', { targetType: 'comment', targetId: commentId, emoji: '👍' });
    await c('remove_reaction', { targetType: 'comment', targetId: commentId, emoji: '👍' });
    assert.equal(one<{ n: number }>(s.db, 'SELECT count(*) AS n FROM reactions')!.n, 0);
    await c('move_thread', { threadId: thread, channelId: s.other });
    assert.equal(one<{ channel_id: number }>(s.db, 'SELECT channel_id FROM threads WHERE id = ?', thread)!.channel_id, s.other);
    assert.equal((await c('mark_channel_read', { channelId: s.other })).ok, true);
    assert.equal((await c('mark_all_read', { workspaceId: s.ws })).ok, true);
    assert.equal((await c('mark_all_done', { workspaceId: s.ws })).ok, true);
    assert.equal((await c('delete_comment', { commentId })).deleted, true);
    assert.equal(one<{ deleted: number }>(s.db, 'SELECT deleted FROM comments WHERE id = ?', commentId)!.deleted, 1);
  } finally {
    s.t.cleanup();
  }
});

test('the bulk tools mark and move several threads at once, behind their route scopes', async () => {
  const s = await setup();
  try {
    const inbox = await names(s.app, s.mint(['inbox:write']));
    assert.ok(inbox.includes('bulk_update_inbox') && !inbox.includes('bulk_move_threads'), 'bulk marks need inbox:write');
    const threads = await names(s.app, s.mint(['threads:write']));
    assert.ok(threads.includes('bulk_move_threads') && !threads.includes('bulk_update_inbox'), 'bulk moves need threads:write');
    const tok = s.mint(PERSON);
    const a = (await newThread(s.admin, s.main)).id;
    const b = (await newThread(s.admin, s.main)).id;
    const marked = await call(s.app, tok, 'bulk_update_inbox', { workspaceId: s.ws, threadIds: [a, b], action: 'done' });
    assert.equal(marked.isError, undefined, JSON.stringify(marked.structuredContent));
    assert.equal(marked.structuredContent.count, 2);
    assert.equal(state(s.db, a, s.me).done, 1);
    assert.equal(state(s.db, b, s.me).done, 1);
    const moved = await call(s.app, tok, 'bulk_move_threads', { threadIds: [a, b], channelId: s.other });
    assert.equal(moved.isError, undefined, JSON.stringify(moved.structuredContent));
    assert.equal(moved.structuredContent.count, 2);
    for (const id of [a, b]) assert.equal(one<{ channel_id: number }>(s.db, 'SELECT channel_id FROM threads WHERE id = ?', id)!.channel_id, s.other);
  } finally {
    s.t.cleanup();
  }
});

test('every conversation tool runs through its route', async () => {
  const s = await setup();
  try {
    const tok = s.mint(PERSON);
    const c = async (name: string, args: Record<string, unknown>) => {
      const r = await call(s.app, tok, name, args);
      assert.equal(r.isError, undefined, `${name}: ${JSON.stringify(r.structuredContent)}`);
      return r.structuredContent;
    };
    const third = await inviteUser(s.t as any, s.admin, s.ws, 'cy@example.com');
    const conv = (await c('start_conversation', { workspaceId: s.ws, userIds: [s.bo.user.id], title: 'Plans' })).conversation as any;
    assert.equal((await c('get_conversation', { conversationId: conv.id })).conversation.title, 'Plans');
    assert.deepEqual(((await c('list_conversations', { workspaceId: s.ws })).data as any[]).map((x) => x.id), [conv.id]);
    assert.equal((await c('rename_conversation', { conversationId: conv.id, title: 'Roadmap' })).conversation.title, 'Roadmap');
    assert.ok((await c('add_participants', { conversationId: conv.id, userIds: [third.user.id] })).conversation.userIds.includes(third.user.id));
    assert.equal((await c('remove_participant', { conversationId: conv.id, userId: third.user.id })).ok, true);
    const msg = (await c('send_message', { conversationId: conv.id, content: 'hello' })).message as any;
    assert.equal((await c('edit_message', { messageId: msg.id, content: 'hello again' })).message.content, 'hello again');
    await c('mark_conversation_unread', { conversationId: conv.id });
    assert.equal((await c('get_conversation', { conversationId: conv.id })).conversation.unread, true);
    await c('mark_conversation_read', { conversationId: conv.id });
    assert.equal((await c('get_conversation', { conversationId: conv.id })).conversation.unread, false);
    assert.equal((await c('archive_conversation', { conversationId: conv.id })).conversation.archived, true);
    assert.equal((await c('unarchive_conversation', { conversationId: conv.id })).conversation.archived, false);
    await c('mute_conversation', { conversationId: conv.id, minutes: 60 });
    assert.ok(((await c('get_conversation', { conversationId: conv.id })).conversation.mutedUntil as number) > now() + 3000);
    await c('unmute_conversation', { conversationId: conv.id });
    assert.equal((await c('get_conversation', { conversationId: conv.id })).conversation.mutedUntil, null);
    assert.equal((await c('mark_all_conversations_read', { workspaceId: s.ws })).ok, true);
    assert.equal((await c('delete_message', { messageId: msg.id })).ok, true);
    assert.equal(one<{ deleted: number }>(s.db, 'SELECT deleted FROM conversation_messages WHERE id = ?', msg.id)!.deleted, 1);
  } finally {
    s.t.cleanup();
  }
});

test('channel, people and profile tools run through their routes', async () => {
  const s = await setup();
  try {
    const tok = s.mint(PERSON);
    const c = async (name: string, args: Record<string, unknown>) => {
      const r = await call(s.app, tok, name, args);
      assert.equal(r.isError, undefined, `${name}: ${JSON.stringify(r.structuredContent)}`);
      return r.structuredContent;
    };
    const open = (await s.bo.client.post(`/workspaces/${s.ws}/channels`, { name: 'Bo public', userIds: [] })).json.channel.id as number;
    assert.equal((await c('join_channel', { channelId: open })).channel.isMember, true);
    await c('mute_channel', { channelId: open, minutes: 10 });
    assert.ok(((await c('mute_channel', { channelId: open, minutes: 10 })).channel.mutedUntil as number) > now());
    assert.equal((await c('unmute_channel', { channelId: open })).channel.mutedUntil, null);
    assert.equal((await c('leave_channel', { channelId: open })).channel.isMember, false);
    const people = await c('list_users', { workspaceId: s.ws });
    assert.equal(people.object, 'list');
    assert.deepEqual((people.data as any[]).map((u) => u.name), ['Ada Admin', 'bo']);
    const page1 = await c('list_users', { workspaceId: s.ws, limit: 1 });
    const page2 = await c('list_users', { workspaceId: s.ws, limit: 1, cursor: page1.nextCursor });
    assert.deepEqual([...(page1.data as any[]), ...(page2.data as any[])].map((u) => u.name), ['Ada Admin', 'bo'], 'paged by name');
    await s.admin.post(`/workspaces/${s.ws}/groups`, { name: 'Design', userIds: [s.bo.user.id] });
    assert.deepEqual(((await c('list_groups', { workspaceId: s.ws })).data as any[]).map((g) => g.name), ['Design']);
    const me = await c('get_me', {});
    assert.equal(me.user.object, 'user');
    assert.equal(me.user.id, s.me);
    assert.deepEqual((me.workspaces as any[]).map((w) => w.id), [s.ws]);
    const until = now() + 3600;
    assert.equal((await c('snooze', { until })).user.snoozeUntil, until);
    assert.equal((await c('clear_snooze', {})).user.snoozeUntil, null);
    assert.ok((await c('set_away', { type: 'vacation' })).user.away);
    assert.equal((await c('clear_away', {})).user.away ?? null, null);
    const up = await s.admin.req('POST', '/files', fileForm('hello', 'notes.txt', 'text/plain', s.ws));
    assert.equal(up.status, 201);
    const f = await c('get_file', { fileId: up.json.fileId });
    assert.equal(f.object, 'file');
    assert.equal(f.fileName, 'notes.txt');
    assert.equal(f.size, 5);
  } finally {
    s.t.cleanup();
  }
});

test('each tool family refuses what the route refuses, as an isError result carrying the problem', async () => {
  const s = await setup();
  try {
    const ada = s.mint(PERSON);
    const bo = s.t.mint(s.bo.user.id, { kind: 'pat', scopes: PERSON, resources: ['mcp'] });
    const denied = async (token: string, name: string, args: Record<string, unknown>, status: number) => {
      const r = await call(s.app, token, name, args);
      assert.equal(r.isError, true, `${name} is refused`);
      assert.equal(r.structuredContent.status, status, `${name}: ${JSON.stringify(r.structuredContent)}`);
      assert.match(r.structuredContent.type, /\/problems\/[a-z-]+$/, 'a problem type');
    };
    // Threads and comments: only the author edits or deletes a comment.
    const thread = (await newThread(s.admin, s.main)).id;
    const comment = (await call(s.app, ada, 'post_comment', { threadId: thread, content: 'mine' })).structuredContent.id as number;
    await denied(bo, 'edit_comment', { commentId: comment, content: 'not yours' }, 403);
    await denied(bo, 'delete_comment', { commentId: comment }, 403);
    assert.equal(one<{ content: string }>(s.db, 'SELECT content FROM comments WHERE id = ?', comment)!.content, 'mine');
    // A channel-limited credential can't mark a thread elsewhere.
    const fenced = s.mint(PERSON, { channelIds: [s.other] });
    await denied(fenced, 'mark_done', { threadId: thread }, 404);
    // Conversations: only the creator or an admin removes someone else.
    const conv = (await call(s.app, ada, 'start_conversation', { workspaceId: s.ws, userIds: [s.bo.user.id], title: 'Ops' })).structuredContent.conversation.id as number;
    await denied(bo, 'remove_participant', { conversationId: conv, userId: s.me }, 403);
    const third = await inviteUser(s.t as any, s.admin, s.ws, 'cy@example.com');
    const cy = s.t.mint(third.user.id, { kind: 'pat', scopes: PERSON, resources: ['mcp'] });
    await denied(cy, 'get_conversation', { conversationId: conv }, 404);
    // Channels: a private channel you're not in doesn't exist for you.
    const secret = await s.channel('Secret', { public: false });
    await denied(bo, 'join_channel', { channelId: secret }, 404);
    // People and files: a file you can't read doesn't exist for you; snooze needs a future time.
    const up = await s.admin.req('POST', '/files', fileForm('hi', 'a.txt', 'text/plain', s.ws));
    await denied(bo, 'get_file', { fileId: up.json.fileId }, 404);
    await denied(ada, 'snooze', { until: now() - 60 }, 400);
    // A missing scope is a step-up challenge before the route runs.
    const readOnly = s.mint(['threads:read', 'users:read']);
    const step = await rpc(s.app, readOnly, 'tools/call', { name: 'mark_all_read', arguments: { workspaceId: s.ws } });
    assert.equal(step.status, 403);
  } finally {
    s.t.cleanup();
  }
});

test('a destructive tool asks for confirmation when the client can show a form; the answer is UX only', async () => {
  const s = await setup();
  try {
    const ada = s.mint(PERSON);
    const caps = { elicitation: {} };
    const thread = (await newThread(s.admin, s.main)).id;
    const post = async () => (await call(s.app, ada, 'post_comment', { threadId: thread, content: 'x' })).structuredContent.id as number;
    const alive = (id: number) => one<{ deleted: number }>(s.db, 'SELECT deleted FROM comments WHERE id = ?', id)!.deleted === 0;
    const first = await post();
    const asked = await call(s.app, ada, 'delete_comment', { commentId: first }, { caps });
    assert.equal(asked.resultType, 'input_required');
    assert.equal(asked.inputRequests.confirm.method, 'elicitation/create');
    assert.match(asked.inputRequests.confirm.params.message, /Delete this comment/);
    assert.ok(alive(first), 'nothing deleted before the answer');
    const declined = await call(s.app, ada, 'delete_comment', { commentId: first }, { caps, inputResponses: { confirm: { action: 'decline' } } });
    assert.equal(declined.structuredContent.status, 'cancelled');
    assert.ok(alive(first), 'a declined confirmation deletes nothing');
    const accepted = await call(s.app, ada, 'delete_comment', { commentId: first }, { caps, inputResponses: { confirm: { action: 'accept', content: { confirm: true } } } });
    assert.equal(accepted.isError, undefined);
    assert.ok(!alive(first), 'an accepted confirmation deletes');
    // A forged acceptance gets the route's own answer: Bo still can't delete Ada's comment.
    const second = await post();
    const bo = s.t.mint(s.bo.user.id, { kind: 'pat', scopes: PERSON, resources: ['mcp'] });
    const forged = await call(s.app, bo, 'delete_comment', { commentId: second }, { caps, inputResponses: { confirm: { action: 'accept', content: { confirm: true } } } });
    assert.equal(forged.isError, true);
    assert.ok(alive(second));
    // Without the capability, the tool runs as the route decides.
    assert.equal((await call(s.app, ada, 'delete_comment', { commentId: second })).isError, undefined);
    assert.ok(!alive(second));
    // Non-destructive tools never ask.
    assert.notEqual((await call(s.app, ada, 'mark_done', { threadId: thread }, { caps })).resultType, 'input_required');
  } finally {
    s.t.cleanup();
  }
});

test('routes moved into the registry keep their shapes for the apps and give scoped tokens the new ones', async () => {
  const s = await setup();
  try {
    const users = await s.admin.get(`/workspaces/${s.ws}/users`);
    assert.ok(Array.isArray(users.json.users), 'a plain session keeps { users }');
    const joined = await s.admin.post(`/channels/${s.main}/join`, {});
    assert.equal(joined.status, 200);
    assert.equal(joined.json.channel.object, undefined, 'a plain session keeps the untagged channel');
    const me = await s.admin.get('/auth/me');
    assert.equal(me.json.user.object, undefined);
    const api = s.t.mint(s.me, { kind: 'pat', scopes: PERSON, resources: ['api'] });
    const res = await s.app.request(`/api/v1/workspaces/${s.ws}/users`, { headers: { authorization: `Bearer ${api}` } });
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as any).object, 'list', 'a scoped token reaches the registry route, not a 403');
  } finally {
    s.t.cleanup();
  }
});
