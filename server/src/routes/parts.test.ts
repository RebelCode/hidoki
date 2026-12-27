import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { all, one, openDb, run } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { createAgentRecord } from '../services/agents.ts';
import { Client, inviteUser, setupAdmin } from '../testing.ts';

const AGENT_SCOPES = ['threads:read', 'threads:write', 'messages:read', 'messages:write', 'interactions:write', 'events:read'];

async function setup() {
  const t = makeApiApp();
  const { admin, workspace } = await setupAdmin(t as any);
  const ws = workspace.id as number;
  const channelId = one<{ id: number }>(t.db, 'SELECT id FROM channels WHERE workspace_id = ? ORDER BY id LIMIT 1', ws)!.id;
  const bob = await inviteUser(t as any, admin, ws, 'bob@example.com', 'USER');
  const agentId = createAgentRecord(t.db, { workspaceId: ws, ownerId: bob.user.id, name: 'Deploy Bot', channelIds: [channelId] });
  const otherId = createAgentRecord(t.db, { workspaceId: ws, ownerId: bob.user.id, name: 'Other Bot', channelIds: [channelId] });
  const bearer = (token: string) => {
    const c = new Client(t.app);
    c.bearer = token;
    c.csrf = false;
    return c;
  };
  const agent = bearer(t.mint(agentId, { kind: 'agk', workspaceId: ws, scopes: AGENT_SCOPES }));
  const other = bearer(t.mint(otherId, { kind: 'agk', workspaceId: ws, scopes: AGENT_SCOPES }));
  const thread = await admin.post('/channels/' + channelId + '/threads', { title: 'Deploys', content: 'Friday release' });
  assert.equal(thread.status, 201, JSON.stringify(thread.json));
  const events = (type: string) => all<{ audience: string; payload: string }>(t.db, 'SELECT audience, payload FROM events WHERE type = ? ORDER BY seq', type);
  return { t, admin, bob, ws, channelId, agentId, agent, other, threadId: thread.json.thread.id as number, events };
}

const deployParts = [
  { type: 'card', title: 'Deploy v2.4', body: 'Ready to ship', fields: [{ label: 'Env', value: 'production' }] },
  { type: 'tool_call', id: 'call_1', name: 'run_tests', title: 'the test suite', status: 'done', durationMs: 1200 },
  { type: 'citation', id: 'c1', title: 'Release notes', url: 'https://example.com/notes' },
  { type: 'actions', elements: [
    { type: 'button', actionId: 'approve', label: 'Ship it', style: 'primary', value: 'yes' },
    { type: 'select', actionId: 'env', options: [{ label: 'Staging', value: 'staging' }, { label: 'Production', value: 'prod' }] },
    { type: 'link_button', label: 'Open CI', url: 'https://example.com/ci' },
  ] },
];

test('an agent posts parts with no content; the server builds the Markdown fallback and readers get parts and version', async () => {
  const s = await setup();
  try {
    const res = await s.agent.post('/threads/' + s.threadId + '/comments', { content: '', parts: deployParts });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(res.json.content, '**Deploy v2.4**\nReady to ship\nEnv: production\n\nRan the test suite\n\n1. [Release notes](https://example.com/notes)');
    assert.equal(res.json.parts.length, 4);
    assert.equal(res.json.parts[3].elements[0].style, 'primary');
    const listed = await s.bob.client.get('/threads/' + s.threadId + '/comments');
    const mine = listed.json.comments.find((c: { id: number }) => c.id === res.json.id);
    assert.deepEqual(mine.parts, res.json.parts, 'the web session sees the parts');
    assert.equal(mine.version, 1);
    const plain = listed.json.comments.find((c: { id: number }) => c.id !== res.json.id);
    assert.equal(plain, undefined, 'control: only the agent comment is in the thread');
    const thread = await s.bob.client.get('/threads/' + s.threadId);
    assert.equal('parts' in thread.json.thread, false, 'a post without parts gains no keys');
  } finally {
    s.t.cleanup();
  }
});

