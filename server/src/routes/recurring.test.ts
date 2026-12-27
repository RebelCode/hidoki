import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { now, one, run } from '../db/db.ts';
import { encodeCursor } from '../services/event-log.ts';
import { createAgentRecord } from '../services/agents.ts';
import { MAX_RECURRING_PER_CHANNEL, MAX_TEMPLATES_PER_CHANNEL, sweepRecurringThreads } from '../services/recurring-threads.ts';
import { Client } from '../testing.ts';
import { capture, world } from './threads.testkit.ts';

// Thread templates and recurring threads: their API, who may do what, and the sweep that posts.

const weeklyMonday = { freq: 'weekly', interval: 1, weekdays: [1], time: '09:00' };

// The next Monday 09:00 UTC at least a day ahead.
function nextMonday(): number {
  const d = new Date((now() + 86400) * 1000);
  d.setUTCHours(9, 0, 0, 0);
  while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + 1);
  return Math.floor(d.getTime() / 1000);
}

async function setup() {
  const t = makeApiApp();
  const w = await world(t as any);
  const events = capture(t as any);
  run(t.db, "UPDATE users SET timezone = 'UTC', lang = 'en-GB'");
  const startsAt = nextMonday();
  const recurring = (c: Client, body: Record<string, unknown> = {}, channel = w.pub) =>
    c.post(`/channels/${channel}/recurring-threads`, { title: 'Weekly check-in {date}', content: 'How is it going?', rule: weeklyMonday, startsAt, ...body });
  const row = (id: number) => one<{ next_at: number | null; paused_reason: string | null; last_thread_id: number | null; author_id: number; starts_at: number }>(t.db,
    'SELECT * FROM recurring_threads WHERE id = ?', id);
  const due = (id: number, lateSec = 1) => run(t.db, 'UPDATE recurring_threads SET next_at = ? WHERE id = ?', now() - lateSec, id);
  const threadCount = () => one<{ n: number }>(t.db, "SELECT count(*) AS n FROM threads WHERE title LIKE 'Weekly check-in%'")!.n;
  return { t, w, events, startsAt, recurring, row, due, threadCount };
}

