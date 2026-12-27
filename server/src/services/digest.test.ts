import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { all, now, run } from '../db/db.ts';
import { newThread, world } from '../routes/threads.testkit.ts';
import { makeTestApp } from '../testing.ts';
import { sendDigests } from './digest.ts';
import { advanceRead, notifyUsers } from './notify.ts';

let t: ReturnType<typeof makeTestApp> | undefined;
afterEach(() => {
  t?.cleanup();
  t = undefined;
});

const queued = (app: NonNullable<typeof t>) => all<{ user_id: number; title: string }>(app.db, 'SELECT user_id, title FROM notification_digest ORDER BY id');
// The test app's mailer records mail and reports itself off, like an install with no SMTP.
const withSmtp = (app: NonNullable<typeof t>) => {
  const mailer = { enabled: true, send: app.deps.mailer.send };
  return { db: app.db, config: app.config, mailer };
};

test('only people whose email level allows a notification get it queued, and a digest mails what is still unread', async () => {
  t = makeTestApp();
  const w = await world(t);
  await w.bob.req('PATCH', `/workspaces/${w.ws}/notification-settings`, { email: 'all' });
  await w.cara.req('PATCH', `/workspaces/${w.ws}/notification-settings`, { email: 'directMentions' });
  const th = await newThread(w.admin, w.pub, { title: 'Digest me', recipients: [] });
  const input = { workspaceId: w.ws, title: 'Digest me', body: 'Ada Admin: hello', url: 'http://localhost/t/1', threadId: th.id };
  await notifyUsers(t.deps, { ...input, userIds: [w.ids.bob, w.ids.cara, w.ids.dan], kind: 'comment' });
  assert.deepEqual(queued(t).map((q) => q.user_id), [w.ids.bob], 'cara wants mentions only and dan has email off');
  await notifyUsers(t.deps, { ...input, userIds: [w.ids.cara], kind: 'mention' });
  assert.deepEqual(queued(t).map((q) => q.user_id), [w.ids.bob, w.ids.cara]);

  t.mails.splice(0);
  const { sent } = await sendDigests(withSmtp(t));
  assert.equal(sent, 2);
  assert.deepEqual(t.mails.map((m) => m.to).sort(), ['bob@example.com', 'cara@example.com']);
  const bob = t.mails.find((m) => m.to === 'bob@example.com')!;
  assert.match(bob.subject, /1 unread notification/);
  assert.match(bob.text, /Digest me/);
  assert.match(bob.text, /Ada Admin: hello/);
  assert.match(bob.text, /\/settings\/notifications/);
  assert.equal(queued(t).length, 0, 'the queue is cleared');
  assert.equal((await sendDigests(withSmtp(t))).sent, 0, 'nothing is sent twice');
});

test('a digest leaves out what was read in the meantime, and sends nothing without SMTP', async () => {
  t = makeTestApp();
  const w = await world(t);
  for (const c of [w.bob, w.cara]) await c.req('PATCH', `/workspaces/${w.ws}/notification-settings`, { email: 'all' });
  const th = await newThread(w.admin, w.pub, { title: 'Read soon', recipients: [] });
  await notifyUsers(t.deps, { workspaceId: w.ws, title: 'Read soon', body: 'x', url: 'http://localhost/t/2', threadId: th.id, userIds: [w.ids.bob, w.ids.cara], kind: 'comment' });
  assert.deepEqual((await sendDigests({ db: t.db, config: t.config, mailer: t.deps.mailer })), { sent: 0 }, 'SMTP is off');
  assert.equal(queued(t).length, 2, 'the queue waits');
  advanceRead(t.db, th.id, w.ids.cara, 9999);
  t.mails.splice(0);
  await sendDigests(withSmtp(t));
  assert.deepEqual(t.mails.map((m) => m.to), ['bob@example.com'], 'cara read the thread');
  assert.equal(queued(t).length, 0);
});

test('a week-old queue is pruned even when no mail can go out', async () => {
  t = makeTestApp();
  const w = await world(t);
  run(t.db, "INSERT INTO notification_digest (user_id, workspace_id, title, body, url, created_at) VALUES (?, ?, 'old', 'x', 'u', ?)", w.ids.bob, w.ws, now() - 8 * 86400);
  await sendDigests({ db: t.db, config: t.config, mailer: t.deps.mailer });
  assert.equal(queued(t).length, 0);
});
