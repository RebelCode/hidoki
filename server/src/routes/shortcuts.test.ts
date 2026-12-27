import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, one, run, setSetting } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { openDb } from '../db/db.ts';
import { registerClient } from '../auth/oauth.ts';
import { createAgentRecord } from '../services/agents.ts';
import { world } from './butler.testkit.ts';
import { makeApiApp } from '../api/testkit.ts';
import { inviteUser, setupAdmin } from '../testing.ts';
import { newThread } from './threads.testkit.ts';

const step = (threadId: number) => ({ action: { tool: 'save_thread', args: { threadId } }, description: 'Save the standup thread' });

test('a shortcut can be created, listed, changed and deleted', async () => {
  const s = await world();
  try {
    const url = `/workspaces/${s.ws}/shortcuts`;
    assert.deepEqual((await s.bob.get(url)).json, { object: 'list', data: [], nextCursor: null });
    const made = await s.bob.post(url, { keys: 'g x', kind: 'action', target: { action: 'goInbox' }, label: '  Inbox  ' });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const id = made.json.id as number;
    assert.deepEqual({ ...made.json, createdAt: 0, updatedAt: 0 },
      { object: 'shortcut', id, workspaceId: s.ws, keys: 'g x', kind: 'action', target: { action: 'goInbox' }, label: 'Inbox', createdAt: 0, updatedAt: 0 });
    await s.bob.post(url, { keys: 'Mod+Shift+K', kind: 'place', target: { place: 'channel', id: s.random } });
    await s.bob.post(url, { keys: 'F2', kind: 'place', target: { place: 'search', query: 'invoices' } });
    const list = await s.bob.get(url);
    assert.deepEqual(list.json.data.map((r: any) => r.keys), ['F2', 'Mod+Shift+K', 'g x'], 'ordered by keys');
    assert.equal(list.json.nextCursor, null);
    assert.deepEqual((await s.admin.get(url)).json.data, [], 'only your own');

    const moved = await s.bob.patch(`/shortcuts/${id}`, { keys: 'g y', label: 'Go inbox' });
    assert.equal(moved.status, 200, JSON.stringify(moved.json));
    assert.equal(moved.json.keys, 'g y');
    assert.equal(moved.json.label, 'Go inbox');
    assert.deepEqual(moved.json.target, { action: 'goInbox' });
    const retargeted = await s.bob.patch(`/shortcuts/${id}`, { kind: 'place', target: { place: 'saved' } });
    assert.deepEqual([retargeted.json.kind, retargeted.json.target], ['place', { place: 'saved' }]);
    assert.equal((await s.bob.patch(`/shortcuts/${id}`, { kind: 'place' })).status, 422, 'kind and target change together');
    assert.equal((await s.bob.patch(`/shortcuts/${id}`, { kind: 'action', target: { place: 'saved' } })).status, 422);

    assert.deepEqual((await s.bob.del(`/shortcuts/${id}`)).json, { object: 'shortcut', id, deleted: true });
    assert.equal((await s.bob.del(`/shortcuts/${id}`)).status, 404);
    assert.equal((await s.bob.get(url)).json.data.length, 2);
    const audited = all<{ operation_id: string; target_type: string; target_id: number }>(s.t.db,
      "SELECT operation_id, target_type, target_id FROM audit_log WHERE target_type = 'shortcut' AND target_id = ? ORDER BY id", id);
    assert.deepEqual(audited.map((r) => r.operation_id), ['createShortcut', 'updateShortcut', 'updateShortcut', 'deleteShortcut']);
  } finally {
    s.t.cleanup();
  }
});

