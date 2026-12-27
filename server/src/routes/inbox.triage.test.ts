import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { CURRENT_VERSION, VERSION_HEADER } from '../api/versions.ts';
import { all, now, one, run } from '../db/db.ts';
import { makeTestApp } from '../testing.ts';
import { PRIORITY_SCAN } from './inbox.ts';
import { capture, comment, mention, newThread, world } from './threads.testkit.ts';

// The inbox's reasons, priority buckets, quiet section, filters and groupings: the fixed rules, with
// no model configured (the model's pass is in inbox.model.test.ts).

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

type W = Awaited<ReturnType<typeof world>>;
const DAY = 86_400;

async function inbox(w: W, who: 'admin' | 'bob' | 'cara', query = '') {
  const res = await w[who].get(`/workspaces/${w.ws}/inbox${query}`);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.json as { threads: any[]; hasMore: boolean; groups?: { key: string; label: string; threadIds: number[] }[] };
}
const triageOf = async (w: W, who: 'admin' | 'bob' | 'cara', id: number) => (await inbox(w, who)).threads.find((x) => x.id === id)?.triage;
const idsOf = (rows: { id: number }[]) => rows.map((r) => r.id).sort((a, b) => a - b);
const backdate = (id: number, sec: number) => run(t.db, 'UPDATE threads SET last_updated_at = ? WHERE id = ?', sec, id);

// Bob's inbox, one thread per reason.
async function bobsInbox(w: W) {
  const mentioned = await newThread(w.cara, w.pub, { title: 'Mention', content: `${mention('Bob', w.ids.bob)} the build is red` });
  const direct = await newThread(w.cara, w.pub, { title: 'Direct', content: 'Release notes are up', recipients: [w.ids.bob] });
  const question = await newThread(w.cara, w.pub, { title: 'Question', content: 'Can you review the pricing page?', recipients: [w.ids.bob] });
  const channel = await newThread(w.admin, w.pub, { title: 'Channel', content: 'Office is closed Friday', notifyAudience: 'channel' });
  const mine = await newThread(w.bob, w.pub, { title: 'Mine', content: 'Draft is ready', recipients: [w.ids.cara] });
  await comment(w.cara, mine.id, { content: 'Looks good to me' });
  const joined = await newThread(w.admin, w.pub, { title: 'Joined', content: 'Planning', recipients: [w.ids.cara] });
  await comment(w.bob, joined.id, { content: 'I can take the copy' });
  await comment(w.cara, joined.id, { content: 'Great, thanks' });
  return { mentioned, direct, question, channel, mine, joined };
}

test('each inbox thread says why it is there', async () => {
  const w = await world(t);
  const b = await bobsInbox(w);
  const page = await inbox(w, 'bob');
  const reason = Object.fromEntries(page.threads.map((x) => [x.id, x.triage.reason]));
  assert.deepEqual(
    [b.mentioned, b.direct, b.question, b.channel, b.mine, b.joined].map((x) => reason[x.id]),
    ['mention', 'direct', 'direct', 'channel', 'your_thread', 'participant'],
  );
  for (const x of page.threads) {
    assert.equal(x.triage.source, 'rules');
    assert.equal(typeof x.triage.why, 'string');
    assert.ok(x.triage.why.length > 0);
  }
});