test('templates: members create them, everyone who sees the channel lists them, the creator or an admin changes them', async () => {
  const s = await setup();
  const { w } = s;
  try {
    const made = await w.bob.post(`/channels/${w.pub}/templates`, { name: 'Weekly check-in', title: 'Check-in {date}', content: 'Wins, blockers', notifyAudience: 'channel' });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    assert.equal(made.json.object, 'thread_template');
    assert.equal(made.json.createdBy, w.ids.bob);
    assert.equal(made.json.notifyAudience, 'channel');
    assert.ok(s.events.recipients('thread_template.updated').includes(w.ids.cara), 'channel members hear about it');
    assert.ok(!s.events.recipients('thread_template.updated').includes(w.ids.guest), 'a guest outside the channel does not');

    const dup = await w.cara.post(`/channels/${w.pub}/templates`, { name: 'weekly CHECK-in' });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.code, 'template_name_taken');
    assert.equal((await w.cara.post(`/channels/${w.pub}/templates`, { name: '' })).status, 422);
    assert.equal((await w.cara.post(`/channels/${w.pub}/templates`, { name: 'x'.repeat(61) })).status, 422);

    // A guest uses templates in their channel but can't make one.
    const guestRoomTemplate = await w.admin.post(`/channels/${w.guestRoom}/templates`, { name: 'Client update', title: 'Update {date}', content: 'Hi' });
    assert.equal(guestRoomTemplate.status, 201);
    assert.equal((await w.guest.get(`/channels/${w.guestRoom}/templates`)).json.data.length, 1);
    assert.equal((await w.guest.post(`/channels/${w.guestRoom}/templates`, { name: 'Mine' })).status, 403);
    assert.equal((await w.guest.get(`/channels/${w.pub}/templates`)).status, 404, "a channel they can't see is a 404");

    const list = await w.dan.get(`/channels/${w.pub}/templates`);
    assert.deepEqual(list.json.data.map((x: { name: string }) => x.name), ['Weekly check-in']);

    assert.equal((await w.cara.patch(`/templates/${made.json.id}`, { name: 'Mine now' })).status, 403, 'only the creator or an admin');
    const renamed = await w.bob.patch(`/templates/${made.json.id}`, { name: 'Monday check-in', content: 'Wins' });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.json.content, 'Wins');
    assert.equal(renamed.json.title, 'Check-in {date}', 'fields left out stay');
    assert.equal((await w.admin.patch(`/templates/${made.json.id}`, { title: 'Admin title' })).status, 200);

    // Post from a template now fills {date} with today.
    const posted = await w.cara.post(`/templates/${made.json.id}/threads`, {});
    assert.equal(posted.status, 201, JSON.stringify(posted.json));
    assert.equal(posted.json.object, 'thread');
    assert.equal(posted.json.creator, w.ids.cara);

    assert.equal((await w.cara.del(`/templates/${made.json.id}`)).status, 403);
    s.events.clear();
    assert.equal((await w.bob.del(`/templates/${made.json.id}`)).status, 200);
    assert.ok(s.events.recipients('thread_template.deleted').includes(w.ids.cara));
    assert.equal((await w.bob.del(`/templates/${made.json.id}`)).status, 404);

    for (let i = 0; i < MAX_TEMPLATES_PER_CHANNEL; i++) {
      assert.equal((await w.bob.post(`/channels/${w.pub}/templates`, { name: `T${i}` })).status, 201);
    }
    const tooMany = await w.bob.post(`/channels/${w.pub}/templates`, { name: 'One more' });
    assert.equal(tooMany.status, 409);
    assert.equal(tooMany.json.code, 'too_many_templates');
  } finally {
    s.t.cleanup();
  }
});

