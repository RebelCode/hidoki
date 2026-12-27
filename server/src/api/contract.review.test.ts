import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { all, one } from '../db/db.ts';
import { newThread, world } from '../routes/threads.testkit.ts';
import { configureWebhooks } from '../services/webhook-delivery.ts';
import { makeTestApp, type Client } from '../testing.ts';

// What the OpenAPI document says about who may call an operation, checked against what the server does.

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

const bearer = (token: string) => {
  const c = t.client();
  c.bearer = token;
  c.csrf = false;
  return c;
};

async function agentWithKey(w: Awaited<ReturnType<typeof world>>, name: string, scopes: string[], body: Record<string, unknown> = {}) {
  const created = await w.admin.post(`/workspaces/${w.ws}/agents`, { name, channelIds: [w.pub], ...body });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const id = created.json.agent.id as number;
  const key = await w.admin.post(`/agents/${id}/credentials`, { name: 'runtime', scopes });
  assert.equal(key.status, 201, JSON.stringify(key.json));
  return { id, credentialId: key.json.credential.id as number, client: bearer(key.json.token) };
}

test('session-only operations list only the session scheme, and every other session requirement carries the scopes', async () => {
  const doc: any = await (await t.app.request('/api/v1/openapi.json')).json();
  const ops = Object.values<any>(doc.paths).flatMap((p) => Object.values<any>(p));
  const sessionOnly = ops.filter((op) => op['x-hidoki-session-only']);
  assert.ok(sessionOnly.length >= 4, `only ${sessionOnly.length} session-only operations`);
  for (const op of sessionOnly) assert.deepEqual(op.security.map((s: object) => Object.keys(s)[0]), ['session'], op.operationId);
  const scoped = ops.filter((op) => op.security.length === 3);
  assert.ok(scoped.length >= 50);
  for (const op of scoped) assert.deepEqual(op.security[2].session, op.security[0].bearer, op.operationId);
  const byId = Object.fromEntries(ops.map((op) => [op.operationId, op]));
  assert.deepEqual(byId.deleteWorkspaceWebhookEndpoint.security[2], { session: ['webhooks:admin'] });
  assert.deepEqual(byId.updateAgent.security[2], { session: ['agents:admin'] });
  assert.equal(byId.listAgentCredentials['x-hidoki-idempotent'], true, 'a GET is safe to retry');
  const issued = byId.rotateAgentCredential.responses['201'].content['application/json'].schema;
  assert.ok(issued.properties.token && issued.properties.credential, JSON.stringify(issued));
  assert.ok(byId.revokeAgentCredential.responses['403'], 'the session-only refusal is documented');
  assert.equal(byId.getAgentInbox.responses['200'].content['application/json'].schema.properties.runs.items.additionalProperties, false);
  const homepage = byId.updateAgent.requestBody.content['application/json'].schema.properties.homepageUrl;
  assert.ok(JSON.stringify(homepage).includes('https?'), JSON.stringify(homepage));
});

