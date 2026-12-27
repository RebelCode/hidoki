import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { now } from '../db/db.ts';
import { notifyUsers } from '../services/notify.ts';
import { makeTestApp } from '../testing.ts';
import { world } from './threads.testkit.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

test('snooze endpoints set, expose and clear snoozeUntil on the me payload', async () => {
  const w = await world(t);
  const until = now() + 3600;
  assert.equal((await w.bob.get('/auth/me')).json.user.snoozeUntil, null);
  assert.equal((await w.bob.put('/me/snooze', { until: now() - 5 })).status, 400);
  assert.equal((await w.bob.put('/me/snooze', { until: 'soon' })).status, 400);
  assert.equal((await t.client().put('/me/snooze', { until })).status, 401);

  const set = await w.bob.put('/me/snooze', { until });
  assert.equal(set.status, 200);
  assert.equal(set.json.user.snoozeUntil, until);
  assert.equal((await w.bob.get('/auth/me')).json.user.snoozeUntil, until);
  assert.equal((await w.cara.get('/auth/me')).json.user.snoozeUntil, null, 'only the owner is snoozed');
  const others = (await w.cara.get(`/workspaces/${w.ws}/users`)).json;
  assert.equal(JSON.stringify(others).includes('snoozeUntil'), false, 'colleagues are not told');

  const cleared = await w.bob.del('/me/snooze');
  assert.equal(cleared.json.user.snoozeUntil, null);
  assert.equal((await w.bob.get('/auth/me')).json.user.snoozeUntil, null);
  assert.equal((await w.bob.patch('/me', { name: 'Bob B' })).json.user.snoozeUntil, null);
});

test('push fan-out skips snoozed users, mentions included, until the snooze ends', async () => {
  const w = await world(t);
  const base = { workspaceId: w.ws, userIds: [w.ids.bob, w.ids.cara], title: 'T', body: 'B', url: 'http://localhost:8080/x' };
  const sorted = (ids: number[]) => [...ids].sort((a, b) => a - b);
  assert.deepEqual(sorted(await notifyUsers(t.deps, { ...base, kind: 'message' })), sorted([w.ids.bob, w.ids.cara]), 'control: nobody snoozed');

  await w.bob.put('/me/snooze', { until: now() + 3600 });
  assert.deepEqual(await notifyUsers(t.deps, { ...base, kind: 'message' }), [w.ids.cara]);
  assert.deepEqual(await notifyUsers(t.deps, { ...base, kind: 'mention' }), [w.ids.cara]);
  assert.deepEqual(await notifyUsers(t.deps, { ...base, userIds: [w.ids.bob], kind: 'comment' }), []);

  t.db.prepare('UPDATE users SET snooze_until = ? WHERE id = ?').run(now() - 1, w.ids.bob);
  assert.deepEqual(sorted(await notifyUsers(t.deps, { ...base, kind: 'message' })), sorted([w.ids.bob, w.ids.cara]), 'an expired snooze delivers again');
  assert.equal((await w.bob.get('/auth/me')).json.user.snoozeUntil, null);
});