test('recurring threads: members set them up, the author or an admin changes them, guests and others are kept out', async () => {
  const s = await setup();
  const { w } = s;
  try {
    const made = await s.recurring(w.bob, { notifyAudience: 'channel' });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    assert.equal(made.json.object, 'recurring_thread');
    assert.equal(made.json.authorId, w.ids.bob);
    assert.equal(made.json.nextAt, s.startsAt);
    assert.equal(made.json.paused, false);
    assert.equal(made.json.timezone, 'UTC', "the author's own zone by default");
    assert.equal(made.json.title, 'Weekly check-in {date}', '{date} is stored as written');
    assert.ok(s.events.recipients('recurring_thread.updated').includes(w.ids.cara));
    assert.equal(s.threadCount(), 0, 'nothing is posted when it is set up');

    assert.equal((await s.recurring(w.bob, { startsAt: now() - 60 })).status, 422, 'the start must be ahead');
    assert.equal((await s.recurring(w.bob, { rule: { freq: 'weekly', interval: 1, weekdays: [], time: '09:00' } })).status, 422);
    assert.equal((await s.recurring(w.bob, { rule: { freq: 'monthly', interval: 13, monthDay: 1, time: '09:00' } })).status, 422);
    assert.equal((await s.recurring(w.bob, { timezone: 'Mars/Olympus' })).status, 422);
    assert.equal((await s.recurring(w.guest, {}, w.guestRoom)).status, 403, 'guests do not set them up');
    assert.equal((await w.guest.get(`/channels/${w.guestRoom}/recurring-threads`)).status, 403);
    assert.equal((await s.recurring(w.bob, {}, w.guestRoom)).status, 404, "a channel they can't see");

    const list = await w.cara.get(`/channels/${w.pub}/recurring-threads`);
    assert.deepEqual(list.json.data.map((r: { id: number }) => r.id), [made.json.id]);

    const id = made.json.id as number;
    assert.equal((await w.cara.patch(`/recurring-threads/${id}`, { title: 'Hijack' })).status, 403);
    assert.equal((await w.cara.post(`/recurring-threads/${id}/post`)).status, 403);
    assert.equal((await w.cara.del(`/recurring-threads/${id}`)).status, 403);

    assert.equal((await w.bob.patch(`/recurring-threads/${id}`, { title: 'Monday check-in' })).status, 200);
    const edited = await w.admin.patch(`/recurring-threads/${id}`, { rule: { ...weeklyMonday, time: '10:30' } });
    assert.equal(edited.status, 200, JSON.stringify(edited.json));
    assert.equal(edited.json.authorId, w.ids.bob, "an admin's edit keeps the author");
    assert.equal(edited.json.nextAt, s.startsAt + 90 * 60, 'the next run moves to the new time');

    const paused = await w.bob.patch(`/recurring-threads/${id}`, { paused: true });
    assert.equal(paused.json.paused, true);
    assert.equal(paused.json.pausedReason, 'manual');
    assert.equal(paused.json.nextAt, null);
    const resumed = await w.bob.patch(`/recurring-threads/${id}`, { paused: false });
    assert.equal(resumed.json.paused, false);
    assert.equal(resumed.json.pausedReason, null);
    assert.ok(resumed.json.nextAt > now());

    const posted = await w.admin.post(`/recurring-threads/${id}/post`);
    assert.equal(posted.status, 201, JSON.stringify(posted.json));
    assert.equal(posted.json.thread.creator, w.ids.bob, 'it posts as its author, even when an admin presses Post now');
    assert.equal(posted.json.thread.title, 'Monday check-in');
    assert.equal(s.row(id)!.next_at, resumed.json.nextAt, 'Post now leaves the schedule where it was');
    assert.equal(s.row(id)!.last_thread_id, posted.json.thread.id);

    s.events.clear();
    assert.equal((await w.bob.del(`/recurring-threads/${id}`)).status, 200);
    assert.ok(s.events.recipients('recurring_thread.deleted').includes(w.ids.cara));
    assert.ok(one(s.t.db, 'SELECT 1 FROM threads WHERE id = ?', posted.json.thread.id), 'threads already posted stay');

    for (let i = 0; i < MAX_RECURRING_PER_CHANNEL; i++) assert.equal((await s.recurring(w.cara)).status, 201);
    const tooMany = await s.recurring(w.cara);
    assert.equal(tooMany.status, 409);
    assert.equal(tooMany.json.code, 'too_many_recurring');
  } finally {
    s.t.cleanup();
  }
});

test('the sweep posts a due run as its author with notifications, fills {date} and moves to the next time', async () => {
  const s = await setup();
  const { w } = s;
  try {
    const made = await s.recurring(w.bob, { notifyAudience: 'channel' });
    const id = made.json.id as number;
    assert.equal(await sweepRecurringThreads(s.t.deps), 0, 'not due yet');
    s.due(id);
    s.events.clear();
    assert.equal(await sweepRecurringThreads(s.t.deps), 1);
    const thread = one<{ id: number; creator: number; title: string; content: string }>(s.t.db, 'SELECT * FROM threads WHERE id = ?', s.row(id)!.last_thread_id!)!;
    assert.equal(thread.creator, w.ids.bob);
    assert.match(thread.title, /^Weekly check-in [A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2}$/, '{date} is filled in');
    assert.equal(thread.content, 'How is it going?');
    assert.ok(s.events.recipients('thread.created').includes(w.ids.cara));
    assert.ok(s.events.recipients('inbox.updated').includes(w.ids.cara), 'the channel gets it in their Inbox');
    const next = s.row(id)!.next_at!;
    assert.ok(next > now(), 'the next run is ahead');
    assert.equal(new Date(next * 1000).getUTCDay(), 1);
    assert.equal(new Date(next * 1000).getUTCHours(), 9);
    assert.equal(await sweepRecurringThreads(s.t.deps), 0, 'it never posts the same run twice');
  } finally {
    s.t.cleanup();
  }
});

