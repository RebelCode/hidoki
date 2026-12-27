import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { inviteUser, makeTestApp } from '../testing.ts';
import { capture, comment, inboxIds, mention, newThread, pending, sorted, world } from './threads.testkit.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

const inInbox = async (w: Awaited<ReturnType<typeof world>>, threadId: number) => {
  const who: string[] = [];
  for (const name of ['admin', 'bob', 'cara', 'dan', 'guest'] as const) {
    if ((await inboxIds(w[name], w.ws)).includes(threadId)) who.push(name);
  }
  return who;
};

test('inbox rule: new thread notifies explicit recipients only', async () => {
  const w = await world(t);
  const th = await newThread(w.admin, w.pub, { recipients: [w.ids.bob] });
  assert.deepEqual(await inInbox(w, th.id), ['bob']);
  assert.deepEqual(th.recipients, [w.ids.bob]);
});

test('inbox rule: new thread notifies members of recipient groups', async () => {
  const w = await world(t);
  const g = (await w.admin.post(`/workspaces/${w.ws}/groups`, { name: 'Design', userIds: [w.ids.cara, w.ids.dan] })).json.group;
  const th = await newThread(w.admin, w.pub, { groups: [g.id] });
  assert.deepEqual(await inInbox(w, th.id), ['cara', 'dan']);
});

test('inbox rule: channel default recipients apply only when none are given', async () => {
  const w = await world(t);
  const g = (await w.admin.post(`/workspaces/${w.ws}/groups`, { name: 'Ops', userIds: [w.ids.dan] })).json.group;
  await w.admin.patch(`/channels/${w.pub}`, { defaultRecipients: [w.ids.cara], defaultGroups: [g.id], useDefaultRecipients: true });
  const byDefault = await newThread(w.admin, w.pub);
  assert.deepEqual(await inInbox(w, byDefault.id), ['cara', 'dan']);
  const explicit = await newThread(w.admin, w.pub, { recipients: [w.ids.bob] });
  assert.deepEqual(await inInbox(w, explicit.id), ['bob']);
  await w.admin.patch(`/channels/${w.pub}`, { useDefaultRecipients: false });
  const off = await newThread(w.admin, w.pub);
  assert.deepEqual(await inInbox(w, off.id), []);
});

test("inbox rule: notifyAudience 'channel' notifies all channel members", async () => {
  const w = await world(t);
  const th = await newThread(w.bob, w.pub, { notifyAudience: 'channel' });
  assert.deepEqual(await inInbox(w, th.id), ['admin', 'cara']);
});

test('inbox rule: comment notifies thread participants by default', async () => {
  const w = await world(t);
  const th = await newThread(w.admin, w.pub);
  await comment(w.bob, th.id);
  await w.cara.post('/reactions', { targetType: 'thread', targetId: th.id, emoji: '👍' });
  for (const name of ['admin', 'bob', 'cara'] as const) await w[name].post(`/threads/${th.id}/done`);
  await comment(w.dan, th.id);
  assert.deepEqual(await inInbox(w, th.id), ['admin', 'bob', 'cara']);
});

test('inbox rule: comment with explicit recipients notifies only them', async () => {
  const w = await world(t);
  const th = await newThread(w.admin, w.pub);
  await comment(w.bob, th.id);
  await w.admin.post(`/threads/${th.id}/done`);
  await comment(w.bob, th.id, { recipients: [w.ids.dan] });
  assert.deepEqual(await inInbox(w, th.id), ['dan']);
});

test("inbox rule: notifyAudience 'channel' and 'thread' widen comment recipients", async () => {
  const w = await world(t);
  const th = await newThread(w.admin, w.pub);
  await comment(w.bob, th.id, { recipients: [w.ids.dan], notifyAudience: 'thread' });
  assert.deepEqual(await inInbox(w, th.id), ['admin', 'dan']);
  await comment(w.admin, th.id, { recipients: [w.ids.dan], notifyAudience: 'channel' });
  assert.deepEqual(await inInbox(w, th.id), ['admin', 'bob', 'cara', 'dan']);
});

