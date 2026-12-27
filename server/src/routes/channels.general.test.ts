import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { makeTestApp } from '../testing.ts';
import { capture, world } from './threads.testkit.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

test('a channel created with generalThread opens with a read "General" thread carrying the intro row', async () => {
  const w = await world(t);
  const events = capture(t);
  const res = await w.bob.post(`/workspaces/${w.ws}/channels`, { name: 'Launch', public: false, userIds: [w.ids.cara], generalThread: true });
  assert.equal(res.status, 201);
  const channelId = res.json.channel.id as number;

  const threads = (await w.cara.get(`/channels/${channelId}/threads`)).json.threads as any[];
  assert.equal(threads.length, 1);
  const general = threads[0];
  assert.equal(general.title, 'General');
  assert.equal(general.content, '');
  assert.equal(general.creator, w.ids.bob);
  assert.deepEqual(general.systemMessage, { type: 'GENERAL_THREAD_CREATED', native: true });
  for (const who of [w.bob, w.cara]) assert.equal((await who.get(`/threads/${general.id}`)).json.thread.unread, false);
  assert.deepEqual(events.recipients('thread.created', (d) => d.id === general.id), [w.ids.bob, w.ids.cara].sort((a, b) => a - b));
  assert.equal((await w.dan.get(`/threads/${general.id}`)).status, 404, 'private: outsiders still see nothing');
});

test('channels created without the flag stay empty', async () => {
  const w = await world(t);
  const res = await w.bob.post(`/workspaces/${w.ws}/channels`, { name: 'Quiet' });
  assert.equal(res.status, 201);
  assert.deepEqual((await w.bob.get(`/channels/${res.json.channel.id}/threads`)).json.threads, []);
  assert.equal((await w.bob.post(`/workspaces/${w.ws}/channels`, { name: 'Bad', generalThread: 'yes' })).status, 400);
});
