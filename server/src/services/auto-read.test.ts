import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { all, one, run } from '../db/db.ts';
import { comment, mention, newThread, world } from '../routes/threads.testkit.ts';
import { makeTestApp } from '../testing.ts';
import { localDay, startAutoRead, sweepAutoRead } from './auto-read.ts';
import { advanceRead } from './notify.ts';

let t: ReturnType<typeof makeTestApp> | undefined;
afterEach(() => {
  t?.cleanup();
  t = undefined;
});

const unread = (app: NonNullable<typeof t>, userId: number, channelId: number) => all<{ id: number }>(app.db,
  `SELECT th.id FROM threads th LEFT JOIN thread_user_state s ON s.thread_id = th.id AND s.user_id = ?
   WHERE th.channel_id = ? AND coalesce(s.last_read_obj_index, -1) < th.last_obj_index ORDER BY th.id`, userId, channelId).map((r) => r.id);

// 03:00 UTC on 10 December: already the 10th in Tokyo, still the 9th in Los Angeles.
const AT = Date.UTC(2026, 11, 10, 3, 0) / 1000;
const stamp = (app: NonNullable<typeof t>, channelId: number, userId: number, day: string) =>
  run(app.db, 'UPDATE channel_members SET auto_read_day = ? WHERE channel_id = ? AND user_id = ?', day, channelId, userId);
const backdate = (app: NonNullable<typeof t>) => run(app.db, 'UPDATE threads SET last_updated_at = ?', AT - 2 * 86400);
const setZone = (app: NonNullable<typeof t>, userId: number, zone: string) => run(app.db, 'UPDATE users SET timezone = ? WHERE id = ?', zone, userId);

test('the setting is per person, off by default, and needs membership', async () => {
  t = makeTestApp();
  const w = await world(t);
  const get = async (c: typeof w.bob) => (await c.get(`/channels/${w.pub}`)).json.channel.autoReadDaily;
  assert.equal(await get(w.bob), false);
  const on = await w.bob.post(`/channels/${w.pub}/auto-read`, { enabled: true });
  assert.equal(on.status, 200);
  assert.equal(on.json.channel.autoReadDaily, true);
  assert.equal(await get(w.bob), true);
  assert.equal(await get(w.cara), false);
  assert.equal((await w.bob.post(`/channels/${w.pub}/auto-read`, { enabled: false })).json.channel.autoReadDaily, false);
  assert.equal((await w.dan.post(`/channels/${w.pub}/auto-read`, { enabled: true })).status, 403);
  assert.equal((await w.bob.post(`/channels/${w.pub}/auto-read`, { enabled: 'yes' })).status, 400);
});

test('turning it on does not clear what is unread now', async () => {
  t = makeTestApp();
  const w = await world(t);
  const th = await newThread(w.admin, w.pub);
  await w.bob.post(`/channels/${w.pub}/auto-read`, { enabled: true });
  assert.equal(sweepAutoRead(t.deps), 0);
  assert.deepEqual(unread(t, w.ids.bob, w.pub), [th.id]);
});

test('the sweep marks unread threads read for opted-in people only, and is idempotent', async () => {
  t = makeTestApp();
  const w = await world(t);
  const a = await newThread(w.admin, w.pub, { title: 'A' });
  const b = await newThread(w.admin, w.pub, { title: 'B' });
  await comment(w.admin, b.id);
  const other = await newThread(w.admin, w.priv, { title: 'Other channel' });
  await w.bob.post(`/channels/${w.pub}/auto-read`, { enabled: true });
  stamp(t, w.pub, w.ids.bob, '2026-12-09');
  setZone(t, w.ids.bob, 'Asia/Tokyo');
  backdate(t);
  assert.deepEqual(unread(t, w.ids.bob, w.pub), [a.id, b.id]);

  assert.equal(sweepAutoRead(t.deps, AT), 1);
  assert.deepEqual(unread(t, w.ids.bob, w.pub), []);
  assert.deepEqual(unread(t, w.ids.cara, w.pub), [a.id, b.id], 'cara has not opted in');
  assert.deepEqual(unread(t, w.ids.bob, w.priv), [other.id], 'other channels are untouched');

  const late = await newThread(w.admin, w.pub, { title: 'Later the same day' });
  assert.equal(sweepAutoRead(t.deps, AT + 3600), 0);
  assert.deepEqual(unread(t, w.ids.bob, w.pub), [late.id]);
});

test('threads that mention the person stay unread, in the body or in an unread comment', async () => {
  t = makeTestApp();
  const w = await world(t);
  const plain = await newThread(w.admin, w.pub, { title: 'Plain' });
  const inBody = await newThread(w.admin, w.pub, { title: 'Body', content: `Can you check ${mention('Bob', w.ids.bob)}` });
  const inComment = await newThread(w.admin, w.pub, { title: 'Comment' });
  await comment(w.admin, inComment.id, { content: `Ping ${mention('Bob', w.ids.bob)}` });
  const alreadyRead = await newThread(w.admin, w.pub, { title: 'Mention read' });
  await comment(w.admin, alreadyRead.id, { content: `Old ping ${mention('Bob', w.ids.bob)}` });
  advanceRead(t.db, alreadyRead.id, w.ids.bob, 1);
  await comment(w.admin, alreadyRead.id, { content: 'Plain follow-up' });
  await w.bob.post(`/channels/${w.pub}/auto-read`, { enabled: true });
  stamp(t, w.pub, w.ids.bob, '2026-12-09');
  setZone(t, w.ids.bob, 'Asia/Tokyo');
  backdate(t);

  sweepAutoRead(t.deps, AT);
  const left = unread(t, w.ids.bob, w.pub);
  assert.ok(!left.includes(plain.id));
  assert.ok(left.includes(inBody.id));
  assert.ok(left.includes(inComment.id));
  assert.ok(!left.includes(alreadyRead.id), 'the mention was already read, only a plain comment is new');
});