test('a missed run posts once if it is less than 12 hours late, and is skipped after that', async () => {
  const s = await setup();
  const { w } = s;
  try {
    const id = (await s.recurring(w.bob)).json.id as number;
    s.due(id, 11 * 3600);
    assert.equal(await sweepRecurringThreads(s.t.deps), 1);
    assert.equal(s.threadCount(), 1);
    assert.ok(s.row(id)!.next_at! > now());

    s.due(id, 13 * 3600);
    assert.equal(await sweepRecurringThreads(s.t.deps), 0);
    assert.equal(s.threadCount(), 1, 'no backlog');
    assert.ok(s.row(id)!.next_at! > now(), 'it moves on to the next time ahead');
    assert.equal(s.row(id)!.paused_reason, null);
  } finally {
    s.t.cleanup();
  }
});

test('a run that cannot post pauses it and tells the author and the channel admins', async () => {
  const s = await setup();
  const { w } = s;
  try {
    const pauses = async (id: number, breakIt: () => Promise<unknown> | void) => {
      await breakIt();
      s.due(id);
      s.events.clear();
      assert.equal(await sweepRecurringThreads(s.t.deps), 0);
      const r = s.row(id)!;
      assert.equal(r.next_at, null);
      await new Promise((res) => setTimeout(res, 50));
      return r.paused_reason;
    };

    const left = (await s.recurring(w.bob, {}, w.priv)).json.id as number;
    assert.equal(await pauses(left, () => w.admin.put(`/channels/${w.priv}/members`, { userIds: [w.ids.admin] })), 'not_member');
    assert.deepEqual(s.events.recipients('notification', (d) => d.title === 'Recurring thread paused'), [w.ids.admin, w.ids.bob].sort((a, b) => a - b),
      'the author and the admins are told');
    const resume = await w.bob.patch(`/recurring-threads/${left}`, { paused: false });
    assert.equal(resume.status, 404, 'the author no longer sees the channel');
    const adminResume = await w.admin.patch(`/recurring-threads/${left}`, { paused: false });
    assert.equal(adminResume.status, 409, 'resuming checks that it can post');
    assert.equal(adminResume.json.code, 'cannot_post');

    const archived = (await s.recurring(w.cara)).json.id as number;
    assert.equal(await pauses(archived, () => w.admin.post(`/channels/${w.pub}/archive`, {})), 'archived');
    const told = s.events.sent.find((e) => e.event.type === 'notification' && (e.event.data as any).title === 'Recurring thread paused');
    assert.equal((told?.event.data as any).body, 'The recurring thread "Weekly check-in {date}" in #Dev is paused: the channel was archived.');
    assert.deepEqual(s.events.recipients('notification', (d) => d.title === 'Recurring thread paused'), [w.ids.admin, w.ids.cara].sort((a, b) => a - b));
    await w.admin.post(`/channels/${w.pub}/unarchive`, {});

    const readOnly = (await s.recurring(w.cara)).json.id as number;
    s.t.deps.billing = { isReadOnlyWorkspace: () => true } as any;
    assert.equal(await pauses(readOnly, () => {}), 'read_only');
    s.t.deps.billing = null;

    // Removing someone from the workspace pauses theirs at once.
    const removed = (await s.recurring(w.dan)).json.id as number;
    assert.equal((await w.admin.del(`/workspaces/${w.ws}/users/${w.ids.dan}`)).status, 200);
    assert.equal(s.row(removed)!.next_at, null);
    assert.equal(s.row(removed)!.paused_reason, 'author_removed');
  } finally {
    s.t.cleanup();
  }
});

