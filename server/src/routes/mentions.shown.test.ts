import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { all, run } from '../db/db.ts';
import { integrationWorld } from '../integrations/integrations.testkit.ts';
import { makeTestApp } from '../testing.ts';
import { comment, mention, newThread, world } from './threads.testkit.ts';

// Who a post reaches: only the people, groups and agents it shows as mentioned. And what someone
// outside the team can set off through the ways text gets in without an account.

const SECRET = ['inbound', 'email', 'shared', 'value', '0123456789'].join('-');

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp({ inboundEmailDomain: 'in.example.com', inboundEmailSecret: SECRET })));
afterEach(() => t.cleanup());

const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
};

async function team() {
  const w = await world(t);
  const made = await w.admin.post(`/workspaces/${w.ws}/agents`, { name: 'Docs Bot', channelIds: [w.pub] });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const agent = made.json.agent.id as number;
  const group = await w.admin.post(`/workspaces/${w.ws}/groups`, { name: 'Ops', userIds: [w.ids.cara] });
  assert.equal(group.status, 201, JSON.stringify(group.json));
  const text = `${mention('Bob', w.ids.bob)} [Ops](mention://group/${group.json.group.id}) ${mention('Docs Bot', agent)} please look`;
  const mentioned = () => all<{ user_id: number }>(t.db, 'SELECT DISTINCT user_id FROM mentions ORDER BY user_id').map((r) => r.user_id);
  const runs = () => all<{ agent_id: number }>(t.db, 'SELECT agent_id FROM runs').map((r) => r.agent_id);
  const everyone = [w.ids.bob, w.ids.cara, agent].sort((a, b) => a - b);
  const hook = async (body: Record<string, unknown>) => (await w.admin.post(`/workspaces/${w.ws}/webhooks/incoming`, { name: 'Site', ...body })).json.token as string;
  return { w, agent, text, mentioned, runs, everyone, hook };
}

const escaped = (text: string) => text.replace(/[\\[\]`*_]/g, '\\$&');

async function mail(from: string, to: string, text: string, headers: string[] = []) {
  const body = [...headers, `From: ${from}`, `To: ${to}`, 'Subject: Hello', `Message-ID: <${Math.random()}@mail.example>`, 'Content-Type: text/plain; charset=utf-8', '', text].join('\r\n');
  const res = await t.app.request('/api/v1/inbound/email', { method: 'POST', headers: { 'content-type': 'message/rfc822', authorization: `Bearer ${SECRET}` }, body });
  return ((await res.json()) as any).results[0] as { status: string; reason?: string };
}

test('escaped mentions and mentions in code reach nobody; the same mentions written plainly reach everyone', async () => {
  const s = await team();
  const thread = await newThread(s.w.admin, s.w.pub, { content: escaped(s.text), recipients: [] });
  await comment(s.w.admin, thread.id, { content: `\`${s.text}\`\n\n\`\`\`\n${s.text}\n\`\`\``, recipients: [] });
  const dm = await s.w.admin.post(`/workspaces/${s.w.ws}/conversations`, { userIds: [s.w.ids.bob, s.agent], content: escaped(s.text) });
  assert.ok(dm.status < 300, JSON.stringify(dm.json));
  await settle();
  assert.deepEqual([s.mentioned(), s.runs()], [[], []]);
  await comment(s.w.admin, thread.id, { content: s.text });
  await settle();
  assert.deepEqual([s.mentioned(), s.runs()], [s.everyone, [s.agent]]);
});

test('an edit that turns an escaped mention into a real one mentions the person then', async () => {
  const s = await team();
  const thread = await newThread(s.w.admin, s.w.pub);
  const c = await comment(s.w.admin, thread.id, { content: escaped(mention('Bob', s.w.ids.bob)) });
  assert.deepEqual(s.mentioned(), []);
  assert.equal((await s.w.admin.patch(`/comments/${c.id}`, { content: mention('Bob', s.w.ids.bob) })).status, 200);
  assert.deepEqual(s.mentioned(), [s.w.ids.bob]);
});

test("a thread's address in code or escaped text leaves no note on that thread", async () => {
  const s = await team();
  const target = await newThread(s.w.admin, s.w.pub);
  const path = `/w/${s.w.ws}/ch/${s.w.pub}/t/${target.id}`;
  const notes = () => all(t.db, "SELECT id FROM comments WHERE thread_id = ? AND json_extract(system_message, '$.type') = 'REFERENCE'", target.id).length;
  await newThread(s.w.admin, s.w.pub, { content: `\`http://localhost:8080${path}\` ${escaped(`[plan](${path})`)} ${path}` });
  assert.equal(notes(), 0);
  await newThread(s.w.admin, s.w.pub, { content: `[plan](${path})` });
  assert.equal(notes(), 1);
});

test('unescaped text through an incoming webhook mentions people and groups, and starts no agent run', async () => {
  const s = await team();
  const token = await s.hook({ channelId: s.w.pub });
  const target = await newThread(s.w.admin, s.w.pub);
  assert.equal((await t.client().post(`/hooks/${token}`, { title: 'Link', content: `http://localhost:8080/w/${s.w.ws}/ch/${s.w.pub}/t/${target.id}` })).status, 201);
  assert.equal(all(t.db, 'SELECT id FROM comments WHERE thread_id = ?', target.id).length, 0, 'nor a note on a thread it links to');
  assert.equal((await t.client().post(`/hooks/${token}`, { title: 'New comment', content: escaped(s.text) })).status, 201);
  await settle();
  assert.deepEqual(s.mentioned(), []);
  assert.equal((await t.client().post(`/hooks/${token}`, { title: 'New comment', content: s.text })).status, 201);
  await settle();
  assert.deepEqual([s.mentioned(), s.runs()], [s.everyone, []]);
});

