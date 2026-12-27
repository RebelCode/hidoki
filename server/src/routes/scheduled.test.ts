import assert from 'node:assert/strict';
import { test } from 'node:test';
import { problem } from '../api/problems.ts';
import { makeApiApp } from '../api/testkit.ts';
import { now, one, run } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { MAX_ATTEMPTS, resetSending, sweepScheduledPosts } from '../services/scheduled-posts.ts';
import { Client } from '../testing.ts';
import { capture, mention, world } from './threads.testkit.ts';

// Send later: scheduled threads, comments and messages, their API, and the sweep that posts them.

async function setup() {
  const t = makeApiApp();
  const w = await world(t as any);
  const events = capture(t as any);
  const dm = await w.admin.post(`/workspaces/${w.ws}/conversations`, { userIds: [w.ids.bob] });
  assert.equal(dm.status, 201, JSON.stringify(dm.json));
  const conversationId = dm.json.conversation.id as number;
  const thread = await w.admin.post(`/channels/${w.pub}/threads`, { title: 'Release plan', content: 'Shipping Friday' });
  const threadId = thread.json.thread.id as number;
  const at = (inSec: number) => now() + inSec;
  const schedule = (c: Client, body: Record<string, unknown>) => c.post(`/workspaces/${w.ws}/scheduled-posts`, { sendAt: at(3600), ...body });
  const row = (id: number) => one<{ status: string; error_code: string | null; attempts: number; send_at: number }>(t.db, 'SELECT * FROM scheduled_posts WHERE id = ?', id);
  // Due now: the sweep looks for send_at <= its clock.
  const due = (id: number) => run(t.db, 'UPDATE scheduled_posts SET send_at = ? WHERE id = ?', now() - 1, id);
  return { t, w, events, conversationId, threadId, at, schedule, row, due };
}

test('each kind is scheduled, listed soonest first and read back by its owner only', async () => {
  const s = await setup();
  try {
    const later = await s.schedule(s.w.admin, { kind: 'thread', channelId: s.w.pub, title: 'Weekly notes', content: 'Hello', sendAt: s.at(7200) });
    assert.equal(later.status, 201, JSON.stringify(later.json));
    assert.equal(later.json.object, 'scheduled_post');
    assert.equal(later.json.status, 'scheduled');
    assert.equal(later.json.error, null);
    const comment = await s.schedule(s.w.admin, { kind: 'comment', threadId: s.threadId, content: 'Morning all' });
    assert.equal(comment.status, 201, JSON.stringify(comment.json));
    const linked = await s.schedule(s.w.admin, { kind: 'comment', threadId: s.threadId, content: '', attachments: [{ url: 'https://example.com/spec.pdf' }] });
    assert.equal(linked.status, 201, JSON.stringify(linked.json));
    assert.equal(linked.json.attachments[0].fileName, 'spec.pdf', 'attachments are stored as the post will carry them');
    await s.w.admin.del(`/scheduled-posts/${linked.json.id}`);
    const message = await s.schedule(s.w.admin, { kind: 'message', conversationId: s.conversationId, content: 'Ping' });
    assert.equal(message.status, 201, JSON.stringify(message.json));
    assert.deepEqual(s.events.recipients('scheduled_post.updated'), [s.w.ids.admin], 'only the author hears about it');

    const list = await s.w.admin.get(`/workspaces/${s.w.ws}/scheduled-posts`);
    assert.equal(list.status, 200);
    assert.deepEqual(list.json.data.map((p: { id: number }) => p.id), [comment.json.id, message.json.id, later.json.id]);
    const paged = await s.w.admin.get(`/workspaces/${s.w.ws}/scheduled-posts?limit=2`);
    assert.equal(paged.json.data.length, 2);
    const rest = await s.w.admin.get(`/workspaces/${s.w.ws}/scheduled-posts?limit=2&cursor=${encodeURIComponent(paged.json.nextCursor)}`);
    assert.deepEqual(rest.json.data.map((p: { id: number }) => p.id), [later.json.id]);

    assert.equal((await s.w.admin.get(`/scheduled-posts/${comment.json.id}`)).status, 200);
    assert.equal((await s.w.bob.get(`/scheduled-posts/${comment.json.id}`)).status, 404, "someone else's is a 404");
    assert.equal((await s.w.bob.patch(`/scheduled-posts/${comment.json.id}`, { content: 'x' })).status, 404);
    assert.equal((await s.w.bob.del(`/scheduled-posts/${comment.json.id}`)).status, 404);
    assert.equal((await s.w.bob.post(`/scheduled-posts/${comment.json.id}/send`)).status, 404);
    assert.deepEqual((await s.w.bob.get(`/workspaces/${s.w.ws}/scheduled-posts`)).json.data, []);
  } finally {
    s.t.cleanup();
  }
});