test("a member's session can't delete, test or rotate a workspace webhook endpoint", async () => {
  configureWebhooks(t.db, { lookup: async () => [{ address: '93.184.215.14', family: 4 }] });
  const w = await world(t);
  const ep = await w.admin.post(`/workspaces/${w.ws}/admin/webhook-endpoints`, { url: 'https://hooks.example.com/ops', types: ['thread.created'], channelIds: [w.pub] });
  assert.equal(ep.status, 201, JSON.stringify(ep.json));
  const id = ep.json.id as number;
  const secret = () => one<{ secret: string }>(t.db, 'SELECT secret FROM webhook_endpoints WHERE id = ?', id)?.secret;
  const before = secret();
  assert.equal((await w.bob.del(`/admin/webhook-endpoints/${id}`)).status, 404);
  assert.equal((await w.bob.post(`/admin/webhook-endpoints/${id}/test`, {})).status, 404);
  assert.equal((await w.bob.post(`/admin/webhook-endpoints/${id}/rotate-secret`, {})).status, 404);
  assert.equal(secret(), before, 'the secret is unchanged');
  assert.equal(all(t.db, 'SELECT id FROM webhook_deliveries WHERE endpoint_id = ?', id).length, 0, 'no test delivery was queued');
  const rotated = await w.admin.req('POST', `/admin/webhook-endpoints/${id}/rotate-secret`, {}, { 'idempotency-key': 'rot-1' });
  assert.equal(rotated.status, 200, 'control: the admin can');
  assert.equal(typeof rotated.json.secret, 'string');
  const replayed = await w.admin.req('POST', `/admin/webhook-endpoints/${id}/rotate-secret`, {}, { 'idempotency-key': 'rot-1' });
  assert.equal(replayed.json.secret, null, 'a replay shows the secret once only, as the schema says');
  assert.equal(replayed.json.secretShownOnce, true);
  assert.equal((await w.admin.del(`/admin/webhook-endpoints/${id}`)).status, 200);
});

test("an agent's owner can't hand it to someone else, a member who doesn't manage it can't touch it, and homepageUrl is http(s) only", async () => {
  const w = await world(t);
  const created = await w.admin.post(`/workspaces/${w.ws}/agents`, { name: 'Bob Bot', ownerId: w.ids.bob });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const id = created.json.agent.id as number;
  const owner = () => one<{ owner_id: number }>(t.db, 'SELECT owner_id FROM agents WHERE user_id = ?', id)!.owner_id;
  const give = await w.bob.patch(`/agents/${id}`, { ownerId: w.ids.cara });
  assert.equal(give.status, 403, JSON.stringify(give.json));
  assert.equal(owner(), w.ids.bob);
  assert.equal((await w.cara.patch(`/agents/${id}`, { name: 'Mine now' })).status, 404, 'a member who neither owns nor administers it');
  assert.equal((await w.cara.patch(`/agents/${id}`, { ownerId: w.ids.cara })).status, 404);
  assert.equal(owner(), w.ids.bob);
  for (const homepageUrl of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'ftp://example.com/x', '//example.com']) {
    const res = await w.bob.patch(`/agents/${id}`, { homepageUrl });
    assert.equal(res.status, 422, homepageUrl + ' ' + JSON.stringify(res.json));
    assert.equal(res.json.errors.length, 1, 'one error per field');
  }
  assert.equal((await w.admin.post(`/workspaces/${w.ws}/agents`, { name: 'X', homepageUrl: 'javascript:alert(1)' })).status, 422);
  assert.equal((await w.bob.patch(`/agents/${id}`, { homepageUrl: 'https://example.com/bot' })).json.agent.homepageUrl, 'https://example.com/bot', 'control: https is fine');
  assert.equal((await w.admin.patch(`/agents/${id}`, { ownerId: w.ids.cara })).status, 200, 'control: an admin can');
  assert.equal(owner(), w.ids.cara);
});

test("an agent key holding every scope still can't list, rotate or revoke agent keys", async () => {
  const w = await world(t);
  const all_ = ['users:read', 'agents:admin', 'runs:write', 'threads:read'];
  const a = await agentWithKey(w, 'Key Bot', all_);
  const pat = (await w.admin.post('/me/credentials', { name: 'ops', scopes: ['agents:admin', 'users:read'] }));
  const tokens: Client[] = [a.client, ...(pat.status === 201 ? [bearer(pat.json.token)] : [])];
  for (const c of tokens) {
    for (const [method, path] of [['GET', `/agents/${a.id}/credentials`], ['POST', `/agents/${a.id}/credentials/${a.credentialId}/rotate`], ['DELETE', `/agents/${a.id}/credentials/${a.credentialId}`]] as const) {
      const res = await c.req(method, path, method === 'POST' ? {} : undefined);
      assert.equal(res.status, 403, `${method} ${path}: ${JSON.stringify(res.json)}`);
      assert.equal(res.json.code, 'session_required');
    }
  }
  assert.equal(one<{ n: number }>(t.db, "SELECT count(*) AS n FROM credentials WHERE user_id = ? AND kind = 'agk' AND revoked_at IS NULL", a.id)!.n, 1);
  assert.equal((await w.admin.get(`/agents/${a.id}/credentials`)).json.data.length, 1, 'control: the admin session lists it');
});

