import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { issueCredential } from '../../auth/credentials.ts';
import { all, one, run } from '../../db/db.ts';
import { exportConversations } from '../../importers/twist/export-conversations.ts';
import { loadTwistDump } from '../../importers/twist/load.ts';
import { openStream } from '../../routes/events.testkit.ts';
import { FAKE_HOST, routeFetch, syncPair } from './testkit.ts';
import { updateSync } from './store.ts';

type Pair = Awaited<ReturnType<typeof syncPair>>;

const n = (db: any, sql: string, ...p: (string | number)[]) => (one<{ n: number }>(db, sql, ...p) as { n: number }).n;
const READ = ['workspace:read', 'users:read', 'channels:read', 'threads:read', 'messages:read', 'search:read', 'inbox:read', 'events:read', 'files:read'];
const SECRET = 'zanzibar';

// The fake Twist answers OAuth too: each code stands for one Twist account's token.
function oauth(p: Pair, codes: Record<string, string>) {
  const revoked: string[] = [];
  const inner = routeFetch({ [FAKE_HOST]: p.b.app });
  p.engine.options.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.host === FAKE_HOST && url.pathname === '/oauth/access_token') {
      return new Response(JSON.stringify({ access_token: codes[JSON.parse(String(init?.body)).code] }), { headers: { 'content-type': 'application/json' } });
    }
    if (url.host === FAKE_HOST && url.pathname === '/oauth/revoke') {
      revoked.push(String(init?.body));
      return new Response('{}');
    }
    return inner(input as string, init);
  }) as typeof fetch;
  return revoked;
}

async function connectAs(p: Pair, client: Pair['benA']['client'], code: string) {
  const start = await client.post(`/workspaces/${p.ws}/sync/twist/connect`);
  assert.equal(start.status, 200, JSON.stringify(start.json));
  const state = new URL(start.json.url).searchParams.get('state')!;
  return client.get('/sync/twist/oauth/callback?code=' + code + '&state=' + state);
}

// Twist as it stood: Ana (the sync account) and Ben share a DM; Ben and Cat have a DM
// and an archived group DM with Zed that Ana was never in.
async function world() {
  const p = await syncPair({ config: { twistCompat: true } });
  await p.A.admin.put(`/workspaces/${p.ws}/sync/twist`, { clientId: 'cid', clientSecret: 'csecret' });
  const twistWs = p.B.workspace.id;
  const zedB = one<{ id: number }>(p.b.db, "SELECT id FROM users WHERE email = 'zed@example.com'")!.id;
  const conv = async (client: Pair['benB']['client'], userIds: number[], lines: string[]) => {
    const c = (await client.post(`/workspaces/${twistWs}/conversations`, { userIds })).json.conversation;
    const ids: number[] = [];
    for (const content of lines) ids.push((await client.post(`/conversations/${c.id}/messages`, { content })).json.message.id);
    return { id: c.id as number, messages: ids };
  };
  const anaBen = await conv(p.B.admin as any, [p.benB.user.id], ['Ana to Ben', 'Ben to Ana']);
  const benCat = await conv(p.benB.client, [p.catB.user.id], ['Ben to Cat about ' + SECRET, 'Cat back on ' + SECRET]);
  const group = await conv(p.benB.client, [p.catB.user.id, zedB], ['Old group chat', 'Still here']);
  assert.equal((await p.catB.client.post('/reactions', { targetType: 'message', targetId: benCat.messages[0], emoji: '👍' })).status, 200);
  assert.equal((await p.benB.client.post(`/conversations/${group.id}/archive`, {})).status, 200);
  return { p, anaBen, benCat, group };
}