test('inbox rule: mentioned users are always notified and get a mention row', async () => {
  const w = await world(t);
  const g = (await w.admin.post(`/workspaces/${w.ws}/groups`, { name: 'Sales', userIds: [w.ids.cara] })).json.group;
  const th = await newThread(w.admin, w.pub, { recipients: [w.ids.bob], content: `ping ${mention('Dan', w.ids.dan)} and [Sales](mention://group/${g.id})` });
  assert.deepEqual(await inInbox(w, th.id), ['bob', 'cara', 'dan']);
  const mentions = (await w.dan.get(`/workspaces/${w.ws}/mentions`)).json.mentions;
  assert.equal(mentions.length, 1);
  assert.equal(mentions[0].threadId, th.id);
  assert.deepEqual((await w.dan.get(`/workspaces/${w.ws}/mentions`)).json.threads.map((x: any) => x.id), [th.id]);
  assert.equal((await w.bob.get(`/workspaces/${w.ws}/mentions`)).json.mentions.length, 0);
  const c = await comment(w.bob, th.id, { recipients: [w.ids.admin], content: `also ${mention('Dan', w.ids.dan)}` });
  const again = (await w.dan.get(`/workspaces/${w.ws}/mentions`)).json.mentions;
  assert.deepEqual(again.map((m: any) => [m.targetType, m.targetId]), [['comment', c.id], ['thread', th.id]]);
});

test('inbox rule: the author is never notified', async () => {
  const w = await world(t);
  const th = await newThread(w.admin, w.pub, { recipients: [w.ids.admin, w.ids.bob], notifyAudience: 'channel', content: mention('Me', w.ids.admin) });
  assert.deepEqual(await inInbox(w, th.id), ['bob', 'cara']);
  await comment(w.bob, th.id, { recipients: [w.ids.bob], content: mention('Me', w.ids.bob) });
  assert.equal((await inboxIds(w.bob, w.ws)).includes(th.id), true, 'still there from the thread');
  await w.bob.post(`/threads/${th.id}/done`);
  await comment(w.bob, th.id, { recipients: [w.ids.bob], content: mention('Me', w.ids.bob) });
  assert.equal((await inboxIds(w.bob, w.ws)).includes(th.id), false);
  assert.equal((await w.bob.get(`/workspaces/${w.ws}/mentions`)).json.mentions.length, 0);
});

test('inbox rule: muted users are skipped until muted_until, mentions still reach them', async () => {
  const w = await world(t);
  const th = await newThread(w.admin, w.pub);
  await comment(w.bob, th.id);
  await comment(w.admin, th.id);
  assert.equal((await inboxIds(w.bob, w.ws)).includes(th.id), true, 'participant is notified before muting');
  await w.bob.post(`/threads/${th.id}/done`);
  const future = Math.floor(Date.now() / 1000) + 3600;
  assert.equal((await w.bob.post(`/threads/${th.id}/mute`, { until: future })).json.thread.mutedUntil, future);
  await comment(w.admin, th.id);
  assert.equal((await inboxIds(w.bob, w.ws)).includes(th.id), false);
  await comment(w.admin, th.id, { content: `need you ${mention('Bob', w.ids.bob)}` });
  assert.equal((await inboxIds(w.bob, w.ws)).includes(th.id), true);
  await w.bob.post(`/threads/${th.id}/done`);
  await w.bob.post(`/threads/${th.id}/mute`, { until: Math.floor(Date.now() / 1000) - 1 });
  await comment(w.admin, th.id);
  assert.equal((await inboxIds(w.bob, w.ws)).includes(th.id), true, 'an expired mute no longer suppresses');

  const other = await newThread(w.admin, w.pub);
  await comment(w.cara, other.id);
  await w.cara.post(`/channels/${w.pub}/mute`, { until: future });
  await comment(w.admin, other.id);
  assert.equal((await inboxIds(w.cara, w.ws)).includes(other.id), false, 'channel mute suppresses too');
  const g = (await w.admin.post(`/workspaces/${w.ws}/groups`, { name: 'Reviewers', userIds: [w.ids.cara] })).json.group;
  await comment(w.admin, other.id, { content: `[Reviewers](mention://group/${g.id})` });
  assert.equal((await inboxIds(w.cara, w.ws)).includes(other.id), true, 'a group mention gets through the mute');
});

