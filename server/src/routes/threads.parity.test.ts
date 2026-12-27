import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { makeTestApp } from '../testing.ts';
import { capture, comment, newThread, world } from './threads.testkit.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

const comments = async (client: { get(u: string): Promise<{ json: any }> }, threadId: number, query = '') =>
  (await client.get(`/threads/${threadId}/comments${query}`)).json.comments as any[];
const systemRows = async (client: { get(u: string): Promise<{ json: any }> }, threadId: number) =>
  (await comments(client, threadId)).filter((c) => c.systemMessage).map((c) => c.systemMessage);

test('thread unread from a given comment, and for non-members', async () => {
  const w = await world(t);
  const th = await newThread(w.bob, w.pub);
  const c1 = await comment(w.cara, th.id);
  const c2 = await comment(w.cara, th.id);
  const c3 = await comment(w.cara, th.id);
  await w.bob.post(`/threads/${th.id}/read`, {});
  assert.equal((await w.bob.get(`/threads/${th.id}`)).json.thread.unread, false);

  let res = await w.bob.post(`/threads/${th.id}/unread`, { objIndex: c2.objIndex });
  assert.equal(res.status, 200);
  assert.equal(res.json.thread.lastReadObjIndex, c2.objIndex - 1);
  assert.equal(res.json.thread.unread, true);
  assert.equal(c1.objIndex < c2.objIndex, true);

  await w.bob.post(`/threads/${th.id}/read`, {});
  res = await w.bob.post(`/threads/${th.id}/unread`, {});
  assert.equal(res.json.thread.lastReadObjIndex, c3.objIndex - 1);

  assert.equal((await w.bob.post(`/threads/${th.id}/unread`, { objIndex: 0 })).json.thread.lastReadObjIndex, -1);
  assert.equal((await w.bob.post(`/threads/${th.id}/unread`, { objIndex: 999 })).json.thread.lastReadObjIndex, c3.objIndex - 1);
  assert.equal((await w.bob.post(`/threads/${th.id}/unread`, { objIndex: -1 })).status, 400);

  const secret = await newThread(w.bob, w.priv);
  assert.equal((await w.cara.post(`/threads/${secret.id}/unread`, { objIndex: 1 })).status, 404);
  assert.equal((await w.guest.post(`/threads/${th.id}/unread`, { objIndex: 1 })).status, 404);
});

test('pin, unpin, close, reopen, rename and move write system messages in the Twist shape', async () => {
  const w = await world(t);
  const ops = (await w.admin.post(`/workspaces/${w.ws}/channels`, { name: 'Ops' })).json.channel;
  const th = await newThread(w.bob, w.pub);
  const real = await comment(w.cara, th.id, { content: 'a real comment' });
  const seen = capture(t);

  assert.equal((await w.cara.post(`/threads/${th.id}/pin`)).status, 200);
  assert.equal((await w.cara.post(`/threads/${th.id}/pin`)).status, 200);
  assert.equal((await w.cara.post(`/threads/${th.id}/unpin`)).status, 200);
  await w.cara.post(`/threads/${th.id}/close`);
  await w.cara.post(`/threads/${th.id}/close`);
  await w.cara.post(`/threads/${th.id}/reopen`);
  assert.equal((await w.bob.patch(`/threads/${th.id}`, { title: 'Release plan v2' })).status, 200);
  assert.equal((await w.bob.patch(`/threads/${th.id}`, { title: 'Release plan v2' })).status, 200);
  assert.equal((await w.admin.post(`/threads/${th.id}/move`, { channelId: ops.id })).status, 200);

  const rows = await systemRows(w.bob, th.id);
  assert.deepEqual(rows.map((r) => r.type),
    ['THREAD_PINNED', 'THREAD_UNPINNED', 'THREAD_CLOSED', 'THREAD_REOPENED', 'THREAD_TITLE_UPDATED', 'THREAD_MOVED']);
  assert.equal(rows[0].initiatorId, w.ids.cara);
  assert.equal(rows[0].initiatorName, 'cara');
  assert.equal(rows[0].channelName, 'Dev');
  assert.equal(rows[0].native, true);
  assert.deepEqual([rows[4].oldTitle, rows[4].newTitle], ['Release plan', 'Release plan v2']);
  assert.equal(JSON.stringify(rows[5]).includes('Dev'), false, 'the old channel is not named');
  assert.deepEqual([rows[5].channelId, rows[5].channelName, rows[5].initiator], [ops.id, 'Ops', w.ids.admin]);

  const got = (await w.bob.get(`/threads/${th.id}`)).json.thread;
  assert.equal(got.commentCount, 1, 'system rows do not count as comments');
  assert.equal(got.lastObjIndex, real.objIndex + 6);
  assert.equal(got.snippet, 'a real comment');
  assert.equal(got.channelId, ops.id);
  assert.ok(seen.recipients('comment.created', (d) => d.systemMessage?.type === 'THREAD_MOVED').includes(w.ids.bob));
  const list = await comments(w.bob, th.id);
  assert.equal(list.every((c) => c.channelId === ops.id), true);
});

