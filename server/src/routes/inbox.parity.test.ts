import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { makeTestApp } from '../testing.ts';
import { inboxIds, mention, newThread, world } from './threads.testkit.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

test('inbox favorites filter keeps threads from favorite channels only', async () => {
  const w = await world(t);
  const ops = (await w.admin.post(`/workspaces/${w.ws}/channels`, { name: 'Ops', userIds: [w.ids.bob] })).json.channel.id;
  const inDev = await newThread(w.cara, w.pub, { content: mention('bob', w.ids.bob) });
  const inOps = await newThread(w.cara, ops, { content: mention('bob', w.ids.bob) });
  assert.deepEqual((await inboxIds(w.bob, w.ws)).sort(), [inDev.id, inOps.id].sort());
  assert.deepEqual(await inboxIds(w.bob, w.ws, 'active&favorites=1'), [], 'no favorites yet');

  await w.bob.post(`/channels/${ops}/favorite`);
  assert.deepEqual(await inboxIds(w.bob, w.ws, 'active&favorites=1'), [inOps.id]);
  assert.deepEqual((await inboxIds(w.bob, w.ws, 'active&favorites=0')).sort(), [inDev.id, inOps.id].sort());
  assert.deepEqual(await inboxIds(w.cara, w.ws, 'active&favorites=1'), [], 'favorites are per person');
  assert.equal((await w.guest.get(`/workspaces/${w.ws}/inbox?favorites=1`)).status, 200);
  assert.equal((await t.client().get(`/workspaces/${w.ws}/inbox?favorites=1`)).status, 401);
});
