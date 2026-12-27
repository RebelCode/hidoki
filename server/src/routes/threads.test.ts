import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { makeTestApp } from '../testing.ts';
import type { ChannelRow } from '../db/rows.ts';
import { createCommentRecord } from './comments.ts';
import { createThreadRecord, getThread } from './threads.ts';
import { capture, comment, inboxIds, mention, newThread, pending, sorted, world } from './threads.testkit.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

test('thread and comment lifecycle', async () => {
  const w = await world(t);
  const th = await newThread(w.bob, w.pub, { content: 'First **draft**', attachments: [{ url: 'https://example.com/spec.pdf', fileName: 'spec.pdf', mime: 'application/pdf', size: 10 }] });
  assert.equal(th.title, 'Release plan');
  assert.equal(th.creator, w.ids.bob);
  assert.deepEqual(th.participants, [w.ids.bob]);
  assert.equal(th.attachments[0].fileName, 'spec.pdf');
  assert.equal(th.snippet, 'First draft');

  const c1 = await comment(w.cara, th.id, { content: 'Looks *fine*' });
  const c2 = await comment(w.admin, th.id, { content: 'Agreed' });
  const got = (await w.bob.get(`/threads/${th.id}`)).json.thread;
  assert.deepEqual([got.commentCount, got.lastObjIndex, got.snippet, got.snippetCreator], [2, 2, 'Agreed', w.ids.admin]);
  assert.deepEqual(got.participants, sorted([w.ids.admin, w.ids.bob, w.ids.cara]));

  const list = (await w.bob.get(`/threads/${th.id}/comments`)).json.comments;
  assert.deepEqual(list.map((c: any) => c.id), [c1.id, c2.id]);
  assert.deepEqual((await w.bob.get(`/threads/${th.id}/comments?afterObjIndex=1`)).json.comments.map((c: any) => c.id), [c2.id]);
  assert.deepEqual((await w.bob.get(`/threads/${th.id}/comments?beforeObjIndex=3&limit=1`)).json.comments.map((c: any) => c.id), [c2.id]);

  assert.equal((await w.admin.patch(`/comments/${c1.id}`, { content: 'hijack' })).status, 403);
  const edited = await w.cara.patch(`/comments/${c1.id}`, { content: 'Looks great' });
  assert.equal(edited.json.comment.content, 'Looks great');
  assert.ok(edited.json.comment.lastEditedAt);
  assert.equal((await w.bob.del(`/comments/${c1.id}`)).status, 403);
  assert.equal((await w.admin.del(`/comments/${c1.id}`)).status, 200);
  assert.deepEqual((await w.bob.get(`/threads/${th.id}/comments`)).json.comments.map((c: any) => c.id), [c2.id]);
  assert.equal((await w.bob.get(`/threads/${th.id}`)).json.thread.commentCount, 1);
  assert.equal((await w.bob.patch(`/comments/${c1.id}`, { content: 'x' })).status, 404);

  assert.equal((await w.cara.patch(`/threads/${th.id}`, { title: 'nope' })).status, 403);
  const renamed = await w.bob.patch(`/threads/${th.id}`, { title: 'Release plan v2' });
  assert.equal(renamed.json.thread.title, 'Release plan v2');

  for (const [action, field, value] of [['pin', 'pinned', true], ['close', 'closed', true], ['star', 'starred', true],
    ['unstar', 'starred', false], ['reopen', 'closed', false], ['unpin', 'pinned', false]] as const) {
    assert.equal((await w.cara.post(`/threads/${th.id}/${action}`)).json.thread[field], value, action);
  }
  await w.cara.post(`/threads/${th.id}/pin`);
  assert.deepEqual((await w.bob.get(`/channels/${w.pub}/threads?pinned=1`)).json.threads.map((x: any) => x.id), [th.id]);
  await w.cara.post(`/threads/${th.id}/star`);
  assert.deepEqual((await w.cara.get(`/workspaces/${w.ws}/starred`)).json.threads.map((x: any) => x.id), [th.id]);
  assert.deepEqual((await w.bob.get(`/workspaces/${w.ws}/starred`)).json.threads, []);

  const older = await newThread(w.bob, w.pub, { title: 'Older' });
  t.db.prepare('UPDATE threads SET last_updated_at = last_updated_at - 100 WHERE id = ?').run(older.id);
  const page = (await w.bob.get(`/channels/${w.pub}/threads?limit=1`)).json.threads;
  assert.deepEqual(page.map((x: any) => x.id), [th.id]);
  assert.deepEqual((await w.bob.get(`/channels/${w.pub}/threads?before=${page[0].lastUpdatedAt}`)).json.threads.map((x: any) => x.id), [older.id]);

  assert.equal((await w.cara.del(`/threads/${th.id}`)).status, 403);
  assert.equal((await w.bob.del(`/threads/${th.id}`)).status, 200);
  assert.equal((await w.bob.get(`/threads/${th.id}`)).status, 404);
  assert.deepEqual((await w.bob.get(`/channels/${w.pub}/threads`)).json.threads.map((x: any) => x.id), [older.id]);
});

