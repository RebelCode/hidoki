import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueCredential } from '../auth/credentials.ts';
import { all, one, run } from '../db/db.ts';
import { comment, newThread, world as threadWorld } from '../routes/threads.testkit.ts';
import { configureWebhooks, createWebhookWorker, type SendRequest } from '../services/webhook-delivery.ts';
import { makeTestApp, type Client } from '../testing.ts';
import { v3 } from './twist.testkit.ts';

const URL_A = 'https://hooks.example.com/a';
const URL_B = 'https://hooks.example.com/b';
const SCOPES = ['agents:admin', 'events:read', 'threads:read', 'messages:read'];

async function world() {
  const t = makeTestApp({ twistCompat: true });
  configureWebhooks(t.db, { lookup: async (host) => [{ address: host.startsWith('inside') ? '10.0.0.7' : '93.184.215.14', family: 4 }] });
  const w = await threadWorld(t);
  const sent: SendRequest[] = [];
  const worker = createWebhookWorker(t.deps, { send: async (req) => (sent.push(req), { status: 200, headers: {} }) });
  const pat = (userId: number, over: { scopes?: string[]; channelIds?: number[]; workspaceId?: number } = {}) =>
    issueCredential(t.db, { userId, kind: 'pat', scopes: SCOPES, ...over });
  const bob = pat(w.ids.bob);
  const subscribe = (event: string, form: Record<string, string | number> = {}, token = bob.token) =>
    v3(t, 'POST', 'hooks/subscribe', { token, form: { target_url: URL_A, event, ...form } as Record<string, string> });
  const unsubscribe = (form: Record<string, string | number> = {}, token = bob.token) =>
    v3(t, 'POST', 'hooks/unsubscribe', { token, form: { target_url: URL_A, ...form } as Record<string, string> });
  const subscribed = async (event: string, form: Record<string, string | number> = {}, token = bob.token) => {
    const res = await subscribe(event, form, token);
    assert.deepEqual(res, { status: 201, json: 'ok' });
  };
  // What went out since the last call.
  const received = async () => {
    await worker.tick();
    return sent.splice(0).map((r) => ({ url: r.url.href, type: r.headers['content-type'], body: JSON.parse(r.body) as any }));
  };
  const hooks = () => all<{ id: number; owner_user_id: number; status: string; disabled_reason: string | null; types: string }>(t.db,
    "SELECT * FROM webhook_endpoints WHERE kind = 'twist' ORDER BY id");
  const drops = () => all<{ last_error: string }>(t.db, "SELECT last_error FROM webhook_deliveries WHERE status = 'dropped' ORDER BY id").map((d) => d.last_error);
  return { t, w, bob, pat, subscribe, unsubscribe, subscribed, received, hooks, drops };
}
type World = Awaited<ReturnType<typeof world>>;

const using = (fn: (x: World) => Promise<void>) => async () => {
  const x = await world();
  try {
    await fn(x);
  } finally {
    x.t.cleanup();
  }
};

async function dm(x: World, as: Client, userIds: number[]) {
  const res = await as.post(`/workspaces/${x.w.ws}/conversations`, { userIds });
  assert.ok(res.status < 300, JSON.stringify(res.json));
  return res.json.conversation.id as number;
}
const say = async (as: Client, conversationId: number, content: string) => {
  const res = await as.post(`/conversations/${conversationId}/messages`, { content });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json.message.id as number;
};

test('each event posts the object the Twist-compatible API returns, and nothing around it', using(async (x) => {
  const { w, t } = x;
  for (const event of ['thread_added', 'comment_added', 'message_added']) await x.subscribed(event);
  const conversation = await dm(x, w.cara, [w.ids.bob]);
  await x.received();

  const thread = await newThread(w.cara, w.pub, { title: 'Plan', content: `[Bob](mention://user/${w.ids.bob}) see this` });
  const [added, ...rest] = await x.received();
  assert.equal(rest.length, 0);
  assert.equal(added!.url, URL_A);
  assert.equal(added!.type, 'application/json');
  const got = await v3(t, 'GET', 'threads/getone?id=' + thread.id, { token: x.bob.token });
  // The API adds where the thread is in the reader's own inbox.
  const { in_inbox: _a, ...sentThread } = added!.body;
  const { in_inbox: _b, ...readThread } = got.json;
  assert.deepEqual(sentThread, readThread);
  assert.equal(sentThread.content, `[Bob](twist-mention://${w.ids.bob}) see this`);
  assert.equal(sentThread.workspace_id, w.ws);

  const posted = await comment(w.cara, thread.id, { content: 'First' });
  const [commented] = await x.received();
  assert.deepEqual(commented!.body, (await v3(t, 'GET', 'comments/getone?id=' + posted.id, { token: x.bob.token })).json.comment);

  const message = await say(w.cara, conversation, 'Psst');
  const [messaged] = await x.received();
  assert.deepEqual(messaged!.body, (await v3(t, 'GET', 'conversation_messages/getone?id=' + message, { token: x.bob.token })).json);
}));