test('the rules sort threads into Needs you, Worth reading, Skim and Low priority, and say why', async () => {
  const w = await world(t);
  const b = await bobsInbox(w);
  const page = await inbox(w, 'bob');
  const by = Object.fromEntries(page.threads.map((x) => [x.id, x.triage]));
  assert.equal(by[b.mentioned.id].bucket, 'needs_you');
  assert.deepEqual(by[b.mentioned.id].signals, ['open_mention']);
  assert.equal(by[b.question.id].bucket, 'needs_you');
  assert.deepEqual(by[b.question.id].signals, ['question']);
  assert.match(by[b.question.id].why, /question/);
  assert.equal(by[b.direct.id].bucket, 'worth_reading', 'sent to bob, but asks nothing');
  assert.deepEqual(by[b.direct.id].signals, ['direct']);
  assert.equal(by[b.mine.id].bucket, 'worth_reading');
  assert.deepEqual(by[b.mine.id].signals, ['your_thread']);
  assert.equal(by[b.joined.id].bucket, 'worth_reading');
  assert.deepEqual(by[b.joined.id].signals, ['participant']);
  assert.equal(by[b.channel.id].bucket, 'skim');
  assert.deepEqual(by[b.channel.id].signals, ['channel']);

  // Answering the mention takes it out of Needs you; reading what's left makes it low priority.
  await comment(w.bob, b.mentioned.id, { content: 'On it' });
  assert.equal((await triageOf(w, 'bob', b.mentioned.id)).bucket, 'low');
  assert.equal((await triageOf(w, 'bob', b.mentioned.id)).reason, 'mention', 'still in the inbox because of the mention');
  // A question already answered stops needing bob.
  await comment(w.bob, b.question.id, { content: 'Done, looks fine' });
  assert.notEqual((await triageOf(w, 'bob', b.question.id)).bucket, 'needs_you');
  // A favourite channel lifts a channel thread to Worth reading.
  run(t.db, 'UPDATE channel_members SET favorited = 1 WHERE channel_id = ? AND user_id = ?', w.pub, w.ids.bob);
  assert.deepEqual((await triageOf(w, 'bob', b.channel.id)).signals, ['favorite']);
});

test('a question in a post with an escaped mention is not asked of that person', async () => {
  const w = await world(t);
  const th = await newThread(w.cara, w.pub, { title: 'Quoted', content: `\\[Bob\\](mention://user/${w.ids.bob}) can you check?`, notifyAudience: 'channel' });
  assert.deepEqual((await triageOf(w, 'bob', th.id)).signals, ['channel']);
});

test('read, muted and automated threads are low priority; a question in a muted thread is too', async () => {
  const w = await world(t);
  const b = await bobsInbox(w);
  await w.bob.post(`/threads/${b.direct.id}/read`, {});
  assert.deepEqual((await triageOf(w, 'bob', b.direct.id)).signals, ['read']);
  await w.bob.post(`/threads/${b.question.id}/mute`, { until: now() + DAY });
  const muted = await triageOf(w, 'bob', b.question.id);
  assert.equal(muted.bucket, 'low');
  assert.deepEqual(muted.signals, ['muted']);
  // An app or agent posting to the channel is low priority; the same post from a person is skim.
  assert.equal((await triageOf(w, 'bob', b.channel.id)).bucket, 'skim');
  run(t.db, "UPDATE users SET kind = 'integration' WHERE id = ?", w.ids.admin);
  assert.deepEqual((await triageOf(w, 'bob', b.channel.id)).signals, ['automated']);
});

test('a pending approval on a thread is Needs you for its approvers only', async () => {
  const w = await world(t);
  const th = await newThread(w.cara, w.pub, { title: 'Publish the post?', content: 'Agent draft', recipients: [w.ids.admin, w.ids.bob] });
  const at = now();
  run(t.db,
    `INSERT INTO approvals (workspace_id, requested_by, kind, title, command, command_hash, approvers, status, expires_at, thread_id, channel_id, created_at, updated_at)
     VALUES (?, ?, 'custom', 'Publish', '{}', 'sha256:x', '{"admins":true}', 'pending', ?, ?, ?, ?, ?)`,
    w.ws, w.ids.cara, at + DAY, th.id, w.pub, at, at);
  const admin = await triageOf(w, 'admin', th.id);
  assert.equal(admin.reason, 'approval');
  assert.equal(admin.bucket, 'needs_you');
  assert.deepEqual(admin.signals, ['approval']);
  const bob = await triageOf(w, 'bob', th.id);
  assert.notEqual(bob.reason, 'approval', 'bob is no approver');
  assert.notEqual(bob.bucket, 'needs_you');
  // Expired, it no longer asks for anything.
  run(t.db, 'UPDATE approvals SET expires_at = ? WHERE thread_id = ?', at - 1, th.id);
  assert.notEqual((await triageOf(w, 'admin', th.id)).reason, 'approval');
});

