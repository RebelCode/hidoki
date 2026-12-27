import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { jsonParse, now, one, run } from '../db/db.ts';
import { fillDate } from '../services/recurrence.ts';
import { MISSED_RUN_LIMIT_SEC, RETRY_AFTER_SEC, sweepRecurringThreads } from '../services/recurring-threads.ts';
import { sweepScheduledPosts } from '../services/scheduled-posts.ts';
import { capture, comment, world } from './threads.testkit.ts';

// Posts that go out from a stored row (recurring threads, scheduled posts, templates) after someone
// they were for has left or a group was deleted, and recurring runs that fail.

const weeklyMonday = { freq: 'weekly', interval: 1, weekdays: [1], time: '09:00' };
const DAY = 86_400;

async function setup() {
  const t = makeApiApp();
  const w = await world(t as any);
  const events = capture(t as any);
  run(t.db, "UPDATE users SET timezone = 'UTC', lang = 'en-GB'");
  const group = async (name: string, userIds: number[]) => {
    const res = await w.admin.post(`/workspaces/${w.ws}/groups`, { name, userIds });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return res.json.group.id as number;
  };
  const recurring = async (body: Record<string, unknown> = {}) => {
    const res = await w.bob.post(`/channels/${w.pub}/recurring-threads`,
      { title: 'Check-in {date}', content: 'How is it going?', rule: weeklyMonday, startsAt: now() + DAY, timezone: 'UTC', ...body });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return res.json.id as number;
  };
  const schedule = async (body: Record<string, unknown>) => {
    const res = await w.bob.post(`/workspaces/${w.ws}/scheduled-posts`, { sendAt: now() + 3600, ...body });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return res.json.id as number;
  };
  const leave = async (userId: number) => assert.equal((await w.admin.del(`/workspaces/${w.ws}/users/${userId}`)).status, 200);
  const disband = async (groupId: number) => assert.equal((await w.admin.del(`/groups/${groupId}`)).status, 200);
  const row = (id: number) => one<{ next_at: number | null; retry_at: number | null; paused_reason: string | null; last_thread_id: number | null }>(t.db,
    'SELECT * FROM recurring_threads WHERE id = ?', id)!;
  const setDue = (id: number, at = now() - 1) => run(t.db, 'UPDATE recurring_threads SET next_at = ? WHERE id = ?', at, id);
  const post = (table: 'threads' | 'comments', id: number) => {
    const p = one<{ title?: string; recipients: string; groups: string }>(t.db, `SELECT * FROM ${table} WHERE id = ?`, id)!;
    return { title: p.title, recipients: jsonParse<number[]>(p.recipients, []), groups: jsonParse<number[]>(p.groups, []) };
  };
  const breakPosting = () => t.db.exec("CREATE TRIGGER boom BEFORE INSERT ON threads BEGIN SELECT RAISE(ABORT, 'boom'); END");
  const fixPosting = () => t.db.exec('DROP TRIGGER boom');
  return { t, w, events, group, recurring, schedule, leave, disband, row, setDue, post, breakPosting, fixPosting };
}

test('a recurring thread keeps posting after a recipient left and a group was deleted, to whoever is left', async () => {
  const s = await setup();
  const { w } = s;
  try {
    const staying = await s.group('Staying', [w.ids.admin]);
    const gone = await s.group('Gone', [w.ids.cara]);
    const id = await s.recurring({ recipients: [w.ids.cara, w.ids.dan], groups: [staying, gone] });
    await s.leave(w.ids.dan);
    await s.disband(gone);
    s.setDue(id);
    assert.equal(await sweepRecurringThreads(s.t.deps), 1);
    const posted = s.post('threads', s.row(id).last_thread_id!);
    assert.deepEqual(posted.recipients.sort((a, b) => a - b), [w.ids.admin, w.ids.cara].sort((a, b) => a - b));
    assert.deepEqual(posted.groups, [staying]);
    assert.ok(s.row(id).next_at! > now());
  } finally {
    s.t.cleanup();
  }
});