test('the updated events post the object as it is after the change', using(async (x) => {
  const { w } = x;
  const thread = await newThread(w.cara, w.pub);
  const reply = await comment(w.cara, thread.id);
  const conversation = await dm(x, w.cara, [w.ids.bob]);
  const message = await say(w.cara, conversation, 'Hi');
  for (const event of ['thread_updated', 'comment_updated', 'message_updated']) await x.subscribed(event);
  await x.received();
  assert.equal((await w.cara.patch('/threads/' + thread.id, { title: 'New title' })).status, 200);
  const titles = (await x.received()).map((r) => r.body.title);
  assert.ok(titles.length > 0 && titles.every((title) => title === 'New title'), JSON.stringify(titles));
  assert.equal((await w.cara.patch('/comments/' + reply.id, { content: 'Edited' })).status, 200);
  assert.ok((await x.received()).some((r) => r.body.id === reply.id && r.body.content === 'Edited' && r.body.last_edited_ts !== null));
  assert.equal((await w.cara.patch('/messages/' + message, { content: 'Edited' })).status, 200);
  assert.deepEqual((await x.received()).map((r) => [r.body.conversation_id, r.body.content]), [[conversation, 'Edited']]);
}));

test("only what the subscriber sees goes out, checked when it's sent", using(async (x) => {
  const { w, t } = x;
  const cara = x.pat(w.ids.cara).token;
  await x.subscribed('thread_added', { target_url: URL_B }, cara);
  await x.subscribed('message_added', { target_url: URL_B }, cara);
  await x.subscribed('thread_added');
  await newThread(w.admin, w.priv);
  await say(w.admin, await dm(x, w.admin, [w.ids.bob]), 'For Bob');
  assert.deepEqual((await x.received()).map((r) => r.url), [URL_A], "Bob is in the private channel, and Cara is in neither");

  await newThread(w.admin, w.priv);
  run(t.db, 'DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?', w.priv, w.ids.bob);
  assert.deepEqual(await x.received(), [], 'Bob left between the post and the send');
  assert.deepEqual(x.drops(), ['unauthorized']);

  run(t.db, 'INSERT INTO user_blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, 0)', w.ids.bob, w.ids.cara);
  await newThread(w.cara, w.pub);
  assert.deepEqual((await x.received()).map((r) => r.url), [URL_B], 'nor does Bob get posts by someone he blocked');
}));

test('a change to a post by someone the subscriber blocked goes out without its words, or not at all', using(async (x) => {
  const { w, t } = x;
  const thread = await newThread(w.cara, w.pub, { title: 'Zanzibar', content: 'Zanzibar' });
  const reply = await comment(w.cara, thread.id, { content: 'Zanzibar' });
  await x.subscribed('thread_updated');
  await x.subscribed('comment_updated');
  run(t.db, 'INSERT INTO user_blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, 0)', w.ids.bob, w.ids.cara);
  assert.equal((await w.cara.patch('/comments/' + reply.id, { content: 'Zanzibar too' })).status, 200);
  assert.equal((await w.cara.patch('/threads/' + thread.id, { content: 'Zanzibar too' })).status, 200);
  const got = await x.received();
  assert.ok(got.length > 0 && got.every((r) => r.body.id === thread.id && r.body.title === ''), JSON.stringify(got));
  assert.ok(!JSON.stringify(got).includes('Zanzibar'));
}));

test('a subscription ends with its token, or when its owner leaves', using(async (x) => {
  const { w, t } = x;
  await x.subscribed('thread_added');
  await newThread(w.admin, w.pub);
  assert.equal((await x.received()).length, 1, 'control');
  await newThread(w.admin, w.pub);
  run(t.db, 'UPDATE credentials SET revoked_at = 1 WHERE id = ?', x.bob.id);
  assert.deepEqual(await x.received(), [], 'a revoked token sends nothing, even what was waiting');
  assert.deepEqual(x.hooks().map((h) => [h.status, h.disabled_reason]), [['disabled', 'credential_revoked']]);

  const cara = x.pat(w.ids.cara).token;
  await x.subscribed('thread_added', {}, cara);
  await newThread(w.admin, w.pub);
  assert.equal((await w.admin.del(`/workspaces/${w.ws}/users/${w.ids.cara}`)).status, 200);
  assert.deepEqual(await x.received(), []);
  assert.deepEqual(x.hooks().map((h) => h.status), ['disabled', 'disabled']);
}));