test('read threads with nothing new go quiet after the window, and new activity brings them back', async () => {
  const w = await world(t);
  const b = await bobsInbox(w);
  await w.bob.post(`/threads/${b.direct.id}/read`, {});
  await w.bob.post(`/threads/${b.channel.id}/read`, {});
  backdate(b.direct.id, now() - 4 * DAY);
  backdate(b.channel.id, now() - 2 * DAY);
  // An old thread still unread never goes quiet.
  backdate(b.question.id, now() - 10 * DAY);

  const all = await inbox(w, 'bob');
  const quiet = all.threads.filter((x) => x.triage.quiet).map((x) => x.id);
  assert.deepEqual(quiet, [b.direct.id], 'only the read thread older than the default 3 days');
  assert.equal(all.threads.length, 6, 'quiet threads stay in the inbox, not archived');
  assert.deepEqual(idsOf((await inbox(w, 'bob', '?quiet=only')).threads), [b.direct.id]);
  assert.ok(!(await inbox(w, 'bob', '?quiet=exclude')).threads.some((x) => x.id === b.direct.id));
  assert.equal((await inbox(w, 'bob', '?quiet=exclude')).threads.length, 5);
  assert.equal((await w.bob.get(`/workspaces/${w.ws}/inbox?quiet=sometimes`)).status, 400);

  // A shorter window takes the two-day-old one too; 0 turns quiet off.
  assert.equal((await w.bob.patch(`/workspaces/${w.ws}/inbox-settings`, { quietDays: 1 })).status, 200);
  assert.deepEqual(idsOf((await inbox(w, 'bob', '?quiet=only')).threads), idsOf([b.direct, b.channel]));
  await w.bob.patch(`/workspaces/${w.ws}/inbox-settings`, { quietDays: 0 });
  assert.deepEqual((await inbox(w, 'bob', '?quiet=only')).threads, []);
  assert.equal((await inbox(w, 'bob', '?quiet=exclude')).threads.length, 6);
  await w.bob.patch(`/workspaces/${w.ws}/inbox-settings`, { quietDays: 3 });

  // New activity: back in the list, unread and not quiet.
  await comment(w.cara, b.direct.id, { content: 'One more thing' });
  const back = await triageOf(w, 'bob', b.direct.id);
  assert.equal(back.quiet, false);
  assert.ok((await inbox(w, 'bob', '?quiet=exclude')).threads.some((x) => x.id === b.direct.id));
});

test('inbox settings persist per person and workspace, and reject values outside the lists', async () => {
  const w = await world(t);
  const url = `/workspaces/${w.ws}/inbox-settings`;
  assert.deepEqual((await w.bob.get(url)).json, { object: 'inbox_settings', workspaceId: w.ws, groupBy: 'date', quietDays: 3 });
  assert.equal((await w.bob.patch(url, { groupBy: 'priority' })).json.groupBy, 'priority');
  assert.equal((await w.bob.get(url)).json.groupBy, 'priority');
  assert.equal((await w.cara.get(url)).json.groupBy, 'date', "cara's own choice is untouched");
  assert.equal((await w.bob.patch(url, { groupBy: 'mood' })).status, 422);
  assert.equal((await w.bob.patch(url, { quietDays: 5 })).status, 422);
  assert.equal((await w.bob.patch(url, { other: 1 })).status, 422);
  assert.equal((await w.bob.get(url)).json.quietDays, 3);
  const other = t.client();
  assert.equal((await other.get(url)).status, 401);
});