test("an agent under a posting policy is held when it sets up, changes or posts a recurring thread, or posts from a template", async () => {
  const t = makeApiApp();
  try {
    const w = await world(t as any);
    const agentId = createAgentRecord(t.db, { workspaceId: w.ws, ownerId: w.ids.bob, name: 'Ops Bot', channelIds: [w.pub], visibility: 'member' });
    const agent = new Client(t.app);
    agent.bearer = t.mint(agentId, { kind: 'agk', workspaceId: w.ws, scopes: ['threads:read', 'threads:write'] });
    agent.csrf = false;
    const body = { title: 'Status', content: 'All good', rule: weeklyMonday, startsAt: nextMonday() };
    const free = await agent.post(`/channels/${w.pub}/recurring-threads`, body);
    assert.equal(free.status, 201, JSON.stringify(free.json));
    const template = await w.admin.post(`/channels/${w.pub}/templates`, { name: 'Status', title: 'Status {date}' });

    const policy = await w.admin.post(`/workspaces/${w.ws}/approval-policies`, { kind: 'agent_post', channelId: w.pub });
    assert.equal(policy.status, 201, JSON.stringify(policy.json));
    const held = await agent.post(`/channels/${w.pub}/recurring-threads`, body);
    assert.equal(held.status, 202, JSON.stringify(held.json));
    assert.equal(held.json.command.operationId, 'createRecurringThread');
    assert.equal(held.json.title, 'Ops Bot wants to set up a recurring thread in #Dev');
    assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM recurring_threads')!.n, 1, 'nothing set up until approved');
    assert.equal((await agent.patch(`/recurring-threads/${free.json.id}`, { title: 'x' })).status, 202);
    assert.equal((await agent.post(`/recurring-threads/${free.json.id}/post`)).status, 202);
    assert.equal((await agent.post(`/templates/${template.json.id}/threads`, {})).status, 202);
  } finally {
    t.cleanup();
  }
});

test("an agent's recurring threads pause when it's paused, its key is revoked or it's removed, and its owner is told", async () => {
  const s = await setup();
  const { t, w } = s;
  try {
    const agentId = createAgentRecord(t.db, { workspaceId: w.ws, ownerId: w.ids.bob, name: 'Ops Bot', channelIds: [w.pub], visibility: 'member' });
    const key = (name: string) => {
      const c = new Client(t.app);
      c.bearer = t.mint(agentId, { kind: 'agk', name, workspaceId: w.ws, scopes: ['threads:read', 'threads:write'] });
      c.csrf = false;
      return { c, id: one<{ id: number }>(t.db, 'SELECT max(id) AS id FROM credentials')!.id };
    };
    const told = async () => {
      await new Promise((r) => setTimeout(r, 50));
      return s.events.recipients('notification', (d) => d.title === 'Recurring thread paused');
    };
    const both = [w.ids.admin, w.ids.bob].sort((a, b) => a - b);
    const agent = key('main');
    const made = await s.recurring(agent.c);
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const id = made.json.id as number;
    s.due(id);
    assert.equal(await sweepRecurringThreads(t.deps), 1, 'it runs while the agent works');

    assert.equal((await w.bob.patch(`/agents/${agentId}`, { status: 'paused' })).status, 200);
    s.due(id);
    s.events.clear();
    assert.equal(await sweepRecurringThreads(t.deps), 0);
    assert.equal(s.row(id)!.paused_reason, 'agent_paused');
    assert.deepEqual(await told(), both);
    assert.equal((await w.admin.post(`/recurring-threads/${id}/post`)).status, 409, 'nor by Post now');
    assert.equal((await w.admin.patch(`/recurring-threads/${id}`, { paused: false })).json.reason, 'agent_paused');
    assert.equal((await w.bob.patch(`/agents/${agentId}`, { status: 'active' })).status, 200);
    assert.equal((await agent.c.patch(`/recurring-threads/${id}`, { paused: false })).status, 200);

    assert.equal((await w.bob.del(`/agents/${agentId}/credentials/${agent.id}`)).status, 200);
    s.due(id);
    s.events.clear();
    assert.equal(await sweepRecurringThreads(t.deps), 0);
    assert.equal(s.row(id)!.paused_reason, 'credential_revoked');
    assert.deepEqual(await told(), both);
    assert.equal((await w.admin.patch(`/recurring-threads/${id}`, { paused: false })).status, 409, 'the agent has no key left');
    key('second');
    assert.equal((await w.admin.patch(`/recurring-threads/${id}`, { paused: false })).status, 200, 'an admin resumes it once it has one');
    s.due(id);
    assert.equal(await sweepRecurringThreads(t.deps), 1);

    s.events.clear();
    assert.equal((await w.admin.del(`/workspaces/${w.ws}/users/${agentId}`)).status, 200);
    assert.equal(s.row(id)!.paused_reason, 'author_removed');
    assert.deepEqual(await told(), both);
  } finally {
    t.cleanup();
  }
});