test('the day boundary is the person\'s own timezone', async () => {
  t = makeTestApp();
  const w = await world(t);
  await newThread(w.admin, w.pub);
  for (const id of [w.ids.bob, w.ids.cara]) {
    run(t.db, 'UPDATE channel_members SET auto_read_daily = 1, auto_read_day = ? WHERE channel_id = ? AND user_id = ?', '2026-12-09', w.pub, id);
  }
  setZone(t, w.ids.bob, 'Asia/Tokyo');
  setZone(t, w.ids.cara, 'America/Los_Angeles');
  backdate(t);

  assert.equal(sweepAutoRead(t.deps, AT), 1);
  assert.equal(unread(t, w.ids.bob, w.pub).length, 0, 'it is already the 10th in Tokyo');
  assert.equal(unread(t, w.ids.cara, w.pub).length, 1, 'it is still the 9th in Los Angeles');
  assert.equal(one<{ auto_read_day: string }>(t.db, 'SELECT auto_read_day FROM channel_members WHERE channel_id = ? AND user_id = ?', w.pub, w.ids.cara)!.auto_read_day, '2026-12-09');

  assert.equal(sweepAutoRead(t.deps, AT + 8 * 3600), 1);
  assert.equal(unread(t, w.ids.cara, w.pub).length, 0, 'Los Angeles reaches the 10th');
});

test('activity after the person\'s local midnight stays unread', async () => {
  t = makeTestApp();
  const w = await world(t);
  const before = await newThread(w.admin, w.pub, { title: 'Yesterday' });
  const after = await newThread(w.admin, w.pub, { title: 'This morning' });
  await w.bob.post(`/channels/${w.pub}/auto-read`, { enabled: true });
  stamp(t, w.pub, w.ids.bob, '2026-12-09');
  setZone(t, w.ids.bob, 'Asia/Tokyo');
  const tokyoMidnight = Date.UTC(2026, 11, 9, 15, 0) / 1000;
  run(t.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', tokyoMidnight - 60, before.id);
  run(t.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', tokyoMidnight, after.id);

  assert.equal(sweepAutoRead(t.deps, AT), 1);
  assert.deepEqual(unread(t, w.ids.bob, w.pub), [after.id]);
});

test('moving to an earlier timezone neither sweeps nor rewinds the stamp', async () => {
  t = makeTestApp();
  const w = await world(t);
  await newThread(w.admin, w.pub);
  await w.bob.post(`/channels/${w.pub}/auto-read`, { enabled: true });
  stamp(t, w.pub, w.ids.bob, '2026-12-10');
  setZone(t, w.ids.bob, 'America/Los_Angeles');
  backdate(t);

  assert.equal(sweepAutoRead(t.deps, AT), 0);
  assert.equal(unread(t, w.ids.bob, w.pub).length, 1);
  assert.equal(one<{ auto_read_day: string }>(t.db, 'SELECT auto_read_day FROM channel_members WHERE channel_id = ? AND user_id = ?', w.pub, w.ids.bob)!.auto_read_day, '2026-12-10');
});

test('turning it on again while on keeps the stamp', async () => {
  t = makeTestApp();
  const w = await world(t);
  await w.bob.post(`/channels/${w.pub}/auto-read`, { enabled: true });
  stamp(t, w.pub, w.ids.bob, '2026-12-01');
  assert.equal((await w.bob.post(`/channels/${w.pub}/auto-read`, { enabled: true })).status, 200);
  assert.equal(one<{ auto_read_day: string }>(t.db, 'SELECT auto_read_day FROM channel_members WHERE channel_id = ? AND user_id = ?', w.pub, w.ids.bob)!.auto_read_day, '2026-12-01');
});

test('stopping before the startup tick means no sweep runs', async () => {
  t = makeTestApp();
  const w = await world(t);
  await newThread(w.admin, w.pub);
  await w.bob.post(`/channels/${w.pub}/auto-read`, { enabled: true });
  stamp(t, w.pub, w.ids.bob, '2000-01-01');
  run(t.db, 'UPDATE threads SET last_updated_at = 1');
  startAutoRead(t.deps).stop();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(unread(t, w.ids.bob, w.pub).length, 1);

  const running = startAutoRead(t.deps);
  await new Promise((resolve) => setTimeout(resolve, 50));
  running.stop();
  assert.equal(unread(t, w.ids.bob, w.pub).length, 0, 'control: without stop the startup tick sweeps');
});

test('an unknown timezone falls back to UTC', () => {
  assert.equal(localDay('UTC', AT), '2026-12-10');
  assert.equal(localDay('Asia/Tokyo', AT), '2026-12-10');
  assert.equal(localDay('America/Los_Angeles', AT), '2026-12-09');
  assert.equal(localDay('Not/AZone', AT), '2026-12-10');
});
