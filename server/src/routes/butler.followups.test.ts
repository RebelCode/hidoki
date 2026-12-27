import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ModelError } from '../butler/model.ts';
import { all, run } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { Client, inviteUser } from '../testing.ts';
import { useButlerProvider } from './butler.ts';
import { tools, use, world } from './butler.testkit.ts';

// Suggested follow-ups: the model proposes, the server checks every suggestion against what it was
// sent, and nothing is stored. A person creates the ones they want through createFollowUp.

const today = () => new Date().toISOString().slice(0, 10);
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

async function talk() {
  const s = await world();
  const comment = async (content: string, who = s.bob) => {
    const res = await who.post(`/threads/${s.thread.id}/comments`, { content });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    return (res.json.comment?.id ?? res.json.id) as number;
  };
  const c1 = await comment('Can you send me the Q3 numbers by Friday?', s.admin);
  const c2 = await comment('Sure, I will send the Q3 numbers.');
  const c3 = await comment('I will also book the room for the retro.');
  const suggest = (body: Record<string, unknown>, who = s.bob) => who.post('/follow-up-suggestions', body);
  const answer = (items: Record<string, unknown>[]) => s.model([tools(use('suggest_follow_ups', { items }))]);
  return { ...s, c1, c2, c3, suggest, answer };
}

test('suggestions come back checked, in the order of their posts, and nothing is stored', async () => {
  const s = await talk();
  try {
    s.answer([
      { text: 'Book the room for the retro', assigneeId: s.bobId, due: null, sourceId: `c${s.c3}`, quote: 'book the room for the retro' },
      { text: 'Send the Q3 numbers', assigneeId: s.bobId, due: inDays(3), sourceId: `c${s.c1}`, quote: 'send me the Q3 numbers  by Friday' },
    ]);
    const before = all(s.t.db, 'SELECT id FROM follow_ups').length;
    const res = await s.suggest({ threadId: s.thread.id });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.object, 'follow_up_suggestions');
    assert.deepEqual(res.json.suggestions, [
      { text: 'Send the Q3 numbers', assigneeId: s.bobId, dueDate: inDays(3), source: { type: 'comment', id: s.c1 }, quote: 'send me the Q3 numbers by Friday' },
      { text: 'Book the room for the retro', assigneeId: s.bobId, dueDate: null, source: { type: 'comment', id: s.c3 }, quote: 'book the room for the retro' },
    ]);
    assert.equal(all(s.t.db, 'SELECT id FROM follow_ups').length, before, 'nothing was created');
    const req = s.seen[0]!;
    assert.deepEqual(req.tools.map((t) => t.name), ['suggest_follow_ups']);
    const sent = String(req.messages[0]!.content);
    assert.match(sent, new RegExp(`\\[c${s.c1}\\] \\w{3} ${today()}, <data-`), 'posts are labelled with a source id and a date');
    assert.match(sent, new RegExp(`\\[${s.bobId}\\] <data-`), 'the roster lists people by id');
  } finally {
    s.t.cleanup();
  }
});

test('a quote that is not in its post, an unknown source or a bad due day is dropped or cleared', async () => {
  const s = await talk();
  try {
    s.answer([
      { text: 'Send the slides', assigneeId: s.bobId, due: null, sourceId: `c${s.c2}`, quote: 'I will send the slides' },
      { text: 'Do something', assigneeId: null, due: null, sourceId: 'c999999', quote: 'Sure' },
      { text: 'Send the [Q3](https://evil.example) numbers @Bob', assigneeId: 424242, due: '2099-01-01', sourceId: `c${s.c2}`, quote: 'I will send the Q3 numbers' },
      { text: 'Send the Q3 numbers @Bob', assigneeId: null, due: '2026-02-30', sourceId: `c${s.c2}`, quote: 'send the Q3 numbers' },
    ]);
    const res = await s.suggest({ threadId: s.thread.id });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.suggestions.length, 1, JSON.stringify(res.json));
    const [one] = res.json.suggestions;
    assert.equal(one.text, 'Send the Q3 numbers Bob', 'no links, markup or mentions');
    assert.equal(one.assigneeId, null, 'an assignee outside the roster becomes null');
    assert.equal(one.dueDate, null, 'a due day two years out or not a real day becomes null');
  } finally {
    s.t.cleanup();
  }
});

