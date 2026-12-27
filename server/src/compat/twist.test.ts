import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { makeTestApp } from '../testing.ts';
import { seed as seedKit, v3 as v3Kit } from './twist.testkit.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp({ twistCompat: true })));
afterEach(() => t.cleanup());

const seed = () => seedKit(t);
const v3 = (method: string, path: string, o: Parameters<typeof v3Kit>[3] = {}) => v3Kit(t, method, path, o);

test('the adapter is absent unless enabled', async () => {
  t.cleanup();
  t = makeTestApp();
  const res = await t.app.request('/api/v3/users/get_session_user');
  assert.equal(res.status, 404);
});

test('requires a bearer token and reports errors in the wire format', async () => {
  const s = await seed();
  const anon = await v3('GET', 'workspaces/get');
  assert.equal(anon.status, 401);
  assert.equal(anon.json.error_code, 401);
  assert.equal(typeof anon.json.error_string, 'string');
  const missing = await v3('GET', 'threads/getone?id=999', { token: s.adminToken });
  assert.equal(missing.status, 404);
  const noParam = await v3('GET', 'channels/getone', { token: s.adminToken });
  assert.equal(noParam.status, 400);
});

test('session user, workspaces, members and channels use snake_case and *_ts', async () => {
  const s = await seed();
  const me = await v3('GET', 'users/get_session_user', { token: s.adminToken });
  assert.equal(me.json.id, s.ada);
  assert.equal(me.json.short_name, 'Ada');
  assert.equal(me.json.default_workspace, s.ws);
  const ws = await v3('GET', 'workspaces/get', { token: s.adminToken });
  assert.equal(ws.json[0].id, s.ws);
  assert.equal(typeof ws.json[0].created_ts, 'number');
  const users = await v3('GET', 'workspace_users/get?id=' + s.ws, { token: s.adminToken });
  assert.deepEqual(users.json.map((u: any) => u.user_type).sort(), ['ADMIN', 'USER']);
  const one = await v3('GET', `workspace_users/getone?id=${s.ws}&user_id=${s.bob}`, { token: s.adminToken });
  assert.equal(one.json.id, s.bob);
  const channels = await v3('GET', 'channels/get?workspace_id=' + s.ws, { token: s.adminToken });
  assert.ok(channels.json.some((c: any) => c.id === s.channel.id && c.workspace_id === s.ws && typeof c.created_ts === 'number'));
});

test('threads and comments: form and JSON bodies, mentions converted both ways', async () => {
  const s = await seed();
  const created = await v3('POST', 'threads/add', {
    token: s.adminToken,
    form: { channel_id: String(s.channel.id), title: 'Hello', content: `Hi [Bob](twist-mention://${s.bob})`, recipients: JSON.stringify([s.bob]) },
  });
  assert.equal(created.status, 200);
  assert.equal(created.json.content, `Hi [Bob](twist-mention://${s.bob})`);
  assert.deepEqual(created.json.direct_mentions, [s.bob]);
  const row = t.db.prepare('SELECT content, recipients FROM threads WHERE id = ?').get(created.json.id) as any;
  assert.equal(row.content, `Hi [Bob](mention://user/${s.bob})`);
  assert.deepEqual(JSON.parse(row.recipients), [s.bob]);

  const reply = await v3('POST', 'comments/add', { token: s.bobToken, json: { thread_id: created.json.id, content: 'reply', recipients: [s.ada] } });
  assert.equal(reply.json.thread_id, created.json.id);
  assert.equal(reply.json.obj_index, 1);
  assert.equal(typeof reply.json.posted_ts, 'number');

  const got = await v3('GET', `comments/getone?id=${reply.json.id}`, { token: s.adminToken });
  assert.equal(got.json.comment.content, 'reply');
  const list = await v3('GET', 'comments/get?thread_id=' + created.json.id, { token: s.adminToken });
  assert.deepEqual(list.json.map((c: any) => c.id), [reply.json.id]);

  const threads = await v3('GET', `threads/get?workspace_id=${s.ws}`, { token: s.adminToken });
  assert.equal(threads.json[0].id, created.json.id);
  assert.equal(threads.json[0].comment_count, 1);
  assert.equal(typeof threads.json[0].last_updated_ts, 'number');

  const closed = await v3('POST', 'comments/add', { token: s.adminToken, json: { thread_id: created.json.id, content: 'done', thread_action: 'close' } });
  assert.equal(closed.status, 200);
  assert.equal((await v3('GET', 'threads/getone?id=' + created.json.id, { token: s.adminToken })).json.closed, true);

  const removed = await v3('POST', 'threads/remove', { token: s.adminToken, form: { id: String(created.json.id) } });
  assert.equal(removed.status, 200);
  assert.equal((await v3('GET', 'threads/getone?id=' + created.json.id, { token: s.adminToken })).status, 404);
});

