import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueCredential } from '../auth/credentials.ts';
import { LEGACY_VERSION, VERSION_HEADER } from '../api/versions.ts';
import { one } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { makeTestApp } from '../testing.ts';
import { world } from './threads.testkit.ts';
import { hashToken } from '../auth/crypto.ts';
import { now, run } from '../db/db.ts';

type App = ReturnType<typeof makeTestApp>;
const bearer = (t: App, token: string, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) =>
  Promise.resolve(t.app.request(`/api/v1${url}`, {
    method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })).then(async (r) => ({ status: r.status, json: (await r.json().catch(() => null)) as any }));

test('a channel-limited token asking for the legacy shape still lists only its channels', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const { token } = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['channels:read'], channelIds: [w.pub] });
    const res = await bearer(t, token, 'GET', `/workspaces/${w.ws}/channels`, undefined, { [VERSION_HEADER]: LEGACY_VERSION });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.channels.map((c: { id: number }) => c.id), [w.pub]);
  } finally {
    t.cleanup();
  }
});

test("a channel-limited token can't create a channel to step outside its fence", async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const { token } = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['channels:write'], channelIds: [w.pub] });
    const before = one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM channels')!.n;
    const res = await bearer(t, token, 'POST', `/workspaces/${w.ws}/channels`, { name: 'Escape hatch' });
    assert.equal(res.status, 403);
    assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM channels')!.n, before);
    const open = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['channels:write'] }).token;
    assert.equal((await bearer(t, open, 'POST', `/workspaces/${w.ws}/channels`, { name: 'Fine' })).status, 201, 'control: an unfenced token can');
  } finally {
    t.cleanup();
  }
});

test("favoriting a channel you're not in doesn't join you", async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const member = () => one(t.db, 'SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?', w.pub, w.ids.dan);
    assert.equal(member(), undefined);
    const res = await w.dan.post(`/channels/${w.pub}/favorite`);
    assert.equal(res.status, 403);
    assert.equal(res.json.error.message, 'Join the channel to favorite it');
    assert.equal(member(), undefined, 'still not a member');
    assert.equal((await w.dan.post(`/channels/${w.pub}/unfavorite`)).status, 403);
    assert.equal(member(), undefined);
    const ok = await w.bob.post(`/channels/${w.pub}/favorite`);
    assert.equal(ok.status, 200, 'control: a member can');
    assert.equal(ok.json.channel.favorited, true);
  } finally {
    t.cleanup();
  }
});

test('accepting an invite while signed in needs a session: PATs, OAuth tokens and agent keys are refused', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const invite = (label: string) => {
      run(t.db, "INSERT INTO invites (workspace_id, email, role, token_hash, invited_by, created_at, expires_at) VALUES (?, ?, 'USER', ?, ?, ?, ?)",
        w.ws, 'dan@example.com', hashToken(`inv-${label}`), w.ids.admin, now(), now() + 3600);
      return `inv-${label}`;
    };
    const second = (await w.admin.post('/workspaces', { name: 'Second' })).json.workspace.id as number;
    const inviteTo = (label: string) => {
      run(t.db, "INSERT INTO invites (workspace_id, email, role, token_hash, invited_by, created_at, expires_at) VALUES (?, ?, 'USER', ?, ?, ?, ?)",
        second, 'dan@example.com', hashToken(`inv-${label}`), w.ids.admin, now(), now() + 3600);
      return `inv-${label}`;
    };
    void invite;
    const inSecond = () => one(t.db, 'SELECT 1 FROM workspace_users WHERE workspace_id = ? AND user_id = ? AND removed = 0', second, w.ids.dan);
    const pat = issueCredential(t.db, { userId: w.ids.dan, kind: 'pat', scopes: ['threads:read'] }).token;
    const oat = issueCredential(t.db, { userId: w.ids.dan, kind: 'oat', scopes: ['threads:read'] }).token;
    for (const [label, token] of [['pat', pat], ['oat', oat]] as const) {
      const res = await bearer(t, token, 'POST', `/invites/${inviteTo(label)}/accept`, {});
      assert.equal(res.status, 403, label);
      assert.equal(res.json.code ?? res.json.error?.code, 'session_required', label);
      assert.equal(inSecond(), undefined, `${label} joined nobody`);
    }
    const agent = createAgentRecord(t.db, { workspaceId: w.ws, ownerId: w.ids.admin, name: 'Inviter Bot' });
    run(t.db, 'UPDATE users SET email = ? WHERE id = ?', 'bot-invite@example.com', agent);
    run(t.db, "INSERT INTO invites (workspace_id, email, role, token_hash, invited_by, created_at, expires_at) VALUES (?, ?, 'USER', ?, ?, ?, ?)",
      second, 'bot-invite@example.com', hashToken('inv-agk'), w.ids.admin, now(), now() + 3600);
    const agk = issueCredential(t.db, { userId: agent, kind: 'agk', scopes: ['threads:read'], workspaceId: w.ws }).token;
    const viaAgent = await bearer(t, agk, 'POST', '/invites/inv-agk/accept', {});
    assert.equal(viaAgent.status, 403);
    assert.equal(one(t.db, 'SELECT 1 FROM workspace_users WHERE workspace_id = ? AND user_id = ?', second, agent), undefined, 'the agent joined nothing');

    const viaSession = await w.dan.post(`/invites/${inviteTo('session')}/accept`, {});
    assert.equal(viaSession.status, 200, 'control: a signed-in session can');
    assert.ok(inSecond());

    run(t.db, "INSERT INTO invites (workspace_id, email, role, token_hash, invited_by, created_at, expires_at) VALUES (?, ?, 'USER', ?, ?, ?, ?)",
      second, 'newcomer@example.com', hashToken('inv-new'), w.ids.admin, now(), now() + 3600);
    const signup = await t.client().post('/invites/inv-new/accept', { name: 'Newcomer', password: 'a long enough secret phrase' });
    assert.equal(signup.status, 200, 'the signed-out signup path is unchanged');
  } finally {
    t.cleanup();
  }
});
