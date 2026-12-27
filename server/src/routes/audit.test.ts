import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { one, run } from '../db/db.ts';
import { inviteUser, setupAdmin } from '../testing.ts';

type App = { request(input: string, init?: RequestInit): Response | Promise<Response> };

async function call(app: App, method: string, url: string, opts: { bearer?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { 'x-requested-with': 'hidoki' };
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const res = await app.request(`/api/v1${url}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

async function setup() {
  const t = makeApiApp();
  const { admin, user, workspace, token } = await setupAdmin(t as any);
  const channelId = one<{ id: number }>(t.db, 'SELECT id FROM channels WHERE workspace_id = ? ORDER BY id LIMIT 1', workspace.id)!.id;
  const member = await inviteUser(t as any, admin, workspace.id, 'member@example.com', 'USER');
  const memberToken = (await member.client.post('/me/tokens', { name: 'script' })).json.token as string;
  // Setup's own invite and token rows aren't what these tests count.
  run(t.db, 'DELETE FROM audit_log');
  let n = 0;
  // The test operation keys its note by channel, so each write gets a fresh channel.
  const write = async (bearer: string, value = 'v') => {
    const ch = await admin.post(`/workspaces/${workspace.id}/channels`, { name: `audit-${++n}` });
    if (ch.status !== 201) throw new Error(`channel: ${JSON.stringify(ch.json)}`);
    lastChannel = ch.json.channel.id;
    return call(t.app, 'POST', `/test/channels/${lastChannel}/notes`, { bearer, body: { value } });
  };
  let lastChannel = 0;
  return { t, admin, user, workspace, session: token, channelId, member, memberToken, write, lastChannel: () => lastChannel };
}

test('an admin lists the workspace audit log as a cursor list, newest first', async () => {
  const s = await setup();
  try {
    for (const v of ['a', 'b', 'c']) assert.equal((await s.write(s.session, v)).status, 201);
    assert.equal((await s.write(s.memberToken)).status, 201);
    // Each write's setup creates a channel, which is audited too; the listing is about the writes.
    const only = 'operationId=testChannelNote';
    const page = await call(s.t.app, 'GET', `/workspaces/${s.workspace.id}/audit?${only}&limit=2`, { bearer: s.session });
    assert.equal(page.status, 200, page.text);
    assert.equal(page.json.object, 'list');
    assert.equal(page.json.data.length, 2);
    const first = page.json.data[0];
    assert.equal(first.object, 'audit_entry');
    assert.equal(first.operationId, 'testChannelNote');
    assert.equal(first.actor.userId, s.member.user.id);
    assert.equal(first.target.type, 'channel');
    assert.equal(first.target.id, s.lastChannel());
    assert.equal(first.workspaceId, s.workspace.id);
    assert.ok(first.requestId.startsWith('req_'));
    assert.ok(page.json.nextCursor);
    const rest = await call(s.t.app, 'GET', `/workspaces/${s.workspace.id}/audit?${only}&limit=2&cursor=${page.json.nextCursor}`, { bearer: s.session });
    assert.equal(rest.status, 200);
    assert.equal(rest.json.data.length, 2);
    assert.equal(rest.json.nextCursor, null);
    const ids = [...page.json.data, ...rest.json.data].map((e: { id: number }) => e.id);
    assert.deepEqual(ids, [...ids].sort((a, b) => b - a), 'newest first');
    assert.equal(new Set(ids).size, 4);

    const mine = await call(s.t.app, 'GET', `/workspaces/${s.workspace.id}/audit?${only}&actorId=${s.user.id}`, { bearer: s.session });
    assert.equal(mine.json.data.length, 3);
    const op = await call(s.t.app, 'GET', `/workspaces/${s.workspace.id}/audit?operationId=testCreateNote`, { bearer: s.session });
    assert.equal(op.json.data.length, 0);
    const mismatched = await call(s.t.app, 'GET', `/workspaces/${s.workspace.id}/audit?${only}&limit=2&actorId=${s.user.id}&cursor=${page.json.nextCursor}`, { bearer: s.session });
    assert.equal(mismatched.status, 422, 'a cursor is bound to its filters');
    assert.equal((await call(s.t.app, 'GET', `/workspaces/${s.workspace.id}/audit?limit=201`, { bearer: s.session })).status, 422);
  } finally {
    s.t.cleanup();
  }
});

test('a member who is neither an admin nor the agent owner gets 404', async () => {
  const s = await setup();
  try {
    await s.write(s.session);
    assert.equal((await s.admin.get(`/workspaces/${s.workspace.id}/audit`)).status, 200, 'control: the admin reads the same URL');
    const viaCookie = await s.member.client.get(`/workspaces/${s.workspace.id}/audit`);
    assert.equal(viaCookie.status, 404);
    const viaToken = await call(s.t.app, 'GET', `/workspaces/${s.workspace.id}/audit`, { bearer: s.memberToken });
    assert.equal(viaToken.status, 404);
    assert.equal((await call(s.t.app, 'GET', `/workspaces/${s.workspace.id}/audit/export`, { bearer: s.memberToken })).status, 404);
    const stranger = makeApiApp();
    try {
      assert.equal((await call(s.t.app, 'GET', '/workspaces/999999/audit', { bearer: s.session })).status, 404, 'unknown workspace');
    } finally {
      stranger.cleanup();
    }
  } finally {
    s.t.cleanup();
  }
});

test("an agent's owner sees only that agent's rows", async () => {
  const s = await setup();
  try {
    const exists = one(s.t.db, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agents'");
    if (!exists) s.t.db.exec('CREATE TABLE agents (user_id INTEGER PRIMARY KEY, workspace_id INTEGER NOT NULL, owner_id INTEGER NOT NULL, created_at INTEGER NOT NULL DEFAULT 0)');
    const bot = await inviteUser(s.t as any, s.admin, s.workspace.id, 'bot@example.com', 'USER');
    run(s.t.db, 'INSERT INTO agents (user_id, workspace_id, owner_id, created_at) VALUES (?, ?, ?, 0)', bot.user.id, s.workspace.id, s.member.user.id);
    const agentKey = s.t.mint(bot.user.id, { kind: 'agk', scopes: ['threads:write'] });
    assert.equal((await s.write(agentKey)).status, 201);
    await s.write(s.session);
    await s.write(s.memberToken);
    const res = await call(s.t.app, 'GET', `/workspaces/${s.workspace.id}/audit`, { bearer: s.memberToken });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.json.data.map((e: { actor: { userId: number } }) => e.actor.userId), [bot.user.id]);
  } finally {
    s.t.cleanup();
  }
});

test('reading the log needs audit:read and a session or a PAT, never an agent key', async () => {
  const s = await setup();
  try {
    await s.write(s.session);
    const url = `/workspaces/${s.workspace.id}/audit`;
    const pat = s.t.mint(s.user.id, { kind: 'pat', scopes: ['audit:read'] });
    assert.equal((await call(s.t.app, 'GET', url, { bearer: pat })).status, 200, 'pat with audit:read');
    const narrow = s.t.mint(s.user.id, { kind: 'pat', scopes: ['threads:read'] });
    const denied = await call(s.t.app, 'GET', url, { bearer: narrow });
    assert.equal(denied.status, 403);
    assert.equal(denied.json.code, 'insufficient_scope');
    for (const kind of ['agk', 'oat'] as const) {
      const key = s.t.mint(s.user.id, { kind, scopes: ['audit:read'] });
      const res = await call(s.t.app, 'GET', url, { bearer: key });
      assert.equal(res.status, 403, kind);
      assert.equal(res.json.code, 'credential_not_allowed', kind);
      assert.equal((await call(s.t.app, 'GET', `${url}/export`, { bearer: key })).status, 403, `${kind} export`);
    }
    const other = Number(run(s.t.db, "INSERT INTO workspaces (name, created_at) VALUES ('Other', 0)").lastInsertRowid);
    const otherWs = s.t.mint(s.user.id, { kind: 'pat', scopes: ['audit:read'], workspaceId: other });
    assert.equal((await call(s.t.app, 'GET', url, { bearer: otherWs })).status, 404, 'a pat bound to another workspace');
  } finally {
    s.t.cleanup();
  }
});

test('the export streams JSONL with the same filters', async () => {
  const s = await setup();
  try {
    for (const v of ['a', 'b']) await s.write(s.session, v);
    await s.write(s.memberToken);
    const res = await call(s.t.app, 'GET', `/workspaces/${s.workspace.id}/audit/export?operationId=testChannelNote&actorId=${s.user.id}`, { bearer: s.session });
    assert.equal(res.status, 200, res.text);
    assert.match(res.headers.get('content-type') ?? '', /^application\/x-ndjson/);
    const lines = res.text.trimEnd().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.ok(lines.every((e) => e.object === 'audit_entry' && e.actor.userId === s.user.id));
    assert.ok(res.headers.get('x-request-id'));
  } finally {
    s.t.cleanup();
  }
});
