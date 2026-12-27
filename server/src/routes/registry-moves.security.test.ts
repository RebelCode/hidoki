import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { one, type DB } from '../db/db.ts';
import { inviteUser, setupAdmin } from '../testing.ts';

type App = { request(input: string, init?: RequestInit): Response | Promise<Response> };

async function setup() {
  const t = makeApiApp();
  const { admin, user, workspace } = await setupAdmin(t as any);
  const ws = workspace.id as number;
  const bo = await inviteUser(t as any, admin, ws, 'bo@example.com');
  const cy = await inviteUser(t as any, admin, ws, 'cy@example.com');
  const channel = async (name: string, extra: Record<string, unknown> = {}) =>
    (await admin.post(`/workspaces/${ws}/channels`, { name, ...extra })).json.channel.id as number;
  const api = (userId: number, scopes: string[], o: Record<string, unknown> = {}) => t.mint(userId, { kind: 'pat', scopes, resources: ['api'], ...o });
  const req = async (token: string, method: string, path: string, body?: unknown) => {
    const res = await (t.app as App).request(`/api/v1${path}`, {
      method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as any };
  };
  return { t, db: t.db as DB, admin, ada: user.id as number, bo, cy, ws, channel, api, req };
}

const member = (db: DB, channelId: number, userId: number) => !!one(db, 'SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?', channelId, userId);

test("muting or unmuting a channel you're not in doesn't make you a member", async () => {
  const s = await setup();
  try {
    const ch = await s.channel('Ada only', { userIds: [] });
    assert.ok(!member(s.db, ch, s.bo.user.id));
    const tok = s.api(s.bo.user.id, ['inbox:write', 'channels:read']);
    for (const until of [4_102_444_800, null]) {
      const res = await s.req(tok, 'POST', `/channels/${ch}/mute`, { until });
      assert.equal(res.status, 403, JSON.stringify(res.json));
      assert.ok(!member(s.db, ch, s.bo.user.id), 'still not a member');
    }
    // A plain session gets the same answer.
    const session = await s.bo.client.post(`/channels/${ch}/mute`, { until: null });
    assert.equal(session.status, 403);
    assert.ok(!member(s.db, ch, s.bo.user.id));
    // A member still mutes.
    await s.bo.client.post(`/channels/${ch}/join`, {});
    const ok = await s.req(tok, 'POST', `/channels/${ch}/mute`, { until: 4_102_444_800 });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.channel.mutedUntil, 4_102_444_800);
  } finally {
    s.t.cleanup();
  }
});

test('a channel-limited credential lists only the people in its channels, without emails, and no groups', async () => {
  const s = await setup();
  try {
    const small = await s.channel('Small', { public: false, userIds: [s.bo.user.id] });
    await s.admin.post(`/workspaces/${s.ws}/groups`, { name: 'Everyone', userIds: [s.bo.user.id, s.cy.user.id] });
    const fenced = s.api(s.ada, ['users:read'], { channelIds: [small] });
    const users = await s.req(fenced, 'GET', `/workspaces/${s.ws}/users`);
    assert.equal(users.status, 200);
    const ids = (users.json.data as any[]).map((u) => u.id).sort();
    assert.deepEqual(ids, [s.ada, s.bo.user.id].sort(), 'cy is in no allowed channel');
    for (const u of users.json.data) if (u.id !== s.ada) assert.equal(u.email, undefined, 'no one else\'s email behind a channel fence');
    const groups = await s.req(fenced, 'GET', `/workspaces/${s.ws}/groups`);
    assert.deepEqual(groups.json.data, []);
    // An unfenced token still sees everyone, with emails.
    const open = await s.req(s.api(s.ada, ['users:read']), 'GET', `/workspaces/${s.ws}/users`);
    assert.equal(open.json.data.length, 3);
    assert.ok(open.json.data.every((u: any) => typeof u.email === 'string'));
    assert.equal((await s.req(s.api(s.ada, ['users:read']), 'GET', `/workspaces/${s.ws}/groups`)).json.data.length, 1);
  } finally {
    s.t.cleanup();
  }
});

test("a channel-limited credential stops listing a private channel's people once its holder leaves the channel", async () => {
  const s = await setup();
  try {
    const small = await s.channel('Small', { public: false, userIds: [s.bo.user.id, s.cy.user.id] });
    const fenced = s.api(s.bo.user.id, ['users:read'], { channelIds: [small] });
    const ids = async () => ((await s.req(fenced, 'GET', `/workspaces/${s.ws}/users`)).json.data as any[]).map((u) => u.id).sort();
    assert.deepEqual(await ids(), [s.ada, s.bo.user.id, s.cy.user.id].sort());
    assert.equal((await s.admin.put(`/channels/${small}/members`, { userIds: [s.ada, s.cy.user.id] })).status, 200);
    assert.deepEqual(await ids(), [s.bo.user.id], 'the token still names the channel, but bo no longer sees it');
  } finally {
    s.t.cleanup();
  }
});