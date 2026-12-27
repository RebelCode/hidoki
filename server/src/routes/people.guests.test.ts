import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { run } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { inviteUser, setupAdmin } from '../testing.ts';

// Guests, and agents with guest visibility, list only the people they share a channel or a
// conversation with, and only the groups whose members they can all see.

async function setup() {
  const t = makeApiApp();
  const { admin, user, workspace } = await setupAdmin(t as any);
  const ws = workspace.id as number;
  const bo = (await inviteUser(t as any, admin, ws, 'bo@example.com')).user.id as number;
  const cy = await inviteUser(t as any, admin, ws, 'cy@example.com');
  const gu = await inviteUser(t as any, admin, ws, 'gu@example.com', 'GUEST');
  const general = (await admin.get(`/workspaces/${ws}/channels`)).json.channels[0].id as number;
  // The guest is in one private channel with Ada and a DM with Cy, and not in General.
  run(t.db, 'DELETE FROM channel_members WHERE channel_id = ? AND user_id = ?', general, gu.user.id);
  const priv = (await admin.post(`/workspaces/${ws}/channels`, { name: 'Client', public: false, userIds: [gu.user.id] })).json.channel.id as number;
  const dm = await cy.client.post(`/workspaces/${ws}/conversations`, { userIds: [gu.user.id] });
  assert.equal(dm.status, 201, JSON.stringify(dm.json));
  for (const [name, userIds] of [['Leadership', [user.id, bo]], ['Ada and Cy', [user.id, cy.user.id]]] as const) {
    const g = await admin.post(`/workspaces/${ws}/groups`, { name, userIds });
    assert.ok(g.status < 300, JSON.stringify(g.json));
  }
  const get = async (token: string, what: 'users' | 'groups') => {
    const res = await t.app.request(`/api/v1/workspaces/${ws}/${what}`, { headers: { authorization: 'Bearer ' + token } });
    assert.equal(res.status, 200);
    return ((await res.json()) as any).data as { id: number; name: string }[];
  };
  return { t, admin, ada: user.id as number, bo, cy: cy.user.id as number, gu, ws, priv, get };
}

test('a guest lists only the people it shares a channel or conversation with', async () => {
  const s = await setup();
  try {
    const member = s.t.mint(s.bo, { kind: 'pat', scopes: ['users:read'], resources: ['api'] });
    assert.equal((await s.get(member, 'users')).length, 4, 'control: a member lists everyone');
    const guest = s.t.mint(s.gu.user.id, { kind: 'pat', scopes: ['users:read'], resources: ['api'] });
    assert.deepEqual((await s.get(guest, 'users')).map((u) => u.id).sort((a, b) => a - b), [s.ada, s.cy, s.gu.user.id].sort((a, b) => a - b));
    const session = (await s.gu.client.get(`/workspaces/${s.ws}/users`)).json.users as { id: number }[];
    assert.equal(session.length, 3, 'the app gets the same list');
  } finally {
    s.t.cleanup();
  }
});

test('a guest lists only the groups whose members it can all see', async () => {
  const s = await setup();
  try {
    const member = s.t.mint(s.bo, { kind: 'pat', scopes: ['users:read'], resources: ['api'] });
    assert.deepEqual((await s.get(member, 'groups')).map((g) => g.name), ['Ada and Cy', 'Leadership'], 'control');
    const guest = s.t.mint(s.gu.user.id, { kind: 'pat', scopes: ['users:read'], resources: ['api'] });
    assert.deepEqual((await s.get(guest, 'groups')).map((g) => g.name), ['Ada and Cy']);
  } finally {
    s.t.cleanup();
  }
});

test('an agent with guest visibility lists only the people in its channels', async () => {
  const s = await setup();
  try {
    const agent = createAgentRecord(s.t.db, { workspaceId: s.ws, ownerId: s.ada, name: 'Bot', channelIds: [s.priv] } as any);
    const key = s.t.mint(agent, { kind: 'agk', workspaceId: s.ws, scopes: ['users:read'], resources: ['api'] });
    const ids = (await s.get(key, 'users')).map((u) => u.id);
    assert.ok(ids.includes(s.ada) && ids.includes(s.gu.user.id) && ids.includes(agent), JSON.stringify(ids));
    assert.ok(!ids.includes(s.bo) && !ids.includes(s.cy), JSON.stringify(ids));
    assert.deepEqual((await s.get(key, 'groups')).map((g) => g.name), []);
  } finally {
    s.t.cleanup();
  }
});