test('parts are validated: unknown types, too many parts, bad URLs and repeated actionIds are refused', async () => {
  const s = await setup();
  try {
    const post = (parts: unknown) => s.agent.post('/threads/' + s.threadId + '/comments', { content: 'x', parts });
    assert.equal((await post([{ type: 'html', html: '<b>hi</b>' }])).status, 422, 'no part can carry HTML');
    assert.equal((await post(Array.from({ length: 51 }, () => ({ type: 'text', markdown: 'a' })))).status, 422);
    assert.equal((await post([{ type: 'citation', id: 'c', title: 't', url: 'javascript:alert(1)' }])).status, 422);
    assert.equal((await post([{ type: 'actions', elements: [
      { type: 'button', actionId: 'a', label: 'One' }, { type: 'button', actionId: 'a', label: 'Two' }] }])).status, 422);
    assert.equal((await post([{ type: 'text', markdown: 'x'.repeat(70_000) }])).status, 422, 'over 64 KB of JSON');
    assert.equal((await post([{ type: 'text', markdown: 'fine' }])).status, 201, 'control: a valid part goes through');
    const empty = await s.agent.post('/threads/' + s.threadId + '/comments', { content: '', parts: [{ type: 'actions', elements: [{ type: 'button', actionId: 'a', label: 'Go' }] }] });
    assert.equal(empty.status, 422, 'a post that would show no text at all is refused');
  } finally {
    s.t.cleanup();
  }
});

test('only agents and integrations post buttons; a person may post other parts', async () => {
  const s = await setup();
  try {
    const actions = await s.bob.client.post('/threads/' + s.threadId + '/comments', { content: 'pick', parts: [deployParts[3]] });
    assert.equal(actions.status, 403);
    const card = await s.bob.client.post('/threads/' + s.threadId + '/comments', { content: '', parts: [deployParts[0]] });
    assert.equal(card.status, 201, JSON.stringify(card.json));
    assert.match(card.json.comment.content, /Deploy v2.4/);
  } finally {
    s.t.cleanup();
  }
});

test('a click is bound to the post version: it reaches the author agent only, and stale or unknown actions are refused', async () => {
  const s = await setup();
  try {
    const posted = await s.agent.post('/threads/' + s.threadId + '/comments', { content: 'Ready to deploy', parts: deployParts });
    const id = posted.json.id as number;
    const click = (body: Record<string, unknown>) => s.bob.client.post('/interactions', { targetType: 'comment', targetId: id, targetVersion: 1, ...body });

    assert.equal((await click({ actionId: 'nope' })).status, 409, 'an actionId the post never carried');
    assert.equal((await click({ actionId: 'env', value: 'mars' })).status, 409, 'a value the select never offered');
    assert.equal((await click({ actionId: 'approve', value: 'no' })).status, 409, "a value that isn't the button's");
    assert.equal((await click({ actionId: 'approve', targetVersion: 2 })).status, 409, 'a version the post never had');

    const res = await click({ actionId: 'env', value: 'prod' });
    assert.equal(res.status, 202, JSON.stringify(res.json));
    assert.equal(res.json.status, 'pending');
    assert.equal(res.json.agentId, s.agentId);
    assert.equal(res.json.value, 'prod');
    const created = s.events('interaction.created');
    assert.equal(created.length, 1);
    assert.deepEqual(JSON.parse(created[0]!.audience), { users: [s.agentId] }, 'only the author agent hears of it');

    const key = await s.agent.req('POST', '/interactions', { targetType: 'comment', targetId: id, targetVersion: 1, actionId: 'approve' });
    assert.equal(key.status, 403, 'an API key cannot click: interactions come from a session');

    const own = await s.admin.post('/threads/' + s.threadId + '/comments', { content: 'plain' });
    const onPlain = await s.bob.client.post('/interactions', { targetType: 'comment', targetId: own.json.comment.id, targetVersion: 1, actionId: 'approve' });
    assert.equal(onPlain.status, 409, 'a post without buttons has nothing to press');
  } finally {
    s.t.cleanup();
  }
});