test('the time, the content and the place are checked when a post is scheduled', async () => {
  const s = await setup();
  try {
    const past = await s.schedule(s.w.admin, { kind: 'comment', threadId: s.threadId, content: 'x', sendAt: s.at(5) });
    assert.equal(past.status, 422);
    assert.equal(past.json.errors[0].detail, 'Pick a time in the future.');
    const far = await s.schedule(s.w.admin, { kind: 'comment', threadId: s.threadId, content: 'x', sendAt: s.at(367 * 86400) });
    assert.equal(far.status, 422);
    assert.equal(far.json.errors[0].detail, 'Pick a time within a year.');
    assert.equal((await s.schedule(s.w.admin, { kind: 'comment', threadId: s.threadId, content: '  ' })).status, 422, 'empty');
    assert.equal((await s.schedule(s.w.admin, { kind: 'thread', channelId: s.w.pub, content: 'no title' })).status, 422);
    assert.equal((await s.schedule(s.w.cara, { kind: 'thread', channelId: s.w.priv, title: 'x', content: 'x' })).status, 404, "a channel you can't see");
    assert.equal((await s.schedule(s.w.cara, { kind: 'message', conversationId: s.conversationId, content: 'x' })).status, 404);
    assert.equal((await s.schedule(s.w.admin, { kind: 'comment', threadId: s.threadId, content: 'x', attachments: [{ fileId: 'nope' }] })).status, 400);
    await s.w.admin.post(`/channels/${s.w.pub}/archive`, {});
    assert.equal((await s.schedule(s.w.admin, { kind: 'comment', threadId: s.threadId, content: 'x' })).status, 403, 'archived');
  } finally {
    s.t.cleanup();
  }
});

test('a scheduled post can be edited, rescheduled and deleted, and the limit is 100', async () => {
  const s = await setup();
  try {
    const created = await s.schedule(s.w.admin, { kind: 'thread', channelId: s.w.pub, title: 'Draft', content: 'One' });
    const id = created.json.id as number;
    const edited = await s.w.admin.patch(`/scheduled-posts/${id}`, { title: 'Final', content: 'Two', sendAt: s.at(600) });
    assert.equal(edited.status, 200, JSON.stringify(edited.json));
    assert.equal(edited.json.title, 'Final');
    assert.equal(edited.json.content, 'Two');
    assert.equal(edited.json.sendAt, s.row(id)!.send_at);
    assert.equal((await s.w.admin.patch(`/scheduled-posts/${id}`, { sendAt: s.at(1) })).status, 422);

    run(s.t.db, "UPDATE scheduled_posts SET status = 'sending' WHERE id = ?", id);
    const busy = await s.w.admin.patch(`/scheduled-posts/${id}`, { content: 'Three' });
    assert.equal(busy.status, 409);
    assert.equal(busy.json.detail, "It's being sent right now");
    assert.equal((await s.w.admin.del(`/scheduled-posts/${id}`)).status, 409);
    run(s.t.db, "UPDATE scheduled_posts SET status = 'scheduled' WHERE id = ?", id);

    s.events.clear();
    const gone = await s.w.admin.del(`/scheduled-posts/${id}`);
    assert.equal(gone.status, 200);
    assert.deepEqual(gone.json, { ok: true });
    assert.deepEqual(s.events.recipients('scheduled_post.deleted'), [s.w.ids.admin]);
    assert.equal(s.row(id), undefined);

    for (let i = 0; i < 100; i++) {
      run(s.t.db, "INSERT INTO scheduled_posts (workspace_id, user_id, kind, thread_id, content, send_at, created_at, updated_at) VALUES (?, ?, 'comment', ?, 'x', ?, 0, 0)",
        s.w.ws, s.w.ids.admin, s.threadId, s.at(3600));
    }
    const full = await s.schedule(s.w.admin, { kind: 'comment', threadId: s.threadId, content: 'one more' });
    assert.equal(full.status, 409);
    assert.equal(full.json.code, 'too_many_scheduled');
    assert.equal(full.json.detail, 'You can schedule up to 100 posts');
  } finally {
    s.t.cleanup();
  }
});