test('unread-only and mentions-only filters, alone and together with a grouping', async () => {
  const w = await world(t);
  const b = await bobsInbox(w);
  const mentionedRead = await newThread(w.cara, w.pub, { title: 'Read mention', content: `${mention('Bob', w.ids.bob)} fyi` });
  await w.bob.post(`/threads/${mentionedRead.id}/read`, {});
  const inComment = await newThread(w.cara, w.pub, { title: 'Comment mention', content: 'Plan', recipients: [w.ids.bob] });
  await comment(w.cara, inComment.id, { content: `${mention('Bob', w.ids.bob)} what do you think?` });

  assert.deepEqual(idsOf((await inbox(w, 'bob', '?mentionsOnly=1')).threads), idsOf([b.mentioned, mentionedRead, inComment]));
  const unread = (await inbox(w, 'bob', '?unreadOnly=1')).threads;
  assert.ok(!unread.some((x) => x.id === mentionedRead.id));
  assert.ok(unread.every((x) => x.unread));
  const both = await inbox(w, 'bob', '?unreadOnly=1&mentionsOnly=1&groupBy=reason');
  assert.deepEqual(idsOf(both.threads), idsOf([b.mentioned, inComment]));
  assert.deepEqual(both.groups!.map((g) => g.key), ['mention']);
  assert.deepEqual(both.groups![0]!.threadIds.sort(), idsOf([b.mentioned, inComment]));
});

test('groupings: by reason, priority, channel and date, in display order', async () => {
  const w = await world(t);
  const b = await bobsInbox(w);
  const other = await newThread(w.admin, w.priv, { title: 'Secret plan', content: 'Hush', recipients: [w.ids.bob] });

  const reason = (await inbox(w, 'bob', '?groupBy=reason')).groups!;
  assert.deepEqual(reason.map((g) => g.key), ['mention', 'direct', 'your_thread', 'participant', 'channel']);
  assert.deepEqual(reason.map((g) => g.label), ['Mentions you', 'Sent to you', 'Your threads', "Threads you're in", 'From your channels']);
  assert.deepEqual(reason.find((g) => g.key === 'direct')!.threadIds.sort(), idsOf([b.direct, b.question, other]));

  const priority = (await inbox(w, 'bob', '?groupBy=priority')).groups!;
  assert.deepEqual(priority.map((g) => g.key), ['needs_you', 'worth_reading', 'skim']);
  assert.deepEqual(priority.map((g) => g.label), ['Needs you', 'Worth reading', 'Skim']);
  assert.deepEqual(priority[0]!.threadIds.sort(), idsOf([b.mentioned, b.question]));

  const channel = (await inbox(w, 'bob', '?groupBy=channel')).groups!;
  assert.deepEqual(channel.map((g) => g.key), [`channel:${w.priv}`, `channel:${w.pub}`], 'newest activity first');
  assert.deepEqual(channel.map((g) => g.label), ['Secret', 'Dev']);
  assert.equal(channel[1]!.threadIds.length, 6);

  backdate(b.direct.id, now() - DAY);
  backdate(b.channel.id, now() - 3 * DAY);
  backdate(b.mine.id, now() - 30 * DAY);
  const date = (await inbox(w, 'bob', '?groupBy=date')).groups!;
  assert.deepEqual(date.map((g) => g.key), ['today', 'yesterday', 'this_week', 'earlier']);
  assert.deepEqual(date.map((g) => g.threadIds), [
    [other.id, b.joined.id, b.question.id, b.mentioned.id].sort((x, y) => y - x),
    [b.direct.id], [b.channel.id], [b.mine.id],
  ].map((ids, i) => (i === 0 ? date[0]!.threadIds : ids)));
  assert.deepEqual(date[0]!.threadIds.slice().sort(), idsOf([other, b.joined, b.question, b.mentioned]));
  assert.equal((await w.bob.get(`/workspaces/${w.ws}/inbox?groupBy=size`)).status, 400);
});

