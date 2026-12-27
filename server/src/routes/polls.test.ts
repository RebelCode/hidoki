import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { all, now, one, run } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { encodeCursor } from '../services/event-log.ts';
import { sweepPolls } from '../services/polls.ts';
import { sweepScheduledPosts } from '../services/scheduled-posts.ts';
import { Client } from '../testing.ts';
import { capture, comment, world } from './threads.testkit.ts';

// Polls on threads, comments and messages: created with the post, voted on, closed, and kept out
// of reach of anyone who can't see the post. Anonymous polls never name a voter.

const poll = (extra: Record<string, unknown> = {}) => ({ question: 'Which day?', options: ['Tuesday', 'Friday', 'Monday'], ...extra });

async function setup() {
  const t = makeApiApp();
  const w = await world(t as any);
  const events = capture(t as any);
  const thread = async (extra: Record<string, unknown> = {}, by = w.admin) => {
    const res = await by.post(`/channels/${w.pub}/threads`, { title: 'Offsite', content: 'Pick a day', poll: poll(), ...extra });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return res.json.thread as { id: number; parts: any[]; content: string };
  };
  const pollOf = (parts: any[]) => parts.find((p) => p.type === 'poll');
  const get = async (c: Client, id: number) => (await c.get(`/polls/${id}`)).json;
  const vote = (c: Client, id: number, optionIds: number[]) => c.put(`/polls/${id}/votes`, { optionIds });
  return { t, w, events, thread, pollOf, get, vote };
}

test('a thread, a comment and a message each carry a poll created with them', async () => {
  const s = await setup();
  try {
    const th = await s.thread();
    const part = s.pollOf(th.parts);
    assert.ok(part, 'the post gets a poll part');
    assert.deepEqual(part.options, ['Tuesday', 'Friday', 'Monday']);
    assert.deepEqual(th.parts.map((p: any) => [p.type, p.text]), [['poll', 'Pick a day']], 'the text is on the poll part');
    assert.equal(th.content, 'Pick a day\n\nPoll: Which day?\n- Tuesday\n- Friday\n- Monday');
    const p = await s.get(s.w.bob, part.pollId);
    assert.equal(p.object, 'poll');
    assert.equal(p.targetType, 'thread');
    assert.equal(p.multiple, false);
    assert.equal(p.anonymous, false);
    assert.equal(p.addToSummary, true);
    assert.equal(p.closesAt, null, 'no closing time given: open until closed');
    assert.deepEqual(p.options.map((o: any) => o.count), [0, 0, 0]);
    assert.deepEqual(p.myOptionIds, []);
    assert.deepEqual(p.winners, []);

    const c = await comment(s.w.bob, th.id, { content: '', poll: poll({ multiple: true, closesIn: 3600 }) });
    const cp = await s.get(s.w.admin, s.pollOf(c.parts).pollId);
    assert.equal(cp.targetType, 'comment');
    assert.equal(cp.multiple, true);
    assert.ok(Math.abs(cp.closesAt - (now() + 3600)) <= 2);
    assert.match(c.content, /^Poll: Which day\?\n- Tuesday\n- Friday\n- Monday$/, 'a poll with no text gets the text fallback');
    assert.deepEqual(c.parts.map((p: any) => p.type), ['poll']);

    const dm = await s.w.admin.post(`/workspaces/${s.w.ws}/conversations`, { userIds: [s.w.ids.bob] });
    const msg = await s.w.admin.post(`/conversations/${dm.json.conversation.id}/messages`, { content: '', poll: poll({ addToSummary: true }) });
    assert.equal(msg.status, 201, JSON.stringify(msg.json));
    const mp = await s.get(s.w.bob, s.pollOf(msg.json.message.parts).pollId);
    assert.equal(mp.targetType, 'message');
    assert.equal(mp.addToSummary, false, 'a conversation has no summary');
    assert.equal(mp.eligible, 2);
    assert.equal((await s.w.cara.get(`/polls/${mp.id}`)).status, 404, "someone outside the conversation can't read it");
  } finally {
    s.t.cleanup();
  }
});