// Ana's import, as it ran before sync: his own token, the conversations importer, sync off meanwhile.
async function anaImports(p: Pair) {
  updateSync(p.a.db, p.ws, { enabled: 0 });
  const dir = mkdtempSync(path.join(tmpdir(), 'hidoki-ana-dms-'));
  try {
    const exported = await exportConversations({ token: p.B.token, workspaceId: p.B.workspace.id, outDir: dir, fetch: routeFetch({ 'api.twist.com': p.b.app }) });
    assert.equal(exported.complete, true);
    const r = await loadTwistDump(p.a.db, { dumpDir: dir, dataDir: p.a.config.dataDir, publicUrl: p.a.config.publicUrl, workspaceId: p.ws });
    assert.equal(r.complete, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    updateSync(p.a.db, p.ws, { enabled: 1 });
  }
}

// A new Twist message a little later than everything before it, so a cycle sees fresh activity.
async function later(p: Pair, twistConv: number, content: string, bump: number) {
  const m = (await p.catB.client.post(`/conversations/${twistConv}/messages`, { content })).json.message;
  run(p.b.db, 'UPDATE conversation_messages SET posted_at = posted_at + ? WHERE id = ?', bump, m.id);
  run(p.b.db, 'UPDATE conversations SET last_active_at = last_active_at + ? WHERE id = ?', bump, twistConv);
}

const localConv = (p: Pair, twistId: number) => one<{ local_id: number }>(p.a.db, "SELECT local_id FROM import_id_map WHERE kind = 'conversation' AND source_id = ?", twistId)?.local_id;
const members = (p: Pair, local: number) => all<{ user_id: number }>(p.a.db, 'SELECT user_id FROM conversation_users WHERE conversation_id = ? ORDER BY user_id', local).map((r) => r.user_id);

test('a member connects their own Twist account and their whole DM history comes over once, matching what Ana already imported', async () => {
  const { p, anaBen, benCat, group } = await world();
  try {
    await anaImports(p);
    const anaConv = localConv(p, anaBen.id)!;
    assert.ok(anaConv, "Ana's import brought his DM with Ben");
    assert.equal(localConv(p, benCat.id), undefined, "Ana's import can't see Ben and Cat's DM");
    const before = { convs: n(p.a.db, 'SELECT count(*) AS n FROM conversations'), anaMsgs: n(p.a.db, 'SELECT count(*) AS n FROM conversation_messages WHERE conversation_id = ?', anaConv) };
    assert.equal(before.anaMsgs, 2);

    oauth(p, { ben: p.benToken });
    const back = await connectAs(p, p.benA.client, 'ben');
    assert.equal(back.status, 302);
    assert.match(back.res.headers.get('location')!, /^\/settings\/import\?ws=\d+&connected=1$/);
    const me = (await p.benA.client.get(`/workspaces/${p.ws}/sync/twist/me`)).json;
    assert.deepEqual([me.connected, me.dmsSync, me.dmsImportedAt], [true, true, null]);

    const r = await p.cycle();
    assert.equal(r.ok, true, r.error ?? '');
    const cat = localConv(p, benCat.id)!;
    const grp = localConv(p, group.id)!;
    assert.ok(cat && grp, 'the active DM and the archived group DM both came over');
    assert.deepEqual(members(p, cat), [p.benA.user.id, p.catA.user.id].sort((x, y) => x - y));
    assert.equal(members(p, grp).length, 3, 'Zed, never seen here before, joins as a placeholder');
    assert.deepEqual(all<{ content: string }>(p.a.db, 'SELECT content FROM conversation_messages WHERE conversation_id = ? ORDER BY obj_index', cat).map((m) => m.content),
      ['Ben to Cat about ' + SECRET, 'Cat back on ' + SECRET]);
    const first = one<{ local_id: number }>(p.a.db, "SELECT local_id FROM import_id_map WHERE kind = 'message' AND source_id = ?", benCat.messages[0])!.local_id;
    assert.deepEqual(all<{ user_id: number; emoji: string }>(p.a.db, "SELECT user_id, emoji FROM reactions WHERE target_type = 'message' AND target_id = ?", first).map((x) => ({ ...x })),
      [{ user_id: p.catA.user.id, emoji: '👍' }]);
    assert.equal(n(p.a.db, 'SELECT count(*) AS n FROM conversation_messages WHERE conversation_id = ?', grp), 2);
    assert.equal(n(p.a.db, 'SELECT count(*) AS n FROM conversations'), before.convs + 2, "Ana's DM with Ben was matched, not copied again");
    assert.equal(n(p.a.db, 'SELECT count(*) AS n FROM conversation_messages WHERE conversation_id = ?', anaConv), before.anaMsgs);
    assert.equal(n(p.a.db, "SELECT count(*) AS n FROM import_id_map WHERE kind = 'conversation' AND source_id = ?", anaBen.id), 1);
    assert.ok((await p.benA.client.get(`/workspaces/${p.ws}/sync/twist/me`)).json.dmsImportedAt > 0);

    const snapshot = () => [n(p.a.db, 'SELECT count(*) AS n FROM conversations'), n(p.a.db, 'SELECT count(*) AS n FROM conversation_messages'), n(p.a.db, 'SELECT count(*) AS n FROM import_id_map'), n(p.a.db, 'SELECT count(*) AS n FROM reactions')];
    const settled = snapshot();
    for (let i = 0; i < 3; i++) assert.equal((await p.cycle()).ok, true);
    assert.deepEqual(snapshot(), settled, 'later cycles add nothing twice');

    // Afterwards the regular sync keeps it current through Ben's token: Ana's can't see this DM.
    await later(p, benCat.id, 'Later from Cat', 10);
    assert.equal((await p.cycle()).ok, true);
    assert.equal(n(p.a.db, "SELECT count(*) AS n FROM conversation_messages WHERE conversation_id = ? AND content = 'Later from Cat'", cat), 1);

    // Reconnecting reruns the history pass, and it still adds nothing twice.
    assert.equal((await connectAs(p, p.benA.client, 'ben')).status, 302);
    assert.equal((await p.cycle()).ok, true);
    assert.equal(n(p.a.db, 'SELECT count(*) AS n FROM conversation_messages'), settled[1]! + 1);
  } finally {
    p.cleanup();
  }
});

test("connecting is the caller's own: an admin can't start, finish or remove a connection for someone else", async () => {
  const { p } = await world();
  try {
    const revoked = oauth(p, { ben: p.benToken, ana: p.B.token });
    assert.equal((await connectAs(p, p.benA.client, 'ben')).status, 302);
    const benRow = () => one<any>(p.a.db, 'SELECT twist_user_id, access_token_enc FROM twist_user_tokens WHERE user_id = ?', p.benA.user.id);
    const sealed = benRow().access_token_enc;

    // The route takes no target: whatever an admin passes, the state is bound to the admin.
    const start = await p.A.admin.post(`/workspaces/${p.ws}/sync/twist/connect`, { userId: p.benA.user.id });
    assert.equal(start.status, 200);
    const state = new URL(start.json.url).searchParams.get('state')!;
    assert.deepEqual(all<{ user_id: number }>(p.a.db, 'SELECT user_id FROM twist_oauth_states').map((r) => r.user_id), [p.A.user.id]);
    assert.equal((await p.benA.client.get('/sync/twist/oauth/callback?code=ben&state=' + state)).status, 403, "Ben can't finish the admin's sign-in");
    // The admin signing in to Twist as Ben is refused: the Twist account must be the caller's own.
    const asBen = await p.A.admin.get('/sync/twist/oauth/callback?code=ben&state=' + state);
    assert.match(asBen.res.headers.get('location')!, /error=account_mismatch/);
    assert.equal(one(p.a.db, 'SELECT 1 FROM twist_user_tokens WHERE user_id = ?', p.A.user.id), undefined);
    assert.equal(benRow().access_token_enc, sealed, "Ben's connection is untouched");
    assert.equal(revoked.length, 1, 'the token Twist handed over for the wrong account was revoked');

    // A token can't connect anyone: connecting takes a signed-in session.
    const pat = issueCredential(p.a.db, { userId: p.A.user.id, kind: 'pat', scopes: READ }).token;
    const viaToken = await p.a.app.request(`/api/v1/workspaces/${p.ws}/sync/twist/connect`, { method: 'POST', headers: { authorization: 'Bearer ' + pat } });
    assert.ok([401, 403].includes(viaToken.status), String(viaToken.status));

    // The admin's disconnect is the admin's own.
    assert.equal((await p.A.admin.del(`/workspaces/${p.ws}/sync/twist/me`)).status, 200);
    assert.equal(benRow().access_token_enc, sealed);
    assert.equal((await p.A.admin.get(`/workspaces/${p.ws}/sync/twist/me`)).json.connected, false);
    assert.equal((await p.benA.client.get(`/workspaces/${p.ws}/sync/twist/me`)).json.connected, true);
  } finally {
    p.cleanup();
  }
});

test("imported DMs are readable only by their participants, an admin included, on every API", async () => {
  const { p, benCat } = await world();
  try {
    oauth(p, { ben: p.benToken });
    await connectAs(p, p.benA.client, 'ben');
    assert.equal((await p.cycle()).ok, true);
    const cat = localConv(p, benCat.id)!;
    const msg = one<{ local_id: number }>(p.a.db, "SELECT local_id FROM import_id_map WHERE kind = 'message' AND source_id = ?", benCat.messages[0])!.local_id;
    assert.ok(cat && msg);
    assert.equal(one<{ role: string }>(p.a.db, 'SELECT role FROM workspace_users WHERE workspace_id = ? AND user_id = ?', p.ws, p.A.user.id)!.role, 'ADMIN');
    const tok = (userId: number, extra: object = {}) => issueCredential(p.a.db, { userId, kind: 'pat', scopes: READ, ...extra }).token;
    // A legacy token carries everything its person may do, the widest reach a credential gets.
    const legacy = (userId: number) => {
      const c = issueCredential(p.a.db, { userId, kind: 'pat', scopes: READ });
      run(p.a.db, 'UPDATE credentials SET legacy = 1 WHERE id = ?', c.id);
      return c.token;
    };
    const people = { admin: legacy(p.A.user.id), ben: legacy(p.benA.user.id) };
    const scoped = { admin: tok(p.A.user.id), ben: tok(p.benA.user.id) };
    const mcpTok = { admin: tok(p.A.user.id, { resources: ['mcp'] }), ben: tok(p.benA.user.id, { resources: ['mcp'] }) };
    const leaks = (body: unknown) => JSON.stringify(body).includes(SECRET);

    const rest = async (who: keyof typeof people, url: string) => {
      const res = await p.a.app.request('/api/v1' + url, { headers: { authorization: 'Bearer ' + people[who] } });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    const v3 = async (who: keyof typeof people, url: string) => {
      const res = await p.a.app.request('/api/v3/' + url, { headers: { authorization: 'Bearer ' + people[who] } });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    const mcp = async (who: keyof typeof mcpTok, name: string, args: object) => {
      const res = await p.a.app.request('/mcp', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + mcpTok[who], 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': name },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {},
        } } }),
      });
      return { status: res.status, body: await res.text() };
    };

    const surfaces: [string, (who: 'admin' | 'ben') => Promise<{ status: number; body: unknown }>][] = [
      ['REST conversation', (w) => rest(w, '/conversations/' + cat)],
      ['REST messages', (w) => rest(w, '/conversations/' + cat + '/messages')],
      ['REST transcript', (w) => rest(w, '/conversations/' + cat + '/transcript')],
      ['REST conversation list', (w) => rest(w, `/workspaces/${p.ws}/conversations?archived=1`).then(async (a) => ({ status: a.status, body: [a.body, (await rest(w, `/workspaces/${p.ws}/conversations`)).body] }))],
      ['REST search', (w) => rest(w, `/workspaces/${p.ws}/search?q=${SECRET}`)],
      ['Twist API conversations/getone', (w) => v3(w, 'conversations/getone?id=' + cat)],
      ['Twist API conversation_messages/get', (w) => v3(w, 'conversation_messages/get?conversation_id=' + cat)],
      ['Twist API conversation_messages/getone', (w) => v3(w, 'conversation_messages/getone?id=' + msg)],
      ['Twist API conversations/get', (w) => v3(w, `conversations/get?workspace_id=${p.ws}`)],
      ['Twist API search', (w) => v3(w, `search?workspace_id=${p.ws}&query=${SECRET}`)],
      ['MCP read_conversation', (w) => mcp(w, 'read_conversation', { conversationId: cat })],
      ['MCP get_conversation', (w) => mcp(w, 'get_conversation', { conversationId: cat })],
      ['MCP search', (w) => mcp(w, 'search', { workspaceId: p.ws, q: SECRET })],
    ];
    const report: string[] = [];
    for (const [name, read] of surfaces) {
      const ben = await read('ben');
      const admin = await read('admin');
      report.push(`${name}: ben ${ben.status} ${leaks(ben.body) ? 'sees it' : 'MISSING'}; admin ${admin.status} ${leaks(admin.body) ? 'LEAK' : 'nothing'}`);
      assert.ok(leaks(ben.body), `control: Ben reads it via ${name} (${ben.status} ${JSON.stringify(ben.body).slice(0, 300)})`);
      assert.ok(!leaks(admin.body), `${name} leaked the DM to an admin who isn't in it`);
    }

    // Events: a new message in the DM reaches Ben's feed and stream, never the admin's.
    const feed = async (who: 'admin' | 'ben', after = '') => (await p.a.app.request(`/api/v1/workspaces/${p.ws}/events${after ? '?limit=200&after=' + after : ''}`, { headers: { authorization: 'Bearer ' + scoped[who] } })).json() as Promise<any>;
    const cursors = { admin: (await feed('admin')).nextCursor, ben: (await feed('ben')).nextCursor };
    const stream = await openStream(p.a.app, `/workspaces/${p.ws}/events/stream`, scoped.admin);
    assert.equal(stream.status, 200);
    assert.equal((await p.benA.client.post(`/conversations/${cat}/messages`, { content: 'more ' + SECRET })).status, 201);
    const marker = (await p.A.admin.post(`/channels/${p.chA.id}/threads`, { title: 'marker', content: 'x' })).json.thread;
    const streamed: unknown[] = [];
    for (;;) {
      const f = await stream.event();
      assert.ok(f, 'stream ended early');
      streamed.push(f.data);
      if (f.data.type === 'thread.created' && f.data.data.object?.id === marker.id) break;
    }
    await stream.cancel();
    const adminFeed = await feed('admin', cursors.admin);
    const benFeed = await feed('ben', cursors.ben);
    assert.ok(leaks(benFeed.data), "control: Ben's feed has the new message");
    assert.ok(adminFeed.data.some((e: any) => e.type === 'thread.created'), 'control: the admin feed is live');
    assert.ok(!leaks(adminFeed.data), "the admin's event feed leaked the DM");
    assert.ok(!leaks(streamed), "the admin's event stream leaked the DM");
    report.push('events feed: ben sees it; admin nothing', 'events stream: admin nothing (read up to a later marker)');
    console.log(report.join('\n'));
  } finally {
    p.cleanup();
  }
});

