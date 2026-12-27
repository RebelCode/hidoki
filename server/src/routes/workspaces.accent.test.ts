import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all, one, run } from '../db/db.ts';
import { loadConfig } from '../config.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';

test('a workspace reads as blue until an admin picks another accent; the change is audited and broadcast', async () => {
  const t = makeTestApp();
  try {
    const { admin, workspace } = await setupAdmin(t);
    const ws = workspace.id as number;
    assert.equal(workspace.accent, 'blue');
    assert.equal((await admin.get('/workspaces/' + ws)).json.workspace.accent, 'blue');

    const sent: { type: string; data: any }[] = [];
    const toWorkspace = t.deps.events.toWorkspace.bind(t.deps.events);
    t.deps.events.toWorkspace = ((id: number, type: string, data: any, ...rest: any[]) => {
      sent.push({ type, data });
      return (toWorkspace as any)(id, type, data, ...rest);
    }) as typeof t.deps.events.toWorkspace;

    const set = await admin.patch('/workspaces/' + ws, { accent: 'green' });
    assert.equal(set.status, 200, JSON.stringify(set.json));
    assert.equal(set.json.workspace.accent, 'green');
    assert.equal((await admin.get('/workspaces')).json.workspaces[0].accent, 'green');
    const update = sent.find((e) => e.type === 'workspace.updated');
    assert.equal(update?.data.accent, 'green', 'workspace.updated carries the new accent');

    const audit = one<{ changed_fields: string }>(t.db, "SELECT changed_fields FROM audit_log WHERE operation_id = 'updateWorkspace' ORDER BY id DESC LIMIT 1");
    assert.match(audit!.changed_fields, /accent/);
  } finally {
    t.cleanup();
  }
});

test('a member cannot change the accent and an unknown key is refused', async () => {
  const t = makeTestApp();
  try {
    const { admin, workspace } = await setupAdmin(t);
    const { client } = await inviteUser(t, admin, workspace.id, 'm@example.com');
    assert.equal((await client.patch('/workspaces/' + workspace.id, { accent: 'teal' })).status, 403);
    assert.equal((await admin.patch('/workspaces/' + workspace.id, { accent: 'pink' })).status, 400);
    assert.equal((await admin.patch('/workspaces/' + workspace.id, { accent: '#ff0000' })).status, 400);
    assert.equal((await admin.get('/workspaces/' + workspace.id)).json.workspace.accent, 'blue');
  } finally {
    t.cleanup();
  }
});

test('a stored key the server does not know reads as blue', async () => {
  const t = makeTestApp();
  try {
    const { admin, workspace } = await setupAdmin(t);
    run(t.db, "UPDATE workspaces SET accent = 'ultraviolet' WHERE id = ?", workspace.id);
    assert.equal((await admin.get('/workspaces/' + workspace.id)).json.workspace.accent, 'blue');
  } finally {
    t.cleanup();
  }
});

test('new workspaces start with the server default accent', async () => {
  const t = makeTestApp({ defaultAccent: 'teal' });
  try {
    const { admin, workspace } = await setupAdmin(t);
    assert.equal(workspace.accent, 'teal', 'the first workspace, made at setup');
    const made = await admin.post('/workspaces', { name: 'Second' });
    assert.equal(made.status, 201);
    assert.equal(made.json.workspace.accent, 'teal');
    assert.deepEqual(all<{ accent: string }>(t.db, 'SELECT accent FROM workspaces ORDER BY id').map((r) => r.accent), ['teal', 'teal']);
  } finally {
    t.cleanup();
  }
});

test('HIDOKI_DEFAULT_ACCENT takes a palette key and falls back to blue', () => {
  assert.equal(loadConfig({}).defaultAccent, 'blue');
  assert.equal(loadConfig({ HIDOKI_DEFAULT_ACCENT: 'Crimson' }).defaultAccent, 'crimson');
  assert.throws(() => loadConfig({ HIDOKI_DEFAULT_ACCENT: '#00ff00' }), /HIDOKI_DEFAULT_ACCENT must be one of blue, green/);
});