test('the poll field is checked: question, 2 to 10 different options, a closing time ahead', async () => {
  const s = await setup();
  try {
    const bad = async (p: Record<string, unknown>) => (await s.w.admin.post(`/channels/${s.w.pub}/threads`, { title: 'x', content: 'x', poll: p })).status;
    assert.equal(await bad(poll({ question: '  ' })), 400);
    assert.equal(await bad(poll({ options: ['Only one'] })), 400);
    assert.equal(await bad(poll({ options: Array.from({ length: 11 }, (_, i) => `O${i}`) })), 400);
    assert.equal(await bad(poll({ options: ['Tuesday', 'tuesday'] })), 400, 'duplicates, ignoring case');
    assert.equal(await bad(poll({ options: ['x'.repeat(101), 'y'] })), 400);
    assert.equal(await bad(poll({ closesAt: now() + 60 })), 400, 'at least 5 minutes ahead');
    assert.equal(await bad(poll({ closesAt: now() + 3600, closesIn: 3600 })), 400);
    const ok = await s.w.admin.post(`/channels/${s.w.pub}/threads`, { title: 'x', content: 'x', poll: poll({ options: Array.from({ length: 10 }, (_, i) => `O${i}`), closesAt: now() + 600 }) });
    assert.equal(ok.status, 201, JSON.stringify(ok.json));
    assert.equal(one<{ n: number }>(s.t.db, 'SELECT count(*) AS n FROM polls')!.n, 1, 'nothing is written for a refused poll');

    const forged = await s.w.admin.post(`/channels/${s.w.pub}/threads`, { title: 'x', content: 'x', parts: [{ type: 'poll', pollId: 1, question: 'q', options: ['a', 'b'] }] });
    assert.equal(forged.status, 400);
    assert.match(JSON.stringify(forged.json), /Add a poll with the poll field/);
  } finally {
    s.t.cleanup();
  }
});

test('votes: one choice moves, several toggle, an empty list removes, and counts go live', async () => {
  const s = await setup();
  try {
    const th = await s.thread();
    const id = s.pollOf(th.parts).pollId;
    const p = await s.get(s.w.bob, id);
    const [tue, fri, mon] = p.options.map((o: any) => o.id);
    s.events.clear();
    let r = await s.vote(s.w.bob, id, [tue]);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.json.myOptionIds, [tue]);
    assert.equal(r.json.voters, 1);
    assert.deepEqual(r.json.options[0].voterIds, [s.w.ids.bob]);
    const shared = s.events.sent.filter((e) => e.event.type === 'poll.updated' && !('myOptionIds' in (e.event.data as any)));
    assert.ok(shared.length === 1 && shared[0]!.userIds.includes(s.w.ids.cara), 'everyone who can see it gets the counts');
    const own = s.events.sent.filter((e) => e.event.type === 'poll.updated' && 'myOptionIds' in (e.event.data as any));
    assert.deepEqual(own.map((e) => e.userIds), [[s.w.ids.bob]], 'only the voter gets their own choices');

    r = await s.vote(s.w.bob, id, [fri]);
    assert.deepEqual(r.json.myOptionIds, [fri], 'picking another moves the vote');
    assert.deepEqual(r.json.options.map((o: any) => o.count), [0, 1, 0]);
    assert.equal((await s.vote(s.w.bob, id, [tue, fri])).status, 422, 'one choice takes one option');
    assert.equal((await s.vote(s.w.bob, id, [999999])).status, 422, 'options of this poll only');
    r = await s.vote(s.w.bob, id, []);
    assert.deepEqual(r.json.myOptionIds, [], 'an empty list removes the vote');
    assert.equal(r.json.voters, 0);

    const many = await s.thread({ poll: poll({ multiple: true }) });
    const mid = s.pollOf(many.parts).pollId;
    const mo = (await s.get(s.w.cara, mid)).options.map((o: any) => o.id);
    r = await s.vote(s.w.cara, mid, [mo[0], mo[2]]);
    assert.deepEqual(r.json.myOptionIds, [mo[0], mo[2]].sort((a, b) => a - b));
    await s.vote(s.w.bob, mid, [mo[0]]);
    r = await s.vote(s.w.cara, mid, [mo[2]]);
    assert.deepEqual(r.json.options.map((o: any) => o.count), [1, 0, 1]);
    assert.equal(r.json.voters, 2);
    assert.equal(r.json.eligible, 4, 'everyone who can see the public channel and is a person: admin, bob, cara and dan');
    void mon;
  } finally {
    s.t.cleanup();
  }
});