test('inbox rule: users who cannot see the channel are never notified', async () => {
  const w = await world(t);
  const events = capture(t);
  const th = await newThread(w.admin, w.priv, {
    recipients: [w.ids.bob, w.ids.cara, w.ids.guest], content: `${mention('Dan', w.ids.dan)} ${mention('Guest', w.ids.guest)}`,
  });
  assert.deepEqual(await inInbox(w, th.id), ['bob']);
  assert.deepEqual(events.recipients('inbox.updated'), sorted([w.ids.admin, w.ids.bob]), 'the author is told too, nobody who cannot see the channel');
  const stored = t.db.prepare('SELECT user_id FROM thread_user_state WHERE thread_id = ? AND in_inbox = 1').all(th.id) as { user_id: number }[];
  assert.deepEqual(stored.map((r) => r.user_id), [w.ids.bob], 'no hidden inbox rows for users who cannot see the channel');
  assert.equal((await w.dan.get(`/workspaces/${w.ws}/mentions`)).json.mentions.length, 0);
  const pubThread = await newThread(w.admin, w.pub, { recipients: [w.ids.guest] });
  assert.deepEqual(await inInbox(w, pubThread.id), [], 'guests are not members of public channels');
});

test('unread: obj_index tracking, read, unread, done/undone, counts', async () => {
  const w = await world(t);
  const th = await newThread(w.admin, w.pub, { recipients: [w.ids.bob] });
  assert.equal(th.lastObjIndex, 0);
  assert.equal(th.lastReadObjIndex, 0, 'author has read their own post');
  let bobView = (await w.bob.get(`/threads/${th.id}`)).json.thread;
  assert.equal(bobView.lastReadObjIndex, -1);
  assert.equal(bobView.unread, true);
  assert.deepEqual((await w.bob.get(`/workspaces/${w.ws}/unread`)).json.inbox, 1);

  await w.bob.post(`/threads/${th.id}/read`);
  assert.equal((await w.bob.get(`/workspaces/${w.ws}/unread`)).json.inbox, 0);
  const c1 = await comment(w.admin, th.id);
  const c2 = await comment(w.admin, th.id);
  assert.deepEqual([c1.objIndex, c2.objIndex], [1, 2]);
  bobView = (await w.bob.get(`/threads/${th.id}`)).json.thread;
  assert.deepEqual([bobView.lastObjIndex, bobView.lastReadObjIndex, bobView.unread], [2, 0, true]);
  const counts = (await w.bob.get(`/workspaces/${w.ws}/unread`)).json;
  assert.equal(counts.inbox, 1);
  assert.equal(counts.channels[String(w.pub)], 1);
  assert.equal(counts.messages, 0);
  assert.deepEqual((await w.bob.get(`/workspaces/${w.ws}/inbox?unreadOnly=1`)).json.threads.map((x: any) => x.id), [th.id]);

  await w.bob.post(`/threads/${th.id}/read`, { objIndex: 1 });
  assert.equal((await w.bob.get(`/threads/${th.id}`)).json.thread.lastReadObjIndex, 1);
  await w.bob.post(`/threads/${th.id}/read`);
  assert.deepEqual((await w.bob.get(`/workspaces/${w.ws}/unread`)).json, { inbox: 0, messages: 0, channels: {} });
  assert.equal((await w.bob.post(`/threads/${th.id}/unread`)).json.thread.lastReadObjIndex, 1);
  assert.equal((await w.bob.get(`/workspaces/${w.ws}/unread`)).json.inbox, 1);

  assert.equal((await w.bob.post(`/threads/${th.id}/done`)).json.thread.done, true);
  assert.deepEqual(await inboxIds(w.bob, w.ws), []);
  assert.deepEqual(await inboxIds(w.bob, w.ws, 'done'), [th.id]);
  assert.deepEqual(await inboxIds(w.bob, w.ws, 'all'), [th.id]);
  assert.equal((await w.bob.get(`/workspaces/${w.ws}/unread`)).json.inbox, 0, 'done threads do not count');
  await w.bob.post(`/threads/${th.id}/undone`);
  assert.deepEqual(await inboxIds(w.bob, w.ws), [th.id]);
  await comment(w.admin, th.id);
  assert.deepEqual(await inboxIds(w.bob, w.ws, 'done'), [], 'new activity brings a done thread back');
});