test('the sweep posts a due post as its author, with the normal events and notifications, and removes it', async () => {
  const s = await setup();
  try {
    const body = `Ready? ${mention('Cara', s.w.ids.cara)}`;
    const created = await s.schedule(s.w.admin, { kind: 'comment', threadId: s.threadId, content: body, recipients: [s.w.ids.bob] });
    const id = created.json.id as number;
    assert.equal(await sweepScheduledPosts(s.t.deps), 0, 'not due yet');
    s.due(id);
    s.events.clear();
    assert.equal(await sweepScheduledPosts(s.t.deps), 1);
    assert.equal(s.row(id), undefined, 'the row is gone once posted');
    const comment = one<{ id: number; creator: number; content: string; posted_at: number }>(s.t.db, 'SELECT * FROM comments WHERE thread_id = ? ORDER BY id DESC LIMIT 1', s.threadId)!;
    assert.equal(comment.creator, s.w.ids.admin);
    assert.equal(comment.content, body);
    assert.ok(comment.posted_at >= now() - 5, 'posted at send time');
    assert.ok(s.events.recipients('comment.created').includes(s.w.ids.bob));
    assert.ok(s.events.recipients('inbox.updated').includes(s.w.ids.bob), 'the recipient gets it in their Inbox');
    assert.ok(one(s.t.db, "SELECT 1 FROM mentions WHERE user_id = ? AND target_type = 'comment' AND target_id = ?", s.w.ids.cara, comment.id), 'the mention is recorded');
    const deleted = s.events.sent.find((e) => e.event.type === 'scheduled_post.deleted');
    assert.deepEqual(deleted?.event.data, { id, sent: { type: 'comment', id: comment.id } });

    const thread = await s.schedule(s.w.admin, { kind: 'thread', channelId: s.w.pub, title: 'Monday notes', content: 'Hi' });
    const message = await s.schedule(s.w.admin, { kind: 'message', conversationId: s.conversationId, content: 'Morning' });
    s.due(thread.json.id);
    s.due(message.json.id);
    assert.equal(await sweepScheduledPosts(s.t.deps), 2);
    assert.ok(one(s.t.db, "SELECT 1 FROM threads WHERE title = 'Monday notes' AND creator = ?", s.w.ids.admin));
    assert.ok(one(s.t.db, "SELECT 1 FROM conversation_messages WHERE content = 'Morning' AND creator = ?", s.w.ids.admin));
    assert.ok(s.events.recipients('message.created').includes(s.w.ids.bob));
  } finally {
    s.t.cleanup();
  }
});

test('a post that can no longer go is kept as not sent, with the reason, and the author is told', async () => {
  const s = await setup();
  try {
    const failWith = async (c: Client, body: Record<string, unknown>, breakIt: () => Promise<unknown> | void) => {
      const created = await s.schedule(c, body);
      assert.equal(created.status, 201, JSON.stringify(created.json));
      await breakIt();
      s.due(created.json.id);
      await sweepScheduledPosts(s.t.deps);
      const got = await c.get(`/scheduled-posts/${created.json.id}`);
      assert.equal(got.json.status, 'failed');
      return got.json.error as { code: string; message: string };
    };
    assert.deepEqual(await failWith(s.w.bob, { kind: 'thread', channelId: s.w.priv, title: 'x', content: 'x' },
      () => s.w.admin.put(`/channels/${s.w.priv}/members`, { userIds: [s.w.ids.admin] })),
    { code: 'not_member', message: "You're no longer in this channel." });

    const doomed = await s.w.admin.post(`/channels/${s.w.pub}/threads`, { title: 'Doomed', content: 'x' });
    assert.deepEqual(await failWith(s.w.admin, { kind: 'comment', threadId: doomed.json.thread.id, content: 'x' },
      () => s.w.admin.del(`/threads/${doomed.json.thread.id}`)), { code: 'thread_deleted', message: 'The thread was deleted.' });

    s.events.clear();
    assert.deepEqual(await failWith(s.w.admin, { kind: 'comment', threadId: s.threadId, content: 'x' },
      () => s.w.admin.post(`/channels/${s.w.pub}/archive`, {})), { code: 'channel_archived', message: 'The channel was archived.' });
    assert.ok(s.events.sent.some((e) => e.event.type === 'scheduled_post.updated' && (e.event.data as any).scheduledPost.status === 'failed'));
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(s.events.recipients('notification', (d) => d.title === 'Scheduled post not sent' && d.body === 'The channel was archived.'), [s.w.ids.admin],
      'the author is notified, as a mention');
    await s.w.admin.post(`/channels/${s.w.pub}/unarchive`, {});

    s.t.deps.billing = { isReadOnlyWorkspace: () => true } as any;
    assert.deepEqual(await failWith(s.w.admin, { kind: 'message', conversationId: s.conversationId, content: 'x' }, () => {}),
      { code: 'read_only', message: 'This workspace is read-only.' });
    s.t.deps.billing = null;
  } finally {
    s.t.cleanup();
  }
});