test('revoking a legacy token in Settings ends what it subscribed to', using(async (x) => {
  const { w } = x;
  const made = await w.bob.post('/me/tokens', { name: 'old script' });
  await x.subscribed('thread_added', {}, made.json.token);
  await newThread(w.admin, w.pub);
  assert.equal((await x.received()).length, 1, 'control');
  const listed = (await w.bob.get('/me/tokens')).json.tokens as { id: number }[];
  assert.equal((await w.bob.del('/me/tokens/' + listed[0]!.id)).status, 200);
  await newThread(w.admin, w.pub);
  assert.deepEqual(await x.received(), []);
}));

test("it takes the scopes a webhook of one's own takes", using(async (x) => {
  const { w } = x;
  for (const missing of ['agents:admin', 'events:read', 'threads:read']) {
    const res = await x.subscribe('thread_added', {}, x.pat(w.ids.bob, { scopes: SCOPES.filter((s) => s !== missing) }).token);
    assert.equal(res.status, 403, missing);
    assert.match(res.json.error_string, new RegExp(missing));
    assert.equal(res.json.error_code, 403);
  }
  assert.equal((await v3(x.t, 'POST', 'hooks/subscribe', { form: { target_url: URL_A, event: 'thread_added' } })).status, 401);
  assert.equal((await v3(x.t, 'POST', 'hooks/subscribe', { form: { target_url: URL_A, event: 'thread_added', workspace_id: String(w.ws), channel_id: '999999' } })).status, 401);
  assert.deepEqual(x.hooks(), []);
}));

test("a token limited to channels gets those channels' posts and no direct messages", using(async (x) => {
  const { w } = x;
  const { token } = x.pat(w.ids.bob, { channelIds: [w.pub] });
  await x.subscribed('thread_added', {}, token);
  await newThread(w.admin, w.priv);
  await newThread(w.admin, w.pub);
  assert.deepEqual((await x.received()).map((r) => r.body.channel_id), [w.pub]);
  assert.equal((await x.subscribe('thread_added', { channel_id: w.priv }, token)).status, 404);
  const direct = await x.subscribe('message_added', {}, token);
  assert.deepEqual([direct.status, direct.json.error_string], [403, 'This credential is limited to channels, so it gets no direct messages']);
}));

test('workspace, channel, thread and conversation filters', using(async (x) => {
  const { w } = x;
  const a = await newThread(w.admin, w.pub);
  const b = await newThread(w.admin, w.pub);
  const one_ = await dm(x, w.admin, [w.ids.bob]);
  const two = await dm(x, w.cara, [w.ids.bob]);
  await x.subscribed('thread_added', { channel_id: w.priv, workspace_id: w.ws });
  await x.subscribed('comment_added', { thread_id: a.id, channel_id: w.pub });
  await x.subscribed('message_added', { conversation_id: one_ });
  await x.received();
  await newThread(w.admin, w.pub);
  const wanted = await newThread(w.admin, w.priv);
  await comment(w.admin, b.id);
  const reply = await comment(w.admin, a.id);
  await say(w.cara, two, 'No');
  const message = await say(w.admin, one_, 'Yes');
  assert.deepEqual((await x.received()).map((r) => r.body.id).sort(), [wanted.id, reply.id, message].sort());
}));

test('a filter that names nothing the caller sees, or that the event has no use for, is refused', using(async (x) => {
  const { w } = x;
  const thread = await newThread(w.admin, w.pub);
  const hidden = await newThread(w.bob, w.priv);
  const theirs = await dm(x, w.admin, [w.ids.cara]);
  const cara = x.pat(w.ids.cara).token;
  const cases: [string, Record<string, string | number>, number, string][] = [
    ['thread_added', { channel_id: w.priv }, 404, 'Channel not found'],
    ['thread_added', { channel_id: 999999 }, 404, 'Channel not found'],
    ['comment_added', { thread_id: hidden.id }, 404, 'Thread not found'],
    ['comment_added', { thread_id: 999999 }, 404, 'Thread not found'],
    ['comment_added', { thread_id: thread.id, channel_id: w.guestRoom }, 404, 'Thread not found'],
    ['thread_added', { workspace_id: 999999 }, 404, 'Workspace not found'],
    ['message_added', { channel_id: w.pub }, 400, 'message_added takes conversation_id, not channel_id or thread_id'],
    ['thread_added', { conversation_id: theirs }, 400, 'thread_added takes channel_id or thread_id, not conversation_id'],
    ['thread_added', { channel_id: 'general' }, 400, 'channel_id must be an id'],
  ];
  for (const [event, form, status, message] of cases) {
    const res = await x.subscribe(event, form, cara);
    assert.deepEqual(res, { status, json: { error_code: status, error_string: message } }, JSON.stringify(form));
  }
  assert.deepEqual((await x.subscribe('message_added', { conversation_id: theirs })).json, { error_code: 404, error_string: 'Conversation not found' });
  assert.deepEqual(x.hooks(), []);
}));

