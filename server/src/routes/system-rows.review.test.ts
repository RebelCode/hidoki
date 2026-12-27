import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { makeTestApp } from '../testing.ts';
import { publishComment, type CommentRow } from './comments.ts';
import { capture, comment, newThread, world } from './threads.testkit.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

const rows = async (client: { get(u: string): Promise<{ json: any }> }, threadId: number) =>
  ((await client.get(`/threads/${threadId}/comments`)).json.comments as any[]).filter((c) => c.systemMessage);

test('references: at most ten target threads per post, and none into an archived channel', async () => {
  const w = await world(t);
  const url = (id: number, ch = w.pub) => `http://localhost:8080/w/${w.ws}/ch/${ch}/t/${id}`;
  const targets = [];
  for (let i = 0; i < 12; i++) targets.push(await newThread(w.bob, w.pub, { title: 'Target ' + i }));
  const source = await newThread(w.cara, w.pub, { title: 'Source' });
  await comment(w.cara, source.id, { content: targets.map((x) => url(x.id)).join(' ') });
  const written = t.db.prepare("SELECT count(*) AS n FROM comments WHERE json_extract(system_message, '$.type') = 'REFERENCE'").get() as { n: number };
  assert.equal(written.n, 10);
  assert.equal((await rows(w.bob, targets[9]!.id)).length, 1, 'the tenth link still writes');
  assert.equal((await rows(w.bob, targets[10]!.id)).length, 0, 'the eleventh does not');

  const archivedCh = (await w.admin.post(`/workspaces/${w.ws}/channels`, { name: 'Old', userIds: [w.ids.bob, w.ids.cara] })).json.channel.id;
  const old = await newThread(w.bob, archivedCh, { title: 'Old target' });
  assert.equal((await w.admin.post(`/channels/${archivedCh}/archive`)).status, 200);
  const live = await newThread(w.bob, w.pub, { title: 'Live target' });
  await comment(w.cara, source.id, { content: `${url(old.id, archivedCh)} ${url(live.id)}` });
  assert.equal((t.db.prepare('SELECT count(*) AS n FROM comments WHERE thread_id = ? AND system_message IS NOT NULL').get(old.id) as any).n, 0);
  assert.equal((t.db.prepare('SELECT count(*) AS n FROM comments WHERE thread_id = ? AND system_message IS NOT NULL').get(live.id) as any).n, 1, 'control: the live target gets its reference');
});

test('pin and move rows hide a channel the reader cannot see, in reads and realtime', async () => {
  const w = await world(t);
  const th = await newThread(w.bob, w.priv, { title: 'Was secret' });
  assert.equal((await w.bob.post(`/threads/${th.id}/pin`)).status, 200);
  assert.equal((await w.admin.post(`/threads/${th.id}/move`, { channelId: w.pub })).status, 200);

  const pinDan = (await rows(w.dan, th.id)).find((r) => r.systemMessage.type === 'THREAD_PINNED')!.systemMessage;
  assert.equal(pinDan.channelName, undefined);
  assert.equal(pinDan.channelId, undefined);
  assert.equal(pinDan.redacted, true);
  const pinBob = (await rows(w.bob, th.id)).find((r) => r.systemMessage.type === 'THREAD_PINNED')!.systemMessage;
  assert.equal(pinBob.channelName, 'Secret', 'control: a member of the old channel still sees it');
  const moveDan = (await rows(w.dan, th.id)).find((r) => r.systemMessage.type === 'THREAD_MOVED')!.systemMessage;
  assert.equal(moveDan.channelName, 'Dev', 'the public destination stays named');

  const seen = capture(t);
  const pinRow = t.db.prepare("SELECT * FROM comments WHERE thread_id = ? AND json_extract(system_message, '$.type') = 'THREAD_PINNED'").get(th.id) as CommentRow;
  publishComment(t.deps, 'comment.created', pinRow);
  const byUser = new Map<number, any>();
  for (const s of seen.sent) if (s.event.type === 'comment.created') for (const u of s.userIds) byUser.set(u, (s.event.data as any).systemMessage);
  assert.equal(byUser.get(w.ids.dan)?.channelName, undefined);
  assert.equal(byUser.get(w.ids.dan)?.redacted, true);
  assert.equal(byUser.get(w.ids.bob)?.channelName, 'Secret');
});