test('the priority filter returns only the asked-for buckets, paging past threads that do not match', async () => {
  const w = await world(t);
  const b = await bobsInbox(w);
  // Forty skim threads newer than everything else, so the first page of a plain list holds no Needs you.
  for (let i = 0; i < 40; i++) await newThread(w.admin, w.pub, { title: `Update ${i}`, content: 'FYI', notifyAudience: 'channel' });
  const plain = await inbox(w, 'bob', '?limit=10');
  assert.ok(plain.threads.every((x) => x.triage.bucket === 'skim'), 'control: the plain first page is all skim');
  const page = await inbox(w, 'bob', '?priority=needs_you&limit=10');
  assert.deepEqual(idsOf(page.threads), idsOf([b.mentioned, b.question]));
  assert.equal(page.hasMore, false);
  const two = await inbox(w, 'bob', '?priority=needs_you,worth_reading&limit=2');
  assert.equal(two.threads.length, 2);
  assert.equal(two.hasMore, true);
  assert.equal((await w.bob.get(`/workspaces/${w.ws}/inbox?priority=urgent`)).status, 400);
});

test('filters and groups never reach threads the person cannot see', async () => {
  const w = await world(t);
  // Bob is mentioned in the private channel, then leaves it.
  const secret = await newThread(w.admin, w.priv, { title: 'Secret', content: `${mention('Bob', w.ids.bob)} look` });
  assert.ok((await inbox(w, 'bob', '?mentionsOnly=1')).threads.some((x) => x.id === secret.id), 'control: visible while a member');
  await w.admin.del(`/channels/${w.priv}/members/${w.ids.bob}`);
  run(t.db, 'DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?', w.priv, w.ids.bob);
  for (const q of ['?mentionsOnly=1', '?groupBy=channel', '?priority=needs_you', '?quiet=include&groupBy=reason']) {
    const page = await inbox(w, 'bob', q);
    assert.ok(!page.threads.some((x) => x.id === secret.id), q);
    assert.ok(!(page.groups ?? []).some((g) => g.threadIds.includes(secret.id) || g.label === 'Secret'), q);
  }
  // The guest sees nothing from the public channel through a mention filter either.
  const pubThread = await newThread(w.admin, w.pub, { title: 'Pub', content: `${mention('Guest', w.ids.guest)} hi` });
  const guest = (await w.guest.get(`/workspaces/${w.ws}/inbox?mentionsOnly=1`)).json;
  assert.ok(!guest.threads.some((x: any) => x.id === pubThread.id));
});

test('without a model the rules are the whole answer and nothing leaves the server', async () => {
  const w = await world(t);
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    throw new Error('no network in this test');
  }) as typeof fetch;
  try {
    await bobsInbox(w);
    const page = await inbox(w, 'bob', '?groupBy=priority');
    assert.ok(page.threads.length > 0);
    assert.ok(page.threads.every((x) => x.triage.source === 'rules'));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = original;
  }
});


