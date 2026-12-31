import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { issueCredential } from '../auth/credentials.ts';
import { all, one, run } from '../db/db.ts';
import { makeTestApp } from '../testing.ts';
import { comment, inboxIds, mention, newThread, world } from './threads.testkit.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

const blocks = (w: Awaited<ReturnType<typeof world>>) => w.bob.get('/me/blocks');

test('blocks: list, block, unblock, idempotent, never yourself, only people you share a workspace with', async () => {
  const w = await world(t);
  assert.deepEqual((await blocks(w)).json, { data: [] });

  const res = await w.bob.put(`/me/blocks/${w.ids.cara}`);
  assert.equal(res.status, 204);
  assert.equal((await w.bob.put(`/me/blocks/${w.ids.cara}`)).status, 204, 'blocking twice is fine');
  const list = (await blocks(w)).json.data;
  assert.equal(list.length, 1);
  assert.equal(list[0].userId, w.ids.cara);
  assert.equal(list[0].name, 'cara');
  assert.equal(typeof list[0].blockedAt, 'number');
  assert.deepEqual((await w.cara.get('/me/blocks')).json, { data: [] }, 'the block is private to the blocker');

  assert.equal((await w.bob.put(`/me/blocks/${w.ids.bob}`)).status, 400, 'self-block refused');
  assert.equal((await w.bob.put('/me/blocks/99999')).status, 404, 'unknown user');
  assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM user_blocks')!.n, 1);

  assert.equal((await w.bob.del(`/me/blocks/${w.ids.cara}`)).status, 204);
  assert.equal((await w.bob.del(`/me/blocks/${w.ids.cara}`)).status, 204, 'unblocking twice is fine');
  assert.deepEqual((await blocks(w)).json, { data: [] });

  const anon = t.client();
  assert.equal((await anon.get('/me/blocks')).status, 401);
  assert.equal((await anon.put(`/me/blocks/${w.ids.cara}`)).status, 401);
  const reader = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['inbox:read'] }).token;
  const asReader = await t.app.request(`/api/v1/me/blocks/${w.ids.cara}`, { method: 'PUT', headers: { authorization: `Bearer ${reader}` } });
  assert.equal(asReader.status, 403, 'a read-only credential cannot block');
});

test('a block hides the blocked person\'s threads, comments and search hits from the blocker only', async () => {
  const w = await world(t);
  const th = await newThread(w.cara, w.pub, { title: 'Cara plan', content: 'secret sauce banana' });
  const other = await newThread(w.admin, w.pub, { title: 'Admin plan', content: 'banana too' });
  const c = await comment(w.cara, other.id, { content: 'banana comment from cara' });
  const ok = await comment(w.admin, other.id, { content: 'banana comment from admin' });

  const before = (await w.bob.get(`/threads/${th.id}`)).json.thread;
  assert.equal(before.content, 'secret sauce banana');
  await w.bob.put(`/me/blocks/${w.ids.cara}`);

  const hidden = (await w.bob.get(`/threads/${th.id}`)).json.thread;
  assert.equal(hidden.blocked, true);
  assert.equal(hidden.title, '');
  assert.equal(hidden.content, '');
  assert.equal(hidden.creator, w.ids.cara);
  assert.equal(hidden.commentCount, before.commentCount, 'structure is intact');
  const listed = (await w.bob.get(`/channels/${w.pub}/threads`)).json.threads.find((x: any) => x.id === th.id);
  assert.equal(listed.blocked, true);
  assert.ok(!JSON.stringify(listed).includes('secret sauce'));

  const comments = (await w.bob.get(`/threads/${other.id}/comments`)).json.comments;
  const byCara = comments.find((x: any) => x.id === c.id);
  assert.equal(byCara.blocked, true);
  assert.equal(byCara.content, '');
  assert.equal(comments.find((x: any) => x.id === ok.id).content, 'banana comment from admin');
  assert.equal(comments.length, 2, 'the comment keeps its place');

  // Everyone else still sees it.
  assert.equal((await w.admin.get(`/threads/${th.id}`)).json.thread.content, 'secret sauce banana');
  assert.equal((await w.dan.get(`/threads/${other.id}/comments`)).json.comments.find((x: any) => x.id === c.id).content, 'banana comment from cara');

  const hits = (await w.bob.get(`/workspaces/${w.ws}/search?q=banana`)).json.results;
  assert.deepEqual(hits.map((h: any) => h.creator).filter((id: number) => id === w.ids.cara), [], 'search skips the blocked person');
  assert.ok(hits.length >= 2, 'other people\'s hits remain');
  const dan = (await w.dan.get(`/workspaces/${w.ws}/search?q=banana`)).json.results;
  assert.ok(dan.some((h: any) => h.creator === w.ids.cara));

  await w.bob.del(`/me/blocks/${w.ids.cara}`);
  assert.equal((await w.bob.get(`/threads/${th.id}`)).json.thread.content, 'secret sauce banana', 'unblocking restores everything');
});