test('bulk inbox actions skip threads the user can no longer see', async () => {
  const w = await world(t);
  const hidden = await newThread(w.admin, w.priv, { recipients: [w.ids.bob] });
  const open = await newThread(w.admin, w.pub, { recipients: [w.ids.bob] });
  await w.admin.put(`/channels/${w.priv}/members`, { userIds: [w.ids.admin] });
  const events = capture(t);
  assert.equal((await w.bob.post(`/workspaces/${w.ws}/inbox/mark-all-read`)).json.count, 1);
  assert.equal((await w.bob.post(`/workspaces/${w.ws}/inbox/mark-all-done`)).json.count, 1);
  assert.equal(events.sent.some((s) => s.event.type === 'inbox.updated' && (s.event.data as any).threadId === hidden.id), false);
  const row = t.db.prepare('SELECT last_read_obj_index, done FROM thread_user_state WHERE thread_id = ? AND user_id = ?').get(hidden.id, w.ids.bob);
  assert.deepEqual({ ...(row as object) }, { last_read_obj_index: -1, done: 0 });
  assert.ok(open.id);
});

test('read never moves the cursor backwards; only unread does', async () => {
  const w = await world(t);
  const th = await newThread(w.admin, w.pub, { recipients: [w.ids.bob] });
  await comment(w.admin, th.id);
  await comment(w.admin, th.id);
  await w.bob.post(`/threads/${th.id}/read`);
  assert.equal((await w.bob.post(`/threads/${th.id}/read`, { objIndex: 1 })).json.thread.lastReadObjIndex, 2);
  const delayed = await pending(t, w.bob, 'POST', `/threads/${th.id}/read`, { objIndex: 2 });
  await comment(w.bob, th.id);
  delayed.release();
  assert.equal((await delayed.res).json.thread.lastReadObjIndex, 3);
  assert.equal((await w.bob.post(`/threads/${th.id}/unread`)).json.thread.lastReadObjIndex, 2);
});

test('unread.updated reaches every user whose counts changed', async () => {
  const w = await world(t);
  const events = capture(t);
  const th = await newThread(w.admin, w.pub, { recipients: [w.ids.bob] });
  assert.deepEqual(events.recipients('unread.updated'), sorted([w.ids.admin, w.ids.bob, w.ids.cara]));
  const caraCounts = events.sent.filter((s) => s.event.type === 'unread.updated' && s.userIds.includes(w.ids.cara)).pop()!.event.data as any;
  assert.equal(caraCounts.channels[String(w.pub)], 1);
  events.clear();
  await comment(w.cara, th.id);
  assert.deepEqual(events.recipients('unread.updated'), sorted([w.ids.admin, w.ids.bob, w.ids.cara]));
});