test('an unknown error is retried a minute later, then kept as not sent; a restart resumes a post cut short', async () => {
  const s = await setup();
  try {
    const created = await s.schedule(s.w.admin, { kind: 'comment', threadId: s.threadId, content: 'x' });
    const id = created.json.id as number;
    // A file that went away after scheduling makes the comment's write throw.
    run(s.t.db, `UPDATE scheduled_posts SET attachments = '[{"fileId":"gone"}]' WHERE id = ?`, id);
    s.due(id);
    const before = now();
    await sweepScheduledPosts(s.t.deps);
    assert.equal(s.row(id)!.status, 'scheduled', 'retried');
    assert.ok(s.row(id)!.send_at >= before + 60);
    for (let i = 1; i < MAX_ATTEMPTS; i++) {
      s.due(id);
      await sweepScheduledPosts(s.t.deps);
    }
    assert.equal(s.row(id)!.status, 'failed');
    assert.equal(s.row(id)!.error_code, 'error');
    assert.equal((await s.w.admin.get(`/scheduled-posts/${id}`)).json.error.message, 'Something went wrong. Try sending it now.');

    // Editing a failed post schedules it again.
    const again = await s.w.admin.patch(`/scheduled-posts/${id}`, { attachments: [], sendAt: s.at(600) });
    assert.equal(again.status, 200, JSON.stringify(again.json));
    assert.equal(again.json.status, 'scheduled');
    assert.equal(again.json.error, null);

    run(s.t.db, "UPDATE scheduled_posts SET status = 'sending' WHERE id = ?", id);
    assert.equal(resetSending(s.t.db), 1);
    assert.equal(s.row(id)!.status, 'scheduled');
  } finally {
    s.t.cleanup();
  }
});

test('send now posts at once; a post that cannot go answers 409 with the reason; a second send is a 404', async () => {
  const s = await setup();
  try {
    const created = await s.schedule(s.w.admin, { kind: 'message', conversationId: s.conversationId, content: 'Now please' });
    const sent = await s.w.admin.post(`/scheduled-posts/${created.json.id}/send`);
    assert.equal(sent.status, 200, JSON.stringify(sent.json));
    assert.equal(sent.json.sent.type, 'message');
    assert.equal(sent.json.post.content, 'Now please');
    assert.equal((await s.w.admin.post(`/scheduled-posts/${created.json.id}/send`)).status, 404, 'already sent');

    const blocked = await s.schedule(s.w.admin, { kind: 'comment', threadId: s.threadId, content: 'x' });
    await s.w.admin.post(`/channels/${s.w.pub}/archive`, {});
    const refused = await s.w.admin.post(`/scheduled-posts/${blocked.json.id}/send`);
    assert.equal(refused.status, 409);
    assert.equal(refused.json.code, 'not_sent');
    assert.equal(refused.json.reason, 'channel_archived');
    assert.equal(s.row(blocked.json.id)!.status, 'failed');
  } finally {
    s.t.cleanup();
  }
});

