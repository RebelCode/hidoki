import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import type { ModelRequest, ModelResponse, ToolResultBlock } from '../butler/model.ts';
import { one } from '../db/db.ts';
import { inviteUser, setupAdmin } from '../testing.ts';
import { newThread } from './threads.testkit.ts';
import { useButlerProvider } from './butler.ts';
import { localTime } from '../butler/agent.ts';

const at = (unix: number) => localTime('UTC', unix);

// Failures seen when small local models drove the butler (2026-11-25 trial), played back here.

let seq = 0;
const use = (name: string, input: Record<string, unknown> = {}) => ({ type: 'tool_use', id: `tu_${++seq}`, name, input });
const tools = (...uses: ReturnType<typeof use>[]): ModelResponse => ({ content: uses, stopReason: 'tool_use' });
const say = (text: string): ModelResponse => ({ content: [{ type: 'text', text }], stopReason: 'end_turn' });
const results = (req: ModelRequest) => {
  const last = req.messages.at(-1)!;
  return (Array.isArray(last.content) ? last.content : []).filter((b): b is ToolResultBlock => b.type === 'tool_result').map((r) => ({ ...r, json: JSON.parse(r.content) }));
};

async function setup() {
  const t = makeApiApp({ anthropicApiKey: 'test-key' });
  const { admin, workspace } = await setupAdmin(t as any);
  const ws = workspace.id as number;
  const bob = await inviteUser(t as any, admin, ws, 'bob@example.com');
  const random = (await admin.post(`/workspaces/${ws}/channels`, { name: 'random', userIds: [bob.user.id] })).json.channel.id as number;
  const thread = await newThread(admin, random, { title: 'Onboarding checklist' });
  const seen: ModelRequest[] = [];
  const model = (turns: ModelResponse[]) => {
    let i = 0;
    useButlerProvider(t.deps, {
      async send(req) {
        seen.push(JSON.parse(JSON.stringify({ ...req, signal: undefined })));
        return turns[Math.min(i++, turns.length - 1)]!;
      },
    });
  };
  const ask = (text: string) => bob.client.post(`/workspaces/${ws}/butler`, { messages: [{ role: 'user', content: text }] });
  return { t, ws, bob, random, thread, seen, model, ask };
}

test('an id the model made up is refused even when it exists, so nothing runs on a guess', async () => {
  const s = await setup();
  try {
    // qwen2.5:14b sent channelId 1 for "#random" without looking it up, and threadIds it invented.
    s.model([tools(use('change_threads', { threadIds: [s.thread.id], change: 'save' }), use('change_many', { what: 'channel_read', channelId: s.random })), say('Saved it.')]);
    const res = await s.ask('save the onboarding checklist thread');
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.deepEqual(res.json.executed, [], 'a guessed id ran');
    assert.equal(res.json.plan, null);
    const fed = results(s.seen[1]!);
    assert.match(fed[0]!.json.error, /didn't come from a lookup/);
    assert.match(fed[1]!.json.error, /didn't come from a lookup/);
    assert.equal(one(s.t.db, 'SELECT 1 FROM thread_user_state WHERE thread_id = ? AND starred = 1', s.thread.id), undefined);

    // Looked up first, the same change runs.
    s.model([tools(use('list_channels'), use('list_threads', { where: 'channel', channelId: s.random })), tools(use('change_threads', { threadIds: [s.thread.id], change: 'save' })), say('Saved it.')]);
    const ok = await s.ask('save the onboarding checklist thread');
    assert.equal(ok.json.executed[0]?.ok, true, JSON.stringify(ok.json));
  } finally {
    s.t.cleanup();
  }
});

test('null or "" for a missing argument, numbers as text and arrays as JSON text are read as meant', async () => {
  const s = await setup();
  try {
    const dm = (await s.bob.client.post(`/workspaces/${s.ws}/conversations`, { userIds: [1], content: 'hello' })).json.conversation.id as number;
    await s.bob.client.post(`/conversations/${dm}/unread`, {});
    // qwen2.5:14b sent "until": null with every change; llama3.1:8b sent "until": "" and ids as "[123]".
    s.model([
      tools(use('list_conversations'), use('list_channels'), use('list_threads', { where: 'channel', channelId: String(s.random) })),
      tools(use('change_conversations', { conversationIds: `[${dm}]`, change: 'read', until: null }), use('change_threads', { threadIds: [String(s.thread.id)], change: 'save', until: '' })),
      say('Done.'),
    ]);
    const res = await s.ask('read my DM and save the checklist');
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const fed = [...results(s.seen[1]!), ...results(s.seen[2]!)];
    assert.ok(fed.every((r) => !r.is_error), JSON.stringify(fed.map((r) => r.json)));
    assert.deepEqual(res.json.plan?.steps.map((p: any) => p.action.tool).sort(), ['mark_conversation_read', 'save_thread']);

    // What can't be read as meant still comes back as an error the model can act on.
    s.model([tools(use('list_channels'), use('list_threads', { where: 'channel', channelId: s.random })), tools(use('change_threads', { threadIds: [s.thread.id], change: 'mute', until: '1795620099 + 86400' })), say('Muted.')]);
    const bad = await s.ask('mute it for a day');
    assert.match(results(s.seen.at(-1)!)[0]!.json.error, /Invalid arguments: until/);
    assert.deepEqual(bad.json.executed, []);
  } finally {
    s.t.cleanup();
  }
});

test('times go both ways as local wall-clock text in the person\'s timezone', async () => {
  const s = await setup();
  try {
    const tz = 'America/New_York';
    await s.bob.client.patch('/me', { timezone: tz });
    const day = (offsetDays: number) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })
      .format(new Date(Date.now() + offsetDays * 86_400_000));
    const tomorrow = day(1);
    // qwen3:30b snoozed until 10:40 for "tomorrow 9am"; the model now writes the local time it means.
    s.model([
      tools(use('list_channels'), use('list_threads', { where: 'channel', channelId: s.random }), use('snooze', { until: `${tomorrow}T09:00` }), use('set_away', { type: 'vacation', to: '2026-02-31T09:00' })),
      say('Snoozing until tomorrow at 9.'),
    ]);
    const res = await s.ask('snooze notifications until tomorrow 9am');
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const until = res.json.plan.steps[0].action.args.until as number;
    const shown = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(until * 1000));
    assert.equal(shown, `${tomorrow}, 09:00`);
    const fed = results(s.seen[1]!);
    assert.match(fed[1]!.json.threads[0].lastUpdatedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'lookups show local times too');
    assert.match(fed[3]!.json.error, /isn't a real date and time/);
    assert.match(s.seen[0]!.system, /YYYY-MM-DDTHH:MM/);
    const context = (s.seen[0] as unknown as { context: string }).context;
    assert.ok(context.includes(`${tz}. Coming days: `) && context.includes(tomorrow), context);
  } finally {
    s.t.cleanup();
  }
});