test('validation: archived channel, bad recipients, groups, attachments, empty comment', async () => {
  const w = await world(t);
  assert.equal((await w.admin.post(`/channels/${w.pub}/threads`, { title: '' })).status, 400);
  assert.equal((await w.admin.post(`/channels/${w.pub}/threads`, { title: 'x', recipients: [9999] })).status, 400);
  assert.equal((await w.admin.post(`/channels/${w.pub}/threads`, { title: 'x', groups: [9999] })).status, 400);
  assert.equal((await w.admin.post(`/channels/${w.pub}/threads`, { title: 'x', attachments: [{ fileId: 'missing' }] })).status, 400);
  assert.equal((await w.admin.post(`/channels/${w.pub}/threads`, { title: 'x', attachments: [{ url: 'javascript:alert(1)' }] })).status, 400);
  const th = await newThread(w.admin, w.pub);
  assert.equal((await w.admin.post(`/threads/${th.id}/comments`, { content: '  ' })).status, 400);
  await w.admin.post(`/channels/${w.pub}/archive`);
  assert.equal((await w.admin.post(`/channels/${w.pub}/threads`, { title: 'x' })).status, 403);
});

test('visibility: private channel and GUEST access on thread and comment endpoints', async () => {
  const w = await world(t);
  const secret = await newThread(w.admin, w.priv);
  const sc = await comment(w.bob, secret.id);
  const open = await newThread(w.admin, w.pub);
  const oc = await comment(w.admin, open.id);
  const room = await newThread(w.admin, w.guestRoom);

  for (const [who, threadId, commentId] of [['cara', secret.id, sc.id], ['guest', secret.id, sc.id], ['guest', open.id, oc.id]] as const) {
    const c = w[who];
    assert.equal((await c.get(`/threads/${threadId}`)).status, 404, `${who} GET thread`);
    assert.equal((await c.get(`/threads/${threadId}/comments`)).status, 404, `${who} GET comments`);
    assert.equal((await c.post(`/threads/${threadId}/comments`, { content: 'hi' })).status, 404, `${who} POST comment`);
    assert.equal((await c.patch(`/threads/${threadId}`, { title: 'x' })).status, 404, `${who} PATCH thread`);
    assert.equal((await c.del(`/threads/${threadId}`)).status, 404, `${who} DELETE thread`);
    assert.equal((await c.del(`/comments/${commentId}`)).status, 404, `${who} DELETE comment`);
    for (const action of ['star', 'done', 'read', 'pin', 'mute']) {
      assert.equal((await c.post(`/threads/${threadId}/${action}`, action === 'mute' ? { until: null } : {})).status, 404, `${who} ${action}`);
    }
  }
  assert.equal((await w.cara.get(`/channels/${w.priv}/threads`)).status, 404);
  assert.equal((await w.guest.get(`/channels/${w.pub}/threads`)).status, 404);
  assert.equal((await w.guest.post(`/channels/${w.pub}/threads`, { title: 'x' })).status, 404);

  assert.equal((await w.bob.get(`/threads/${secret.id}`)).status, 200);
  assert.equal((await w.guest.get(`/threads/${room.id}`)).status, 200);
  const gc = await comment(w.guest, room.id);
  assert.equal(gc.creator, w.ids.guest);
  assert.equal((await w.guest.post(`/threads/${room.id}/pin`)).status, 403, 'guests cannot pin');
  assert.equal((await w.guest.post(`/threads/${room.id}/star`)).status, 200);
  assert.equal((await w.guest.post(`/threads/${room.id}/move`, { channelId: w.pub })).status, 403);
});