test('existing threads start as read for new members; later activity is unread', async () => {
  const w = await world(t);
  const open = await newThread(w.admin, w.pub);
  await comment(w.admin, open.id);
  const secret = await newThread(w.admin, w.priv);
  const room = await newThread(w.admin, w.guestRoom);
  const view = async (client: typeof w.bob, id: number) => {
    const th = (await client.get(`/threads/${id}`)).json.thread;
    return [th.lastReadObjIndex, th.unread];
  };
  assert.deepEqual(await view(w.cara, open.id), [-1, true], 'control: an existing member who never opened it still has it unread');

  const eve = await inviteUser(t, w.admin, w.ws, 'eve@example.com', 'USER');
  assert.deepEqual(await view(eve.client, open.id), [1, false], 'joining the workspace reads visible threads');
  assert.equal((await eve.client.get(`/threads/${secret.id}`)).status, 404);
  await comment(w.admin, open.id);
  assert.deepEqual(await view(eve.client, open.id), [1, true], 'activity after joining is unread');

  await w.admin.put(`/channels/${w.priv}/members`, { userIds: [w.ids.bob, w.ids.dan] });
  assert.deepEqual(await view(w.dan, secret.id), [0, false], 'added to a private channel');
  assert.deepEqual(await view(w.cara, open.id), [-1, true], 'other members are untouched');

  assert.deepEqual((await w.guest.get(`/threads/${room.id}`)).json.thread.unread, true);
  await w.admin.patch(`/workspaces/${w.ws}/users/${w.ids.guest}`, { role: 'USER' });
  assert.deepEqual(await view(w.guest, open.id), [2, false], 'a guest promoted to user reads the public channels it can now see');
  assert.equal((await w.guest.get(`/threads/${room.id}`)).json.thread.unread, true, 'state it already had is kept');

  const hidden = await w.admin.post(`/workspaces/${w.ws}/channels`, { name: 'Later', public: false });
  const old = await newThread(w.admin, hidden.json.channel.id);
  await w.admin.patch(`/channels/${hidden.json.channel.id}`, { public: true });
  assert.deepEqual(await view(w.cara, old.id), [0, false], 'a channel turned public reads for the newly allowed');

  const late = await newThread(w.admin, w.pub);
  assert.deepEqual(await view(w.dan, late.id), [-1, true]);
  await w.dan.post(`/channels/${w.pub}/join`);
  assert.deepEqual(await view(w.dan, late.id), [0, false], 'joining a channel reads its existing threads');
});

test('mark-all-read and mark-all-done only touch the active inbox of that user', async () => {
  const w = await world(t);
  const a = await newThread(w.admin, w.pub, { recipients: [w.ids.bob, w.ids.cara] });
  const b = await newThread(w.admin, w.pub, { recipients: [w.ids.bob] });
  const read = await w.bob.post(`/workspaces/${w.ws}/inbox/mark-all-read`);
  assert.equal(read.json.count, 2);
  assert.equal((await w.bob.get(`/workspaces/${w.ws}/unread`)).json.inbox, 0);
  assert.equal((await w.cara.get(`/workspaces/${w.ws}/unread`)).json.inbox, 1);
  assert.deepEqual(sorted(await inboxIds(w.bob, w.ws)), sorted([a.id, b.id]));
  await w.bob.post(`/workspaces/${w.ws}/inbox/mark-all-done`);
  assert.deepEqual(await inboxIds(w.bob, w.ws), []);
  assert.deepEqual(sorted(await inboxIds(w.bob, w.ws, 'done')), sorted([a.id, b.id]));
  assert.deepEqual(await inboxIds(w.cara, w.ws), [a.id]);
});

test('inbox, starred and mentions hide threads the user lost access to', async () => {
  const w = await world(t);
  const th = await newThread(w.admin, w.priv, { recipients: [w.ids.bob], content: mention('Bob', w.ids.bob) });
  await w.bob.post(`/threads/${th.id}/star`);
  assert.deepEqual(await inboxIds(w.bob, w.ws), [th.id]);
  assert.equal((await w.bob.get(`/workspaces/${w.ws}/starred`)).json.threads.length, 1);
  assert.equal((await w.bob.get(`/workspaces/${w.ws}/mentions`)).json.mentions.length, 1);
  await w.admin.put(`/channels/${w.priv}/members`, { userIds: [w.ids.admin] });
  assert.deepEqual(await inboxIds(w.bob, w.ws), []);
  assert.equal((await w.bob.get(`/workspaces/${w.ws}/starred`)).json.threads.length, 0);
  assert.equal((await w.bob.get(`/workspaces/${w.ws}/mentions`)).json.mentions.length, 0);
  assert.equal((await w.bob.get(`/workspaces/${w.ws}/unread`)).json.inbox, 0);
});