test('system message actions keep the neighbours\' role and membership checks', async () => {
  const w = await world(t);
  const secret = await newThread(w.bob, w.priv);
  for (const action of ['pin', 'unpin', 'close', 'reopen']) {
    assert.equal((await w.cara.post(`/threads/${secret.id}/${action}`)).status, 404, action);
  }
  assert.equal((await w.cara.post(`/threads/${secret.id}/move`, { channelId: w.pub })).status, 404);
  assert.equal((await w.cara.patch(`/threads/${secret.id}`, { title: 'x' })).status, 404);
  const clients = await newThread(w.admin, w.guestRoom);
  assert.equal((await w.guest.post(`/threads/${clients.id}/pin`)).status, 403);
  assert.equal((await w.guest.post(`/threads/${clients.id}/close`)).status, 403);
  assert.equal((await w.guest.post(`/threads/${clients.id}/comments`, { content: 'done', threadAction: 'close' })).status, 403);
  assert.deepEqual(await systemRows(w.admin, secret.id), []);
  assert.deepEqual(await systemRows(w.admin, clients.id), []);
});

test('a closing comment carries conclusion true and the close writes a system message', async () => {
  const w = await world(t);
  const th = await newThread(w.bob, w.pub);
  const closing = await comment(w.cara, th.id, { content: 'Shipped on Friday', threadAction: 'close' });
  assert.equal(closing.conclusion, true);
  const plain = await comment(w.cara, th.id, { content: 'Thanks all' });
  assert.equal(plain.conclusion, false);
  const reopening = await comment(w.bob, th.id, { content: 'Not shipped yet', threadAction: 'reopen' });
  assert.equal(reopening.conclusion, false);
  const list = await comments(w.bob, th.id);
  assert.deepEqual(list.map((c) => c.systemMessage?.type ?? c.content),
    ['Shipped on Friday', 'THREAD_CLOSED', 'Thanks all', 'Not shipped yet', 'THREAD_REOPENED']);
  assert.equal(list[0].conclusion, true);
  assert.equal((await w.bob.get(`/threads/${th.id}`)).json.thread.closed, false);
});

test('includeDeleted returns tombstones for comments', async () => {
  const w = await world(t);
  const th = await newThread(w.bob, w.pub);
  const c1 = await comment(w.cara, th.id, { content: 'one' });
  const c2 = await comment(w.cara, th.id, { content: 'two' });
  assert.equal((await w.admin.del(`/comments/${c1.id}`)).status, 200);
  assert.deepEqual((await comments(w.bob, th.id)).map((c) => c.id), [c2.id]);
  const withDeleted = await comments(w.bob, th.id, '?includeDeleted=1');
  assert.deepEqual(withDeleted.map((c) => c.id), [c1.id, c2.id]);
  assert.deepEqual(withDeleted[0], { id: c1.id, objIndex: c1.objIndex, creator: c1.creator, postedAt: c1.postedAt, mask: null, deleted: true });
  assert.equal(withDeleted[1].content, 'two');
  const secret = await newThread(w.bob, w.priv);
  assert.equal((await w.cara.get(`/threads/${secret.id}/comments?includeDeleted=1`)).status, 404);
});

test('closed filter on a channel\'s threads', async () => {
  const w = await world(t);
  const open = await newThread(w.bob, w.pub, { title: 'Open one' });
  const shut = await newThread(w.bob, w.pub, { title: 'Shut one' });
  await w.bob.post(`/threads/${shut.id}/close`);
  const ids = async (q: string) => (await w.cara.get(`/channels/${w.pub}/threads${q}`)).json.threads.map((x: any) => x.id).sort();
  assert.deepEqual(await ids('?closed=1'), [shut.id]);
  assert.deepEqual(await ids('?closed=0'), [open.id]);
  assert.deepEqual(await ids(''), [open.id, shut.id].sort());
  assert.equal((await w.cara.get(`/channels/${w.priv}/threads?closed=1`)).status, 404);
});