test("an agent under a posting policy gets an approval instead of a scheduled post; scopes follow the post's kind", async () => {
  const t = makeApiApp();
  try {
    const w = await world(t as any);
    const agentId = createAgentRecord(t.db, { workspaceId: w.ws, ownerId: w.ids.bob, name: 'Ops Bot', channelIds: [w.pub], visibility: 'member' });
    const agent = new Client(t.app);
    agent.bearer = t.mint(agentId, { kind: 'agk', workspaceId: w.ws, scopes: ['threads:read', 'threads:write'] });
    agent.csrf = false;
    const body = { kind: 'thread', channelId: w.pub, title: 'Status', content: 'All good', sendAt: now() + 3600 };
    const free = await agent.post(`/workspaces/${w.ws}/scheduled-posts`, body);
    assert.equal(free.status, 201, JSON.stringify(free.json));
    assert.equal(one<{ ai: number }>(t.db, 'SELECT ai FROM scheduled_posts WHERE id = ?', free.json.id)!.ai, 1, 'the AI label is kept for send time');

    const policy = await w.admin.post(`/workspaces/${w.ws}/approval-policies`, { kind: 'agent_post', channelId: w.pub });
    assert.equal(policy.status, 201, JSON.stringify(policy.json));
    const held = await agent.post(`/workspaces/${w.ws}/scheduled-posts`, body);
    assert.equal(held.status, 202, JSON.stringify(held.json));
    assert.equal(held.json.command.operationId, 'createScheduledPost');
    assert.equal(held.json.title, 'Ops Bot wants to schedule a post in #Dev');
    assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM scheduled_posts')!.n, 1, 'nothing scheduled until approved');
    assert.equal((await agent.post(`/scheduled-posts/${free.json.id}/send`)).status, 202, 'sending one now is held too');

    const dm = await agent.post(`/workspaces/${w.ws}/scheduled-posts`, { kind: 'message', conversationId: 1, content: 'x', sendAt: now() + 3600 });
    assert.equal(dm.status, 403, 'a message needs messages:write');
    assert.equal(dm.json.code, 'insufficient_scope');
  } finally {
    t.cleanup();
  }
});

test("an agent's scheduled posts wait when it's paused, its key is revoked or it's removed, and its owner is told", async () => {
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
    const spare = key('spare');
    const posted = () => one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM comments WHERE creator = ?', agentId)!.n;
    const queue = async (c: Client) => {
      const r = await s.schedule(c, { kind: 'comment', threadId: s.threadId, content: 'Nightly numbers' });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      s.due(r.json.id);
      return r.json.id as number;
    };
    const held = async (id: number, code: string, body: string) => {
      const before = posted();
      s.events.clear();
      await sweepScheduledPosts(t.deps);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(posted(), before, code + ': nothing is posted');
      assert.equal(s.row(id)?.status, 'failed', code + ': the post is kept');
      assert.equal(s.row(id)!.error_code, code);
      assert.deepEqual(s.events.recipients('notification', (d) => d.title === 'Scheduled post not sent'), [w.ids.bob], code + ': its owner is told');
      const told = s.events.sent.find((e) => e.event.type === 'notification')!;
      assert.equal((told.event.data as any).body, "A post Ops Bot scheduled wasn't sent. " + body);
    };

    const paused = await queue(spare.c);
    assert.equal((await w.bob.patch(`/agents/${agentId}`, { status: 'paused' })).status, 200);
    await held(paused, 'agent_paused', 'The agent is paused.');
    assert.equal((await w.bob.patch(`/agents/${agentId}`, { status: 'active' })).status, 200);
    assert.equal((await spare.c.post(`/scheduled-posts/${paused}/send`)).status, 200, 'back at work, it can send it');

    // A rotated key's posts go out under its replacement, until that is revoked.
    const old = key('old');
    const first = await queue(old.c);
    const rotated = await w.bob.post(`/agents/${agentId}/credentials/${old.id}/rotate`);
    assert.equal(rotated.status, 201, JSON.stringify(rotated.json));
    const before = posted();
    await sweepScheduledPosts(t.deps);
    assert.equal(posted(), before + 1);
    assert.equal(s.row(first), undefined);
    const second = await queue(old.c);
    assert.equal((await w.bob.del(`/agents/${agentId}/credentials/${rotated.json.credential.id}`)).status, 200);
    await held(second, 'credential_revoked', "The agent's key was revoked.");

    const direct = key('direct');
    const third = await queue(direct.c);
    assert.equal((await w.bob.del(`/agents/${agentId}/credentials/${direct.id}`)).status, 200);
    await held(third, 'credential_revoked', "The agent's key was revoked.");
    assert.equal((await spare.c.patch(`/scheduled-posts/${third}`, { sendAt: s.at(3600) })).status, 200);
    s.due(third);
    await sweepScheduledPosts(t.deps);
    assert.equal(s.row(third), undefined, 'rescheduled with a working key, it goes out');

    const last = await queue(spare.c);
    assert.equal((await w.admin.del(`/workspaces/${w.ws}/users/${agentId}`)).status, 200);
    await held(last, 'not_member', 'It can no longer post there.');
  } finally {
    t.cleanup();
  }
});