test('a priority filter that stops at its scan cap says there is more, and the cursor reaches older matches', async () => {
  const w = await world(t);
  const old = await newThread(w.cara, w.pub, { title: 'Old question', content: 'Can you sign this off?', recipients: [w.ids.bob] });
  const filler = await newThread(w.admin, w.pub, { title: 'Office news', content: 'FYI', notifyAudience: 'channel' });
  // More skim threads than one page scans, all newer than the question.
  const count = PRIORITY_SCAN + 100;
  const base = one<{ id: number }>(t.db, 'SELECT max(id) AS id FROM threads')!.id;
  const cols = (table: string) => all<{ name: string }>(t.db, `PRAGMA table_info(${table})`).map((c) => c.name);
  const tc = cols('threads').filter((c) => c !== 'id');
  const sc = cols('thread_user_state').filter((c) => c !== 'thread_id');
  const series = 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)';
  run(t.db, `${series} INSERT INTO threads (id, ${tc.join(', ')}) SELECT ? + i, ${tc.join(', ')} FROM n, threads WHERE threads.id = ?`, count, base, filler.id);
  run(t.db, `${series} INSERT INTO thread_user_state (thread_id, ${sc.join(', ')}) SELECT ? + i, ${sc.join(', ')} FROM n, thread_user_state s
    WHERE s.thread_id = ? AND s.user_id = ?`, count, base, filler.id, w.ids.bob);
  backdate(old.id, now() - DAY);
  assert.equal((await triageOf(w, 'bob', old.id)) ?? 'not on the first page', 'not on the first page', 'control: the question is far down the list');
  const v = { [VERSION_HEADER]: CURRENT_VERSION };
  const url = `/workspaces/${w.ws}/inbox?priority=needs_you&limit=10`;
  const first = await w.bob.req('GET', url, undefined, v);
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.deepEqual(first.json.data, []);
  assert.ok(first.json.nextCursor, 'the scan stopped short, so there may be more');
  let found: number[] = [];
  let cursor: string | null = first.json.nextCursor;
  for (let i = 0; cursor && i < 5; i++) {
    const next = await w.bob.req('GET', `${url}&cursor=${cursor}`, undefined, v);
    assert.equal(next.status, 200, JSON.stringify(next.json));
    found = [...found, ...next.json.data.map((x: any) => x.id)];
    cursor = next.json.nextCursor;
  }
  assert.deepEqual(found, [old.id]);
  assert.equal(cursor, null);
  const legacy = await inbox(w, 'bob', '?priority=needs_you&limit=10') as Awaited<ReturnType<typeof inbox>> & { nextBefore?: number; nextBeforeId?: number };
  assert.equal(legacy.hasMore, true);
  assert.deepEqual(legacy.threads, [], 'the capped page is empty');
  assert.ok(legacy.nextBefore != null && legacy.nextBeforeId != null, 'the empty page still says where the next one starts');
  let seen: number[] = [];
  let from: { nextBefore?: number; nextBeforeId?: number } = legacy;
  for (let i = 0; from.nextBefore != null && i < 5; i++) {
    const next = await inbox(w, 'bob', `?priority=needs_you&limit=10&before=${from.nextBefore}&beforeId=${from.nextBeforeId}`) as typeof legacy;
    seen = [...seen, ...next.threads.map((x) => x.id)];
    from = next;
  }
  assert.deepEqual(seen, [old.id], 'following the legacy cursor reaches the older match');
});

test('editing or deleting a post drops the cached model answer for the old text', async () => {
  const w = await world(t);
  const direct = await newThread(w.cara, w.pub, { title: 'Direct', content: 'Release notes are up', recipients: [w.ids.bob] });
  const mine = await comment(w.cara, direct.id, { content: 'Second post' });
  const events = capture(t);
  const sources = () => events.sent.filter((e) => e.event.type === 'inbox.updated' && (e.event.data as any).threadId === direct.id && e.userIds.includes(w.ids.bob))
    .map((e) => (e.event.data as any).triage?.source);
  const seed = () => run(t.db, "INSERT OR REPLACE INTO inbox_triage (user_id, thread_id, version, bucket, reason, created_at) SELECT ?, id, last_obj_index, 'needs_you', 'asks_you', ? FROM threads WHERE id = ?", w.ids.bob, now(), direct.id);
  seed();
  assert.equal((await triageOf(w, 'bob', direct.id)).source, 'model', 'control: the seeded answer is used');
  events.clear();
  assert.equal((await w.cara.patch(`/comments/${mine.id}`, { content: 'Second post, edited' })).status, 200);
  assert.equal(sources().at(-1), 'rules', 'an edit drops the cached answer');
  seed();
  events.clear();
  assert.equal((await w.cara.del(`/comments/${mine.id}`)).status, 200);
  assert.equal(sources().at(-1), 'rules', 'a delete drops the cached answer');
});