test('a blocked person cannot reach the blocker through the inbox or notifications', async () => {
  const w = await world(t);
  const th = await newThread(w.admin, w.pub, { title: 'Open thread' });
  await w.bob.put(`/me/blocks/${w.ids.cara}`);
  await comment(w.cara, th.id, { content: `hey ${mention('bob', w.ids.bob)}` });
  assert.ok(!(await inboxIds(w.bob, w.ws)).includes(th.id), 'a mention from a blocked person does not reach the inbox');
  assert.equal((await w.bob.get(`/workspaces/${w.ws}/inbox/mentions`)).json.mentions?.length ?? 0, 0);
  await comment(w.dan, th.id, { content: `hey ${mention('bob', w.ids.bob)}` });
  assert.ok((await inboxIds(w.bob, w.ws)).includes(th.id), 'control: a mention from someone else does');
});

test('direct messages: the blocked person cannot start or write into a 1:1 conversation with the blocker', async () => {
  const w = await world(t);
  const open = await w.cara.post(`/workspaces/${w.ws}/conversations`, { userIds: [w.ids.bob], content: 'hi bob' });
  assert.ok(open.status === 200 || open.status === 201, JSON.stringify(open.json));
  const convId = open.json.conversation.id as number;
  await w.bob.put(`/me/blocks/${w.ids.cara}`);

  const msgs = (await w.bob.get(`/conversations/${convId}/messages`)).json.messages;
  assert.equal(msgs[0].blocked, true);
  assert.equal(msgs[0].content, '');
  assert.equal((await w.cara.get(`/conversations/${convId}/messages`)).json.messages[0].content, 'hi bob', 'the blocked person sees their own message');
  const conv = (await w.bob.get(`/workspaces/${w.ws}/conversations`)).json.conversations.find((x: any) => x.id === convId);
  assert.equal(conv.snippet, '', 'the conversation list does not leak the last message');

  assert.equal((await w.cara.post(`/conversations/${convId}/messages`, { content: 'still there?' })).status, 403);
  assert.equal((await w.cara.post(`/workspaces/${w.ws}/conversations`, { userIds: [w.ids.bob], content: 'hello' })).status, 403);
  assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM conversation_messages WHERE conversation_id = ?', convId)!.n, 1);

  assert.equal((await w.bob.post(`/conversations/${convId}/messages`, { content: 'you can still hear me' })).status, 201, 'the blocker can write');
  const group = await w.cara.post(`/workspaces/${w.ws}/conversations`, { userIds: [w.ids.dan, w.ids.admin], content: 'group chat' });
  assert.ok(group.status === 200 || group.status === 201, 'control: unrelated conversations are unaffected');

  await w.bob.del(`/me/blocks/${w.ids.cara}`);
  assert.equal((await w.cara.post(`/conversations/${convId}/messages`, { content: 'back' })).status, 201, 'unblocking lets them write again');
});