test("revoking a person's token leaves the posts they scheduled with it", async () => {
  const s = await setup();
  const { t, w } = s;
  try {
    const app = new Client(t.app);
    app.bearer = t.mint(w.ids.bob, { kind: 'pat', workspaceId: w.ws, scopes: ['threads:read', 'threads:write'] });
    app.csrf = false;
    const made = await s.schedule(app, { kind: 'comment', threadId: s.threadId, content: 'Mine' });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    assert.equal(Number(run(t.db, 'UPDATE credentials SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', now(), w.ids.bob).changes), 1);
    assert.equal((await app.get(`/scheduled-posts/${made.json.id}`)).status, 401);
    s.due(made.json.id);
    await sweepScheduledPosts(t.deps);
    assert.equal(s.row(made.json.id), undefined, 'sent');
    assert.ok(one(t.db, "SELECT 1 FROM comments WHERE creator = ? AND content = 'Mine'", w.ids.bob));
  } finally {
    t.cleanup();
  }
});

test("a token limited to channels reaches only the scheduled posts going there, and a refused send leaves the post waiting", async () => {
  const s = await setup();
  const { t, w } = s;
  try {
    const elsewhere = await w.admin.post(`/channels/${w.priv}/threads`, { title: 'Private plan', content: 'x' });
    const make = async (body: Record<string, unknown>) => {
      const r = await s.schedule(w.admin, body);
      assert.equal(r.status, 201, JSON.stringify(r.json));
      return r.json.id as number;
    };
    const inside = [
      await make({ kind: 'thread', channelId: w.pub, title: 'In', content: 'x' }),
      await make({ kind: 'comment', threadId: s.threadId, content: 'x' }),
    ];
    const outside = [
      await make({ kind: 'thread', channelId: w.priv, title: 'Out', content: 'secret' }),
      await make({ kind: 'comment', threadId: elsewhere.json.thread.id, content: 'secret' }),
      await make({ kind: 'message', conversationId: s.conversationId, content: 'secret' }),
    ];
    const token = (channelIds?: number[]) => {
      const c = new Client(t.app);
      c.bearer = t.mint(w.ids.admin, { kind: 'pat', workspaceId: w.ws, scopes: ['threads:read', 'threads:write', 'messages:read', 'messages:write'], channelIds });
      c.csrf = false;
      return c;
    };
    const fenced = token([w.pub]);
    const listed = async (c: Client) => (await c.get(`/workspaces/${w.ws}/scheduled-posts`)).json.data.map((p: { id: number }) => p.id).sort((a: number, b: number) => a - b);
    assert.deepEqual(await listed(token()), [...inside, ...outside], 'control: the same token without a list');
    assert.deepEqual(await listed(fenced), inside);
    for (const id of outside) {
      assert.equal((await fenced.get(`/scheduled-posts/${id}`)).status, 404, 'read');
      assert.equal((await fenced.patch(`/scheduled-posts/${id}`, { content: 'x' })).status, 404, 'edit');
      assert.equal((await fenced.post(`/scheduled-posts/${id}/send`)).status, 404, 'send');
      assert.equal(s.row(id)!.status, 'scheduled', 'a refused send leaves it as it was');
      assert.equal((await fenced.del(`/scheduled-posts/${id}`)).status, 404, 'delete');
      assert.ok(s.row(id));
    }
    assert.equal((await fenced.get(`/scheduled-posts/${inside[0]}`)).status, 200);
    assert.equal((await fenced.post(`/scheduled-posts/${inside[0]}/send`)).status, 200);
    assert.equal((await fenced.del(`/scheduled-posts/${inside[1]}`)).status, 200);

    // Any other refusal of the call itself leaves the post alone too; the place refusing it doesn't.
    t.deps.boundary.addCheck(({ operation, target }) => (operation.operationId === 'sendScheduledPostNow' && target?.channelId === w.priv
      ? { outcome: 'deny', problem: problem('not-found') } : undefined));
    assert.equal((await w.admin.post(`/scheduled-posts/${outside[0]}/send`)).status, 404);
    assert.equal(s.row(outside[0]!)!.status, 'scheduled');
    const doomed = await make({ kind: 'comment', threadId: s.threadId, content: 'x' });
    await w.admin.del(`/threads/${s.threadId}`);
    assert.equal((await w.admin.post(`/scheduled-posts/${doomed}/send`)).status, 409);
    assert.equal(s.row(doomed)!.status, 'failed');
  } finally {
    t.cleanup();
  }
});