test('the author agent responds once, replacing the parts; the old version can no longer be clicked', async () => {
  const s = await setup();
  try {
    const posted = await s.agent.post('/threads/' + s.threadId + '/comments', { content: '', parts: deployParts });
    const id = posted.json.id as number;
    const fallback = posted.json.content as string;
    const click = await s.bob.client.post('/interactions', { targetType: 'comment', targetId: id, targetVersion: 1, actionId: 'approve' });
    assert.equal(click.status, 202);
    const iid = click.json.id as number;

    assert.equal((await s.other.post('/interactions/' + iid + '/respond', { status: 'done' })).status, 404, 'another agent cannot answer');
    assert.equal((await s.bob.client.post('/interactions/' + iid + '/respond', { status: 'done' })).status, 404, 'nor can the person who clicked');

    const shipped = [{ type: 'card', title: 'Deployed v2.4', accent: 'success' }];
    const res = await s.agent.post('/interactions/' + iid + '/respond', { status: 'done', message: 'Shipping', parts: shipped });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.status, 'done');
    assert.equal(res.json.message, 'Shipping');
    const row = one<{ parts: string; content: string; version: number }>(s.t.db, 'SELECT parts, content, version FROM comments WHERE id = ?', id)!;
    assert.deepEqual(JSON.parse(row.parts), shipped);
    assert.notEqual(row.content, fallback);
    assert.equal(row.content, '**Deployed v2.4**', 'content followed the parts because it was their fallback');
    assert.equal(row.version, 2, 'replacing parts moves the version');
    const updated = s.events('interaction.updated');
    assert.equal(updated.length, 1);
    assert.deepEqual(JSON.parse(updated[0]!.audience).users.sort(), [s.agentId, s.bob.user.id].sort());

    assert.equal((await s.agent.post('/interactions/' + iid + '/respond', { status: 'done' })).status, 409, 'one response per click');
    const stale = await s.bob.client.post('/interactions', { targetType: 'comment', targetId: id, targetVersion: 1, actionId: 'approve' });
    assert.equal(stale.status, 409, 'the click on the old version is refused');
    const read = await s.bob.client.get('/interactions/' + iid);
    assert.equal(read.status, 200);
    assert.equal(read.json.status, 'done');
  } finally {
    s.t.cleanup();
  }
});

test('a person who cannot see the post cannot press its buttons', async () => {
  const s = await setup();
  try {
    const conv = await s.admin.post('/workspaces/' + s.ws + '/conversations', { userIds: [s.agentId] });
    assert.ok(conv.status === 200 || conv.status === 201, JSON.stringify(conv.json));
    const convId = conv.json.conversation.id as number;
    const msg = await s.agent.post('/conversations/' + convId + '/messages', { content: 'Approve?', parts: [deployParts[3]] });
    assert.equal(msg.status, 201, JSON.stringify(msg.json));
    const msgId = msg.json.message.id as number;
    const body = { targetType: 'message', targetId: msgId, targetVersion: 1, actionId: 'approve' };
    assert.equal((await s.bob.client.post('/interactions', body)).status, 404, 'bob is not in the conversation');
    assert.equal((await s.admin.post('/interactions', body)).status, 202, 'control: a member of the conversation can');
  } finally {
    s.t.cleanup();
  }
});

test('migration 57 reruns without throwing', () => {
  const db = openDb(':memory:');
  migrate(db);
  run(db, "UPDATE settings SET value = '56' WHERE key = 'schema_version'");
  assert.ok(migrate(db).applied.includes(57));
  assert.deepEqual(migrate(db).applied, []);
  run(db, "INSERT INTO workspaces (id, name, creator, created_at) VALUES (1, 'w', 0, 0)");
  run(db, "INSERT INTO conversations (id, workspace_id, creator, created_at, last_active_at) VALUES (1, 1, 0, 0, 0)");
  run(db, "INSERT INTO conversation_messages (id, conversation_id, workspace_id, creator, content, posted_at, obj_index) VALUES (1, 1, 1, 0, 'a', 0, 1)");
  run(db, "UPDATE conversation_messages SET parts = '[]' WHERE id = 1");
  assert.equal(one<{ version: number }>(db, 'SELECT version FROM conversation_messages WHERE id = 1')!.version, 2, 'the version trigger covers parts');
  db.close();
});

