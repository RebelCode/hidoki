import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { issueCredential } from '../auth/credentials.ts';
import { all, now, one, run } from '../db/db.ts';
import { LEGACY_WEBHOOK_SIGNATURE_HEADER } from '../legacy.ts';
import { comment, newThread, world } from '../routes/threads.testkit.ts';
import { makeTestApp, type Client } from '../testing.ts';
import { registerOutgoingWebhooks, type DeliveryResult } from './outgoing-webhooks.ts';
import { sealStored, webhookSecretAad } from './stored-secrets.ts';
import {
  adoptLegacyWebhooks,
  configureWebhooks,
  createWebhookWorker,
  enqueueDelivery,
  signStandard,
  type Sender,
  type SendRequest,
} from './webhook-delivery.ts';

type T = ReturnType<typeof makeTestApp>;
type W = Awaited<ReturnType<typeof world>>;
type Delivery = { id: number; endpoint_id: number; event_id: string; event_type: string; status: string; attempt: number; last_error: string | null };

const publicLookup = async () => [{ address: '93.184.215.14', family: 4 }];

async function setup() {
  const t = makeTestApp();
  configureWebhooks(t.db, { lookup: publicLookup });
  const w = await world(t);
  return { t, w };
}

function stub(answer: (req: SendRequest) => number = () => 200) {
  const sent: SendRequest[] = [];
  const send: Sender = async (req) => {
    sent.push(req);
    return { status: answer(req), headers: {} };
  };
  return { sent, send };
}

const deliveries = (t: T, endpointId: number) =>
  all<Delivery>(t.db, 'SELECT * FROM webhook_deliveries WHERE endpoint_id = ? ORDER BY id', endpointId);

async function dm(w: W, as: Client, userIds: number[]) {
  const res = await as.post(`/workspaces/${w.ws}/conversations`, { userIds });
  assert.ok(res.status === 200 || res.status === 201, JSON.stringify(res.json));
  return res.json.conversation.id as number;
}

async function message(as: Client, conversationId: number, content: string) {
  const res = await as.post(`/conversations/${conversationId}/messages`, { content });
  assert.equal(res.status, 201, JSON.stringify(res.json));
}

