import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, one, run, type DB } from '../db/db.ts';
import { makeApiApp } from '../api/testkit.ts';
import { inviteUser, setupAdmin } from '../testing.ts';
import { createCommentRecord } from './comments.ts';
import { getThread } from './threads.ts';

// P6's 0038 adds these; until it lands the tests add them the way it will.
function addAuthorStampColumns(db: DB) {
  for (const table of ['threads', 'comments', 'conversation_messages']) {
    const cols = all<{ name: string }>(db, `PRAGMA table_info(${table})`).map((c) => c.name);
    if (!cols.includes('ai')) run(db, `ALTER TABLE ${table} ADD COLUMN ai INTEGER NOT NULL DEFAULT 0`);
    if (!cols.includes('via_client_id')) run(db, `ALTER TABLE ${table} ADD COLUMN via_client_id INTEGER`);
  }
}

type App = { request(input: string, init?: RequestInit): Response | Promise<Response> };

async function get(app: App, path: string, bearer: string) {
  const res = await app.request(`/api/v1${path}`, { headers: { authorization: `Bearer ${bearer}` } });
  return { status: res.status, json: (await res.json()) as any };
}

async function setup() {
  const t = makeApiApp();
  const { admin, user, workspace } = await setupAdmin(t as any);
  const ws = workspace.id as number;
  const bob = await inviteUser(t as any, admin, ws, 'bob@example.com', 'USER');
  const cara = await inviteUser(t as any, admin, ws, 'cara@example.com', 'USER');
  const channel = async (body: Record<string, unknown>) => (await admin.post(`/workspaces/${ws}/channels`, body)).json.channel.id as number;
  const pub = await channel({ name: 'Dev', userIds: [bob.user.id, cara.user.id] });
  const priv = await channel({ name: 'Board', public: false, userIds: [bob.user.id] });
  return { t, admin, adminId: user.id as number, ws, bob, cara, pub, priv };
}

const link = (ws: number, ch: number, id: number) => `http://localhost:8080/w/${ws}/ch/${ch}/t/${id}`;

test('the transcript drops citations the caller cannot see and links attachments only with files:read', async () => {
  const s = await setup();
  try {
    const secret = (await s.bob.client.post(`/channels/${s.priv}/threads`, { title: 'Secret merger', content: 'numbers' })).json.thread;
    const open = (await s.bob.client.post(`/channels/${s.pub}/threads`, {
      title: 'Release plan', content: `Shipping Friday, see [the board note](${link(s.ws, s.priv, secret.id)})`,
    })).json.thread;
    const att = await s.bob.client.post(`/threads/${open.id}/comments`, {
      content: 'Report attached', attachments: [{ url: 'https://example.com/q3-report.pdf', fileName: 'q3-report.pdf' }],
    });
    assert.equal(att.status, 201, JSON.stringify(att.json));
    // A post in the private thread that links the open one leaves a reference on the open thread.
    await s.bob.client.post(`/threads/${secret.id}/comments`, { content: `related: ${link(s.ws, s.pub, open.id)}` });
    const refs = one<{ n: number }>(s.t.db, "SELECT count(*) AS n FROM comments WHERE thread_id = ? AND json_extract(system_message, '$.type') = 'REFERENCE'", open.id)!.n;
    assert.equal(refs, 1, 'the fixture made a reference to drop');

    const cara = s.t.mint(s.cara.user.id, { kind: 'pat', scopes: ['threads:read'] });
    const md = await get(s.t.app, `/threads/${open.id}/transcript`, cara);
    assert.equal(md.status, 200, JSON.stringify(md.json));
    const text: string = md.json.markdown;
    assert.match(text, /Release plan/);
    assert.match(text, /Report attached/);
    assert.ok(!text.includes('Secret merger'), 'no title of an invisible thread');
    assert.ok(!text.includes(`/t/${secret.id}`), 'no link to an invisible thread');
    assert.ok(!text.includes('q3-report'), 'no attachment link without files:read');
    assert.match(text, /\[attachment\]/);

    const caraFiles = s.t.mint(s.cara.user.id, { kind: 'pat', scopes: ['threads:read', 'files:read'] });
    const withFiles = await get(s.t.app, `/threads/${open.id}/transcript`, caraFiles);
    assert.match(withFiles.json.markdown, /q3-report\.pdf/);

    // Control: the admin can see the board, so the same transcript keeps the citation...
    const adminWide = s.t.mint(s.adminId, { kind: 'pat', scopes: ['threads:read'] });
    const wide = await get(s.t.app, `/threads/${open.id}/transcript`, adminWide);
    assert.ok(wide.json.markdown.includes(`/t/${secret.id}`), 'the control keeps the visible link');
    const wideJson = await get(s.t.app, `/threads/${open.id}/transcript?format=json`, adminWide);
    assert.ok(wideJson.json.posts.some((p: any) => p.kind === 'reference' && p.threadId === secret.id), 'the control keeps the visible reference');
    // ...until the credential is limited to the open thread's channel.
    const adminNarrow = s.t.mint(s.adminId, { kind: 'pat', scopes: ['threads:read'], channelIds: [s.pub] });
    const narrow = await get(s.t.app, `/threads/${open.id}/transcript?format=json`, adminNarrow);
    assert.equal(narrow.status, 200);
    assert.ok(!JSON.stringify(narrow.json).includes(`/t/${secret.id}`));
    assert.ok(!narrow.json.posts.some((p: any) => p.kind === 'reference'), 'the reference to a thread outside the allowlist is dropped');
    const caraJson = await get(s.t.app, `/threads/${open.id}/transcript?format=json`, cara);
    assert.ok(!JSON.stringify(caraJson.json).includes('Secret merger'));
    assert.ok(!caraJson.json.posts.some((p: any) => p.kind === 'reference'));
  } finally {
    s.t.cleanup();
  }
});