async function namedWorld() {
  const t = makeApiApp({ anthropicApiKey: 'test-key' });
  const { admin, workspace } = await setupAdmin(t as any);
  const ws = workspace.id as number;
  const bob = await inviteUser(t as any, admin, ws, 'bob@example.com');
  const chen = await inviteUser(t as any, admin, ws, 'chen@example.com');
  const diaz = await inviteUser(t as any, admin, ws, 'diaz@example.com');
  const dan = await inviteUser(t as any, admin, ws, 'dan@example.com');
  await chen.client.patch('/me', { name: 'Carol Chen' });
  await diaz.client.patch('/me', { name: 'Carol Diaz' });
  await dan.client.patch('/me', { name: 'Dan Wu' });
  const channel = async (name: string, extra: Record<string, unknown> = {}) =>
    (await admin.post(`/workspaces/${ws}/channels`, { name, ...extra })).json.channel.id as number;
  const ch = {
    random: await channel('random', { userIds: [bob.user.id] }),
    design: await channel('design'),
    release1: await channel('release'),
    release2: await channel('Release'),
    secret: await channel('secret', { public: false }),
  };
  await newThread(admin, ch.random, { title: 'Desk plants' });
  const dm = async (from: typeof dan, text: string) => (await from.client.post(`/workspaces/${ws}/conversations`, { userIds: [bob.user.id], content: text })).json.conversation.id as number;
  const dms = { chen: await dm(chen, 'PR review?'), dan: await dm(dan, 'Lunch?') };
  const seen: ModelRequest[] = [];
  const model = (turns: ModelResponse[]) => {
    let i = 0;
    useButlerProvider(t.deps, {
      async send(req) {
        seen.push(JSON.parse(JSON.stringify({ ...req, signal: undefined })));
        return turns[Math.min(i++, turns.length - 1)]!;
      },
    });
  };
  const ask = (text: string) => bob.client.post(`/workspaces/${ws}/butler`, { messages: [{ role: 'user', content: text }] });
  // One change tool call, no lookup before it; returns the response and what the tool said.
  const once = async (call: ReturnType<typeof use>) => {
    model([tools(call), say('Done.')]);
    const res = await ask('do it');
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return { res, fed: results(seen.at(-1)!)[0]!.json };
  };
  return { t, ws, ch, dms, ask, model, once, seen };
}