async function adminEndpoint(w: W, body: Record<string, unknown>) {
  const res = await w.admin.post(`/workspaces/${w.ws}/admin/webhook-endpoints`, {
    url: 'https://hooks.example.com/ops', types: ['thread.created', 'message.created'], ...body,
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json as { id: number; secret: string; kind: string; payload: string; channelIds: number[]; conversationIds: number[] };
}

test('a workspace endpoint gets events only from the channels and conversations granted to it', async () => {
  const { t, w } = await setup();
  try {
    const granted = await dm(w, w.admin, [w.ids.bob]);
    const other = await dm(w, w.admin, [w.ids.cara]);
    const ep = await adminEndpoint(w, { channelIds: [w.pub], conversationIds: [granted] });
    assert.equal(ep.kind, 'workspace');
    assert.deepEqual([ep.channelIds, ep.conversationIds], [[w.pub], [granted]]);

    await newThread(w.bob, w.pub, { title: 'granted channel' });
    await newThread(w.bob, w.priv, { title: 'channel not granted' });
    await message(w.bob, granted, 'granted DM');
    await message(w.cara, other, 'DM not granted');

    const rows = deliveries(t, ep.id);
    assert.deepEqual(rows.map((d) => d.event_type), ['thread.created', 'message.created'], 'only the granted two are queued');
    const { sent, send } = stub();
    await createWebhookWorker(t.deps, { send }).tick();
    assert.equal(sent.length, 2);
    const bodies = sent.map((s) => JSON.parse(s.body));
    assert.deepEqual(bodies.map((b) => b.data.channelId ?? b.data.conversationId), [w.pub, granted]);
    assert.ok(!sent.some((s) => s.body.includes(String(w.priv)) && JSON.parse(s.body).data.channelId === w.priv));
    // Control: the ungranted channel and DM did produce events, they just never reach this endpoint.
    const logged = all<{ channel_id: number | null; conversation_id: number | null }>(t.db,
      "SELECT channel_id, conversation_id FROM events WHERE type IN ('thread.created', 'message.created')");
    assert.ok(logged.some((e) => e.channel_id === w.priv) && logged.some((e) => e.conversation_id === other));
  } finally {
    t.cleanup();
  }
});

test('every attempt rechecks the grant: an admin who stops being one stops the deliveries', async () => {
  const { t, w } = await setup();
  try {
    const ep = await adminEndpoint(w, { channelIds: [w.pub] });
    await newThread(w.bob, w.pub);
    assert.equal(deliveries(t, ep.id).length, 1);
    run(t.db, "UPDATE workspace_users SET role = 'USER' WHERE workspace_id = ? AND user_id = ?", w.ws, w.ids.admin);
    const { sent, send } = stub();
    await createWebhookWorker(t.deps, { send }).tick();
    assert.equal(sent.length, 0);
    assert.deepEqual(deliveries(t, ep.id).map((d) => [d.status, d.last_error]), [['dropped', 'unauthorized']]);
  } finally {
    t.cleanup();
  }
});

test('an attempt checks the grants itself: a queued event from an ungranted channel or DM is dropped', async () => {
  const { t, w } = await setup();
  try {
    const ep = await adminEndpoint(w, { channelIds: [w.pub] });
    const other = await dm(w, w.admin, [w.ids.cara]);
    await newThread(w.bob, w.priv, { title: 'not granted' });
    await message(w.cara, other, 'not granted either');
    const ungranted = all<{ id: string }>(t.db, "SELECT id FROM events WHERE type IN ('thread.created', 'message.created') ORDER BY seq");
    assert.equal(ungranted.length, 2);
    assert.equal(deliveries(t, ep.id).length, 0, 'the trigger kept them out');
    // Queued anyway (as a row from before a grant changed would be): the attempt refuses them.
    for (const e of ungranted) assert.equal(enqueueDelivery(t.db, ep.id, e.id), true);
    const { sent, send } = stub();
    await createWebhookWorker(t.deps, { send }).tick();
    assert.equal(sent.length, 0);
    assert.deepEqual(deliveries(t, ep.id).map((d) => [d.status, d.last_error]), [['dropped', 'unauthorized'], ['dropped', 'unauthorized']]);
  } finally {
    t.cleanup();
  }
});

test('redelivering a delivery that is still retrying leaves its schedule alone', async () => {
  const { t, w } = await setup();
  try {
    const ep = await adminEndpoint(w, { channelIds: [w.pub] });
    await newThread(w.bob, w.pub);
    const { send } = stub(() => 500);
    await createWebhookWorker(t.deps, { send }).tick();
    type Row = { id: number; status: string; attempt: number; next_attempt_at: number; manual: number };
    const before = one<Row>(t.db, 'SELECT id, status, attempt, next_attempt_at, manual FROM webhook_deliveries WHERE endpoint_id = ?', ep.id)!;
    assert.deepEqual([before.status, before.attempt, before.manual], ['pending', 1, 0]);
    const res = await w.admin.post(`/deliveries/${before.id}/redeliver`, {});
    assert.equal(res.status, 202);
    const after = one<Row>(t.db, 'SELECT id, status, attempt, next_attempt_at, manual FROM webhook_deliveries WHERE id = ?', before.id)!;
    assert.deepEqual({ ...after }, { ...before }, 'still on its retry schedule, not turned into a single attempt');
  } finally {
    t.cleanup();
  }
});

test('workspace endpoints need an admin with webhooks:admin, and grants only what that admin can see', async () => {
  const { t, w } = await setup();
  try {
    const url = `/workspaces/${w.ws}/admin/webhook-endpoints`;
    const body = { url: 'https://hooks.example.com/ops', types: ['thread.created'], channelIds: [w.pub] };
    assert.equal((await w.bob.post(url, body)).status, 403, 'a member is not an admin');
    const call = (token: string, method: string, path: string, b?: unknown) => t.app.request(`/api/v1${path}`, {
      method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: b === undefined ? undefined : JSON.stringify(b),
    });
    const agentsOnly = issueCredential(t.db, { userId: w.ids.admin, kind: 'pat', scopes: ['agents:admin', 'events:read', 'threads:read'] }).token;
    const denied = await call(agentsOnly, 'POST', url, body);
    assert.equal(denied.status, 403);
    assert.equal(((await denied.json()) as { code: string }).code, 'insufficient_scope');
    const scoped = issueCredential(t.db, { userId: w.ids.admin, kind: 'pat', scopes: ['webhooks:admin', 'events:read', 'threads:read'] }).token;
    assert.equal((await call(scoped, 'POST', url, body)).status, 201, 'control: webhooks:admin works');

    const hidden = (await w.bob.post(`/workspaces/${w.ws}/channels`, { name: 'Bob only', public: false })).json.channel.id as number;
    const theirs = await dm(w, w.bob, [w.ids.cara]);
    const bad = await w.admin.post(url, { ...body, channelIds: [w.pub, hidden], conversationIds: [theirs] });
    assert.equal(bad.status, 422, JSON.stringify(bad.json));
    assert.deepEqual(bad.json.errors.map((e: { pointer: string }) => e.pointer), ['/channelIds/1', '/conversationIds/0']);

    const fenced = issueCredential(t.db, { userId: w.ids.admin, kind: 'pat', scopes: ['webhooks:admin', 'events:read', 'threads:read'], channelIds: [w.pub] }).token;
    assert.equal((await call(fenced, 'POST', url, { ...body, channelIds: [w.priv] })).status, 422, "a channel-limited key can't grant past its channels");

    const ep = await adminEndpoint(w, { channelIds: [w.pub] });
    assert.equal((await w.admin.get(`/admin/webhook-endpoints/${ep.id}`)).status, 200);
    assert.equal((await w.admin.get(`/webhook-endpoints/${ep.id}`)).status, 404, 'not reachable through the agent routes');
    assert.equal((await w.bob.get(`/admin/webhook-endpoints/${ep.id}`)).status, 404, 'invisible to a member');
    assert.equal((await w.bob.get(url)).status, 403);
    const listed = (await w.admin.get(url)).json.data as { id: number }[];
    assert.ok(listed.some((e) => e.id === ep.id));
    assert.deepEqual((await w.admin.get(`/workspaces/${w.ws}/webhook-endpoints`)).json.data, [], "the agent list doesn't show it");
  } finally {
    t.cleanup();
  }
});

test('deliveries are thin by default and carry the object with payload "full", signed with a timestamp', async () => {
  const { t, w } = await setup();
  try {
    const thin = await adminEndpoint(w, { url: 'https://hooks.example.com/thin', channelIds: [w.pub] });
    const full = await adminEndpoint(w, { url: 'https://hooks.example.com/full', channelIds: [w.pub], payload: 'full' });
    assert.deepEqual([thin.payload, full.payload], ['thin', 'full']);
    const thread = await newThread(w.bob, w.pub, { title: 'Launch day', content: 'Doors open at nine' });
    const { sent, send } = stub();
    const before = now();
    await createWebhookWorker(t.deps, { send }).tick();
    assert.equal(sent.length, 2);
    const byUrl = new Map(sent.map((s) => [s.url.pathname, s]));
    const thinBody = JSON.parse(byUrl.get('/thin')!.body);
    const fullBody = JSON.parse(byUrl.get('/full')!.body);
    assert.deepEqual(thinBody.data.object, { object: 'thread', id: thread.id, version: null });
    assert.equal(byUrl.get('/thin')!.body.includes('Launch day'), false);
    assert.equal(fullBody.data.object.object, 'thread');
    assert.equal(fullBody.data.object.id, thread.id);
    assert.equal(fullBody.data.object.title, 'Launch day');
    assert.equal(fullBody.data.object.content, 'Doors open at nine');
    for (const [path, ep] of [['/thin', thin], ['/full', full]] as const) {
      const req = byUrl.get(path)!;
      const ts = Number(req.headers['webhook-timestamp']);
      assert.ok(ts >= before && ts <= now() + 1, 'a current timestamp');
      assert.equal(req.headers['webhook-id'], JSON.parse(req.body).id);
      assert.equal(req.headers['webhook-signature'], signStandard(ep.secret, req.headers['webhook-id']!, ts, req.body));
      assert.notEqual(req.headers['webhook-signature'], signStandard(ep.secret, req.headers['webhook-id']!, ts + 1, req.body), 'the timestamp is signed');
    }
  } finally {
    t.cleanup();
  }
});

test('a deleted object goes out thin even on a full endpoint', async () => {
  const { t, w } = await setup();
  try {
    const ep = await adminEndpoint(w, { channelIds: [w.pub], payload: 'full', types: ['comment.created'] });
    const thread = await newThread(w.bob, w.pub);
    const c = await comment(w.bob, thread.id, { content: 'about to vanish' });
    assert.equal((await w.bob.req('DELETE', `/comments/${c.id}`)).status, 200);
    const { sent, send } = stub();
    await createWebhookWorker(t.deps, { send }).tick();
    const created = sent.map((s) => JSON.parse(s.body)).find((b) => b.type === 'comment.created');
    assert.ok(created, JSON.stringify(deliveries(t, ep.id)));
    assert.deepEqual(created.data.object, { object: 'comment', id: c.id, version: null });
    assert.equal(sent.some((s) => s.body.includes('about to vanish')), false);
  } finally {
    t.cleanup();
  }
});

test('redelivery is idempotent, keeps the webhook-id, and is a single attempt', async () => {
  const { t, w } = await setup();
  try {
    const ep = await adminEndpoint(w, { channelIds: [w.pub] });
    await newThread(w.bob, w.pub);
    let status = 200;
    const { sent, send } = stub(() => status);
    const worker = createWebhookWorker(t.deps, { send });
    await worker.tick();
    const [first] = deliveries(t, ep.id);
    assert.equal(first!.status, 'delivered');

    const again = await w.admin.post(`/deliveries/${first!.id}/redeliver`, {});
    assert.equal(again.status, 202, JSON.stringify(again.json));
    assert.equal(again.json.status, 'pending');
    const twice = await w.admin.post(`/deliveries/${first!.id}/redeliver`, {});
    assert.equal(twice.status, 202);
    assert.deepEqual([twice.json.id, twice.json.status, twice.json.attempt], [first!.id, 'pending', 1], 'asking twice changes nothing');
    assert.equal(deliveries(t, ep.id).length, 1, 'still one delivery row for the event');

    await worker.tick();
    assert.equal(sent.length, 2, 'sent once more, not twice');
    assert.equal(sent[1]!.headers['webhook-id'], sent[0]!.headers['webhook-id'], 'the receiver can dedupe it');
    assert.deepEqual(deliveries(t, ep.id).map((d) => [d.status, d.attempt]), [['delivered', 2]]);

    status = 500;
    assert.equal((await w.admin.post(`/deliveries/${first!.id}/redeliver`, {})).status, 202);
    await worker.tick();
    const row = one<Delivery & { next_attempt_at: number; manual: number }>(t.db, 'SELECT * FROM webhook_deliveries WHERE id = ?', first!.id)!;
    assert.deepEqual([row.status, row.attempt, row.manual], ['failed', 3, 0], 'a failed redelivery does not restart the retry schedule');

    // Only someone who manages the endpoint, and only while it's enabled.
    assert.equal((await w.bob.post(`/deliveries/${first!.id}/redeliver`, {})).status, 404);
    const noScope = issueCredential(t.db, { userId: w.ids.admin, kind: 'pat', scopes: ['threads:read'] }).token;
    const refused = await t.app.request(`/api/v1/deliveries/${first!.id}/redeliver`, { method: 'POST', headers: { authorization: `Bearer ${noScope}` } });
    assert.equal(refused.status, 403);
    run(t.db, "UPDATE webhook_endpoints SET status = 'disabled' WHERE id = ?", ep.id);
    assert.equal((await w.admin.post(`/deliveries/${first!.id}/redeliver`, {})).status, 409);
    const log = await w.admin.get(`/admin/webhook-endpoints/${ep.id}/deliveries`);
    assert.equal(log.status, 200);
    assert.deepEqual(log.json.data.map((d: { id: number; status: string }) => [d.id, d.status]), [[first!.id, 'failed']]);
  } finally {
    t.cleanup();
  }
});

test('legacy outgoing webhooks move onto durable delivery once, keeping their body, secret and signature', async () => {
  const { t, w } = await setup();
  try {
    const secret = 'legacy-secret-0123456789';
    const id = Number(run(t.db,
      'INSERT INTO outgoing_webhooks (workspace_id, target_url, events, secret, created_by, created_at) VALUES (?, ?, ?, ?, ?, 7)',
      w.ws, 'https://hooks.example.com/legacy', JSON.stringify(['thread.created', 'comment.created']), 'pending', w.ids.admin).lastInsertRowid);
    run(t.db, 'UPDATE outgoing_webhooks SET secret = ? WHERE id = ?', sealStored(t.config, webhookSecretAad(id), secret), id);

    assert.equal(adoptLegacyWebhooks(t.db, t.config), 1);
    assert.equal(adoptLegacyWebhooks(t.db, t.config), 0, 'a second run moves nothing');
    const endpointId = one<{ migrated_to: number }>(t.db, 'SELECT migrated_to FROM outgoing_webhooks WHERE id = ?', id)!.migrated_to;
    const ep = one<{ kind: string; api_version: string; payload: string; status: string; created_at: number }>(t.db,
      'SELECT kind, api_version, payload, status, created_at FROM webhook_endpoints WHERE id = ?', endpointId)!;
    assert.deepEqual({ ...ep }, { kind: 'legacy', api_version: 'legacy', payload: 'full', status: 'enabled', created_at: 7 });
    assert.equal(one<{ n: number }>(t.db, "SELECT count(*) AS n FROM webhook_endpoints WHERE kind = 'legacy'")!.n, 1);

    // The in-memory sender leaves a moved hook alone, so nothing goes out twice.
    const results: DeliveryResult[] = [];
    const legacy = registerOutgoingWebhooks(t.deps, { onResult: (r) => results.push(r) });
    await newThread(w.bob, w.pub, { title: 'Moved over' });
    await legacy.idle();
    assert.deepEqual(results, []);

    const { sent, send } = stub();
    await createWebhookWorker(t.deps, { send }).tick();
    assert.equal(sent.length, 1);
    const req = sent[0]!;
    const body = JSON.parse(req.body);
    assert.equal(body.event, 'thread.created');
    assert.equal(body.workspaceId, w.ws);
    assert.equal(body.data.title, 'Moved over');
    const expected = `sha256=${createHmac('sha256', secret).update(req.body).digest('hex')}`;
    assert.equal(req.headers['x-hidoki-signature'], expected);
    assert.equal(req.headers[LEGACY_WEBHOOK_SIGNATURE_HEADER], expected);
    assert.equal(req.headers['x-hidoki-event'], 'thread.created');
    assert.ok(req.headers['webhook-id'] && req.headers['webhook-timestamp'], 'and the replay-safe headers on top');
    assert.equal(req.headers['webhook-signature'], signStandard(secret, req.headers['webhook-id']!, Number(req.headers['webhook-timestamp']), req.body));

    // It shows in the admin list with a delivery log, and the legacy API still addresses it by its old id.
    const listed = (await w.admin.get(`/workspaces/${w.ws}/admin/webhook-endpoints`)).json.data as { id: number; kind: string }[];
    assert.deepEqual(listed.map((e) => [e.id, e.kind]), [[endpointId, 'legacy']]);
    assert.equal((await w.admin.get(`/admin/webhook-endpoints/${endpointId}/deliveries`)).json.data.length, 1);
    const old = (await w.admin.get(`/workspaces/${w.ws}/webhooks/outgoing`)).json.webhooks as { id: number; active: boolean }[];
    assert.deepEqual(old.map((h) => [h.id, h.active]), [[id, true]]);
    assert.equal((await w.admin.del(`/workspaces/${w.ws}/webhooks/outgoing/${id}`)).status, 200);
    assert.equal(one(t.db, 'SELECT 1 FROM webhook_endpoints WHERE id = ?', endpointId), undefined, 'deleting the hook deletes its endpoint');
  } finally {
    t.cleanup();
  }
});

test('a hook made through the legacy API is delivered durably, and only what its admin can see', async () => {
  const { t, w } = await setup();
  try {
    const made = await w.admin.post(`/workspaces/${w.ws}/webhooks/outgoing`, { targetUrl: 'https://hooks.example.com/new', events: ['thread.created'] });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const endpointId = one<{ migrated_to: number | null }>(t.db, 'SELECT migrated_to FROM outgoing_webhooks WHERE id = ?', made.json.webhook.id)!.migrated_to;
    assert.ok(endpointId);
    const hidden = (await w.bob.post(`/workspaces/${w.ws}/channels`, { name: 'Bob only', public: false })).json.channel.id as number;
    await newThread(w.bob, hidden, { title: 'admin cannot see this' });
    await newThread(w.bob, w.pub, { title: 'admin can see this' });
    const { sent, send } = stub();
    await createWebhookWorker(t.deps, { send }).tick();
    assert.deepEqual(sent.map((s) => JSON.parse(s.body).data.title), ['admin can see this']);
    assert.equal(sent[0]!.headers['x-hidoki-signature'],
      `sha256=${createHmac('sha256', made.json.secret).update(sent[0]!.body).digest('hex')}`);
  } finally {
    t.cleanup();
  }
});

async function move(as: Client, threadId: number, channelId: number) {
  const res = await as.post(`/threads/${threadId}/move`, { channelId });
  assert.equal(res.status, 200, JSON.stringify(res.json));
}

test('a full payload never carries a post that moved out of the granted channel before the attempt', async () => {
  const { t, w } = await setup();
  try {
    const ep = await adminEndpoint(w, { channelIds: [w.pub], payload: 'full', types: ['thread.created'] });
    const hidden = (await w.bob.post(`/workspaces/${w.ws}/channels`, { name: 'Bob only', public: false })).json.channel.id as number;
    const toHidden = await newThread(w.bob, w.pub, { title: 'Moved where the admin cannot look', content: 'secret one' });
    const toUngranted = await newThread(w.bob, w.pub, { title: 'Moved to an ungranted channel', content: 'secret two' });
    const stays = await newThread(w.bob, w.pub, { title: 'Still in the granted channel', content: 'fine to send' });
    await move(w.bob, toHidden.id, hidden);
    await move(w.bob, toUngranted.id, w.priv);
    const { sent, send } = stub();
    await createWebhookWorker(t.deps, { send }).tick();
    const bodies = sent.map((s) => s.body);
    assert.equal(bodies.some((b) => b.includes('secret one') || b.includes('secret two') || b.includes('Moved')), false, bodies.join('\n'));
    assert.ok(bodies.some((b) => b.includes('fine to send')), 'control: an unmoved post goes out in full');
    const thin = sent.map((s) => JSON.parse(s.body)).filter((b) => b.data.object.id !== stays.id);
    for (const b of thin) assert.deepEqual(Object.keys(b.data.object).sort(), ['id', 'object', 'version']);
    assert.equal(deliveries(t, ep.id).length, 3);
  } finally {
    t.cleanup();
  }
});

test('a redelivery re-checks where the post is now, so a move after the first send leaks nothing', async () => {
  const { t, w } = await setup();
  try {
    const ep = await adminEndpoint(w, { channelIds: [w.pub], payload: 'full', types: ['thread.created'] });
    const thread = await newThread(w.bob, w.pub, { title: 'First sent in full', content: 'later private' });
    const { sent, send } = stub();
    const worker = createWebhookWorker(t.deps, { send });
    await worker.tick();
    assert.ok(sent[0]!.body.includes('later private'), 'control: the first send was full');
    await move(w.bob, thread.id, w.priv);
    const [d] = deliveries(t, ep.id);
    assert.equal((await w.admin.post(`/deliveries/${d!.id}/redeliver`, {})).status, 202);
    await worker.tick();
    assert.equal(sent.length, 2);
    assert.equal(sent[1]!.body.includes('later private'), false);
  } finally {
    t.cleanup();
  }
});

test('a moved legacy hook sends nothing for a post that moved where its admin cannot see', async () => {
  const { t, w } = await setup();
  try {
    const made = await w.admin.post(`/workspaces/${w.ws}/webhooks/outgoing`, { targetUrl: 'https://hooks.example.com/legacy', events: ['thread.created'] });
    assert.equal(made.status, 201);
    const hidden = (await w.bob.post(`/workspaces/${w.ws}/channels`, { name: 'Bob only', public: false })).json.channel.id as number;
    const thread = await newThread(w.bob, w.pub, { title: 'Soon hidden', content: 'legacy secret' });
    await move(w.bob, thread.id, hidden);
    const { sent, send } = stub();
    await createWebhookWorker(t.deps, { send }).tick();
    assert.equal(sent.some((s) => s.body.includes('legacy secret')), false);
  } finally {
    t.cleanup();
  }
});

test('a channel-limited admin key reaches only endpoints whose grants sit inside its channels', async () => {
  const { t, w } = await setup();
  try {
    const other = await dm(w, w.admin, [w.ids.bob]);
    const inside = await adminEndpoint(w, { url: 'https://hooks.example.com/inside', channelIds: [w.pub] });
    const wider = await adminEndpoint(w, { url: 'https://hooks.example.com/wider', channelIds: [w.pub, w.priv] });
    const withDm = await adminEndpoint(w, { url: 'https://hooks.example.com/dm', channelIds: [w.pub], conversationIds: [other] });
    await newThread(w.bob, w.priv);
    const fenced = issueCredential(t.db, { userId: w.ids.admin, kind: 'pat', scopes: ['webhooks:admin', 'events:read', 'threads:read'], channelIds: [w.pub] }).token;
    const call = (method: string, path: string) => t.app.request(`/api/v1${path}`, { method, headers: { authorization: `Bearer ${fenced}`, 'content-type': 'application/json' }, body: method === 'GET' ? undefined : '{}' });
    const listed = (await (await call('GET', `/workspaces/${w.ws}/admin/webhook-endpoints`)).json() as { data: { id: number }[] }).data.map((e) => e.id);
    assert.deepEqual(listed, [inside.id]);
    assert.equal((await call('GET', `/admin/webhook-endpoints/${inside.id}`)).status, 200, 'control');
    for (const ep of [wider, withDm]) {
      for (const [method, path] of [['GET', `/admin/webhook-endpoints/${ep.id}`], ['GET', `/admin/webhook-endpoints/${ep.id}/deliveries`],
        ['POST', `/admin/webhook-endpoints/${ep.id}/test`], ['POST', `/admin/webhook-endpoints/${ep.id}/rotate-secret`], ['DELETE', `/admin/webhook-endpoints/${ep.id}`]] as const) {
        assert.equal((await call(method, path)).status, 404, `${method} ${path}`);
      }
    }
    const [d] = deliveries(t, wider.id);
    assert.ok(d);
    assert.equal((await call('POST', `/deliveries/${d!.id}/redeliver`)).status, 404);
  } finally {
    t.cleanup();
  }
});

test("a channel-limited key's workspace endpoint gets nothing workspace-wide, as its own event stream doesn't", async () => {
  const { t, w } = await setup();
  try {
    const types = ['group.created', 'workspace.updated', 'thread.created'];
    const fenced = issueCredential(t.db, { userId: w.ids.admin, kind: 'pat', scopes: ['webhooks:admin', 'events:read', 'threads:read', 'users:read', 'workspace:read'], channelIds: [w.pub] }).token;
    const res = await t.app.request(`/api/v1/workspaces/${w.ws}/admin/webhook-endpoints`, {
      method: 'POST', headers: { authorization: `Bearer ${fenced}`, 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://hooks.example.com/fenced', types, channelIds: [w.pub] }),
    });
    assert.equal(res.status, 201, await res.clone().text());
    const narrow = (await res.json()) as { id: number };
    const open = await adminEndpoint(w, { url: 'https://hooks.example.com/open', types, channelIds: [w.pub] });

    assert.equal((await w.admin.post(`/workspaces/${w.ws}/groups`, { name: 'Ops', userIds: [w.ids.bob] })).status, 201);
    assert.equal((await w.admin.patch(`/workspaces/${w.ws}`, { name: 'Renamed' })).status, 200);
    await newThread(w.bob, w.pub);
    const { sent, send } = stub();
    await createWebhookWorker(t.deps, { send }).tick();
    const sentTo = (url: string) => sent.filter((r) => String(r.url) === url).map((r) => JSON.parse(r.body).type).sort();
    assert.deepEqual(sentTo('https://hooks.example.com/open'), ['group.created', 'thread.created', 'workspace.updated'], 'control: an unfenced endpoint gets all three');
    assert.deepEqual(sentTo('https://hooks.example.com/fenced'), ['thread.created'], 'only its granted channel');
    assert.deepEqual(deliveries(t, narrow.id).filter((d) => d.event_type !== 'thread.created').map((d) => [d.status, d.last_error]),
      [['dropped', 'unauthorized'], ['dropped', 'unauthorized']]);
    assert.ok(open.id);
  } finally {
    t.cleanup();
  }
});