test('a pin or move row with no channel id hides its channel name from everyone', async () => {
  const w = await world(t);
  const th = await newThread(w.bob, w.pub);
  for (const type of ['THREAD_PINNED', 'THREAD_MOVED']) {
    t.db.prepare(
      "INSERT INTO comments (id, thread_id, channel_id, workspace_id, creator, content, posted_at, obj_index, system_message) VALUES (?, ?, ?, ?, ?, '', 1, ?, ?)",
    ).run(type === 'THREAD_PINNED' ? 9001 : 9002, th.id, w.pub, w.ws, w.ids.bob, type === 'THREAD_PINNED' ? 50 : 51,
      JSON.stringify({ type, initiatorName: 'bob', channelId: null, channelName: 'Secret', channel_name: 'Secret' }));
  }
  for (const client of [w.bob, w.admin]) {
    const sms = (await rows(client, th.id)).map((r) => r.systemMessage);
    assert.equal(sms.length, 2);
    for (const sm of sms) {
      assert.equal(sm.channelName, undefined);
      assert.equal(sm.channel_name, undefined);
      assert.equal(sm.redacted, true);
    }
  }
});

test('a redacted reference hides its author in the creator column too', async () => {
  const w = await world(t);
  const url = (id: number) => `http://localhost:8080/w/${w.ws}/ch/${w.pub}/t/${id}`;
  const target = await newThread(w.cara, w.pub, { title: 'Target' });
  await newThread(w.bob, w.priv, { title: 'Hidden', content: `see ${url(target.id)}` });
  const forDan = (await rows(w.dan, target.id))[0];
  assert.equal(forDan.systemMessage.redacted, true);
  assert.equal(forDan.creator, null);
  const forBob = (await rows(w.bob, target.id))[0];
  assert.equal(forBob.creator, w.ids.bob, 'control: a viewer who can see the source sees the author');

  const seen = capture(t);
  publishComment(t.deps, 'comment.created', t.db.prepare('SELECT * FROM comments WHERE id = ?').get(forDan.id) as CommentRow);
  const toDan = seen.sent.find((s) => s.event.type === 'comment.created' && s.userIds.includes(w.ids.dan))!;
  assert.equal((toDan.event.data as any).creator, null);
});

test('a reference whose source thread could not be mapped reads as redacted, and nothing else leaks', async () => {
  const w = await world(t);
  const th = await newThread(w.bob, w.pub);
  t.db.prepare(
    "INSERT INTO comments (id, thread_id, channel_id, workspace_id, creator, content, posted_at, obj_index, system_message) VALUES (?, ?, ?, ?, ?, '', 1, ?, ?)",
  ).run(9100, th.id, w.pub, w.ws, w.ids.cara, 60, JSON.stringify({ type: 'REFERENCE', initiatorId: w.ids.cara, initiatorName: 'cara', channelName: 'Secret', extra: 'x' }));
  for (const client of [w.bob, w.admin]) {
    const [row] = await rows(client, th.id);
    assert.deepEqual(row.systemMessage, { type: 'REFERENCE', redacted: true });
    assert.equal(row.creator, null);
  }
});

test('system rows cannot be deleted or edited, and the comment count stays put', async () => {
  const w = await world(t);
  const th = await newThread(w.bob, w.pub);
  await comment(w.cara, th.id);
  await w.bob.post(`/threads/${th.id}/pin`);
  const count = () => (t.db.prepare('SELECT comment_count AS n FROM threads WHERE id = ?').get(th.id) as { n: number }).n;
  assert.equal(count(), 1);
  const pin = (await rows(w.bob, th.id))[0];
  assert.equal((await w.admin.del(`/comments/${pin.id}`)).status, 400);
  assert.equal((await w.bob.del(`/comments/${pin.id}`)).status, 400);
  assert.equal((await w.bob.patch(`/comments/${pin.id}`, { content: 'hijack' })).status, 400);
  assert.equal(count(), 1);
  assert.equal((await rows(w.bob, th.id)).length, 1);
});