test('move: comments follow, users who lose access get thread.deleted', async () => {
  const w = await world(t);
  const events = capture(t);
  const th = await newThread(w.admin, w.pub);
  await comment(w.admin, th.id, { content: 'moving soon' });
  assert.equal((await w.admin.post(`/threads/${th.id}/move`, { channelId: 99999 })).status, 404);
  events.clear();
  const moved = await w.admin.post(`/threads/${th.id}/move`, { channelId: w.priv });
  assert.equal(moved.json.thread.channelId, w.priv);
  assert.equal((await w.cara.get(`/threads/${th.id}`)).status, 404);
  assert.equal((await w.bob.get(`/threads/${th.id}/comments`)).json.comments[0].channelId, w.priv);
  assert.deepEqual(events.recipients('thread.deleted'), [w.ids.cara, w.ids.dan]);
  assert.deepEqual(events.recipients('thread.updated'), sorted([w.ids.admin, w.ids.bob]));
});

test('realtime: thread, comment and inbox events reach only users who can see them', async () => {
  const w = await world(t);
  const events = capture(t);

  const secret = await newThread(w.admin, w.priv, { recipients: [w.ids.bob, w.ids.cara], content: mention('Dan', w.ids.dan) });
  const canSeePriv = sorted([w.ids.admin, w.ids.bob]);
  assert.deepEqual(events.recipients('thread.created'), canSeePriv);
  assert.deepEqual(events.recipients('inbox.updated'), canSeePriv, 'the author is told too, nobody who cannot see the channel');
  assert.deepEqual(events.recipients('unread.updated'), canSeePriv);
  events.clear();

  const c = await comment(w.bob, secret.id, { notifyAudience: 'channel' });
  assert.deepEqual(events.recipients('comment.created'), canSeePriv);
  assert.deepEqual(events.recipients('thread.updated'), canSeePriv);
  assert.deepEqual(events.recipients('inbox.updated'), canSeePriv);
  events.clear();

  await w.bob.patch(`/comments/${c.id}`, { content: 'edited' });
  await w.admin.post('/reactions', { targetType: 'comment', targetId: c.id, emoji: '🎉' });
  await w.admin.del(`/comments/${c.id}`);
  assert.deepEqual(events.recipients('comment.updated'), canSeePriv);
  assert.deepEqual(events.recipients('reaction.updated'), canSeePriv);
  assert.deepEqual(events.recipients('comment.deleted'), canSeePriv);
  events.clear();

  const room = await newThread(w.admin, w.guestRoom, { recipients: [w.ids.guest] });
  assert.deepEqual(events.recipients('thread.created'), sorted([w.ids.admin, w.ids.guest]));
  events.clear();
  const open = await newThread(w.admin, w.pub, { notifyAudience: 'channel' });
  assert.deepEqual(events.recipients('thread.created'), sorted([w.ids.admin, w.ids.bob, w.ids.cara, w.ids.dan]));
  assert.equal(events.sent.some((s) => s.userIds.includes(w.ids.guest)), false, 'guest gets nothing from a public channel');
  events.clear();

  await w.admin.del(`/threads/${secret.id}`);
  assert.deepEqual(events.recipients('thread.deleted'), canSeePriv);
  assert.ok(room.id && open.id);
});

test('attached files follow the visibility of their thread and comment', async () => {
  const w = await world(t);
  const upload = async (client: typeof w.bob, name: string) => {
    const f = new FormData();
    f.append('workspaceId', String(w.ws));
    f.append('file', new Blob(['report body'], { type: 'text/plain' }), name);
    const res = await client.req('POST', '/files', f);
    assert.equal(res.status, 201);
    return res.json as { fileId: string; url: string };
  };
  const a = await upload(w.bob, 'a.txt');
  const b = await upload(w.bob, 'b.txt');
  assert.equal((await w.admin.post(`/channels/${w.priv}/threads`, { title: 'x', attachments: [{ fileId: a.fileId }] })).status, 400,
    'cannot attach a file you cannot read');
  const th = await newThread(w.bob, w.priv, { attachments: [{ fileId: a.fileId }] });
  assert.equal(th.attachments[0].url, a.url);
  await comment(w.bob, th.id, { content: '', attachments: [{ fileId: b.fileId }] });
  for (const f of [a, b]) {
    assert.equal((await w.admin.req('GET', f.url)).status, 200);
    assert.equal((await w.cara.req('GET', f.url)).status, 404);
  }
  await w.bob.patch(`/threads/${th.id}`, { attachments: [] });
  assert.equal((await w.admin.req('GET', a.url)).status, 404, 'removing the attachment unlinks the file');
});

