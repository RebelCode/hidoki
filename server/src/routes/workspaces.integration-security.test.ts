import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { one, run } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { world } from './threads.testkit.ts';
import { makeTestApp } from '../testing.ts';

let t: ReturnType<typeof makeTestApp> | undefined;
afterEach(() => {
  t?.cleanup();
  t = undefined;
});

test('migration 66 leaves an existing team admin-only for integrations', () => {
  t = makeTestApp();
  t.db.exec('ALTER TABLE workspaces DROP COLUMN prevent_integrations');
  run(t.db, 'DELETE FROM schema_migrations WHERE version = 66');
  run(t.db, "INSERT INTO workspaces (id, name, created_at) VALUES (900, 'Old team', 0)");
  assert.ok(migrate(t.db).applied.includes(66));
  assert.equal(one<{ v: number }>(t.db, 'SELECT prevent_integrations AS v FROM workspaces WHERE id = 900')!.v, 1);
});

test('members cannot install an incoming webhook until an admin turns Prevent members from installing integrations off', async () => {
  t = makeTestApp();
  const w = await world(t);
  assert.equal((await w.admin.get(`/workspaces/${w.ws}`)).json.workspace.preventIntegrations, true, 'admin-only by default, as before');
  const hook = { name: 'CI', channelId: w.pub };
  assert.equal((await w.bob.post(`/workspaces/${w.ws}/webhooks/incoming`, hook)).status, 403);
  assert.equal((await w.bob.req('PATCH', `/workspaces/${w.ws}`, { preventIntegrations: false })).status, 403, 'a member cannot change the rule');
  assert.equal((await w.admin.req('PATCH', `/workspaces/${w.ws}`, { preventIntegrations: 'no' })).status, 400);

  const off = await w.admin.req('PATCH', `/workspaces/${w.ws}`, { preventIntegrations: false });
  assert.equal(off.status, 200);
  assert.equal(off.json.workspace.preventIntegrations, false);
  const made = await w.bob.post(`/workspaces/${w.ws}/webhooks/incoming`, hook);
  assert.equal(made.status, 201, 'a member installs an incoming webhook');
  assert.deepEqual((await w.bob.get(`/workspaces/${w.ws}/webhooks/incoming`)).json.webhooks.map((h: { id: number }) => h.id), [made.json.webhook.id], 'the member sees the hook they made');
  assert.equal((await w.guest.post(`/workspaces/${w.ws}/webhooks/incoming`, { name: 'G', channelId: w.guestRoom })).status, 403, 'a guest never installs');
  const anon = t.client();
  assert.equal((await anon.post(`/hooks/${made.json.token}`, { title: 'Build', content: 'green' })).status, 201, "and the member's hook posts");

  await w.admin.req('PATCH', `/workspaces/${w.ws}`, { preventIntegrations: true });
  assert.equal((await w.bob.post(`/workspaces/${w.ws}/webhooks/incoming`, hook)).status, 403, 'switching it back on closes it again');
  assert.equal((await anon.post(`/hooks/${made.json.token}`, { title: 'Build', content: 'red' })).status, 403, "and stops the member's hook");
  assert.equal((await w.admin.post(`/workspaces/${w.ws}/webhooks/incoming`, hook)).status, 201, 'admins always install');
});
