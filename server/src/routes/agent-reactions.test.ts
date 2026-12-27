import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { makeTestApp } from '../testing.ts';
import { comment, newThread, world } from './threads.testkit.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

test('agent read surfaces show who reacted', async () => {
  const w = await world(t);
  const th = await newThread(w.admin, w.pub);
  const c = await comment(w.admin, th.id);
  await w.bob.post('/reactions', { targetType: 'thread', targetId: th.id, emoji: '👀' });
  await w.bob.post('/reactions', { targetType: 'comment', targetId: c.id, emoji: '👍' });

  const tr = (await w.admin.get(`/threads/${th.id}/transcript?format=json`)).json;
  assert.equal(tr.posts.length, 2);
  assert.deepEqual(Object.keys(tr.posts[0].reactions), ['👀']);
  assert.equal(tr.posts[0].reactions['👀'][0].id, w.ids.bob);
  assert.ok(tr.posts[1].reactions['👍'][0].name.length > 0);
  const md = (await w.admin.get(`/threads/${th.id}/transcript`)).json.markdown as string;
  assert.match(md, new RegExp(`Reactions: 👍 ${tr.posts[1].reactions['👍'][0].name}`));

  const listed = (await w.admin.get(`/channels/${w.pub}/threads`)).json;
  const row = (listed.threads ?? listed.data).find((x: any) => x.id === th.id);
  assert.deepEqual(row.snippetReactions, { '👍': [w.ids.bob] }, 'snippet is the last comment, so its reactions');

  const res = (await w.admin.get(`/workspaces/${w.ws}/search?q=${encodeURIComponent(c.content ?? 'x')}`)).json;
  const hits = res.results ?? res.data ?? [];
  assert.ok(hits.length > 0, 'search found the comment');
  for (const hit of hits) assert.ok(hit.reactions, 'search hits carry reactions');
});

test('conversation transcripts and lists show reactions', async () => {
  const w = await world(t);
  const conv = (await w.admin.post(`/workspaces/${w.ws}/conversations`, { userIds: [w.ids.bob], content: 'ready?' })).json.conversation;
  const msgs = (await w.admin.get(`/conversations/${conv.id}/messages`)).json;
  const msg = (msgs.messages ?? msgs.data)[0];
  await w.bob.post('/reactions', { targetType: 'message', targetId: msg.id, emoji: '👍' });

  const tr = (await w.admin.get(`/conversations/${conv.id}/transcript?format=json`)).json;
  assert.equal(tr.posts[0].reactions['👍'][0].id, w.ids.bob);
  const md = (await w.admin.get(`/conversations/${conv.id}/transcript`)).json.markdown as string;
  assert.match(md, /Reactions: 👍 /);

  const list = (await w.admin.get(`/workspaces/${w.ws}/conversations`)).json;
  const row = (list.conversations ?? list.data).find((x: any) => x.id === conv.id);
  assert.deepEqual(row.snippetReactions, { '👍': [w.ids.bob] });
});