test('createThreadRecord and createCommentRecord post with a mask and can notify the creator', async () => {
  const w = await world(t);
  const channel = t.db.prepare('SELECT * FROM channels WHERE id = ?').get(w.pub) as ChannelRow;
  const mask = { name: 'Deploy bot', avatarUrl: null };
  const events = capture(t);
  const th = createThreadRecord(t.deps, { channel, creatorId: w.ids.admin, creatorName: 'Ada', title: 'Deployed', content: 'v2 is live',
    notifyAudience: 'channel', mask, actorId: null });
  assert.deepEqual(events.recipients('thread.created'), sorted([w.ids.admin, w.ids.bob, w.ids.cara, w.ids.dan]));
  assert.deepEqual((await w.admin.get(`/threads/${th.id}`)).json.thread.mask, mask);
  assert.deepEqual(await inboxIds(w.admin, w.ws), [th.id], 'actorId null notifies the creator too');
  const c = createCommentRecord(t.deps, { thread: getThread(t.db, th.id)!, creatorId: w.ids.admin, creatorName: 'Ada', content: 'rolled back', mask });
  assert.equal(c.obj_index, 1);
  assert.equal((await w.bob.get(`/threads/${th.id}/comments`)).json.comments[0].mask.name, 'Deploy bot');
});

test('a post whose body arrives after the author lost channel access is rejected', async () => {
  const w = await world(t);
  const th = await newThread(w.admin, w.priv);
  const late = await pending(t, w.bob, 'POST', `/threads/${th.id}/comments`, { content: 'still here?' });
  const lateThread = await pending(t, w.bob, 'POST', `/channels/${w.priv}/threads`, { title: 'sneaky' });
  await w.admin.put(`/channels/${w.priv}/members`, { userIds: [w.ids.admin] });
  late.release();
  lateThread.release();
  assert.equal((await late.res).status, 404);
  assert.equal((await lateThread.res).status, 404);
  assert.equal((t.db.prepare('SELECT count(*) AS n FROM comments WHERE thread_id = ?').get(th.id) as { n: number }).n, 0);
  assert.equal((t.db.prepare("SELECT count(*) AS n FROM threads WHERE title = 'sneaky'").get() as { n: number }).n, 0);
});

test('an edit that lands after the thread moved to a private channel only notifies its new audience', async () => {
  const w = await world(t);
  const th = await newThread(w.bob, w.pub);
  const c = await comment(w.bob, th.id);
  const events = capture(t);
  const edit = await pending(t, w.bob, 'PATCH', `/comments/${c.id}`, { content: `secret plan ${mention('Cara', w.ids.cara)}` });
  const editThread = await pending(t, w.bob, 'PATCH', `/threads/${th.id}`, { content: `secret ${mention('Dan', w.ids.dan)}` });
  await w.admin.post(`/threads/${th.id}/move`, { channelId: w.priv });
  edit.release();
  editThread.release();
  assert.equal((await edit.res).status, 200);
  assert.equal((await editThread.res).status, 200);
  assert.deepEqual(await inboxIds(w.cara, w.ws), []);
  assert.deepEqual(await inboxIds(w.dan, w.ws), []);
  assert.equal((t.db.prepare('SELECT count(*) AS n FROM mentions').get() as { n: number }).n, 0);
  const leaked = events.sent.filter((s) => s.event.type !== 'thread.deleted' && (s.userIds.includes(w.ids.cara) || s.userIds.includes(w.ids.dan)));
  assert.deepEqual(leaked.map((s) => s.event.type), [], 'after the move they only hear that the thread left their view');
});

test('concurrent comments get distinct consecutive obj_index values', async () => {
  const w = await world(t);
  const th = await newThread(w.admin, w.pub);
  const posters = [w.admin, w.bob, w.cara, w.dan, w.admin, w.bob, w.cara, w.dan];
  const made = await Promise.all(posters.map((p, i) => comment(p, th.id, { content: `n${i}` })));
  assert.deepEqual(made.map((c) => c.objIndex).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8]);
  const got = (await w.admin.get(`/threads/${th.id}`)).json.thread;
  assert.deepEqual([got.lastObjIndex, got.commentCount], [8, 8]);
});

test('thread lists page with a (lastUpdatedAt, id) cursor so same-second threads are not skipped', async () => {
  const w = await world(t);
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await newThread(w.admin, w.pub, { title: `t${i}`, recipients: [w.ids.bob] })).id);
  t.db.prepare('UPDATE threads SET last_updated_at = 1000 WHERE id IN (?, ?, ?)').run(ids[0]!, ids[1]!, ids[2]!);
  for (const [client, url] of [[w.bob, `/workspaces/${w.ws}/inbox`], [w.bob, `/channels/${w.pub}/threads`]] as const) {
    const first = (await client.get(`${url}?limit=2`)).json.threads;
    const last = first[first.length - 1];
    const second = (await client.get(`${url}?limit=2&before=${last.lastUpdatedAt}&beforeId=${last.id}`)).json.threads;
    assert.deepEqual([...first, ...second].map((x: any) => x.id), [...ids].reverse(), url);
  }
});