test('a channel can be named instead of looked up, with or without #, and only among channels the person can see', async () => {
  const s = await namedWorld();
  try {
    const later = at(Math.floor(Date.now() / 1000) + 3600);
    const joined = await s.once(use('change_channels', { channels: ['#Design'], change: 'join' }));
    assert.deepEqual(joined.res.json.plan?.steps.map((p: any) => p.action), [{ tool: 'join_channel', args: { channelId: s.ch.design } }], JSON.stringify(joined.fed));

    // llama3.1:8b pasted the data-block markers into the name.
    const marked = await s.once(use('change_channels', { channels: ['<data-abc123>#design</data-abc123>'], change: 'join' }));
    assert.equal(marked.res.json.plan?.steps[0].action.args.channelId, s.ch.design, JSON.stringify(marked.fed));

    const twin = await s.once(use('change_channels', { channels: ['release'], change: 'mute', until: later }));
    assert.equal(twin.res.json.plan, null, 'an ambiguous name is never guessed');
    assert.match(twin.fed.error, /more than one channel/);
    assert.ok(twin.fed.error.includes(`id ${s.ch.release1}`) && twin.fed.error.includes(`id ${s.ch.release2}`), twin.fed.error);

    const hidden = await s.once(use('change_channels', { channels: ['secret'], change: 'join' }));
    assert.equal(hidden.res.json.plan, null);
    assert.match(hidden.fed.error, /No channel named/);
    assert.equal(hidden.fed.error.includes('#secret'), false, "a channel the person can't see isn't offered");
    assert.equal(hidden.fed.error.includes(`id ${s.ch.secret}`), false, 'nor its id');

    const listed = await s.once(use('list_threads', { where: 'channel', channel: 'Random', unreadOnly: true }));
    assert.equal(listed.fed.threads?.length, 1, JSON.stringify(listed.fed));
    const bulk = await s.once(use('change_many', { what: 'channel_read', channel: '#random' }));
    assert.equal(bulk.res.json.plan?.steps.length, 1, JSON.stringify(bulk.fed));
  } finally {
    s.t.cleanup();
  }
});

test("a direct conversation can be named by the other person's display name, never guessed between two", async () => {
  const s = await namedWorld();
  try {
    const later = at(Math.floor(Date.now() / 1000) + 3600);
    const muted = await s.once(use('change_conversations', { people: ['Dan'], change: 'mute', until: later }));
    assert.deepEqual(muted.res.json.plan?.steps.map((x: any) => x.action.args.conversationId), [s.dms.dan], JSON.stringify(muted.fed));

    const read = await s.once(use('change_conversations', { people: ['carol chen'], change: 'read' }));
    assert.deepEqual(read.res.json.executed.map((x: any) => x.action), [{ tool: 'mark_conversation_read', args: { conversationId: s.dms.chen } }], JSON.stringify(read.fed));

    const two = await s.once(use('change_conversations', { people: ['Carol'], change: 'unread' }));
    assert.equal(two.res.json.plan, null);
    assert.deepEqual(two.res.json.executed, []);
    assert.match(two.fed.error, /more than one person/);
    assert.ok(two.fed.error.includes('Carol Chen') && two.fed.error.includes('Carol Diaz'), two.fed.error);

    const nobody = await s.once(use('change_conversations', { people: ['Zed'], change: 'read' }));
    assert.match(nobody.fed.error, /No one named/);

    const bare = await s.once(use('change_conversations', { conversationIds: [s.dms.dan], change: 'read' }));
    assert.match(bare.fed.error, /didn't come from a lookup/, 'ids still have to come from a lookup');
    assert.equal(bare.res.json.plan, null);
    assert.deepEqual(bare.res.json.executed, []);
  } finally {
    s.t.cleanup();
  }
});

test('an empty list, "null" as text and keys a tool does not have count as not given', async () => {
  const s = await namedWorld();
  try {
    // llama3.1:8b sent "channelIds": [] next to channels, and "channelId": "null"; qwen2.5:14b sent list_channels a "where".
    const joined = await s.once(use('change_channels', { channelIds: [], channels: ['#design'], change: 'join', until: '' }));
    assert.deepEqual(joined.res.json.plan?.steps.map((p: any) => p.action), [{ tool: 'join_channel', args: { channelId: s.ch.design } }], JSON.stringify(joined.fed));
    const listed = await s.once(use('list_threads', { where: 'channel', channel: '#random', channelId: 'null', limit: '200', unreadOnly: 'true' }));
    assert.equal(listed.fed.threads?.length, 1, JSON.stringify(listed.fed));
    const channels = await s.once(use('list_channels', { where: '#ops' }));
    assert.ok(Array.isArray(channels.fed.channels), JSON.stringify(channels.fed));
  } finally {
    s.t.cleanup();
  }
});
