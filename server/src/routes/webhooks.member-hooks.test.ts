import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { one } from '../db/db.ts';
import { world } from './threads.testkit.ts';
import { makeTestApp } from '../testing.ts';

// A member who installs an incoming webhook can list and remove it, never anyone else's. Turning
// Prevent members from installing integrations back on pauses their hooks without killing them.

let t: ReturnType<typeof makeTestApp> | undefined;
afterEach(() => {
  t?.cleanup();
  t = undefined;
});

async function setup() {
  t = makeTestApp();
  const w = await world(t);
  assert.equal((await w.admin.req('PATCH', `/workspaces/${w.ws}`, { preventIntegrations: false })).status, 200);
  const make = async (c: typeof w.bob, name: string) => {
    const res = await c.post(`/workspaces/${w.ws}/webhooks/incoming`, { name, channelId: w.pub });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return res.json as { webhook: { id: number }; token: string };
  };
  return { t, w, bob: await make(w.bob, 'Bob CI'), cara: await make(w.cara, 'Cara CI'), admin: await make(w.admin, 'Admin CI') };
}

const ids = (res: { json: any }) => (res.json.webhooks as { id: number }[]).map((h) => h.id);

test('a member lists and deletes only the incoming hooks they made', async () => {
  const { w, bob, cara, admin } = await setup();
  assert.deepEqual(ids(await w.admin.get(`/workspaces/${w.ws}/webhooks/incoming`)), [bob.webhook.id, cara.webhook.id, admin.webhook.id], 'control: an admin sees all three');
  assert.deepEqual(ids(await w.bob.get(`/workspaces/${w.ws}/webhooks/incoming`)), [bob.webhook.id]);
  assert.deepEqual(ids(await w.guest.get(`/workspaces/${w.ws}/webhooks/incoming`)), []);

  assert.equal((await w.bob.del(`/workspaces/${w.ws}/webhooks/incoming/${cara.webhook.id}`)).status, 404, "not cara's");
  assert.equal((await w.bob.del(`/workspaces/${w.ws}/webhooks/incoming/${admin.webhook.id}`)).status, 404, "not the admin's");
  assert.equal((await w.bob.del(`/workspaces/${w.ws}/webhooks/incoming/${bob.webhook.id}`)).status, 200);
  assert.deepEqual(ids(await w.admin.get(`/workspaces/${w.ws}/webhooks/incoming`)), [cara.webhook.id, admin.webhook.id]);
  assert.equal((await w.admin.del(`/workspaces/${w.ws}/webhooks/incoming/${cara.webhook.id}`)).status, 200, 'an admin removes anyone\'s');
});

test("turning the prevention on and off again pauses a member's hook instead of disabling it", async () => {
  const { t, w, bob } = await setup();
  const anon = t.client();
  assert.equal((await anon.post(`/hooks/${bob.token}`, { title: 'Build', content: 'green' })).status, 201, 'control: it posts');
  await w.admin.req('PATCH', `/workspaces/${w.ws}`, { preventIntegrations: true });
  const paused = await anon.post(`/hooks/${bob.token}`, { title: 'Build', content: 'red' });
  assert.equal(paused.status, 403);
  assert.equal(paused.json.error.code, 'integrations_prevented');
  assert.equal(one<{ disabled: number }>(t.db, 'SELECT disabled FROM incoming_webhooks WHERE id = ?', bob.webhook.id)!.disabled, 0);

  await w.admin.req('PATCH', `/workspaces/${w.ws}`, { preventIntegrations: false });
  assert.equal((await anon.post(`/hooks/${bob.token}`, { title: 'Build', content: 'green again' })).status, 201, 'it posts again');
});