test('a blocked person\'s live events are not delivered to the blocker', async () => {
  const w = await world(t);
  const token = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['events:read', 'threads:read', 'channels:read', 'users:read'] }).token;
  const poll = async (after: string) => {
    const res = await t.app.request(`/api/v1/workspaces/${w.ws}/events${after ? `?after=${after}&types=thread.created` : ''}`, { headers: { authorization: `Bearer ${token}` } });
    return (await res.json()) as any;
  };
  const start = (await poll('')).nextCursor as string;
  await w.bob.put(`/me/blocks/${w.ids.cara}`);
  await newThread(w.cara, w.pub, { title: 'From cara' });
  await newThread(w.admin, w.pub, { title: 'From admin' });
  const events = (await poll(start)).data;
  assert.equal(events.length, 1, JSON.stringify(events.map((e: any) => e.type)));
  assert.equal(events[0].actor.userId, w.ids.admin);
});

test('reports: create for each target, visibility, validation, rate limit', async () => {
  const w = await world(t);
  const th = await newThread(w.cara, w.pub, { title: 'Dubious', content: 'buy my stuff' });
  const c = await comment(w.cara, th.id, { content: 'rude words' });
  const conv = await w.cara.post(`/workspaces/${w.ws}/conversations`, { userIds: [w.ids.bob], content: 'dm abuse' });
  const messageId = (await w.bob.get(`/conversations/${conv.json.conversation.id}/messages`)).json.messages[0].id as number;

  const pushed: unknown[] = [];
  const realtime = t.deps.hub.publish.bind(t.deps.hub);
  t.deps.hub.publish = (ids, event) => { pushed.push(event); realtime(ids, event); };

  for (const [targetType, targetId] of [['thread', th.id], ['comment', c.id], ['message', messageId], ['user', w.ids.cara]] as const) {
    const res = await w.bob.post('/reports', { targetType, targetId, reason: 'harassment', note: 'please look' });
    assert.equal(res.status, 201, `${targetType}: ${JSON.stringify(res.json)}`);
    assert.equal(typeof res.json.id, 'number');
    assert.deepEqual(Object.keys(res.json), ['id']);
  }
  const rows = all<any>(t.db, 'SELECT * FROM content_reports ORDER BY id');
  assert.equal(rows.length, 4);
  assert.equal(rows[0].workspace_id, w.ws);
  assert.equal(rows[0].reporter_id, w.ids.bob);
  assert.equal(rows[0].reason, 'harassment');
  assert.equal(rows[0].note, 'please look');
  assert.match(rows[0].snapshot, /buy my stuff/);
  assert.equal(rows[0].resolved_at, null);

  assert.equal((await w.bob.post('/reports', { targetType: 'thread', targetId: th.id, reason: 'bogus' })).status, 422);
  assert.equal((await w.bob.post('/reports', { targetType: 'thread', targetId: th.id, reason: 'spam', note: 'x'.repeat(1001) })).status, 422);
  assert.equal((await w.bob.post('/reports', { targetType: 'planet', targetId: 1, reason: 'spam' })).status, 422);
  assert.equal((await w.bob.post('/reports', { targetType: 'user', targetId: w.ids.bob, reason: 'spam' })).status, 400, 'not yourself');
  const own = await newThread(w.bob, w.pub, { title: 'Mine' });
  const ownComment = await comment(w.bob, own.id);
  for (const [type, id] of [['thread', own.id], ['comment', ownComment.id]] as const) {
    assert.equal((await w.bob.post('/reports', { targetType: type, targetId: id, reason: 'spam' })).status, 400, `own ${type}`);
  }
  const sys = one<{ id: number }>(t.db, "SELECT id FROM comments WHERE thread_id = ? LIMIT 1", own.id)!;
  t.db.prepare('UPDATE comments SET creator = NULL WHERE id = ?').run(sys.id);
  assert.equal((await w.cara.post('/reports', { targetType: 'comment', targetId: sys.id, reason: 'spam' })).status, 400, 'a post with no author');
  assert.equal((await w.bob.post('/reports', { targetType: 'user', targetId: 99999, reason: 'spam' })).status, 404);
  assert.equal((await w.bob.post('/reports', { targetType: 'thread', targetId: 99999, reason: 'spam' })).status, 404);
  assert.equal((await t.client().post('/reports', { targetType: 'thread', targetId: th.id, reason: 'spam' })).status, 401);

  const secret = await newThread(w.admin, w.priv, { title: 'Hidden from cara' });
  assert.equal((await w.cara.post('/reports', { targetType: 'thread', targetId: secret.id, reason: 'spam' })).status, 404, 'you must be able to see what you report');
  assert.equal((await w.guest.post('/reports', { targetType: 'thread', targetId: th.id, reason: 'spam' })).status, 404);
  assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM content_reports')!.n, 4, 'refused reports leave nothing behind');

  const dan = w.dan;
  let last = 0;
  for (let i = 0; i < 12; i++) last = (await dan.post('/reports', { targetType: 'user', targetId: w.ids.cara, reason: 'spam' })).status;
  assert.equal(last, 429, 'reporting is rate limited');
});