test('disconnecting stops syncing through that account and keeps what was already copied', async () => {
  const { p, benCat } = await world();
  try {
    const revoked = oauth(p, { ben: p.benToken });
    await connectAs(p, p.benA.client, 'ben');
    assert.equal((await p.cycle()).ok, true);
    const cat = localConv(p, benCat.id)!;
    assert.ok(cat);
    p.connect(p.A.user.id, p.B.user.id, p.B.token);
    await later(p, benCat.id, 'While Ben is connected', 10);
    assert.equal((await p.cycle()).ok, true);
    assert.equal(n(p.a.db, "SELECT count(*) AS n FROM conversation_messages WHERE content = 'While Ben is connected'"), 1, 'control: a later message arrives while connected');
    assert.equal((await p.benA.client.del(`/workspaces/${p.ws}/sync/twist/me`)).status, 200);
    assert.equal(revoked.length, 1, 'the Twist token was revoked');
    assert.deepEqual(all<{ user_id: number }>(p.a.db, 'SELECT user_id FROM twist_user_tokens').map((r) => r.user_id), [p.A.user.id], "only Ben's own connection went");
    const me = (await p.benA.client.get(`/workspaces/${p.ws}/sync/twist/me`)).json;
    assert.deepEqual([me.connected, me.needsReconnect, me.dmsImportedAt], [false, false, null]);
    await later(p, benCat.id, 'After Ben left', 20);
    assert.equal((await p.cycle()).ok, true);
    assert.equal(n(p.a.db, "SELECT count(*) AS n FROM conversation_messages WHERE content = 'After Ben left'"), 0, "nothing reads Ben's DMs once he disconnects");
    const kept = await p.benA.client.get('/conversations/' + cat + '/messages');
    assert.equal(kept.status, 200);
    assert.equal(kept.json.messages.length, 3, 'what was copied stays');
  } finally {
    p.cleanup();
  }
});
