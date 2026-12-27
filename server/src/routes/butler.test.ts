import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { registerClient } from '../auth/oauth.ts';
import { signPlan } from '../butler/plans.ts';
import type { ModelRequest, ModelResponse, ToolResultBlock } from '../butler/model.ts';
import { all, one } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { Client, inviteUser, makeTestApp, setupAdmin } from '../testing.ts';
import { comment, newThread } from './threads.testkit.ts';
import { useButlerProvider } from './butler.ts';
import { localTime } from '../butler/agent.ts';

// Tool times are local wall-clock text; test people are in UTC.
const at = (unix: number) => localTime('UTC', unix);
const minute = (unix: number) => Math.floor(unix / 60) * 60;

// The model is always a fake here: it plays back tool calls, and nothing leaves the process.
type Turn = ModelResponse | ((req: ModelRequest) => ModelResponse);
function fakeModel(turns: Turn[]) {
  const calls: ModelRequest[] = [];
  return {
    calls,
    provider: {
      async send(req: ModelRequest): Promise<ModelResponse> {
        calls.push(JSON.parse(JSON.stringify({ ...req, signal: undefined })));
        const turn = turns[Math.min(calls.length - 1, turns.length - 1)]!;
        return typeof turn === 'function' ? turn(req) : turn;
      },
    },
  };
}
let seq = 0;
const use = (name: string, input: Record<string, unknown> = {}) => ({ type: 'tool_use', id: `tu_${++seq}`, name, input });
const tools = (...uses: ReturnType<typeof use>[]): ModelResponse => ({ content: uses, stopReason: 'tool_use' });
const say = (text: string): ModelResponse => ({ content: [{ type: 'text', text }], stopReason: 'end_turn' });
const lastResults = (req: ModelRequest) => {
  const last = req.messages.at(-1)!;
  return (Array.isArray(last.content) ? last.content : []).filter((b): b is ToolResultBlock => b.type === 'tool_result');
};
const resultsOf = (calls: ModelRequest[], round: number) => lastResults(calls[round]!).map((r) => ({ ...r, json: JSON.parse(r.content) }));

async function setup() {
  const t = makeApiApp({ anthropicApiKey: 'test-key' });
  const { admin, user, workspace } = await setupAdmin(t as any);
  const ws = workspace.id as number;
  const bob = await inviteUser(t as any, admin, ws, 'bob@example.com');
  const make = async (name: string, isPublic = true) =>
    (await admin.post(`/workspaces/${ws}/channels`, { name, public: isPublic })).json.channel.id as number;
  const random = await make('random');
  const secret = await make('secret', false);
  const ask = (client: Client, text: string) => client.post(`/workspaces/${ws}/butler`, { messages: [{ role: 'user', content: text }] });
  const execute = (client: Client, plan: string) => client.post(`/workspaces/${ws}/butler/plans/execute`, { plan });
  const model = (turns: Turn[]) => {
    const m = fakeModel(turns);
    useButlerProvider(t.deps, m.provider);
    return m;
  };
  const audit = (operationId: string) => all<{ actor_user_id: number; actor_kind: string; via: string | null; target_id: number }>(t.db,
    'SELECT actor_user_id, actor_kind, via, target_id FROM audit_log WHERE operation_id = ? ORDER BY id', operationId);
  return { t, admin, adminId: user.id as number, bob: bob.client, bobId: bob.user.id as number, ws, random, secret, ask, execute, model, audit };
}

test('without a key the butler is off and the session says so', async () => {
  const t = makeTestApp();
  try {
    const { admin, workspace } = await setupAdmin(t);
    const me = await admin.get('/auth/me');
    assert.equal(me.json.capabilities.butler, false);
    const res = await admin.post(`/workspaces/${workspace.id}/butler`, { messages: [{ role: 'user', content: 'mute #random' }] });
    assert.equal(res.status, 404);
  } finally {
    t.cleanup();
  }
  const on = makeTestApp({ anthropicApiKey: 'test-key' });
  try {
    const { admin } = await setupAdmin(on);
    assert.equal((await admin.get('/auth/me')).json.capabilities.butler, true);
  } finally {
    on.cleanup();
  }
});