test('a report reaches the admins as a notification, and by a content-free email only when HIDOKI_REPORTS_EMAIL is set', async () => {
  const w = await world(t);
  const th = await newThread(w.cara, w.pub, { title: 'Dubious title', content: 'private excerpt text' });
  const mailsBefore = t.mails.length;
  const sent: any[] = [];
  const realtime = t.deps.hub.publish.bind(t.deps.hub);
  t.deps.hub.publish = (ids, event) => { sent.push({ ids: [...ids], event }); realtime(ids, event); };

  t.deps.mailer.enabled = true;
  assert.equal((await w.bob.post('/reports', { targetType: 'thread', targetId: th.id, reason: 'spam', note: 'secret note' })).status, 201);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(t.mails.length, mailsBefore, 'no reports address configured: nothing is emailed');

  t.deps.config.reportsEmail = 'moderation@example.org';
  assert.equal((await w.bob.post('/reports', { targetType: 'thread', targetId: th.id, reason: 'other', note: 'secret note' })).status, 201);
  await new Promise((r) => setTimeout(r, 20));
  const mail = t.mails.slice(mailsBefore);
  assert.equal(mail.length, 1);
  assert.equal(mail[0]!.to, 'moderation@example.org');
  const all = mail[0]!.subject + '\n' + mail[0]!.text;
  for (const leak of ['secret note', 'private excerpt', 'Dubious title', 'cara', 'bob']) assert.ok(!all.includes(leak), `the email leaks ${leak}`);
  assert.match(mail[0]!.text, /other/);
  assert.match(mail[0]!.text, /thread/);
  assert.match(mail[0]!.text, new RegExp(`/w/${w.ws}/settings/reports`));

  assert.ok(sent.some((s) => s.ids.includes(w.ids.admin)), 'the admin was notified through the notification path');
  assert.ok(!sent.some((s) => s.ids.includes(w.ids.cara)), 'the reported person was not');
});