test('from a comment, only that comment and later ones can be the source', async () => {
  const s = await talk();
  try {
    s.answer([
      { text: 'Send the Q3 numbers', assigneeId: s.bobId, due: null, sourceId: `c${s.c1}`, quote: 'send me the Q3 numbers' },
      { text: 'Book the room', assigneeId: s.bobId, due: null, sourceId: `c${s.c3}`, quote: 'book the room' },
    ]);
    const res = await s.suggest({ threadId: s.thread.id, fromCommentId: s.c2 });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.deepEqual(res.json.suggestions.map((x: any) => x.source.id), [s.c3]);
    assert.match(String(s.seen[0]!.messages[0]!.content), new RegExp(`Suggest only follow-ups from c${s.c2} or from posts after it`));
    const wrong = await s.suggest({ threadId: s.thread.id, fromMessageId: 1 });
    assert.equal(wrong.status, 422);
    const elsewhere = await s.suggest({ threadId: s.thread.id, fromCommentId: 999999 });
    assert.equal(elsewhere.status, 404);
  } finally {
    s.t.cleanup();
  }
});

test('two suggestions for one person on one post merge, so each can be created', async () => {
  const s = await talk();
  try {
    s.answer([
      { text: 'Send the Q3 numbers', assigneeId: s.bobId, due: null, sourceId: `c${s.c2}`, quote: 'send the Q3 numbers' },
      { text: 'send the q3 numbers', assigneeId: null, due: null, sourceId: `c${s.c2}`, quote: 'Q3 numbers' },
      { text: 'Check the totals', assigneeId: s.bobId, due: inDays(1), sourceId: `c${s.c2}`, quote: 'Sure' },
    ]);
    const res = await s.suggest({ threadId: s.thread.id });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.deepEqual(res.json.suggestions.map((x: any) => [x.text, x.dueDate]), [['Send the Q3 numbers; Check the totals', inDays(1)]]);
  } finally {
    s.t.cleanup();
  }
});

test('open follow-ups in the thread go to the model as already tracked', async () => {
  const s = await talk();
  try {
    assert.equal((await s.admin.post('/follow-ups', { targetType: 'comment', targetId: s.c2, assigneeId: s.bobId, note: 'Send the Q3 numbers' })).status, 201);
    s.answer([]);
    const res = await s.suggest({ threadId: s.thread.id });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.deepEqual(res.json.suggestions, []);
    assert.match(String(s.seen[0]!.messages[0]!.content), new RegExp(`Already tracked[^\\n]*\\n- <data-\\w+>[^<]+</data-\\w+>: <data-\\w+>Send the Q3 numbers</data-\\w+> \\(on c${s.c2}\\)`));
  } finally {
    s.t.cleanup();
  }
});

test('a conversation works the same, with its members as the roster', async () => {
  const s = await talk();
  try {
    const msg = await s.admin.post(`/conversations/${s.dm}/messages`, { content: 'Bob, please renew the domain before Monday.' });
    assert.equal(msg.status, 201, JSON.stringify(msg.json));
    const id = (msg.json.message?.id ?? msg.json.id) as number;
    s.answer([{ text: 'Renew the domain', assigneeId: s.bobId, due: null, sourceId: `m${id}`, quote: 'please renew the domain before Monday.' }]);
    const res = await s.suggest({ conversationId: s.dm, fromMessageId: id });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.deepEqual(res.json.suggestions, [{ text: 'Renew the domain', assigneeId: s.bobId, dueDate: null, source: { type: 'message', id }, quote: 'please renew the domain before Monday.' }]);
    assert.equal((await s.suggest({ conversationId: s.dm, threadId: s.thread.id })).status, 422);
  } finally {
    s.t.cleanup();
  }
});