test('saving one thread runs at once, is audited as the person through the butler, and undoes once', async () => {
  const s = await setup();
  try {
    const thread = await newThread(s.bob, s.random, { title: 'Standup notes' });
    const m = s.model([tools(use('list_channels'), use('list_threads', { where: 'channel', channelId: s.random })), tools(use('change_threads', { threadIds: [thread.id], change: 'save' })), say("I'll save that thread.")]);
    const res = await s.ask(s.admin, 'save the standup thread');
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.reply, "I'll save that thread.");
    assert.equal(res.json.plan, null);
    assert.equal(res.json.executed.length, 1);
    assert.equal(res.json.executed[0].ok, true);
    assert.deepEqual(res.json.executed[0].action, { tool: 'save_thread', args: { threadId: thread.id } });
    assert.equal(res.json.executed[0].description, 'Save "Standup notes"');
    const listed = resultsOf(m.calls, 1)[0]!.json.channels.map((c: { name: string }) => c.name.replace(/<\/?data-[a-z0-9]+>/g, ''));
    assert.deepEqual(listed.sort(), ['General', 'random', 'secret']);
    const saved = () => one<{ s: number }>(s.t.db, 'SELECT starred AS s FROM thread_user_state WHERE thread_id = ? AND user_id = ?', thread.id, s.adminId)!.s;
    assert.equal(saved(), 1);

    const rows = s.audit('starThread');
    assert.equal(rows.length, 1);
    assert.deepEqual({ ...rows[0] }, { actor_user_id: s.adminId, actor_kind: 'human', via: 'butler', target_id: thread.id });

    assert.ok(res.json.undo, 'a change that altered something offers undo');
    const undone = await s.execute(s.admin, res.json.undo.token);
    assert.equal(undone.status, 200, JSON.stringify(undone.json));
    assert.equal(undone.json.results[0].ok, true);
    assert.equal(saved(), 0);
    assert.equal(s.audit('unstarThread').length, 1);
    assert.equal((await s.execute(s.admin, res.json.undo.token)).status, 409, 'an undo runs once');

    const byHand = await s.admin.post(`/threads/${thread.id}/star`);
    assert.equal(byHand.status, 200);
    assert.equal(s.audit('starThread').at(-1)!.via, null, 'a change made by hand is not marked as the butler');
  } finally {
    s.t.cleanup();
  }
});

test('a change to several items comes back as a signed plan and runs only when confirmed', async () => {
  const s = await setup();
  try {
    const ids: number[] = [];
    for (const title of ['One', 'Two', 'Three']) ids.push((await newThread(s.bob, s.random, { title })).id);
    s.model([tools(use('list_channels')), tools(use('change_many', { what: 'channel_read', channelId: s.random })), say("I'll mark 3 threads in #random read.")]);
    const res = await s.ask(s.admin, 'mark everything in #random read');
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.deepEqual(res.json.executed, []);
    assert.equal(res.json.plan.steps.length, 3);
    assert.deepEqual(res.json.plan.steps.map((p: any) => p.action.args.threadId).sort(), [...ids].sort());
    const unread = async () => (await s.admin.get(`/threads/${ids[0]}`)).json.thread.unread;
    assert.equal(await unread(), true, 'nothing changes before the plan is confirmed');
    assert.equal(s.audit('markThreadRead').length, 0);

    const ran = await s.execute(s.admin, res.json.plan.token);
    assert.equal(ran.status, 200, JSON.stringify(ran.json));
    assert.deepEqual(ran.json.results.map((r: any) => r.ok), [true, true, true]);
    assert.equal(await unread(), false);
    const rows = s.audit('markThreadRead');
    assert.equal(rows.length, 3);
    assert.ok(rows.every((r) => r.via === 'butler' && r.actor_user_id === s.adminId && r.actor_kind === 'human'));
  } finally {
    s.t.cleanup();
  }
});

test('leaving a private channel is always a plan, even alone', async () => {
  const s = await setup();
  try {
    s.model([tools(use('list_channels')), tools(use('change_channels', { channelIds: [s.secret], change: 'leave' })), say("I'll take you out of #secret.")]);
    const res = await s.ask(s.admin, 'leave secret');
    assert.deepEqual(res.json.executed, []);
    assert.equal(res.json.plan.steps.length, 1);
    assert.deepEqual(res.json.plan.steps[0].action, { tool: 'leave_channel', args: { channelId: s.secret } });
  } finally {
    s.t.cleanup();
  }
});