test("an event that can't be sent says which can, and a private or broken address is refused", using(async (x) => {
  for (const event of ['thread_deleted', 'channel_added', 'toString']) {
    const res = await x.subscribe(event);
    assert.equal(res.status, 400);
    assert.equal(res.json.error_string,
      `Hidoki can't send the event ${event}. Supported events: thread_added, thread_updated, comment_added, comment_updated, message_added, message_updated`);
  }
  assert.equal((await v3(x.t, 'POST', 'hooks/subscribe', { token: x.bob.token, form: { target_url: URL_A } })).json.error_string, 'event is required');
  assert.equal((await v3(x.t, 'POST', 'hooks/subscribe', { token: x.bob.token, form: { event: 'thread_added' } })).json.error_string, 'target_url is required');
  for (const target_url of ['http://hooks.example.com/a', 'https://127.0.0.1/a', 'https://inside.example.com/a', 'nonsense']) {
    const res = await x.subscribe('thread_added', { target_url });
    assert.equal(res.status, 400, target_url);
    assert.match(res.json.error_string, /^url: /);
  }
  configureWebhooks(x.t.db, { lookup: async () => { throw new Error('getaddrinfo ENOTFOUND'); } });
  const lost = await x.subscribe('thread_added');
  assert.deepEqual([lost.status, lost.json.error_string], [400, 'url: Host did not resolve']);
  assert.deepEqual(x.hooks(), []);
}));

test('subscribing twice delivers once, and moves the subscription to the newer token', using(async (x) => {
  const { w, t } = x;
  await x.subscribed('thread_added');
  await x.subscribed('thread_added');
  await x.subscribed('thread_added', { channel_id: w.pub });
  await newThread(w.admin, w.pub);
  assert.equal((await x.received()).length, 1);
  assert.deepEqual(x.drops(), ['duplicate']);

  const newer = x.pat(w.ids.bob).token;
  await x.subscribed('thread_added', {}, newer);
  assert.equal(x.hooks().length, 2);
  run(t.db, 'UPDATE credentials SET revoked_at = 1 WHERE id = ?', x.bob.id);
  await newThread(w.admin, w.pub);
  assert.equal((await x.received()).length, 1, 'the old token is gone, and the newer one keeps it');

  const last = x.pat(w.ids.bob).token;
  run(t.db, "UPDATE webhook_endpoints SET status = 'disabled', disabled_reason = 'failing', failing_since = 1");
  await x.subscribed('thread_added', {}, last);
  await newThread(w.admin, w.pub);
  assert.equal((await x.received()).length, 1, 'asking again turns it back on');
}));

test('overlapping subscriptions still deliver when the older one may not', using(async (x) => {
  const { w } = x;
  await x.subscribed('thread_added', {}, x.pat(w.ids.bob, { channelIds: [w.pub] }).token);
  await x.subscribed('thread_added', { channel_id: w.priv });
  await newThread(w.admin, w.priv);
  assert.equal((await x.received()).length, 1);
}));

test('unsubscribing removes what it names, and says when there was nothing', using(async (x) => {
  const { w } = x;
  await x.subscribed('thread_added');
  await x.subscribed('comment_added');
  await x.subscribed('comment_added', { channel_id: w.pub });
  await x.subscribed('thread_added', { target_url: URL_B });
  const cara = x.pat(w.ids.cara).token;
  await x.subscribed('thread_added', {}, cara);
  assert.deepEqual(await x.unsubscribe({ event: 'comment_added', channel_id: w.pub }), { status: 200, json: 'ok' });
  assert.equal(x.hooks().length, 4);
  assert.deepEqual(await x.unsubscribe({ event: 'thread_added' }), { status: 200, json: 'ok' });
  assert.equal(x.hooks().length, 3);
  assert.deepEqual(await x.unsubscribe(), { status: 200, json: 'ok' }, 'an address alone removes every event');
  assert.deepEqual(x.hooks().map((h) => h.owner_user_id), [w.ids.bob, w.ids.cara], "Bob's other address and Cara's own are left");
  assert.deepEqual(await x.unsubscribe(), { status: 404, json: { error_code: 404, error_string: 'Subscription not found' } });
  await newThread(w.admin, w.pub);
  assert.deepEqual((await x.received()).map((r) => r.url).sort(), [URL_A, URL_B]);
}));