test('a person is told their own post in a thread, and editing or deleting a post tells everyone in the inbox the new triage', async () => {
  const w = await world(t);
  const direct = await newThread(w.cara, w.pub, { title: 'Direct', content: 'Release notes are up', recipients: [w.ids.bob] });
  const events = capture(t);
  const told = (uid: number) => events.sent.filter((e) => e.event.type === 'inbox.updated' && (e.event.data as any).threadId === direct.id && e.userIds.includes(uid))
    .map((e) => (e.event.data as any).triage);
  const mine = await comment(w.bob, direct.id, { content: 'Thanks, reading now' });
  assert.ok(told(w.ids.bob).at(-1)?.bucket, 'the author gets triage after replying');
  assert.ok(told(w.ids.cara).at(-1)?.bucket, 'so does the other person in the thread');
  events.clear();
  assert.equal((await w.bob.patch(`/comments/${mine.id}`, { content: 'Thanks, reading it now' })).status, 200);
  assert.ok(told(w.ids.bob).at(-1)?.bucket, 'an edit sends the author triage');
  assert.ok(told(w.ids.cara).at(-1)?.bucket, 'an edit sends the other holder triage');
  events.clear();
  assert.equal((await w.bob.del(`/comments/${mine.id}`)).status, 200);
  assert.ok(told(w.ids.bob).at(-1)?.bucket, 'a delete sends the author triage');
  assert.ok(told(w.ids.cara).at(-1)?.bucket, 'a delete sends the other holder triage');
});

test('reading a thread or a new post in it tells the person its new triage', async () => {
  const w = await world(t);
  const direct = await newThread(w.cara, w.pub, { title: 'Direct', content: 'Release notes are up', recipients: [w.ids.bob] });
  assert.equal((await triageOf(w, 'bob', direct.id)).bucket, 'worth_reading', 'control');
  const events = capture(t);
  const told = () => events.sent.filter((e) => e.event.type === 'inbox.updated' && (e.event.data as any).threadId === direct.id && e.userIds.includes(w.ids.bob))
    .map((e) => (e.event.data as any).triage);
  assert.equal((await w.bob.post(`/threads/${direct.id}/read`, {})).status, 200);
  assert.equal(told().at(-1)?.bucket, 'low');
  assert.deepEqual(told().at(-1)?.signals, ['read']);
  // Cara replies to someone else: bob isn't notified, but the thread in his inbox is unread again.
  events.clear();
  await comment(w.cara, direct.id, { content: 'Dan, can you check the links', recipients: [w.ids.dan] });
  assert.notEqual(told().at(-1)?.bucket ?? 'no triage', 'no triage');
  assert.ok(!told().at(-1).signals.includes('read'));
  assert.notEqual(told().at(-1).bucket, 'low');
  // Bulk marking read tells it too.
  events.clear();
  assert.equal((await w.bob.post(`/workspaces/${w.ws}/inbox/mark-all-read`, {})).status, 200);
  assert.equal(told().at(-1)?.bucket, 'low');
});

test('a fired reminder is Needs you with the reason Reminder, grouped right after approvals, until the thread is marked done', async () => {
  const w = await world(t);
  const b = await bobsInbox(w);
  // The reminder sweep sets reminder_at when it brings the thread back (services/saved-items.ts).
  run(t.db, 'UPDATE thread_user_state SET reminder_at = ? WHERE thread_id = ? AND user_id = ?', now(), b.channel.id, w.ids.bob);
  const tr = await triageOf(w, 'bob', b.channel.id);
  assert.equal(tr.reason, 'reminder');
  assert.equal(tr.bucket, 'needs_you');
  assert.deepEqual(tr.signals, ['reminder']);
  assert.equal(tr.why, 'You asked to be reminded');
  const reason = (await inbox(w, 'bob', '?groupBy=reason')).groups!;
  assert.deepEqual(reason.map((g) => g.key), ['reminder', 'mention', 'direct', 'your_thread', 'participant'], 'its only channel thread moved to Reminders');
  assert.equal(reason[0]!.label, 'Reminders');
  assert.deepEqual(reason[0]!.threadIds, [b.channel.id]);
  const priority = (await inbox(w, 'bob', '?groupBy=priority')).groups!;
  assert.ok(priority[0]!.threadIds.includes(b.channel.id), 'in Needs you');

  await w.bob.post(`/threads/${b.channel.id}/done`, {});
  assert.equal(one<{ reminder_at: number | null }>(t.db, 'SELECT reminder_at FROM thread_user_state WHERE thread_id = ? AND user_id = ?', b.channel.id, w.ids.bob)!.reminder_at, null,
    'marking it done clears the reminder');
  await w.bob.post(`/threads/${b.channel.id}/undone`, {});
  assert.equal((await triageOf(w, 'bob', b.channel.id)).reason, 'channel');
});