test('a poll in a private channel is hidden from people outside it, and agents may not vote', async () => {
  const s = await setup();
  try {
    const priv = await s.w.admin.post(`/channels/${s.w.priv}/threads`, { title: 'Secret', content: 'x', poll: poll() });
    const id = s.pollOf(priv.json.thread.parts).pollId;
    assert.equal((await s.w.cara.get(`/polls/${id}`)).status, 404);
    assert.equal((await s.vote(s.w.cara, id, [])).status, 404);
    assert.equal((await s.w.cara.post(`/polls/${id}/close`)).status, 404);
    assert.equal((await s.get(s.w.bob, id)).eligible, 2);

    const th = await s.thread();
    const pid = s.pollOf(th.parts).pollId;
    const agentId = createAgentRecord(s.t.db, { workspaceId: s.w.ws, ownerId: s.w.ids.bob, name: 'Ops Bot', channelIds: [s.w.pub], visibility: 'member' });
    const agent = new Client(s.t.app);
    agent.bearer = s.t.mint(agentId, { kind: 'agk', workspaceId: s.w.ws, scopes: ['threads:read', 'threads:write'] });
    agent.csrf = false;
    const seen = await agent.get(`/polls/${pid}`);
    assert.equal(seen.status, 200, JSON.stringify(seen.json));
    const opt = seen.json.options[0].id;
    const tried = await agent.put(`/polls/${pid}/votes`, { optionIds: [opt] });
    assert.equal(tried.status, 403, JSON.stringify(tried.json));
  } finally {
    s.t.cleanup();
  }
});

test('anonymous polls never name a voter, to anyone, admins included', async () => {
  const s = await setup();
  try {
    const th = await s.thread({ poll: poll({ anonymous: true }) }, s.w.bob);
    const id = s.pollOf(th.parts).pollId;
    const opt = (await s.get(s.w.cara, id)).options[0].id;
    s.events.clear();
    const r = await s.vote(s.w.cara, id, [opt]);
    assert.deepEqual(r.json.myOptionIds, [opt], 'a voter still sees their own choice');
    for (const c of [s.w.admin, s.w.bob, s.w.cara]) {
      const p = await s.get(c, id);
      assert.equal(p.anonymous, true);
      assert.equal(p.options[0].count, 1);
      for (const o of p.options) assert.equal('voterIds' in o, false);
    }
    for (const e of s.events.sent.filter((x) => x.event.type === 'poll.updated')) {
      assert.ok(!JSON.stringify(e.event.data).includes('voterIds'), 'no event names a voter');
    }
    const closed = await s.w.admin.post(`/polls/${id}/close`);
    assert.ok(!JSON.stringify(closed.json).includes('voterIds'));
  } finally {
    s.t.cleanup();
  }
});

test('the creator or an admin closes a poll; a closed poll refuses votes and names its winner', async () => {
  const s = await setup();
  try {
    const th = await s.thread({}, s.w.bob);
    const id = s.pollOf(th.parts).pollId;
    const [tue, fri] = (await s.get(s.w.bob, id)).options.map((o: any) => o.id);
    await s.vote(s.w.bob, id, [tue]);
    await s.vote(s.w.cara, id, [tue]);
    await s.vote(s.w.admin, id, [fri]);
    assert.equal((await s.w.cara.post(`/polls/${id}/close`)).status, 403, 'not the creator, not an admin');
    const closed = await s.w.bob.post(`/polls/${id}/close`);
    assert.equal(closed.status, 200, JSON.stringify(closed.json));
    assert.equal(closed.json.closed, true);
    assert.ok(closed.json.closedAt);
    assert.deepEqual(closed.json.winners, [tue]);
    const late = await s.vote(s.w.cara, id, [fri]);
    assert.equal(late.status, 409);
    assert.equal(late.json.code, 'poll_closed');
    assert.equal((await s.w.bob.post(`/polls/${id}/close`)).status, 200, 'closing again is harmless');

    const other = await s.thread({}, s.w.bob);
    const oid = s.pollOf(other.parts).pollId;
    const byAdmin = await s.w.admin.post(`/polls/${oid}/close`);
    assert.equal(byAdmin.status, 200);
    assert.deepEqual(byAdmin.json.winners, [], 'no votes, no winner');
  } finally {
    s.t.cleanup();
  }
});

test('a poll closes at its time through the sweep, and its creator is told', async () => {
  const s = await setup();
  try {
    const th = await s.thread({ poll: poll({ closesIn: 600 }) }, s.w.bob);
    const id = s.pollOf(th.parts).pollId;
    const opts = (await s.get(s.w.bob, id)).options.map((o: any) => o.id);
    await s.vote(s.w.admin, id, [opts[0]]);
    await s.vote(s.w.cara, id, [opts[1]]);
    run(s.t.db, 'UPDATE polls SET closes_at = ? WHERE id = ?', now() - 1, id);
    assert.equal((await s.vote(s.w.bob, id, [opts[0]])).status, 409, 'past its time it refuses votes before the sweep runs');
    s.events.clear();
    assert.equal(await sweepPolls(s.t.deps as any), 1);
    assert.equal(await sweepPolls(s.t.deps as any), 0, 'once');
    const p = await s.get(s.w.bob, id);
    assert.equal(p.closed, true);
    assert.deepEqual(p.winners, [opts[0], opts[1]], 'a tie names both');
    assert.ok(s.events.recipients('poll.updated').includes(s.w.ids.cara));
    await new Promise((r) => setTimeout(r, 50));
    const note = s.events.sent.find((e) => e.event.type === 'notification' && e.userIds.includes(s.w.ids.bob));
    assert.ok(note, 'the creator is told');
    assert.match(JSON.stringify(note.event.data), /Your poll closed: Which day\?\. Tuesday and Friday tied\./);
  } finally {
    s.t.cleanup();
  }
});