test('signed plans refuse tampering, expiry, replay, another person and another workspace', async () => {
  const s = await setup();
  try {
    const a = (await newThread(s.bob, s.random, { title: 'A' })).id;
    const b = (await newThread(s.bob, s.random, { title: 'B' })).id;
    s.model([tools(use('list_channels'), use('list_threads', { where: 'channel', channelId: s.random })), tools(use('change_threads', { threadIds: [a, b], change: 'read' })), say('Marking both read.')]);
    const token: string = (await s.ask(s.admin, 'read A and B')).json.plan.token;
    const [body, sig] = token.split('.') as [string, string];
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    payload.s[0].action = { tool: 'leave_channel', args: { channelId: s.random } };
    const forged = `${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${sig}`;
    const flipped = `${body}.${sig.slice(0, -2)}${sig.endsWith('AA') ? 'BB' : 'AA'}`;
    for (const bad of [forged, flipped, 'not-a-plan', `${body}.`]) {
      const res = await s.execute(s.admin, bad);
      assert.equal(res.status, 400, bad.slice(0, 20));
    }
    assert.equal((await s.execute(s.bob, token)).status, 400, "another person can't run it");

    const other = (await s.admin.post('/workspaces', { name: 'Elsewhere' })).json.workspace.id as number;
    assert.equal((await s.admin.post(`/workspaces/${other}/butler/plans/execute`, { plan: token })).status, 400, 'nor in another workspace');

    const later = Date.now() + 11 * 60 * 1000;
    const clock = mock.method(Date, 'now', () => later);
    try {
      assert.equal((await s.execute(s.admin, token)).status, 409, 'an expired plan is refused');
    } finally {
      clock.mock.restore();
    }
    const fresh = signPlan(s.t.db, { userId: s.adminId, workspaceId: s.ws, steps: [{ action: { tool: 'mark_thread_read', args: { threadId: a } }, description: 'Read A' }] });
    assert.equal((await s.execute(s.admin, fresh.token)).status, 200);
    assert.equal((await s.execute(s.admin, fresh.token)).status, 409, 'a plan runs once');
    assert.equal(s.audit('markThreadRead').length, 1, 'only the one valid run changed anything');
  } finally {
    s.t.cleanup();
  }
});

test("the butler can't reach what the person can't, and fails the way the route does", async () => {
  const s = await setup();
  try {
    // Bob can't see #secret, so no lookup returns it and the butler won't take its id at all.
    const byHand = await s.bob.post(`/channels/${s.secret}/join`);
    const m = s.model([tools(use('list_channels')), tools(use('change_channels', { channelIds: [s.secret], change: 'join' })), say("I couldn't find that channel.")]);
    const res = await s.ask(s.bob, 'join secret');
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.plan, null);
    assert.deepEqual(res.json.executed, []);
    assert.equal(resultsOf(m.calls, 1)[0]!.json.channels.some((c: { id: number }) => c.id === s.secret), false);
    assert.match(resultsOf(m.calls, 2)[0]!.json.error, /didn't come from a lookup/);

    // And a signed step runs through the same route: no more reach than by hand.
    const join = signPlan(s.t.db, { userId: s.bobId, workspaceId: s.ws, steps: [{ action: { tool: 'join_channel', args: { channelId: s.secret } }, description: 'Join' }] });
    const ran = await s.execute(s.bob, join.token);
    assert.equal(ran.json.results[0].ok, false);
    assert.equal(ran.json.results[0].status, byHand.status);
    assert.equal(ran.json.results[0].error.code, byHand.json.error.code);
    assert.equal(one(s.t.db, 'SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?', s.secret, s.bobId), undefined);

    // Ada is the last member of #secret: leaving fails the same way by hand and through a plan.
    const leave = signPlan(s.t.db, { userId: s.adminId, workspaceId: s.ws, steps: [{ action: { tool: 'leave_channel', args: { channelId: s.secret } }, description: 'Leave' }] });
    const viaButler = (await s.execute(s.admin, leave.token)).json.results[0];
    const direct = await s.admin.post(`/channels/${s.secret}/leave`);
    assert.equal(viaButler.status, direct.status);
    assert.equal(viaButler.error.code, direct.json.error.code);
    assert.equal(direct.status, 409);
  } finally {
    s.t.cleanup();
  }
});

test('agent keys and OAuth app tokens are refused; a personal access token works', async () => {
  const s = await setup();
  try {
    s.model([say('Hello.')]);
    const asBearer = (token: string) => {
      const c = s.t.client();
      c.bearer = token;
      return c;
    };
    const agentId = createAgentRecord(s.t.db, { workspaceId: s.ws, ownerId: s.adminId, name: 'Docs Bot', channelIds: [s.random] });
    const agk = s.t.mint(agentId, { kind: 'agk', workspaceId: s.ws, scopes: ['inbox:write', 'threads:read'], resources: ['api'] });
    const app = registerClient(s.t.db, { workspaceId: s.ws, name: 'Assistant', redirectUris: ['https://example.com/cb'], createdBy: s.adminId });
    const oat = s.t.mint(s.adminId, { kind: 'oat', scopes: ['inbox:write', 'threads:read'], resources: ['api'], clientId: app.id, workspaceId: s.ws });
    const pat = s.t.mint(s.adminId, { kind: 'pat', scopes: ['inbox:write', 'threads:read', 'channels:read'], resources: ['api'] });
    for (const [token, status] of [[agk, 403], [oat, 403], [pat, 200]] as const) {
      const c = asBearer(token);
      assert.equal((await s.ask(c, 'hi')).status, status);
      assert.equal((await s.execute(c, 'x.y')).status, status === 200 ? 400 : 403);
    }
    assert.equal((await asBearer(oat).get('/auth/me')).json.capabilities?.butler ?? false, false);
  } finally {
    s.t.cleanup();
  }
});