test('keys, targets and labels are validated', async () => {
  const s = await world();
  try {
    const url = `/workspaces/${s.ws}/shortcuts`;
    const bad = async (body: Record<string, unknown>) => (await s.bob.post(url, { kind: 'action', target: { action: 'x' }, ...body })).status;
    for (const keys of ['', 'Ctrl+K', 'Shift+Mod+K', 'a b c d', 'a  b', 'Mod+', 'F13', 'ab', 'Mod+Shift+Alt+K', 'x'.repeat(41)]) {
      assert.equal(await bad({ keys }), 422, keys);
    }
    for (const keys of ['k', 'Mod+k', 'Alt+Shift+Enter', 'g i', 'g g g', 'F12', 'Mod++', 'ArrowUp', '?']) {
      assert.equal(await bad({ keys }), 201, keys);
    }
    assert.equal(await bad({ keys: 'z', target: { action: 'go-inbox' } }), 422);
    assert.equal(await bad({ keys: 'z', target: { action: 'a', extra: 1 } }), 422);
    assert.equal(await bad({ keys: 'z', label: 'x'.repeat(81) }), 422);
    const place = (target: Record<string, unknown>) => bad({ keys: 'p', kind: 'place', target });
    assert.equal(await place({ place: 'channel' }), 422, 'a channel needs an id');
    assert.equal(await place({ place: 'inbox', id: s.random }), 422, 'an inbox takes no id');
    assert.equal(await place({ place: 'channel', id: s.random, query: 'q' }), 422, 'only a search takes a query');
    assert.equal(await place({ place: 'nowhere' }), 422);
    assert.equal(await bad({ keys: 'y', kind: 'routine', target: { steps: [] } }), 422);
    assert.equal(await bad({ keys: 'y', kind: 'routine', target: { steps: [{ action: { tool: 'delete_everything', args: {} }, description: 'x' }] } }), 422);
    assert.equal(await bad({ keys: 'y', kind: 'routine', target: { steps: [{ action: { tool: 'clear_snooze', args: {} }, description: '  ' }] } }), 422);
    assert.equal(await bad({ keys: 'y', kind: 'routine', target: { steps: Array.from({ length: 51 }, () => ({ action: { tool: 'clear_snooze', args: {} }, description: 'x' })) } }), 422);
    assert.equal(await bad({ keys: 'y', kind: 'routine', target: { steps: [{ action: { tool: 'clear_snooze', args: {} }, description: 'Clear snooze' }] } }), 201);
  } finally {
    s.t.cleanup();
  }
});

test('a clash names the other shortcut and the person can have 100 per workspace', async () => {
  const s = await world();
  try {
    const url = `/workspaces/${s.ws}/shortcuts`;
    const first = (await s.bob.post(url, { keys: 'g i', kind: 'action', target: { action: 'goInbox' }, label: 'Inbox hop' })).json.id as number;
    const second = (await s.bob.post(url, { keys: 'g d', kind: 'place', target: { place: 'done' } })).json.id as number;
    const clash = await s.bob.post(url, { keys: 'g i', kind: 'place', target: { place: 'saved' } });
    assert.equal(clash.status, 409);
    assert.equal(clash.json.code, 'shortcut_clash');
    assert.match(clash.json.detail, /Inbox hop/);
    assert.equal(clash.json.clashesWith, first);
    const viaPatch = await s.bob.patch(`/shortcuts/${first}`, { keys: 'g d' });
    assert.equal(viaPatch.status, 409);
    assert.equal(viaPatch.json.code, 'shortcut_clash');
    assert.match(viaPatch.json.detail, /done/, 'an unlabelled shortcut is named by its target');
    assert.equal((await s.bob.patch(`/shortcuts/${second}`, { keys: 'g d', label: 'same keys, own row' })).status, 200);
    assert.equal((await s.admin.post(url, { keys: 'g i', kind: 'place', target: { place: 'saved' } })).status, 201, 'another person may use the same keys');

    for (let i = 0; i < 98; i++) {
      assert.equal((await s.bob.post(url, { keys: `${String.fromCharCode(65 + (i % 26))} ${String.fromCharCode(65 + Math.floor(i / 26))}`, kind: 'place', target: { place: 'inbox' } })).status, 201);
    }
    const full = await s.bob.post(url, { keys: 'Mod+q', kind: 'place', target: { place: 'inbox' } });
    assert.equal(full.status, 409);
    assert.equal(full.json.code, 'shortcut_limit');
    assert.equal((await s.bob.get(url)).json.data.length, 100);
  } finally {
    s.t.cleanup();
  }
});

test("another person's shortcut is a 404 to read, change, delete or run", async () => {
  const s = await world();
  try {
    const url = `/workspaces/${s.ws}/shortcuts`;
    const id = (await s.bob.post(url, { keys: 'g r', kind: 'routine', target: { steps: [step(s.thread.id)] } })).json.id as number;
    assert.equal((await s.admin.patch(`/shortcuts/${id}`, { label: 'mine now' })).status, 404);
    assert.equal((await s.admin.del(`/shortcuts/${id}`)).status, 404);
    assert.equal((await s.admin.post(`/shortcuts/${id}/run`)).status, 404);
    assert.equal((await s.admin.get(url)).json.data.length, 0);
    assert.equal((await s.admin.patch('/shortcuts/99999', { label: 'x' })).status, 404);
    assert.equal((await s.bob.get(url)).json.data[0].label, '', 'untouched');
  } finally {
    s.t.cleanup();
  }
});

