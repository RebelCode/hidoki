import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueCredential } from '../auth/credentials.ts';
import { configureWebhooks, createWebhookWorker } from '../services/webhook-delivery.ts';
import { makeTestApp } from '../testing.ts';
import { newThread, world } from './threads.testkit.ts';

type T = ReturnType<typeof makeTestApp>;

const PUBLIC = async () => [{ address: '93.184.215.14', family: 4 }];

async function call(t: T, method: string, url: string, token: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await t.app.request(`/api/v1${url}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json().catch(() => null)) as any, res };
}

async function setup() {
  const t = makeTestApp();
  configureWebhooks(t.db, { lookup: PUBLIC });
  const w = await world(t);
  return { t, w };
}

const body = (extra: Record<string, unknown> = {}) => ({ url: 'https://hooks.example.com/agent', types: ['thread.created'], ...extra });

test('a member creates an endpoint for itself, and the response carries the secret once', async () => {
  const { t, w } = await setup();
  try {
    const res = await w.bob.post(`/workspaces/${w.ws}/webhook-endpoints`, body({ description: 'Docs bot' }));
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(res.json.object, 'webhook_endpoint');
    assert.equal(res.json.ownerId, w.ids.bob);
    assert.equal(res.json.workspaceId, w.ws);
    assert.deepEqual(res.json.types, ['thread.created']);
    assert.equal(res.json.status, 'enabled');
    assert.match(res.json.secret, /^whsec_/);
    const got = await w.bob.get(`/webhook-endpoints/${res.json.id}`);
    assert.equal(got.status, 200);
    assert.equal(got.json.secret, undefined);
    assert.equal(got.json.url, 'https://hooks.example.com/agent');
  } finally {
    t.cleanup();
  }
});

test('the secret is not stored in an idempotent replay', async () => {
  const { t, w } = await setup();
  try {
    const admin = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['agents:admin', 'events:read', 'threads:read'] }).token;
    const headers = { 'idempotency-key': 'make-endpoint-1' };
    const first = await call(t, 'POST', `/workspaces/${w.ws}/webhook-endpoints`, admin, body(), headers);
    assert.equal(first.status, 201, JSON.stringify(first.json));
    assert.match(first.json.secret, /^whsec_/);
    const again = await call(t, 'POST', `/workspaces/${w.ws}/webhook-endpoints`, admin, body(), headers);
    assert.equal(again.status, 201);
    assert.equal(again.res.headers.get('idempotent-replayed'), 'true');
    assert.equal(again.json.id, first.json.id, 'one endpoint');
    assert.equal(again.json.secret, null);
    assert.equal(again.json.secretShownOnce, true);
  } finally {
    t.cleanup();
  }
});

test("only the owner manages a person's endpoint; scoped credentials need agents:admin", async () => {
  const { t, w } = await setup();
  try {
    const url = `/workspaces/${w.ws}/webhook-endpoints`;
    assert.equal((await w.bob.post(url, body({ ownerId: w.ids.cara }))).status, 403, 'not for another person');
    assert.equal((await w.admin.post(url, body({ ownerId: w.ids.bob }))).status, 403, "an admin can't take a person's view either");
    assert.equal((await w.bob.post(url, body({ ownerId: 999999 }))).status, 403);
    const made = await w.bob.post(url, body());
    assert.equal(made.status, 201);
    const id = made.json.id as number;
    for (const who of [w.cara, w.admin]) {
      for (const [method, path] of [['GET', `/webhook-endpoints/${id}`], ['GET', `/webhook-endpoints/${id}/deliveries`],
        ['POST', `/webhook-endpoints/${id}/rotate-secret`], ['POST', `/webhook-endpoints/${id}/test`], ['DELETE', `/webhook-endpoints/${id}`]] as const) {
        const res = await who.req(method, path, method === 'POST' ? {} : undefined);
        assert.equal(res.status, 404, `${method} ${path} for someone else`);
      }
      assert.deepEqual((await who.get(url)).json.data, []);
    }
    assert.equal((await w.bob.get(url)).json.data.length, 1, 'control: the owner sees it');

    const noScope = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['threads:read'] }).token;
    const r1 = await call(t, 'POST', url, noScope, body());
    assert.equal(r1.status, 403);
    assert.equal(r1.json.code, 'insufficient_scope');
    const scoped = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['agents:admin', 'events:read', 'threads:read'] }).token;
    assert.equal((await call(t, 'POST', url, scoped, body())).status, 201);
    const side = (await w.bob.post('/workspaces', { name: 'Side project' })).json.workspace.id as number;
    const elsewhere = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['agents:admin', 'events:read', 'threads:read'], workspaceId: side }).token;
    assert.equal((await call(t, 'POST', url, elsewhere, body())).status, 404, 'a credential bound to another workspace');
  } finally {
    t.cleanup();
  }
});

test('once agents exist, an admin or the agent owner manages an agent endpoint', async () => {
  const { t, w } = await setup();
  try {
    // dan is an agent owned by cara (P6's agents table, filled in directly).
    t.db.prepare('INSERT INTO agents (user_id, workspace_id, owner_id, created_at) VALUES (?, ?, ?, 0)').run(w.ids.dan, w.ws, w.ids.cara);
    const url = `/workspaces/${w.ws}/webhook-endpoints`;
    const byOwner = await w.cara.post(url, body({ ownerId: w.ids.dan }));
    assert.equal(byOwner.status, 201, JSON.stringify(byOwner.json));
    assert.equal(byOwner.json.ownerId, w.ids.dan);
    assert.equal((await w.admin.post(url, body({ ownerId: w.ids.dan }))).status, 201);
    assert.equal((await w.bob.post(url, body({ ownerId: w.ids.dan }))).status, 403, "a member who doesn't own the agent");
    assert.equal((await w.admin.get(`/webhook-endpoints/${byOwner.json.id}/deliveries`)).status, 200);
    assert.equal((await w.bob.get(`/webhook-endpoints/${byOwner.json.id}`)).status, 404);
  } finally {
    t.cleanup();
  }
});

test('types are validated against the event log', async () => {
  const { t, w } = await setup();
  try {
    for (const types of [[], ['typing'], ['presence'], ['nonsense.created'], ['*'], ['Thread.created']]) {
      const res = await w.bob.post(`/workspaces/${w.ws}/webhook-endpoints`, body({ types }));
      assert.equal(res.status, 422, JSON.stringify(types));
    }
    assert.equal((await w.bob.post(`/workspaces/${w.ws}/webhook-endpoints`, body({ types: ['comment.*', 'member.removed'] }))).status, 201);
  } finally {
    t.cleanup();
  }
});

test('deliveries list with cursors, and the test ping goes out signed', async () => {
  const { t, w } = await setup();
  try {
    const made = await w.bob.post(`/workspaces/${w.ws}/webhook-endpoints`, body());
    const id = made.json.id as number;
    for (let i = 0; i < 3; i++) await newThread(w.admin, w.pub, { title: `T${i}` });
    const page1 = await w.bob.get(`/webhook-endpoints/${id}/deliveries?limit=2`);
    assert.equal(page1.status, 200, JSON.stringify(page1.json));
    assert.equal(page1.json.object, 'list');
    assert.equal(page1.json.data.length, 2);
    assert.equal(page1.json.data[0].object, 'webhook_delivery');
    assert.equal(page1.json.data[0].eventType, 'thread.created');
    assert.ok(page1.json.nextCursor);
    const page2 = await w.bob.get(`/webhook-endpoints/${id}/deliveries?limit=2&cursor=${page1.json.nextCursor}`);
    assert.equal(page2.json.data.length, 1);
    assert.equal(page2.json.nextCursor, null);
    assert.equal((await w.bob.get(`/webhook-endpoints/${id}/deliveries?limit=201`)).status, 422);

    const ping = await w.bob.post(`/webhook-endpoints/${id}/test`, {});
    assert.equal(ping.status, 202, JSON.stringify(ping.json));
    const sent: { headers: Record<string, string>; body: string }[] = [];
    const worker = createWebhookWorker(t.deps, { send: async (req) => (sent.push(req), { status: 200, headers: {} }) });
    await worker.tick();
    const pinged = sent.find((s) => JSON.parse(s.body).type === 'webhook.test');
    assert.ok(pinged, 'the ping was sent');
    assert.equal(pinged.headers['webhook-id'], ping.json.eventId);

    const del = await w.bob.del(`/webhook-endpoints/${id}`);
    assert.equal(del.status, 200);
    assert.equal((await w.bob.get(`/webhook-endpoints/${id}`)).status, 404);
  } finally {
    t.cleanup();
  }
});