test('each person gets a limited number of asks', async () => {
  const s = await setup();
  try {
    const m = s.model([say('Hello.')]);
    for (let i = 0; i < 20; i++) assert.equal((await s.ask(s.admin, `hi ${i}`)).status, 200);
    assert.equal((await s.ask(s.admin, 'one more')).status, 429);
    assert.equal(m.calls.length, 20, 'a refused ask never reaches the model');
    assert.equal((await s.ask(s.bob, 'hi')).status, 200, 'the limit is per person');
  } finally {
    s.t.cleanup();
  }
});

test('lookups give the model names, titles and ids, never post bodies', async () => {
  const s = await setup();
  try {
    const BODY = 'zebracorn-body-text';
    const thread = await newThread(s.bob, s.random, { title: 'Quarterly zebracorn review', content: `Thread ${BODY}` });
    await comment(s.bob, thread.id, { content: `Comment ${BODY}` });
    const dm = await s.bob.post(`/workspaces/${s.ws}/conversations`, { userIds: [s.adminId], content: `Message ${BODY}` });
    assert.ok(dm.status === 200 || dm.status === 201, JSON.stringify(dm.json));
    await s.admin.post(`/threads/${thread.id}/star`);
    const m = s.model([
      tools(
        use('list_channels'), use('list_threads', { where: 'inbox' }), use('list_threads', { where: 'channel', channelId: s.random }),
        use('list_threads', { where: 'saved' }), use('list_conversations'), use('search', { query: 'zebracorn' }), use('get_my_status'),
      ),
      tools(use('change_threads', { threadIds: [thread.id], change: 'read' }), use('change_conversations', { conversationIds: [dm.json.conversation.id], change: 'mute', until: at(Math.floor(Date.now() / 1000) + 3600) })),
      say('Done looking.'),
    ]);
    const res = await s.ask(s.admin, 'look around');
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const results = resultsOf(m.calls, 1);
    assert.equal(results.length, 7);
    assert.ok(results.every((r) => !r.is_error), JSON.stringify(results));
    const sent = JSON.stringify(m.calls);
    assert.ok(sent.includes('Quarterly zebracorn review'), 'the lookups did return the thread');
    assert.ok(results.find((r) => 'results' in r.json)!.json.results.length >= 1, 'search found something');
    assert.ok(results.find((r) => 'conversations' in r.json)!.json.conversations.some((c: any) => /^<data-[a-z0-9]+>bob<\/data-[a-z0-9]+>$/.test(c.name)));
    assert.equal(sent.includes(BODY), false, 'no post body reached the model');
  } finally {
    s.t.cleanup();
  }
});

test('a snooze is offered as a plan and runs through the audited route once confirmed', async () => {
  const s = await setup();
  try {
    const until = minute(Date.now() / 1000 + 3600);
    s.model([tools(use('snooze', { until: at(until) })), say("I'll snooze notifications for an hour.")]);
    const res = await s.ask(s.admin, 'snooze for an hour');
    assert.deepEqual(res.json.executed, []);
    assert.equal((await s.admin.get('/auth/me')).json.user.snoozeUntil, null);
    const ran = await s.execute(s.admin, res.json.plan.token);
    assert.equal(ran.json.results[0].ok, true);
    assert.equal((await s.admin.get('/auth/me')).json.user.snoozeUntil, until);
    assert.deepEqual(s.audit('snooze').map((r) => r.via), ['butler']);
  } finally {
    s.t.cleanup();
  }
});

test('the butler stops after eight model rounds and runs nothing it was still working on', async () => {
  const s = await setup();
  try {
    const m = s.model([tools(use('list_channels'), use('change_channels', { channelIds: [s.random], change: 'mute', until: at(Math.floor(Date.now() / 1000) + 3600) }))]);
    const res = await s.ask(s.admin, 'keep going');
    assert.equal(res.status, 200);
    assert.equal(m.calls.length, 8);
    assert.deepEqual(res.json.executed, []);
    assert.equal(res.json.plan.steps.length, 1, 'an unfinished request only offers its changes as a plan');
    assert.equal(s.audit('muteChannel').length, 0);
  } finally {
    s.t.cleanup();
  }
});