test("an agent's owner outside the channel hears of a pause without its title or channel, and a person's revoked token changes nothing", async () => {
  const s = await setup();
  const { t, w } = s;
  try {
    const agentId = createAgentRecord(t.db, { workspaceId: w.ws, ownerId: w.ids.cara, name: 'Ops Bot', channelIds: [w.priv], visibility: 'member' });
    const agent = new Client(t.app);
    agent.bearer = t.mint(agentId, { kind: 'agk', workspaceId: w.ws, scopes: ['threads:read', 'threads:write'] });
    agent.csrf = false;
    const id = (await s.recurring(agent, {}, w.priv)).json.id as number;
    run(t.db, "UPDATE agents SET status = 'paused' WHERE user_id = ?", agentId);
    s.due(id);
    s.events.clear();
    await sweepRecurringThreads(t.deps);
    await new Promise((r) => setTimeout(r, 50));
    const mine = s.events.sent.filter((e) => e.event.type === 'notification' && e.userIds.includes(w.ids.cara));
    assert.deepEqual(mine.map((e) => (e.event.data as any).body), ['A recurring thread Ops Bot set up is paused: the agent that posts it is paused.']);

    const app = new Client(t.app);
    app.bearer = t.mint(w.ids.bob, { kind: 'pat', workspaceId: w.ws, scopes: ['threads:read', 'threads:write'] });
    app.csrf = false;
    const own = await s.recurring(app);
    assert.equal(own.status, 201, JSON.stringify(own.json));
    run(t.db, 'UPDATE credentials SET revoked_at = ? WHERE user_id = ?', now(), w.ids.bob);
    s.due(own.json.id);
    assert.equal(await sweepRecurringThreads(t.deps), 1);
  } finally {
    t.cleanup();
  }
});

test("an admin pauses, retimes, posts and stops someone else's recurring thread but can't change its words or audience", async () => {
  const s = await setup();
  const { w } = s;
  try {
    const id = (await s.recurring(w.bob, { notifyAudience: 'participants' })).json.id as number;
    const stored = () => ({ ...one<Record<string, unknown>>(s.t.db, 'SELECT title, content, recipients, groups, notify_audience, author_id FROM recurring_threads WHERE id = ?', id) });
    const before = stored();
    for (const change of [{ title: 'I resign' }, { content: 'I resign' }, { recipients: [w.ids.cara] }, { groups: [] }, { notifyAudience: 'channel' }, { notifyAudience: null },
      { content: 'I resign', paused: true }]) {
      const r = await w.admin.patch(`/recurring-threads/${id}`, change);
      assert.equal(r.status, 403, JSON.stringify(change));
    }
    assert.deepEqual(stored(), before);
    assert.ok(s.row(id)!.next_at, 'a refused edit pauses nothing');

    assert.equal((await w.admin.patch(`/recurring-threads/${id}`, { rule: { ...weeklyMonday, time: '10:30' }, timezone: 'Europe/Lisbon' })).status, 200);
    assert.equal((await w.admin.patch(`/recurring-threads/${id}`, { paused: true })).json.paused, true);
    assert.equal((await w.admin.patch(`/recurring-threads/${id}`, { paused: false })).json.paused, false);
    const posted = await w.admin.post(`/recurring-threads/${id}/post`);
    assert.equal(posted.json.thread.content, 'How is it going?', "Post now posts the author's own words");
    assert.equal((await w.bob.patch(`/recurring-threads/${id}`, { content: 'Mine to change', notifyAudience: 'channel' })).status, 200);
    assert.deepEqual(stored(), { ...before, content: 'Mine to change', notify_audience: 'channel' });
    assert.equal((await w.admin.del(`/recurring-threads/${id}`)).status, 200);
  } finally {
    s.t.cleanup();
  }
});