function fill(db: DB, deps: any, threadId: number, author: { id: number; name: string }, n: number) {
  for (let i = 1; i <= n; i++) {
    createCommentRecord(deps, { thread: getThread(db, threadId)!, creatorId: author.id, creatorName: author.name, content: `Post number ${i}: ${'x'.repeat(80)}` });
  }
}

test('a 200-post thread fits under maxChars, keeping the newest posts, and sinceObjIndex reads incrementally', async () => {
  const s = await setup();
  try {
    const thread = (await s.admin.post(`/channels/${s.pub}/threads`, { title: 'Long one', content: 'Opening post' })).json.thread;
    fill(s.t.db, s.t.deps, thread.id, { id: s.adminId, name: 'Ada Admin' }, 200);
    const pat = s.t.mint(s.adminId, { kind: 'pat', scopes: ['threads:read'] });

    const whole = await get(s.t.app, `/threads/${thread.id}/transcript`, pat);
    assert.equal(whole.status, 200, JSON.stringify(whole.json));
    assert.equal(whole.json.truncated, false, 'the default budget holds the whole thread');
    assert.match(whole.json.markdown, /Opening post/);
    assert.match(whole.json.markdown, /Post number 200:/);

    for (const maxChars of [4000, 1000]) {
      const cut = await get(s.t.app, `/threads/${thread.id}/transcript?maxChars=${maxChars}`, pat);
      assert.equal(cut.status, 200);
      assert.ok(cut.json.markdown.length <= maxChars, `${cut.json.markdown.length} <= ${maxChars}`);
      assert.equal(cut.json.truncated, true);
      assert.ok(cut.json.omittedPosts > 0);
      assert.match(cut.json.markdown, /Post number 200:/, 'the newest post survives');
      assert.ok(!cut.json.markdown.includes('Opening post'));
    }
    const json = await get(s.t.app, `/threads/${thread.id}/transcript?format=json&maxChars=4000`, pat);
    assert.ok(json.json.posts.length > 0 && json.json.posts.length < 201);
    assert.equal(json.json.posts.at(-1).objIndex, 200);
    assert.equal(json.json.truncated, true);

    const since = await get(s.t.app, `/threads/${thread.id}/transcript?format=json&sinceObjIndex=195`, pat);
    assert.deepEqual(since.json.posts.map((p: any) => p.objIndex), [196, 197, 198, 199, 200]);
    assert.equal((await get(s.t.app, `/threads/${thread.id}/transcript?maxChars=10`, pat)).status, 422);
  } finally {
    s.t.cleanup();
  }
});

test('the transcript flags AI-written posts and needs threads:read', async () => {
  const s = await setup();
  try {
    addAuthorStampColumns(s.t.db);
    const thread = (await s.admin.post(`/channels/${s.pub}/threads`, { title: 'Ask', content: 'Can someone summarise?' })).json.thread;
    const oat = s.t.mint(s.adminId, { kind: 'oat', scopes: ['threads:read', 'threads:write', 'runs:write'], clientId: 3 });
    const res = await s.t.app.request(`/api/v1/threads/${thread.id}/comments`, {
      method: 'POST', headers: { authorization: `Bearer ${oat}`, 'content-type': 'application/json' }, body: JSON.stringify({ content: 'Summary: ship it' }),
    });
    assert.equal(res.status, 201);
    const json = await get(s.t.app, `/threads/${thread.id}/transcript?format=json`, oat);
    const posts = json.json.posts;
    assert.equal(posts[0].author.ai, false);
    assert.equal(posts[1].author.ai, true);
    assert.deepEqual(json.json.participants.map((p: any) => p.ai).sort(), [false, true]);
    const md = await get(s.t.app, `/threads/${thread.id}/transcript`, oat);
    assert.match(md.json.markdown, /Ada Admin \(AI\), \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
    const noScope = s.t.mint(s.adminId, { kind: 'pat', scopes: ['inbox:read'] });
    assert.equal((await get(s.t.app, `/threads/${thread.id}/transcript`, noScope)).status, 403);
  } finally {
    s.t.cleanup();
  }
});