test('a thread or comment linking to another thread writes a reference on the target', async () => {
  const w = await world(t);
  const url = (th: { id: number }, ch = w.pub) => `http://localhost:8080/w/${w.ws}/ch/${ch}/t/${th.id}`;
  const target = await newThread(w.bob, w.pub, { title: 'Target' });
  const source = await newThread(w.cara, w.pub, { title: 'Source', content: `Background in [the plan](${url(target)})` });
  await comment(w.cara, source.id, { content: `Also see ${url(target)} and ${url(target)}` });
  const refs = (await systemRows(w.bob, target.id)).filter((r) => r.type === 'REFERENCE');
  assert.equal(refs.length, 1, 'one reference per source thread, however often it links');
  assert.deepEqual([refs[0].threadId, refs[0].channelId, refs[0].initiatorId], [source.id, w.pub, w.ids.cara]);
  assert.equal(refs[0].commentId, null);
  assert.equal(JSON.stringify(refs[0]).includes('Source'), false, 'ids only, no titles');
  const other = await newThread(w.cara, w.pub, { title: 'Other source' });
  const c = await comment(w.cara, other.id, { content: `Also see ${url(target)}` });
  const refs2 = (await systemRows(w.bob, target.id)).filter((r) => r.type === 'REFERENCE');
  assert.deepEqual([refs2.length, refs2[1].threadId, refs2[1].commentId], [2, other.id, c.id], 'control: a second source thread still writes');

  await comment(w.cara, target.id, { content: `self link ${url(target)}` });
  assert.equal((await systemRows(w.bob, target.id)).length, 2, 'a self link writes nothing');
  const foreign = await newThread(w.cara, w.pub, { title: 'Foreign link' });
  await comment(w.cara, foreign.id, { content: `http://localhost:8080/w/999/ch/${w.pub}/t/${target.id}` });
  assert.equal((await systemRows(w.bob, target.id)).length, 2, 'a link into another workspace writes nothing');

  const hidden = await newThread(w.bob, w.priv, { title: 'Secret plan' });
  await comment(w.cara, source.id, { content: `probe ${url(hidden, w.priv)}` });
  assert.deepEqual(await systemRows(w.bob, hidden.id), [], 'an author who cannot see the target cannot write on it');

  const leaky = await newThread(w.bob, w.priv, { title: 'Secret plan', content: `see ${url(target)}` });
  const redacted = (await systemRows(w.dan, target.id)).filter((r) => r.type === 'REFERENCE')[2];
  assert.equal(redacted.redacted, true);
  assert.equal(redacted.threadId, undefined);
  assert.equal(redacted.commentId, undefined);
  assert.equal(redacted.channelId, undefined);
  assert.equal(redacted.initiatorId, undefined, 'who wrote in the hidden thread is hidden too');
  assert.equal(redacted.initiatorName, undefined);
  assert.equal((await systemRows(w.bob, target.id)).filter((r) => r.type === 'REFERENCE')[2].initiatorName !== undefined, true, 'control: a viewer who can see the source keeps the name');
  assert.equal(leaky.title, 'Secret plan');
});

test('references are redacted per viewer at read time, including after access is lost', async () => {
  const w = await world(t);
  const target = await newThread(w.bob, w.pub, { title: 'Target' });
  const room = (await w.admin.post(`/workspaces/${w.ws}/channels`, { name: 'Side', public: false, userIds: [w.ids.cara, w.ids.bob] })).json.channel.id;
  await w.admin.put(`/channels/${room}/members`, { userIds: [w.ids.admin, w.ids.cara, w.ids.bob] });
  const source = await newThread(w.cara, room, { title: 'Side topic' });
  await comment(w.cara, source.id, { content: 'x' });
  await comment(w.cara, source.id, { content: `see http://localhost:8080/w/${w.ws}/ch/${w.pub}/t/${target.id}` });
  const ref = async (c: any) => (await systemRows(c, target.id)).find((r) => r.type === 'REFERENCE');
  assert.equal((await ref(w.bob)).threadId, source.id, 'a member of the side channel sees the ids');
  assert.equal((await ref(w.dan)).redacted, true, 'someone outside it sees the redacted form');
  assert.equal((await ref(w.dan)).threadId, undefined);

  await w.admin.put(`/channels/${room}/members`, { userIds: [w.ids.admin, w.ids.cara] });
  assert.equal((await ref(w.bob)).redacted, true, 'access lost afterwards: redacted on the next read');
  assert.equal((await ref(w.cara)).threadId, source.id);
  const exported = JSON.stringify(t.db.prepare('SELECT system_message FROM comments WHERE thread_id = ? AND system_message LIKE ?').all(target.id, '%REFERENCE%'));
  assert.equal(exported.includes('Side topic'), false, 'titles are never stored');
});