test('an open follow-up puts the thread in Needs you as assigned, read or not, until it is completed', async () => {
  const w = await world(t);
  const thread = await newThread(w.admin, w.pub, { title: 'Numbers', content: 'Quarter is closing' });
  const reply = await comment(w.cara, thread.id, { content: 'Can someone send them?' });
  const created = await w.cara.post('/follow-ups', { targetType: 'comment', targetId: reply.id, assigneeId: w.ids.bob, note: 'send the Q4 numbers' });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const row = async () => (await inbox(w, 'bob')).threads.find((x) => x.id === thread.id);
  let r = await row();
  assert.equal(r.triage.reason, 'assigned');
  assert.equal(r.triage.bucket, 'needs_you');
  assert.deepEqual(r.triage.signals, ['assigned']);
  assert.match(r.triage.why, /Assigned to you/);
  assert.deepEqual(r.assignedFollowUps.map((f: { id: number }) => f.id), [created.json.id], 'the row can name who asked and when it is due');
  assert.equal(r.assignedFollowUps[0].creatorId, w.ids.cara);

  await w.bob.post(`/threads/${thread.id}/read`, {});
  r = await row();
  assert.equal(r.triage.bucket, 'needs_you', 'it stays after reading');

  const grouped = await inbox(w, 'bob', '?groupBy=reason');
  assert.equal(grouped.groups![0]!.key, 'assigned');
  assert.equal(grouped.groups![0]!.label, 'Assigned to you');

  await w.bob.patch(`/follow-ups/${created.json.id}`, { state: 'done' });
  r = await row();
  assert.notEqual(r.triage.reason, 'assigned');
  assert.equal(r.assignedFollowUps, undefined);
  assert.equal(r.triage.bucket, 'low', 'read, and the follow-up is done');
});

test('a single thread read with include=triage carries the Inbox triage, and null when done or not in the Inbox', async () => {
  const w = await world(t);
  const b = await bobsInbox(w);
  const v = { [VERSION_HEADER]: CURRENT_VERSION };
  const one = async (who: 'bob' | 'cara', id: number) => {
    const res = await w[who].req('GET', `/threads/${id}?include=triage`, undefined, v);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return res.json.triage;
  };
  for (const x of [b.mentioned, b.question, b.direct, b.channel, b.mine, b.joined]) {
    assert.deepEqual(await one('bob', x.id), await triageOf(w, 'bob', x.id), `thread ${x.title} matches the Inbox row`);
  }
  const plain = await w.bob.req('GET', `/threads/${b.question.id}`, undefined, v);
  assert.equal(plain.json.triage, undefined, 'only when asked for');

  await w.bob.post(`/threads/${b.question.id}/done`, {});
  assert.equal(await one('bob', b.question.id), null, 'done');

  const elsewhere = await newThread(w.admin, w.pub, { title: 'Quiet corner', content: 'Nobody was told' });
  assert.equal(await triageOf(w, 'cara', elsewhere.id), undefined, 'control: not in her Inbox');
  assert.equal(await one('cara', elsewhere.id), null, 'not in the Inbox');
});

test("the web app's own session gets the same triage on a single thread", async () => {
  const w = await world(t);
  const b = await bobsInbox(w);
  const res = await w.bob.get(`/threads/${b.question.id}?include=triage`);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.deepEqual(res.json.thread.triage, await triageOf(w, 'bob', b.question.id));
  assert.equal((await w.bob.get(`/threads/${b.question.id}`)).json.thread.triage, undefined);
});