test('the notify audience magic group ids map to notifyAudience', async () => {
  const s = await seed();
  const th = (await v3('POST', 'threads/add', { token: s.adminToken, json: { channel_id: s.channel.id, title: 'T', content: 'c' } })).json;
  await v3('POST', 'comments/add', { token: s.adminToken, json: { thread_id: th.id, content: 'to channel', groups: [1] } });
  const inbox = await v3('GET', 'inbox/get?workspace_id=' + s.ws, { token: s.bobToken });
  assert.ok(inbox.json.some((x: any) => x.id === th.id), 'channel members are notified');
});

test('inbox, archive, reactions and search', async () => {
  const s = await seed();
  const th = (await v3('POST', 'threads/add', { token: s.adminToken, json: { channel_id: s.channel.id, title: 'Findable title', content: 'body', recipients: [s.bob] } })).json;
  const inbox = await v3('GET', 'inbox/get?workspace_id=' + s.ws, { token: s.bobToken });
  assert.equal(inbox.json[0].id, th.id);
  assert.equal(inbox.json[0].in_inbox, true);
  await v3('POST', 'inbox/archive', { token: s.bobToken, form: { id: String(th.id) } });
  assert.equal((await v3('GET', 'inbox/get?workspace_id=' + s.ws, { token: s.bobToken })).json.length, 0);
  const archived = await v3('GET', `inbox/get?workspace_id=${s.ws}&archive_filter=archived`, { token: s.bobToken });
  assert.equal(archived.json[0].is_archived, true);
  await v3('POST', 'inbox/unarchive', { token: s.bobToken, json: { id: th.id } });
  assert.equal((await v3('GET', 'inbox/get_count?workspace_id=' + s.ws, { token: s.bobToken })).json.data, 1);

  await v3('POST', 'reactions/add', { token: s.bobToken, json: { thread_id: th.id, reaction: '👍' } });
  assert.deepEqual((await v3('POST', 'reactions/get', { token: s.bobToken, json: { thread_id: th.id } })).json, { '👍': [s.bob] });
  await v3('POST', 'reactions/remove', { token: s.bobToken, json: { thread_id: th.id, reaction: '👍' } });
  assert.deepEqual((await v3('POST', 'reactions/get', { token: s.bobToken, json: { thread_id: th.id } })).json, {});

  const found = await v3('GET', `search?workspace_id=${s.ws}&query=Findable`, { token: s.adminToken });
  assert.equal(found.json.items[0].type, 'thread');
  assert.equal(found.json.items[0].thread_id, th.id);
  assert.equal(found.json.has_more, false);
});