test('admins list and resolve reports; members cannot; other workspaces cannot', async () => {
  const w = await world(t);
  const th = await newThread(w.cara, w.pub, { title: 'Dubious', content: 'spam spam' });
  const id = (await w.bob.post('/reports', { targetType: 'thread', targetId: th.id, reason: 'spam', note: 'ads' })).json.id as number;

  assert.equal((await w.bob.get(`/workspaces/${w.ws}/reports`)).status, 403, 'members are refused');
  assert.equal((await w.bob.post(`/workspaces/${w.ws}/reports/${id}/resolve`)).status, 403);
  assert.equal((await t.client().get(`/workspaces/${w.ws}/reports`)).status, 401);

  const open = (await w.admin.get(`/workspaces/${w.ws}/reports`)).json.data;
  assert.equal(open.length, 1);
  assert.equal(open[0].id, id);
  assert.equal(open[0].targetType, 'thread');
  assert.equal(open[0].reason, 'spam');
  assert.equal(open[0].note, 'ads');
  assert.equal(open[0].reporter.id, w.ids.bob);
  assert.equal(open[0].author.id, w.ids.cara);
  assert.equal(open[0].threadId, th.id);
  assert.match(open[0].excerpt, /spam spam/);
  assert.equal(open[0].resolvedAt, null);

  const done = await w.admin.post(`/workspaces/${w.ws}/reports/${id}/resolve`);
  assert.equal(done.status, 200);
  assert.equal(done.json.resolvedBy, w.ids.admin);
  assert.equal(typeof done.json.resolvedAt, 'number');
  assert.deepEqual((await w.admin.get(`/workspaces/${w.ws}/reports`)).json.data, []);
  assert.equal((await w.admin.get(`/workspaces/${w.ws}/reports?status=resolved`)).json.data.length, 1);
  assert.equal((await w.admin.get(`/workspaces/${w.ws}/reports?status=all`)).json.data.length, 1);
  assert.equal((await w.admin.post(`/workspaces/${w.ws}/reports/99999/resolve`)).status, 404);
});

test('event polling hides a blocked person\'s message even when someone else reacts to it', async () => {
  const w = await world(t);
  const conv = (await w.cara.post(`/workspaces/${w.ws}/conversations`, { userIds: [w.ids.bob, w.ids.admin], content: 'hi' })).json;
  const convId = conv.conversation?.id ?? conv.id;
  const msg = (await w.cara.post(`/conversations/${convId}/messages`, { content: 'BLOCKED-DM-TEXT' })).json.message;
  await w.bob.put(`/me/blocks/${w.ids.cara}`);
  const head = (await w.bob.get(`/workspaces/${w.ws}/events`)).json.nextCursor;
  assert.ok((await w.admin.post('/reactions', { targetType: 'message', targetId: msg.id, emoji: '👍' })).status < 300);
  const ev = (await w.bob.get(`/workspaces/${w.ws}/events?after=${head}`)).json;
  assert.ok(!JSON.stringify(ev).includes('BLOCKED-DM-TEXT'));
});

test('event polling keeps a thread.updated for a blocked person\'s thread but strips its content', async () => {
  const w = await world(t);
  const th = await newThread(w.cara, w.pub, { title: 'CARA-TITLE', content: 'CARA-BODY' });
  await w.bob.put(`/me/blocks/${w.ids.cara}`);
  const head = (await w.bob.get(`/workspaces/${w.ws}/events`)).json.nextCursor;
  assert.ok((await w.admin.post('/reactions', { targetType: 'thread', targetId: th.id, emoji: '👍' })).status < 300);
  const raw = JSON.stringify((await w.bob.get(`/workspaces/${w.ws}/events?after=${head}`)).json);
  assert.ok(!raw.includes('CARA-BODY') && !raw.includes('CARA-TITLE'), raw);
});

test('blocking is not written to the workspace audit log, even with a workspace-scoped token', async () => {
  const w = await world(t);
  const tok = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['inbox:write'], workspaceId: w.ws }).token;
  const r = await t.app.request(`/api/v1/me/blocks/${w.ids.cara}`, { method: 'PUT', headers: { authorization: `Bearer ${tok}` } });
  assert.equal(r.status, 204);
  assert.equal((await w.bob.del(`/me/blocks/${w.ids.cara}`)).status, 204);
  assert.equal(one<{ n: number }>(t.db, "SELECT count(*) AS n FROM audit_log WHERE operation_id IN ('blockUser', 'unblockUser') AND workspace_id IS NOT NULL")!.n, 0);
});