test('snippetAttachments describe attachment-only posts for lists and mentions', async () => {
  const w = await world(t);
  const th = await newThread(w.admin, w.pub, { content: '', attachments: [{ url: 'https://example.com/shot.png', fileName: 'shot.png', mime: 'image/png', size: 5 }] });
  assert.equal(th.snippet, '');
  assert.deepEqual(th.snippetAttachments, [{ fileName: 'shot.png', mime: 'image/png' }]);
  await comment(w.bob, th.id, { content: mention('Cara', w.ids.cara) });
  assert.deepEqual((await w.admin.get(`/threads/${th.id}`)).json.thread.snippetAttachments, [], 'follows the latest comment');
  await comment(w.bob, th.id, { content: '', attachments: [
    { url: 'https://example.com/a.pdf', fileName: 'report.pdf', mime: 'application/pdf', size: 1 },
    { url: 'https://example.com/b.txt', fileName: 'notes.txt', mime: 'text/plain', size: 1 },
  ] });
  const listed = (await w.admin.get(`/channels/${w.pub}/threads`)).json.threads.find((x: any) => x.id === th.id);
  assert.deepEqual(listed.snippetAttachments.map((a: any) => a.fileName), ['report.pdf', 'notes.txt']);
  await comment(w.admin, th.id, { content: `see ${mention('Cara', w.ids.cara)}`, attachments: [{ url: 'https://example.com/c.png', fileName: 'c.png', mime: 'image/png', size: 1 }] });
  const items = (await w.cara.get(`/workspaces/${w.ws}/mentions`)).json.mentions;
  assert.deepEqual(items.map((m: any) => m.snippetAttachments), [[{ fileName: 'c.png', mime: 'image/png' }], []]);
});

test('editing in a new mention notifies only the newly mentioned user', async () => {
  const w = await world(t);
  const th = await newThread(w.admin, w.pub, { content: mention('Bob', w.ids.bob) });
  await w.bob.post(`/threads/${th.id}/done`);
  await w.admin.patch(`/threads/${th.id}`, { content: `${mention('Bob', w.ids.bob)} ${mention('Cara', w.ids.cara)}` });
  assert.deepEqual(await inboxIds(w.bob, w.ws), []);
  assert.deepEqual(await inboxIds(w.cara, w.ws), [th.id]);
  assert.equal((await w.bob.get(`/workspaces/${w.ws}/mentions`)).json.mentions.length, 1);
});

test('a content-only edit keeps the attachments', async () => {
  const w = await world(t);
  const att = [{ url: 'https://example.com/spec.pdf', fileName: 'spec.pdf', mime: 'application/pdf', size: 10 }];
  const th = await newThread(w.bob, w.pub, { content: 'With a file', attachments: att });
  const c = await comment(w.bob, th.id, { content: 'Comment with a file', attachments: att });
  const editedThread = (await w.bob.patch(`/threads/${th.id}`, { content: 'Still with a file' })).json.thread;
  assert.equal(editedThread.attachments.length, 1);
  const editedComment = (await w.bob.patch(`/comments/${c.id}`, { content: 'Comment still with a file' })).json.comment;
  assert.equal(editedComment.attachments.length, 1);
  const cleared = (await w.bob.patch(`/comments/${c.id}`, { attachments: [] })).json.comment;
  assert.equal(cleared.attachments.length, 0);
});

test('mark unread after the newest reply was deleted makes the last surviving reply unread', async () => {
  const w = await world(t);
  const th = await newThread(w.bob, w.pub, { content: 'root' });
  const a = await comment(w.cara, th.id, { content: 'A' });
  const b = await comment(w.cara, th.id, { content: 'B' });
  assert.equal((await w.cara.del(`/comments/${b.id}`)).status, 200);
  assert.equal((await w.bob.post(`/threads/${th.id}/unread`)).json.thread.lastReadObjIndex, a.objIndex - 1);
  assert.equal((await w.cara.del(`/comments/${a.id}`)).status, 200);
  assert.equal((await w.bob.post(`/threads/${th.id}/unread`)).json.thread.lastReadObjIndex, -1, 'only the root survives, so the whole thread is unread');
});