test("a place the person can't see, or in another workspace, is refused", async () => {
  const s = await world();
  try {
    const url = `/workspaces/${s.ws}/shortcuts`;
    const secret = (await s.admin.post(`/workspaces/${s.ws}/channels`, { name: 'secret', public: false })).json.channel.id as number;
    const refused = await s.bob.post(url, { keys: 'g s', kind: 'place', target: { place: 'channel', id: secret } });
    assert.equal(refused.status, 404, JSON.stringify(refused.json));
    assert.equal((await s.admin.post(url, { keys: 'g s', kind: 'place', target: { place: 'channel', id: secret } })).status, 201, 'a member can');
    assert.equal((await s.bob.post(url, { keys: 'g t', kind: 'place', target: { place: 'channel', id: s.random } })).status, 201);
    assert.equal((await s.bob.post(url, { keys: 'g u', kind: 'place', target: { place: 'channel', id: 99999 } })).status, 404);
    // A conversation between two others stays out of reach.
    const carol = await inviteUser(s.t as any, s.admin, s.ws, 'carol@example.com');
    const hidden = (await s.admin.post(`/workspaces/${s.ws}/conversations`, { userIds: [carol.user.id], content: 'Hi' })).json.conversation.id as number;
    assert.equal((await s.bob.post(url, { keys: 'g c', kind: 'place', target: { place: 'conversation', id: hidden } })).status, 404);
    assert.equal((await s.bob.post(url, { keys: 'g c', kind: 'place', target: { place: 'conversation', id: s.dm } })).status, 201);
    // Retargeting an existing shortcut at the private channel is refused the same way.
    const id = (await s.bob.post(url, { keys: 'g v', kind: 'place', target: { place: 'saved' } })).json.id as number;
    assert.equal((await s.bob.patch(`/shortcuts/${id}`, { kind: 'place', target: { place: 'channel', id: secret } })).status, 404);
    // A channel from another workspace is a 404 too.
    const other = (await s.admin.post('/workspaces', { name: 'Other' })).json;
    const otherWs = (other.workspace ?? other).id as number;
    const foreign = (await s.admin.post(`/workspaces/${otherWs}/channels`, { name: 'elsewhere' })).json.channel.id as number;
    assert.equal((await s.admin.post(url, { keys: 'g w', kind: 'place', target: { place: 'channel', id: foreign } })).status, 404);
  } finally {
    s.t.cleanup();
  }
});

test('a routine replays its steps through the butler path, audited with the plan, with no model configured', async () => {
  // No API key and no model provider: the butler itself is off, a routine still runs.
  const t = makeApiApp();
  try {
    const { admin, workspace } = await setupAdmin(t as any);
    const ws = workspace.id as number;
    const bob = await inviteUser(t as any, admin, ws, 'bob@example.com');
    const random = (await admin.post(`/workspaces/${ws}/channels`, { name: 'random', userIds: [bob.user.id] })).json.channel.id as number;
    const thread = await newThread(admin, random, { title: 'Standup notes' });
    assert.equal((await bob.client.post(`/workspaces/${ws}/butler`, { messages: [{ role: 'user', content: 'hi' }] })).status, 404, 'the butler is off');

    const made = await bob.client.post(`/workspaces/${ws}/shortcuts`, {
      keys: 'g r', kind: 'routine',
      target: { steps: [step(thread.id), { action: { tool: 'mark_thread_read', args: { threadId: thread.id } }, description: 'Mark it read' }] },
    });
    const id = made.json.id as number;
    const ran = await bob.client.post(`/shortcuts/${id}/run`);
    assert.equal(ran.status, 200, JSON.stringify(ran.json));
    assert.equal(ran.json.object, 'shortcut_run');
    assert.deepEqual(ran.json.results.map((r: any) => [r.description, r.ok, r.status]), [['Save "Standup notes"', true, 200], ['Mark "Standup notes" read', true, 200]]);
    assert.deepEqual(ran.json.results[0].action, step(thread.id).action);
    const starred = all<{ thread_id: number }>(t.db, 'SELECT thread_id FROM thread_user_state WHERE user_id = ? AND starred = 1', bob.user.id).map((r) => r.thread_id);
    assert.deepEqual(starred, [thread.id], 'the thread is starred');

    type Row = { operation_id: string; via: string | null; plan_id: string | null; actor_user_id: number };
    const rows = all<Row>(t.db, 'SELECT operation_id, via, plan_id, actor_user_id FROM audit_log WHERE plan_id = ? ORDER BY id', `shortcut:${id}`);
    assert.ok(rows.length >= 1, 'the steps wrote audit rows');
    for (const r of rows) assert.deepEqual([r.via, r.actor_user_id], ['butler', bob.user.id]);
    // Nothing after the run carries the plan.
    await bob.client.post(`/workspaces/${ws}/shortcuts`, { keys: 'g q', kind: 'place', target: { place: 'saved' } });
    const after = one<{ plan_id: string | null }>(t.db, "SELECT plan_id FROM audit_log WHERE operation_id = 'createShortcut' ORDER BY id DESC LIMIT 1")!;
    assert.equal(after.plan_id, null);

    // A step the route refuses is reported, and later steps still run.
    const denied = (await bob.client.post(`/workspaces/${ws}/shortcuts`, {
      keys: 'g z', kind: 'routine',
      target: { steps: [{ action: { tool: 'save_thread', args: { threadId: 999999 } }, description: 'Missing' }, step(thread.id)] },
    })).json.id as number;
    const out = (await bob.client.post(`/shortcuts/${denied}/run`)).json.results;
    assert.equal(out[0].ok, false);
    assert.equal(out[0].status, 404);
    assert.ok(out[0].error.code);
    assert.equal(out[1].ok, true);
  } finally {
    t.cleanup();
  }
});