test('unescaped text through a conversation webhook mentions its members, and starts no agent run', async () => {
  const s = await team();
  const dm = (await s.w.admin.post(`/workspaces/${s.w.ws}/conversations`, { userIds: [s.w.ids.bob, s.agent] })).json.conversation;
  const token = await s.hook({ conversationId: dm.id });
  assert.equal((await t.client().post(`/hooks/${token}`, { content: s.text })).status, 201);
  await settle();
  assert.deepEqual([s.mentioned(), s.runs()], [[s.w.ids.bob, s.agent].sort((a, b) => a - b), []]);
});

test('a Slack-format post mentions nobody, starts no agent run and leaves no note, wherever the text is', async () => {
  const s = await team();
  const dm = (await s.w.admin.post(`/workspaces/${s.w.ws}/conversations`, { userIds: [s.w.ids.bob, s.agent] })).json.conversation;
  const target = await newThread(s.w.admin, s.w.pub);
  const all3 = `${s.text} <mention://user/${s.w.ids.bob}|Bob> <!channel> <@${s.w.ids.bob}> <!subteam^1> http://localhost:8080/w/${s.w.ws}/ch/${s.w.pub}/t/${target.id}`;
  const mrkdwn = { type: 'mrkdwn', text: all3 };
  const plain = { type: 'plain_text', text: all3 };
  const before = all(t.db, 'SELECT id FROM comments').length;
  for (const token of [await s.hook({ channelId: s.w.pub }), await s.hook({ conversationId: dm.id })]) {
    for (const body of [
      { text: all3 },
      { blocks: [{ type: 'header', text: plain }, { type: 'section', text: mrkdwn, fields: [mrkdwn, plain] }, { type: 'context', elements: [mrkdwn] },
        { type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: all3 }, { type: 'user', user_id: String(s.w.ids.bob) }] }] }] },
      { attachments: [{ pretext: all3, author_name: all3, title: all3, text: all3, fields: [{ title: all3, value: all3 }], footer: all3 }, { fallback: all3 }] },
    ]) assert.equal((await t.client().post(`/hooks/${token}`, body)).status, 200);
  }
  await settle();
  assert.deepEqual([s.mentioned(), s.runs()], [[], []]);
  assert.equal(all(t.db, 'SELECT id FROM comments').length, before);
});

test("a stranger's email posts nothing; one that carries a member's address, or that a member forwards, does all three", async () => {
  const s = await team();
  const to = (await s.w.admin.post(`/channels/${s.w.pub}/email-address`)).json.address as string;
  assert.equal((await mail('eve@example.com', to, s.text)).reason, 'unknown_sender');
  assert.equal((await mail('dan@example.com', to, s.text, ['Authentication-Results: mx.example.com; dmarc=fail'])).reason, 'unauthenticated');
  await settle();
  assert.deepEqual([s.mentioned(), s.runs()], [[], []]);
  // No authentication result at all is taken as the member's own mail.
  assert.equal((await mail('dan@example.com', to, s.text)).status, 'posted');
  await settle();
  assert.deepEqual([s.mentioned(), s.runs()], [s.everyone, [s.agent]]);
  run(t.db, 'DELETE FROM mentions');
  assert.equal((await mail('dan@example.com', to, `---------- Forwarded message ---------\r\nFrom: Eve <eve@example.com>\r\n\r\n${s.text}`,
    ['Authentication-Results: mx.example.com; dmarc=pass'])).status, 'posted');
  await settle();
  assert.deepEqual([s.mentioned(), s.runs()], [s.everyone, [s.agent, s.agent]]);
});

test('what GitHub and Notion send back mentions nobody and starts no agent run', async () => {
  const w = await integrationWorld();
  try {
    const agent = (await w.admin.post(`/workspaces/${w.ws}/agents`, { name: 'Docs Bot', channelIds: [w.dev] })).json.agent.id as number;
    const group = (await w.admin.post(`/workspaces/${w.ws}/groups`, { name: 'Ops', userIds: [w.bobId] })).json.group.id as number;
    const title = `${mention('Bob', w.bobId)} [Ops](mention://group/${group}) ${mention('Docs Bot', agent)}`;
    await w.connect('github');
    await w.connect('notion');
    const issue = await w.admin.post(`/threads/${w.thread.id}/github-issues`, { repo: 'acme/web', title });
    assert.equal(issue.status, 201, JSON.stringify(issue.json));
    // Someone renames the issue on GitHub, and the thread reads its state again.
    w.fake.issues.set(`acme/web#${issue.json.number}`, { state: 'closed', title: `Renamed ${title}` });
    run(w.t.db, 'UPDATE github_issue_links SET checked_at = checked_at - 120');
    const list = await w.admin.get(`/threads/${w.thread.id}/github-issues`);
    assert.equal(list.json.data[0].title, `Renamed ${title}`, 'the outside text did arrive');
    assert.equal((await w.admin.put(`/channels/${w.dev}/notion-destination`, { kind: 'page', id: '11111111-2222-3333-4444-555555555555' })).status, 200);
    const saved = await w.admin.post(`/threads/${w.thread.id}/notion`, {});
    assert.ok(saved.status < 300, JSON.stringify(saved.json));
    await settle();
    assert.equal(all(w.t.db, 'SELECT id FROM mentions').length, 0);
    assert.equal(all(w.t.db, 'SELECT id FROM runs').length, 0);
  } finally {
    w.t.cleanup();
  }
});