test('edits keep the poll; deleting the post deletes the poll and its votes', async () => {
  const s = await setup();
  try {
    const th = await s.thread();
    const id = s.pollOf(th.parts).pollId;
    const edited = await s.w.admin.patch(`/threads/${th.id}`, { content: 'Pick a day, please' });
    assert.equal(edited.status, 200, JSON.stringify(edited.json));
    assert.deepEqual(edited.json.thread.parts.map((p: any) => p.type), ['poll']);
    assert.equal(edited.json.thread.parts[0].text, 'Pick a day, please');
    const dropped = await s.w.admin.patch(`/threads/${th.id}`, { parts: [{ type: 'text', markdown: 'No poll here' }] });
    assert.equal(dropped.status, 200, JSON.stringify(dropped.json));
    assert.equal(s.pollOf(dropped.json.thread.parts)?.pollId, id, 'a patch that drops the poll gets it back');

    const c = await comment(s.w.bob, th.id, { content: 'Vote here', poll: poll() });
    const cid = s.pollOf(c.parts).pollId;
    await s.vote(s.w.cara, cid, [(await s.get(s.w.cara, cid)).options[0].id]);
    assert.equal((await s.w.bob.del(`/comments/${c.id}`)).status, 200);
    assert.equal(one(s.t.db, 'SELECT 1 FROM polls WHERE id = ?', cid), undefined);
    assert.equal(one(s.t.db, 'SELECT 1 FROM poll_votes WHERE poll_id = ?', cid), undefined);
    assert.equal((await s.w.bob.get(`/polls/${cid}`)).status, 404);

    assert.equal((await s.w.admin.del(`/threads/${th.id}`)).status, 200);
    assert.equal(one(s.t.db, 'SELECT 1 FROM polls WHERE id = ?', id), undefined);

    // A post deleted some other way loses its poll at the next sweep.
    const other = await s.thread();
    const oid = s.pollOf(other.parts).pollId;
    run(s.t.db, 'UPDATE threads SET deleted = 1 WHERE id = ?', other.id);
    await sweepPolls(s.t.deps as any);
    assert.equal(one(s.t.db, 'SELECT 1 FROM polls WHERE id = ?', oid), undefined);
  } finally {
    s.t.cleanup();
  }
});

test('closing a thread closes its summary polls; a scheduled post keeps closesIn relative', async () => {
  const s = await setup();
  try {
    const th = await s.thread();
    const id = s.pollOf(th.parts).pollId;
    const off = await s.thread({ poll: poll({ addToSummary: false }) });
    const offId = s.pollOf(off.parts).pollId;
    assert.equal((await s.w.admin.post(`/threads/${th.id}/close`, {})).status, 200);
    assert.equal((await s.get(s.w.admin, id)).closed, true, 'a summary poll closes with its thread');
    assert.equal((await s.w.admin.post(`/threads/${off.id}/close`, {})).status, 200);
    assert.equal((await s.get(s.w.admin, offId)).closed, false, 'one kept out of the summary stays open');

    const sendAt = now() + 3600;
    const sched = await s.w.admin.post(`/workspaces/${s.w.ws}/scheduled-posts`, { kind: 'thread', channelId: s.w.pub, title: 'Later', content: '', poll: poll({ closesIn: 3 * 86400 }), sendAt });
    assert.equal(sched.status, 201, JSON.stringify(sched.json));
    assert.equal(sched.json.poll.closesIn, 3 * 86400);
    const tooSoon = await s.w.admin.post(`/workspaces/${s.w.ws}/scheduled-posts`, { kind: 'thread', channelId: s.w.pub, title: 'Later', content: 'x', poll: poll({ closesAt: sendAt + 60 }), sendAt });
    assert.equal(tooSoon.status, 422, 'its closing time is checked against the send time');
    run(s.t.db, 'UPDATE scheduled_posts SET send_at = ? WHERE id = ?', now() - 1, sched.json.id);
    await sweepScheduledPosts(s.t.deps as any);
    const posted = one<{ closes_at: number; created_at: number }>(s.t.db, "SELECT closes_at, created_at FROM polls WHERE target_type = 'thread' ORDER BY id DESC LIMIT 1")!;
    assert.ok(Math.abs(posted.closes_at - (now() + 3 * 86400)) <= 2, 'three days from when it was sent');
  } finally {
    s.t.cleanup();
  }
});