test('without a workspace it covers all of them, and all or none are subscribed', using(async (x) => {
  const { w, t } = x;
  const side = (await w.bob.post('/workspaces', { name: 'Side project' })).json.workspace.id as number;
  await x.subscribed('thread_added');
  assert.deepEqual(all<{ ws: number }>(t.db, 'SELECT workspace_id AS ws FROM webhook_endpoints ORDER BY id').map((e) => e.ws), [w.ws, side]);
  await x.unsubscribe();
  await x.subscribed('thread_added', {}, x.pat(w.ids.bob, { workspaceId: side }).token);
  assert.deepEqual(all<{ ws: number }>(t.db, 'SELECT workspace_id AS ws FROM webhook_endpoints').map((e) => e.ws), [side]);
  await x.unsubscribe();
  for (let i = 0; i < 20; i++) await x.subscribed('thread_added', { workspace_id: side, target_url: URL_B + i });
  assert.equal((await x.subscribe('thread_added')).status, 409, 'the second workspace has no room');
  assert.equal(x.hooks().length, 20);
}));

test('a person has at most 20 subscriptions in a workspace', using(async (x) => {
  const { w } = x;
  for (let i = 0; i < 20; i++) await x.subscribed('thread_added', { target_url: URL_A + i });
  const over = await x.subscribe('thread_added');
  assert.deepEqual([over.status, over.json.error_string], [409, 'You can have 20 subscriptions in a workspace; unsubscribe from one first']);
  await x.subscribed('thread_added', { target_url: URL_A + 0 });
  await x.subscribed('thread_added', {}, x.pat(w.ids.cara).token);
}));

test('an admin sees and removes them in the webhook settings; another member does not', using(async (x) => {
  const { w, t } = x;
  await x.subscribed('thread_added', { channel_id: w.pub });
  const list = `/workspaces/${w.ws}/admin/webhook-endpoints`;
  const [ep] = (await w.admin.get(list)).json.data;
  assert.deepEqual([ep.kind, ep.ownerId, ep.url, ep.types, ep.filter],
    ['twist', w.ids.bob, URL_A, ['thread.created'], { channelId: w.pub, threadId: null, conversationId: null }]);
  assert.equal(ep.secret, undefined);
  assert.equal((await w.cara.get(list)).status, 403);
  assert.equal((await w.cara.del('/webhook-endpoints/' + ep.id)).status, 404);
  assert.deepEqual((await w.cara.get(`/workspaces/${w.ws}/webhook-endpoints`)).json.data, []);
  assert.deepEqual((await w.bob.get(`/workspaces/${w.ws}/webhook-endpoints`)).json.data.map((e: { id: number }) => e.id), [ep.id]);

  await newThread(w.admin, w.pub);
  assert.equal((await x.received()).length, 1);
  const delivery = one<{ id: number }>(t.db, 'SELECT id FROM webhook_deliveries')!.id;
  assert.equal((await w.cara.post(`/deliveries/${delivery}/redeliver`, {})).status, 404);
  assert.equal((await w.bob.post(`/deliveries/${delivery}/redeliver`, {})).status, 202);
  assert.equal((await w.admin.get(`/admin/webhook-endpoints/${ep.id}/deliveries`)).json.data.length, 1);
  assert.equal((await w.admin.post(`/admin/webhook-endpoints/${ep.id}/test`, {})).status, 409, "a script can't read our test event");
  assert.equal((await w.admin.del('/admin/webhook-endpoints/' + ep.id)).status, 200);
  assert.deepEqual(x.hooks(), []);
}));

test('system messages are left out, as from every webhook', using(async (x) => {
  const { w } = x;
  const thread = await newThread(w.bob, w.pub);
  await x.subscribed('comment_added');
  assert.equal((await w.bob.post(`/threads/${thread.id}/close`, {})).status, 200);
  assert.deepEqual(await x.received(), []);
  assert.ok(x.drops().every((d) => d === 'system_row') && x.drops().length > 0, JSON.stringify(x.drops()));
}));