test('link buttons and citations take only http(s) URLs, checked on the server', async () => {
  const s = await setup();
  try {
    const post = (parts: unknown) => s.agent.post('/threads/' + s.threadId + '/comments', { content: 'x', parts });
    const link = (url: string) => post([{ type: 'actions', elements: [{ type: 'link_button', label: 'Open', url }] }]);
    const cite = (url: string) => post([{ type: 'citation', id: 'c', title: 't', url }]);
    const bad = ['javascript:alert(document.domain)', 'JavaScript:alert(1)', ' javascript:alert(1)', 'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)', 'file:///etc/passwd', '//evil.example/x', 'https://ok.example/\r\nLocation: https://evil.example',
      'https://ok.example/\nx', 'https://ok.example/a\tb', 'https://ok.example/\x00', '', 'mailto:a@example.com'];
    for (const url of bad) {
      assert.equal((await link(url)).status, 422, 'link_button ' + JSON.stringify(url));
      assert.equal((await cite(url)).status, 422, 'citation ' + JSON.stringify(url));
    }
    for (const url of ['https://example.com/ci', 'http://example.com/a?b=c#d', 'https://ok.example/%0d%0a']) {
      assert.equal((await link(url)).status, 201, 'control: link_button ' + url);
      assert.equal((await cite(url)).status, 201, 'control: citation ' + url);
    }
  } finally {
    s.t.cleanup();
  }
});

test('tool_call input and output are JSON objects of 8 KB or less', async () => {
  const s = await setup();
  try {
    const call = (extra: Record<string, unknown>) => s.agent.post('/threads/' + s.threadId + '/comments', {
      content: 'x', parts: [{ type: 'tool_call', id: 'call_1', name: 'run', status: 'done', ...extra }] });
    for (const v of [null, 'rm -rf /', [1, 2, 3], 7, true]) {
      assert.equal((await call({ input: v })).status, 422, 'input ' + JSON.stringify(v));
      assert.equal((await call({ output: v })).status, 422, 'output ' + JSON.stringify(v));
    }
    assert.equal((await call({ input: { blob: 'x'.repeat(9000) } })).status, 422, 'over 8 KB');
    assert.equal((await call({ output: { blob: 'x'.repeat(9000) } })).status, 422, 'over 8 KB');
    const ok = await call({ input: { suite: 'unit', args: [1, 2] }, output: {} });
    assert.equal(ok.status, 201, 'control: ' + JSON.stringify(ok.json));
    assert.deepEqual(ok.json.parts[0].input, { suite: 'unit', args: [1, 2] });
    assert.equal((await call({})).status, 201, 'control: both are optional');
  } finally {
    s.t.cleanup();
  }
});

test('a poll part reads as its question and options in the text fallback', async () => {
  const { partsFallback } = await import('../services/parts.ts');
  assert.equal(
    partsFallback([{ type: 'text', markdown: 'Pick a day' }, { type: 'poll', pollId: 3, question: 'Which  day?', options: ['Tuesday', 'Friday'] }]),
    'Pick a day\n\nPoll: Which day?\n- Tuesday\n- Friday',
  );
});

test("an agent that answers a click with new parts keeps its post's poll", async () => {
  const s = await setup();
  try {
    const buttons = [{ type: 'actions', elements: [{ type: 'button', actionId: 'go', label: 'Go', style: 'default' }] }];
    const posted = await s.agent.post('/threads/' + s.threadId + '/comments', { content: 'Ship it?', parts: buttons, poll: { question: 'Which day?', options: ['Tuesday', 'Friday'] } });
    assert.equal(posted.status, 201, JSON.stringify(posted.json));
    const poll = posted.json.parts.find((p: { type: string }) => p.type === 'poll');
    assert.ok(poll);
    const click = await s.bob.client.post('/interactions', { targetType: 'comment', targetId: posted.json.id, targetVersion: 1, actionId: 'go' });
    assert.equal(click.status, 202, JSON.stringify(click.json));
    const res = await s.agent.post('/interactions/' + click.json.id + '/respond', { status: 'done', parts: [{ type: 'card', title: 'Shipped' }] });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const row = one<{ parts: string; content: string }>(s.t.db, 'SELECT parts, content FROM comments WHERE id = ?', posted.json.id)!;
    assert.deepEqual(JSON.parse(row.parts), [{ type: 'card', title: 'Shipped' }, poll]);
    assert.equal(row.content, 'Ship it?\n\nPoll: Which day?\n- Tuesday\n- Friday');
  } finally {
    s.t.cleanup();
  }
});