test('rotating an agent key twice under one Idempotency-Key makes one new key and shows its token once', async () => {
  const w = await world(t);
  const a = await agentWithKey(w, 'Rotate Bot', ['users:read']);
  const url = `/agents/${a.id}/credentials/${a.credentialId}/rotate`;
  const first = await w.admin.req('POST', url, {}, { 'idempotency-key': 'rotate-1' });
  assert.equal(first.status, 201, JSON.stringify(first.json));
  assert.match(first.json.token, /^hdk_/);
  const again = await w.admin.req('POST', url, {}, { 'idempotency-key': 'rotate-1' });
  assert.equal(again.status, 201);
  assert.equal(again.json.credential.id, first.json.credential.id);
  assert.equal(again.json.token, null);
  assert.equal(again.json.secretShownOnce, true);
  assert.equal(all(t.db, "SELECT id FROM credentials WHERE user_id = ? AND kind = 'agk' AND id > ?", a.id, a.credentialId).length, 1, 'one replacement');
});

test("only a person who manages the agent, or the agent itself with runs:write, lists its runs", async () => {
  const w = await world(t);
  const a = await agentWithKey(w, 'Runs Bot', ['runs:write', 'threads:read']);
  const reader = await w.admin.post(`/agents/${a.id}/credentials`, { name: 'reader', scopes: ['threads:read'] });
  assert.equal((await bearer(reader.json.token).get(`/agents/${a.id}/runs`)).status, 403, 'an agent key without runs:write');
  assert.equal((await w.bob.get(`/agents/${a.id}/runs`)).status, 404, "a member's session");
  assert.equal((await a.client.get(`/agents/${a.id}/runs`)).status, 200, 'control: the agent');
  assert.equal((await w.admin.get(`/agents/${a.id}/runs`)).status, 200, 'control: an admin');
});

test('only the requester reports a custom approval result, once, and only after claiming it', async () => {
  const w = await world(t);
  const a = await agentWithKey(w, 'Ask Bot', ['approvals:request', 'threads:read']);
  const b = await agentWithKey(w, 'Other Bot', ['approvals:request', 'threads:read']);
  const thread = await newThread(w.bob, w.pub);
  const req = await a.client.post(`/workspaces/${w.ws}/approvals`, { title: 'Refund', command: { refund: 1 }, threadId: thread.id });
  assert.equal(req.status, 202, JSON.stringify(req.json));
  const id = req.json.id as number;
  const report = (c: Client, status = 'executed') => c.post(`/approvals/${id}/result`, { status, result: { ok: true } });
  assert.equal((await report(a.client)).status, 409, 'pending: nothing to report');
  const decided = await w.admin.post(`/approvals/${id}/decision`, { decision: 'approve', commandHash: req.json.commandHash });
  assert.equal(decided.json.status, 'approved', JSON.stringify(decided.json));
  assert.equal((await report(a.client)).status, 409, 'approved but not claimed');
  assert.equal((await a.client.post(`/approvals/${id}/claim`, {})).status, 200);
  assert.equal((await report(b.client)).status, 404, 'another agent');
  assert.equal((await report(w.bob)).status, 404, "a person's session");
  assert.equal((await report(w.admin)).status, 404, "an admin's session");
  assert.equal((await report(a.client)).status, 200, 'control: the requester, after claiming');
  const retry = await report(a.client, 'failed');
  assert.equal(retry.status, 409, 'a second report');
  assert.equal(one<{ status: string }>(t.db, 'SELECT status FROM approvals WHERE id = ?', id)!.status, 'executed');
});