test('when nobody chosen is left, the post notifies nobody: not the channel defaults, not the thread', async () => {
  const s = await setup();
  const { w } = s;
  try {
    // Cara would hear about anything posted here without a choice of people.
    assert.equal((await w.admin.patch(`/channels/${w.pub}`, { useDefaultRecipients: true, defaultRecipients: [w.ids.cara] })).status, 200);
    const control = await w.bob.post(`/channels/${w.pub}/threads`, { title: 'Control', content: 'x' });
    assert.deepEqual(control.json.thread.recipients, [w.ids.cara], 'control: the defaults apply to a post without a choice');
    await comment(w.cara, control.json.thread.id, { content: 'Here' });

    const group = await s.group('Gone', [w.ids.cara]);
    const byPerson = await s.recurring({ recipients: [w.ids.dan] });
    const byGroup = await s.recurring({ groups: [group] });
    const channelToo = await s.recurring({ recipients: [w.ids.dan], notifyAudience: 'channel' });
    const undecided = await s.recurring();
    const template = await w.bob.post(`/channels/${w.pub}/templates`, { name: 'Check-in', title: 'Check-in {date}', content: 'Hi', recipients: [w.ids.dan], groups: [group] });
    assert.equal(template.status, 201, JSON.stringify(template.json));
    const laterThread = await s.schedule({ kind: 'thread', channelId: w.pub, title: 'Later', content: 'Hi', recipients: [w.ids.dan] });
    const laterComment = await s.schedule({ kind: 'comment', threadId: control.json.thread.id, content: 'Later', recipients: [w.ids.dan], groups: [group] });
    const plainComment = await s.schedule({ kind: 'comment', threadId: control.json.thread.id, content: 'Plain' });
    await s.leave(w.ids.dan);
    await s.disband(group);

    for (const id of [byPerson, byGroup, channelToo, undecided]) s.setDue(id);
    s.events.clear();
    assert.equal(await sweepRecurringThreads(s.t.deps), 4);
    assert.deepEqual(s.post('threads', s.row(byPerson).last_thread_id!).recipients, []);
    assert.deepEqual(s.post('threads', s.row(byGroup).last_thread_id!), { title: s.post('threads', s.row(byGroup).last_thread_id!).title, recipients: [], groups: [] });
    assert.ok(s.post('threads', s.row(channelToo).last_thread_id!).recipients.includes(w.ids.cara), 'the channel was chosen too, so it still hears');
    assert.deepEqual(s.post('threads', s.row(undecided).last_thread_id!).recipients, [w.ids.cara], 'no choice was made: the defaults still apply');

    const now_ = await w.bob.post(`/recurring-threads/${byPerson}/post`);
    assert.equal(now_.status, 201, JSON.stringify(now_.json));
    assert.deepEqual(now_.json.thread.recipients, []);
    const fromTemplate = await w.bob.post(`/templates/${template.json.id}/threads`, {});
    assert.equal(fromTemplate.status, 201, JSON.stringify(fromTemplate.json));
    assert.deepEqual(fromTemplate.json.recipients, []);

    const edited = await w.bob.patch(`/scheduled-posts/${laterThread}`, { content: 'Hi all' });
    assert.equal(edited.status, 200, JSON.stringify(edited.json));
    const sent = await w.bob.post(`/scheduled-posts/${laterThread}/send`);
    assert.equal(sent.status, 200, JSON.stringify(sent.json));
    assert.deepEqual(s.post('threads', sent.json.sent.id).recipients, []);
    run(s.t.db, 'UPDATE scheduled_posts SET send_at = ? WHERE id IN (?, ?)', now() - 1, laterComment, plainComment);
    await sweepScheduledPosts(s.t.deps);
    const sentAs = (content: string) => s.post('comments', one<{ id: number }>(s.t.db, 'SELECT id FROM comments WHERE content = ?', content)!.id).recipients;
    assert.deepEqual(sentAs('Later'), [], 'not the people in the thread');
    assert.deepEqual(sentAs('Plain'), [w.ids.cara], 'control: a comment without a choice goes to the thread');
  } finally {
    s.t.cleanup();
  }
});

test('a run that fails keeps its due time while it is retried, so {date} is the day it was due', async () => {
  const s = await setup();
  try {
    const id = await s.recurring();
    // Due at the last second of a day; the retry that works comes the day after.
    const due = Math.ceil(now() / DAY) * DAY - 1;
    s.setDue(id, due);
    s.breakPosting();
    assert.equal(await sweepRecurringThreads(s.t.deps, due + 1), 0);
    assert.equal(s.row(id).next_at, due, 'the due time stays');
    s.fixPosting();
    assert.equal(await sweepRecurringThreads(s.t.deps, due + 2), 0, 'it waits before trying again');
    assert.equal(await sweepRecurringThreads(s.t.deps, due + 1 + RETRY_AFTER_SEC), 1);
    const title = s.post('threads', s.row(id).last_thread_id!).title;
    assert.equal(title, fillDate('Check-in {date}', due, 'en-GB', 'UTC'));
    assert.notEqual(title, fillDate('Check-in {date}', due + 1 + RETRY_AFTER_SEC, 'en-GB', 'UTC'), 'control: the two days read differently');
    assert.ok(s.row(id).next_at! > due + RETRY_AFTER_SEC);
    assert.equal(s.row(id).retry_at, null);
  } finally {
    s.t.cleanup();
  }
});

test('a run that keeps failing is given up after 12 hours, its author is told, and the next one is as planned', async () => {
  const s = await setup();
  const { w } = s;
  try {
    const id = await s.recurring();
    const due = now() - 10;
    s.setDue(id, due);
    s.breakPosting();
    const told = () => s.events.sent.filter((e) => e.event.type === 'notification' && (e.event.data as any).title === 'Recurring thread not posted');
    for (let at = due + 1; at <= due + MISSED_RUN_LIMIT_SEC; at += 3600) assert.equal(await sweepRecurringThreads(s.t.deps, at), 0);
    assert.equal(s.row(id).next_at, due);
    assert.equal(told().length, 0, 'not given up yet');
    assert.equal(await sweepRecurringThreads(s.t.deps, due + MISSED_RUN_LIMIT_SEC + 3600), 0);
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(s.row(id).next_at! > due + MISSED_RUN_LIMIT_SEC, 'on to the next time');
    assert.equal(s.row(id).retry_at, null);
    assert.equal(s.row(id).paused_reason, null);
    assert.deepEqual(told().map((e) => e.userIds), [[w.ids.bob]], 'its author, once');
    assert.match((told()[0]!.event.data as any).body, /^The recurring thread "Check-in .+" in #Dev wasn't posted\. The next one is due as planned\.$/);

    // Changing it, or pausing it, drops a waiting retry.
    s.setDue(id);
    await sweepRecurringThreads(s.t.deps);
    assert.ok(s.row(id).retry_at! > now());
    assert.equal((await w.bob.patch(`/recurring-threads/${id}`, { title: 'Check-in' })).status, 200);
    assert.equal(s.row(id).retry_at, null);
  } finally {
    s.t.cleanup();
  }
});