test('unblocking is logged only when it removes a block', async () => {
  const w = await world(t);
  const logged = () => all<{ id: number }>(t.db, "SELECT target_id AS id FROM audit_log WHERE operation_id = 'unblockUser'").map((r) => r.id);
  assert.equal((await w.bob.del('/me/blocks/987654321')).status, 204);
  assert.deepEqual(logged(), []);
  await w.bob.put(`/me/blocks/${w.ids.cara}`);
  assert.equal((await w.bob.del(`/me/blocks/${w.ids.cara}`)).status, 204);
  assert.deepEqual(logged(), [w.ids.cara]);
});

test('group conversations can still include someone who blocked the creator', async () => {
  const w = await world(t);
  await w.bob.put(`/me/blocks/${w.ids.cara}`);
  assert.equal((await w.cara.post(`/workspaces/${w.ws}/conversations`, { userIds: [w.ids.bob, w.ids.admin], content: 'group' })).status, 201);
  assert.equal((await w.cara.post(`/workspaces/${w.ws}/conversations`, { userIds: [w.ids.bob], content: 'dm' })).status, 403);
});

test('the report notification links to the settings pane', async () => {
  const w = await world(t);
  const th = await newThread(w.cara, w.pub, { title: 'x', content: 'y' });
  const sent: any[] = [];
  const realtime = t.deps.hub.publish.bind(t.deps.hub);
  t.deps.hub.publish = (ids, event) => { sent.push(event); realtime(ids, event); };
  await w.bob.post('/reports', { targetType: 'thread', targetId: th.id, reason: 'spam' });
  await new Promise((r) => setTimeout(r, 20));
  const raw = JSON.stringify(sent);
  assert.ok(raw.includes('/settings/reports'), raw);
  assert.ok(!raw.includes('/admin/reports'), raw);
});

test('a person report can name the workspace, and must name one both people are in', async () => {
  const w = await world(t);
  run(t.db, "INSERT INTO workspaces (id, name, created_at) VALUES (900, 'Second', 0)");
  for (const id of [w.ids.bob, w.ids.cara]) run(t.db, "INSERT INTO workspace_users (workspace_id, user_id, role, joined_at) VALUES (900, ?, 'USER', 0)", id);
  const r = await w.bob.post('/reports', { targetType: 'user', targetId: w.ids.cara, reason: 'spam', workspaceId: 900 });
  assert.equal(r.status, 201);
  assert.equal(one<{ w: number }>(t.db, 'SELECT workspace_id AS w FROM content_reports WHERE id = ?', r.json.id)!.w, 900);
  assert.equal((await w.bob.post('/reports', { targetType: 'user', targetId: w.ids.cara, reason: 'spam', workspaceId: 987654 })).status, 404);
  const tok = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['inbox:write'], workspaceId: 900 }).token;
  const scoped = await t.app.request('/api/v1/reports', { method: 'POST', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, body: JSON.stringify({ targetType: 'user', targetId: w.ids.cara, reason: 'spam', workspaceId: 900 }) });
  assert.equal(scoped.status, 201);
});

test('reporting a post needs the read scope and stays inside a channel-limited credential', async () => {
  const w = await world(t);
  const th = await newThread(w.cara, w.pub, { title: 'x', content: 'y' });
  const post = (tok: string) => t.app.request('/api/v1/reports', { method: 'POST', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, body: JSON.stringify({ targetType: 'thread', targetId: th.id, reason: 'spam' }) });
  const noRead = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['inbox:write'] }).token;
  assert.equal((await post(noRead)).status, 403);
  const fenced = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['inbox:write', 'threads:read'], channelIds: [w.priv] }).token;
  assert.equal((await post(fenced)).status, 404);
  const ok = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['inbox:write', 'threads:read'], channelIds: [w.pub] }).token;
  assert.equal((await post(ok)).status, 201);
});