test('the person who made a poll hears nothing about it closing after losing the channel', async () => {
  const s = await setup();
  try {
    const { w } = s;
    const made = async (title: string) => {
      const r = await w.bob.post(`/channels/${w.priv}/threads`, { title, content: 'x', poll: poll({ question: title }) });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      return s.pollOf(r.json.thread.parts).pollId as number;
    };
    const heard = () => s.events.sent.filter((e) => e.event.type === 'notification' && e.userIds.includes(w.ids.bob)).length;
    const [first, second] = [await made('Control'), await made('Who leaves first?')];
    s.events.clear();
    await w.admin.post(`/polls/${first}/close`);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(heard(), 1, 'control: told while in the channel');
    run(s.t.db, 'DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?', w.priv, w.ids.bob);
    s.events.clear();
    assert.equal((await w.admin.post(`/polls/${second}/close`)).status, 200);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(heard(), 0);
  } finally {
    s.t.cleanup();
  }
});

test('a vote in an anonymous poll names nobody in the events feed, the stream or the audit log', async () => {
  const s = await setup();
  try {
    const { w } = s;
    const token = s.t.mint(w.ids.admin, { kind: 'pat', name: 'reader', workspaceId: w.ws, scopes: ['events:read', 'threads:read'] });
    const feed = async () => {
      const c = s.t.client();
      c.bearer = token;
      const r = await c.get(`/workspaces/${w.ws}/events?limit=200&after=${encodeCursor(0)}`);
      assert.equal(r.status, 200, JSON.stringify(r.json));
      return r.json.data.filter((e: any) => e.type === 'poll.updated');
    };
    const envelopes: any[] = [];
    const send = s.t.deps.hub.log.envelope.bind(s.t.deps.hub.log);
    s.t.deps.hub.log.envelope = (row, viewer) => {
      const e = send(row, viewer);
      envelopes.push(e);
      return e;
    };
    const audit = async () => {
      const r = await w.admin.get(`/workspaces/${w.ws}/audit?limit=100`);
      assert.equal(r.status, 200, JSON.stringify(r.json));
      return r.json.data.filter((x: any) => x.operationId === 'votePoll');
    };
    const open = s.pollOf((await s.thread({ poll: poll() })).parts).pollId;
    const secret = s.pollOf((await s.thread({ poll: poll({ anonymous: true }) })).parts).pollId;
    const option = async (id: number) => (await s.get(w.cara, id)).options[0].id;
    await s.vote(w.cara, open, [await option(open)]);
    const named = await feed();
    assert.ok(named.some((e: any) => e.data.object.id === open && e.actor?.userId === w.ids.cara), 'control: an ordinary poll names its voter');
    assert.equal((await s.vote(w.cara, secret, [await option(secret)])).status, 200);
    await w.admin.post(`/polls/${secret}/close`);
    const hidden = (await feed()).filter((e: any) => e.data.object.id === secret);
    assert.ok(hidden.length >= 2, 'the vote and the close are in the feed');
    for (const e of hidden) assert.equal(e.actor, null);
    for (const e of envelopes.filter((x) => x.type === 'poll.updated' && x.data.object?.id === secret)) assert.equal(e.actor, null);
    for (const r of all<Record<string, unknown>>(s.t.db, "SELECT actor_user_id, credential_id, run_id FROM events WHERE type = 'poll.updated' AND object_id = ?", secret)) {
      assert.deepEqual({ ...r }, { actor_user_id: null, credential_id: null, run_id: null });
    }
    const rows = await audit();
    assert.equal(rows.length, 2);
    const [forOpen, forSecret] = [open, secret].map((id) => all<any>(s.t.db, "SELECT * FROM audit_log WHERE operation_id = 'votePoll' AND target_id = ?", id));
    assert.equal(forOpen!.length, 1);
    assert.equal(forOpen![0].actor_user_id, w.ids.cara, 'control: an ordinary vote names its voter');
    assert.equal(forSecret!.length, 1);
    for (const field of ['actor_user_id', 'credential_id', 'app_id', 'grant_id', 'run_id', 'ip', 'user_agent', 'idempotency_key', 'via', 'plan_id']) assert.equal(forSecret![0][field], null, field);
  } finally {
    s.t.cleanup();
  }
});