test('conversations and messages', async () => {
  const s = await seed();
  const conv = await v3('POST', 'conversations/get_or_create', { token: s.adminToken, form: { workspace_id: String(s.ws), user_ids: '[' + s.bob + ']' } });
  assert.deepEqual(conv.json.user_ids.sort(), [s.ada, s.bob].sort());
  const again = await v3('POST', 'conversations/get_or_create', { token: s.bobToken, json: { workspace_id: s.ws, user_ids: [s.ada] } });
  assert.equal(again.json.id, conv.json.id);
  const msg = await v3('POST', 'conversation_messages/add', { token: s.adminToken, json: { conversation_id: conv.json.id, content: `hey [Bob](twist-mention://${s.bob})` } });
  assert.equal(msg.json.conversation_id, conv.json.id);
  assert.equal(msg.json.content, `hey [Bob](twist-mention://${s.bob})`);
  const one = await v3('GET', 'conversation_messages/getone?id=' + msg.json.id, { token: s.bobToken });
  assert.equal(one.json.id, msg.json.id);
  const edited = await v3('POST', 'conversation_messages/update', { token: s.adminToken, json: { id: msg.json.id, content: 'edited' } });
  assert.equal(edited.json.content, 'edited');
  const unread = await v3('GET', 'conversations/get_unread?workspace_id=' + s.ws, { token: s.bobToken });
  assert.equal(unread.json[0].conversation_id, conv.json.id);
  await v3('POST', 'conversation_messages/remove', { token: s.adminToken, json: { id: msg.json.id } });
  assert.equal((await v3('GET', 'conversation_messages/get?conversation_id=' + conv.json.id, { token: s.adminToken })).json.length, 0);
});

test('batch runs several requests and returns code, headers and body per request', async () => {
  const s = await seed();
  const requests = [
    { method: 'GET', url: `http://localhost/api/v3/channels/getone?id=${s.channel.id}` },
    { method: 'GET', url: 'http://localhost/api/v3/threads/getone?id=9999' },
  ];
  const res = await v3('POST', 'batch', { token: s.adminToken, form: { requests: JSON.stringify(requests), parallel: 'true' } });
  assert.equal(res.json.length, 2);
  assert.equal(res.json[0].code, 200);
  assert.equal(JSON.parse(res.json[0].body).id, s.channel.id);
  assert.equal(res.json[1].code, 404);
  const anon = await v3('POST', 'batch', { form: { requests: JSON.stringify(requests) } });
  assert.deepEqual(JSON.parse(anon.json[0].body).error_code, 401);
});

test('batch rejects nested batch requests and more than 25 sub-requests', async () => {
  const s = await seed();
  const mk = (url: string) => ({ method: 'POST', url });
  const requests = [
    mk('http://localhost/api/v3/batch'),
    mk('http://localhost/api/v4/batch/'),
    mk('http://localhost/api/v3/%62atch'),
    mk('http://localhost/api/v3/x/../BATCH'),
    { method: 'GET', url: `http://localhost/api/v3/channels/getone?id=${s.channel.id}` },
  ];
  const res = await v3('POST', 'batch', { token: s.adminToken, form: { requests: JSON.stringify(requests), parallel: 'true' } });
  assert.deepEqual(res.json.map((r: any) => r.code), [400, 400, 400, 400, 200]);
  assert.match(JSON.parse(res.json[0].body).error_string, /Nested/);
  const many = Array.from({ length: 26 }, () => ({ method: 'GET', url: 'http://localhost/api/v3/workspaces/get' }));
  const tooMany = await v3('POST', 'batch', { token: s.adminToken, form: { requests: JSON.stringify(many) } });
  assert.equal(tooMany.status, 400);
});

test('integration_incoming/post_data posts through an incoming webhook', async () => {
  const s = await seed();
  const hook = await t.client();
  hook.bearer = s.adminToken;
  const created = await hook.post(`/workspaces/${s.ws}/webhooks/incoming`, { name: 'Deploys', channelId: s.channel.id });
  const token = (created.json.url as string).split('/hooks/')[1];
  const posted = await v3('POST', `integration_incoming/post_data?install_id=1&install_token=${token}`, { form: { title: 'Deployed', content: 'build ok' } });
  assert.equal(posted.status, 200);
  const threads = await v3('GET', `threads/get?workspace_id=${s.ws}&channel_id=${s.channel.id}`, { token: s.adminToken });
  assert.equal(threads.json[0].title, 'Deployed');
  assert.equal(threads.json[0].creator_name, 'Deploys');
  assert.equal((await v3('POST', 'integration_incoming/post_data', { form: { content: 'x' } })).status, 400);
});