test('guests in the channel get neither the live events nor the replayed ones of a recurring thread', async () => {
  const s = await setup();
  const { t, w } = s;
  try {
    assert.equal(one<{ role: string }>(t.db, 'SELECT role FROM workspace_users WHERE workspace_id = ? AND user_id = ?', w.ws, w.ids.guest)!.role, 'GUEST');
    const made = await s.recurring(w.admin, { content: 'Draft for the client' }, w.guestRoom);
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const id = made.json.id as number;
    assert.equal((await w.admin.patch(`/recurring-threads/${id}`, { title: 'Renamed' })).status, 200);
    const feed = async (c: Client) => {
      const r = await c.get(`/workspaces/${w.ws}/events?after=${encodeCursor(0)}&limit=200`);
      assert.equal(r.status, 200, JSON.stringify(r.json));
      return (r.json.data as { type: string }[]).map((e) => e.type);
    };
    const count = (types: string[]) => types.filter((x) => x === 'recurring_thread.updated').length;
    assert.equal(count(await feed(w.admin)), 2, 'control: a member replays both');
    const seen = await feed(w.guest);
    assert.ok(seen.length > 0, 'control: the guest does have a feed');
    assert.equal(count(seen), 0);
    assert.equal((await w.admin.del(`/recurring-threads/${id}`)).status, 200);
    for (const type of ['recurring_thread.updated', 'recurring_thread.deleted']) {
      assert.ok(s.events.recipients(type).includes(w.ids.admin), 'control: ' + type);
      assert.ok(!s.events.recipients(type).includes(w.ids.guest), type);
    }
    assert.ok(!(await feed(w.guest)).some((x) => x.startsWith('recurring_thread.')));
  } finally {
    t.cleanup();
  }
});

test('the threads a recurring thread posts carry the AI label and app it was set up with', async () => {
  const s = await setup();
  const { t, w } = s;
  try {
    const agentId = createAgentRecord(t.db, { workspaceId: w.ws, ownerId: w.ids.bob, name: 'Ops Bot', channelIds: [w.pub], visibility: 'member' });
    const caller = (userId: number, o: Record<string, unknown>) => {
      const c = new Client(t.app);
      c.bearer = t.mint(userId, { workspaceId: w.ws, scopes: ['threads:read', 'threads:write'], ...o } as any);
      c.csrf = false;
      return c;
    };
    run(t.db, "INSERT INTO oauth_clients (id, client_id, kind, name, redirect_uris, created_at) VALUES (77, 'https://assistant.example/app', 'registered', 'Assistant', '[]', ?)", now());
    const cases = [
      [caller(agentId, { kind: 'agk' }), 1, null],
      [caller(w.ids.bob, { kind: 'oat', clientId: 77 }), 0, 77],
      [w.bob, 0, null],
    ] as const;
    for (const [c, ai, via] of cases) {
      const made = await s.recurring(c);
      assert.equal(made.status, 201, JSON.stringify(made.json));
      const stampOf = (id: number) => ({ ...one<{ ai: number; via_client_id: number | null }>(t.db, 'SELECT ai, via_client_id FROM threads WHERE id = ?', id) });
      s.due(made.json.id);
      assert.equal(await sweepRecurringThreads(t.deps), 1);
      assert.deepEqual(stampOf(s.row(made.json.id)!.last_thread_id!), { ai, via_client_id: via }, 'a scheduled run');
      const now_ = await w.admin.post(`/recurring-threads/${made.json.id}/post`);
      assert.equal(now_.status, 201, JSON.stringify(now_.json));
      assert.deepEqual(stampOf(now_.json.thread.id), { ai, via_client_id: via }, "Post now by an admin keeps the author's label");
    }
  } finally {
    t.cleanup();
  }
});