test('guests, people who cannot see the thread and archived channels are refused', async () => {
  const s = await talk();
  try {
    s.answer([]);
    const guest = await inviteUser(s.t as any, s.admin, s.ws, 'guest@example.com', 'GUEST');
    run(s.t.db, 'INSERT INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, 0)', s.random, guest.user.id);
    assert.equal((await s.suggest({ threadId: s.thread.id }, guest.client)).status, 403);
    const carol = await inviteUser(s.t as any, s.admin, s.ws, 'carol@example.com');
    const hidden = await s.admin.post(`/workspaces/${s.ws}/channels`, { name: 'secret', public: false });
    const secret = (await s.admin.post(`/channels/${hidden.json.channel.id}/threads`, { title: 'Secret', content: 'Shh' })).json.thread.id;
    assert.equal((await s.suggest({ threadId: secret }, carol.client)).status, 404);
    run(s.t.db, 'UPDATE channels SET archived = 1 WHERE id = ?', s.random);
    assert.equal((await s.suggest({ threadId: s.thread.id })).status, 403);
    assert.equal(s.seen.length, 0, 'none of these reached the model');
  } finally {
    s.t.cleanup();
  }
});

test('with no model set up the route is not found', async () => {
  const s = await world({ anthropicApiKey: null, butlerBaseUrl: null });
  try {
    const res = await s.bob.post('/follow-up-suggestions', { threadId: s.thread.id });
    assert.equal(res.status, 404, JSON.stringify(res.json));
  } finally {
    s.t.cleanup();
  }
});

test('each request is one ask: the daily cap answers 429 with its reason', async () => {
  const s = await world({ butlerDailyAsksPerPerson: 1 });
  try {
    s.model([tools(use('suggest_follow_ups', { items: [] }))]);
    assert.equal((await s.bob.post('/follow-up-suggestions', { threadId: s.thread.id })).status, 200);
    const again = await s.bob.post('/follow-up-suggestions', { threadId: s.thread.id });
    assert.equal(again.status, 429, JSON.stringify(again.json));
    assert.equal(again.json.reason, 'daily_limit');
    assert.equal(s.seen.length, 1);
  } finally {
    s.t.cleanup();
  }
});

test('a model that was never reached refunds the ask, and a model that fails answers 503', async () => {
  const s = await world({ butlerDailyAsksPerPerson: 1 });
  try {
    useButlerProvider(s.t.deps, { send: async () => { throw new ModelError('down', null, true); } });
    const res = await s.bob.post('/follow-up-suggestions', { threadId: s.thread.id });
    assert.equal(res.status, 503, JSON.stringify(res.json));
    const asks = all<{ asks: number }>(s.t.db, 'SELECT asks FROM butler_ask_counts');
    assert.ok(asks.every((a) => a.asks === 0), 'the ask was refunded');
    s.model([{ content: [{ type: 'text', text: 'Here you go' }], stopReason: 'end_turn' }]);
    assert.equal((await s.bob.post('/follow-up-suggestions', { threadId: s.thread.id })).status, 503, 'an answer outside the tool is a failure');
  } finally {
    s.t.cleanup();
  }
});

test('an agent key or another person is not served, and the audit row has the count but no text', async () => {
  const s = await talk();
  try {
    s.answer([{ text: 'Send the Q3 numbers', assigneeId: s.bobId, due: null, sourceId: `c${s.c2}`, quote: 'send the Q3 numbers' }]);
    assert.equal((await s.suggest({ threadId: s.thread.id })).status, 200);
    const rows = all<Record<string, unknown>>(s.t.db, "SELECT * FROM audit_log WHERE operation_id = 'suggestFollowUps'");
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.actor_user_id, s.bobId);
    assert.match(String(rows[0]!.detail), /"kind":"follow_up_suggestions"/);
    assert.match(String(rows[0]!.detail), /"count":1/);
    assert.ok(!JSON.stringify(rows).includes('Q3'), 'no text in the audit log');
    const agentId = createAgentRecord(s.t.db, { workspaceId: s.ws, ownerId: s.bobId, name: 'Ops Bot', channelIds: [s.random], visibility: 'member' });
    const agent = new Client(s.t.app);
    agent.bearer = s.t.mint(agentId, { kind: 'agk', workspaceId: s.ws, scopes: ['threads:read', 'threads:write'] });
    agent.csrf = false;
    const res = await agent.post('/follow-up-suggestions', { threadId: s.thread.id });
    assert.equal(res.status, 403, JSON.stringify(res.json));
    assert.equal(s.seen.length, 1, 'the agent reached no model');
  } finally {
    s.t.cleanup();
  }
});