test('only a routine can be run, and only by a person', async () => {
  const s = await world();
  try {
    const url = `/workspaces/${s.ws}/shortcuts`;
    const action = (await s.bob.post(url, { keys: 'a', kind: 'action', target: { action: 'goInbox' } })).json.id as number;
    const refused = await s.bob.post(`/shortcuts/${action}/run`);
    assert.equal(refused.status, 400);
    assert.match(refused.json.detail, /routine/);

    const id = (await s.admin.post(url, { keys: 'g r', kind: 'routine', target: { steps: [step(s.thread.id)] } })).json.id as number;
    const as = (token: string) => {
      const c = s.t.client();
      c.bearer = token;
      return c;
    };
    const agentId = createAgentRecord(s.t.db, { workspaceId: s.ws, ownerId: s.adminId, name: 'Docs Bot', channelIds: [s.random] });
    const agk = s.t.mint(agentId, { kind: 'agk', workspaceId: s.ws, scopes: ['inbox:write', 'inbox:read'], resources: ['api'] });
    const app = registerClient(s.t.db, { workspaceId: s.ws, name: 'Assistant', redirectUris: ['https://example.com/cb'], createdBy: s.adminId });
    const oat = s.t.mint(s.adminId, { kind: 'oat', scopes: ['inbox:write', 'inbox:read'], resources: ['api'], clientId: app.id, workspaceId: s.ws });
    const pat = s.t.mint(s.adminId, { kind: 'pat', scopes: ['inbox:write', 'inbox:read'], resources: ['api'] });
    assert.equal((await as(agk).post(`/shortcuts/${id}/run`)).status, 403);
    assert.equal((await as(oat).post(`/shortcuts/${id}/run`)).status, 403);
    assert.equal((await as(pat).post(`/shortcuts/${id}/run`)).status, 200, 'their own access token may');
    const readOnly = s.t.mint(s.adminId, { kind: 'pat', scopes: ['inbox:read'], resources: ['api'] });
    assert.equal((await as(readOnly).post(`/shortcuts/${id}/run`)).status, 403, 'running needs inbox:write');
    assert.equal((await as(readOnly).get(url)).status, 200);
  } finally {
    s.t.cleanup();
  }
});

test('the shortcuts migration is rerun-safe and keeps what is stored', () => {
  const db = openDb(':memory:');
  try {
    migrate(db);
    const exists = () => !!one(db, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'shortcuts'");
    assert.ok(exists());
    run(db, "INSERT INTO shortcuts (user_id, workspace_id, keys, kind, target, created_at, updated_at) VALUES (1, 1, 'g i', 'action', '{}', 0, 0)");
    // Another branch's numbers (55-58) may have run first or not at all: rewinding re-runs this one.
    run(db, 'DELETE FROM schema_migrations WHERE version >= 59');
    setSetting(db, 'schema_version', '58');
    assert.doesNotThrow(() => migrate(db));
    assert.equal(one<{ n: number }>(db, 'SELECT count(*) AS n FROM shortcuts')!.n, 1);
    assert.throws(() => run(db, "INSERT INTO shortcuts (user_id, workspace_id, keys, kind, target, created_at, updated_at) VALUES (1, 1, 'g i', 'action', '{}', 0, 0)"), /UNIQUE/);
    db.exec('DROP TABLE shortcuts');
    run(db, 'DELETE FROM schema_migrations WHERE version >= 59');
    setSetting(db, 'schema_version', '58');
    migrate(db);
    assert.ok(exists());
  } finally {
    db.close();
  }
});
