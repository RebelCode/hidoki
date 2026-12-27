import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { issueCredential } from '../auth/credentials.ts';
import { all, one, run } from '../db/db.ts';
import { sampleDump, writeDump } from '../importers/twist/testdump.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';
import { importRuntime } from './import.ts';

const SECRET = 'tw-secret-token-123';
const real = { ...importRuntime };
let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => {
  Object.assign(importRuntime, real);
  t.cleanup();
});

async function waitFor(client: { get(url: string): Promise<{ json: any }> }, id: number) {
  for (let i = 0; i < 200; i++) {
    const res = await client.get('/import-jobs/' + id);
    if (['done', 'failed', 'incomplete'].includes(res.json.job.status)) return res.json.job;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('import job did not finish');
}

test('admin imports from Twist as a background job with progress', async () => {
  const { admin, workspace: ws } = await setupAdmin(t);
  let seen: { token?: string; cookie?: string } = {};
  importRuntime.exportWorkspace = (async (opts: any) => {
    seen = { token: opts.token, cookie: opts.cookie };
    opts.onProgress?.({ step: 'threads', done: 1, total: 1 });
    writeDump(opts.outDir, sampleDump());
    return {} as any;
  }) as typeof importRuntime.exportWorkspace;

  const res = await admin.post('/workspaces/' + ws.id + '/import/twist', { token: SECRET, cookie: 'session=abc' });
  assert.equal(res.status, 202);
  assert.equal(res.json.job.source, 'twist');
  const job = await waitFor(admin, res.json.job.id);
  assert.equal(job.status, 'done', job.error);
  assert.deepEqual(job.progress.counts.threads, { source: 3, applied: 3, deleted: 0, skipped: 0, total: 3 });
  assert.deepEqual(job.progress.attachments, { local: 1, remote: 1, linkPreviews: 1, downloadFailures: {} });
  assert.deepEqual(seen, { token: SECRET, cookie: 'session=abc' });

  const threads = await admin.get('/channels/700/threads');
  assert.equal(threads.status, 200);
  assert.equal(threads.json.threads.length, 2);
  const thread = (await admin.get('/threads/1000')).json.thread;
  assert.equal((await admin.get(thread.attachments[0].url)).status, 200);
  assert.ok(thread.content.includes('/w/' + ws.id + '/ch/700/t/1000#c2000'));
  const rows = JSON.stringify(all(t.db, 'SELECT * FROM jobs')) + JSON.stringify(all(t.db, 'SELECT * FROM settings'));
  assert.ok(!rows.includes(SECRET));
});

test('an incomplete export finishes as incomplete, not done', async () => {
  const { admin, workspace: ws } = await setupAdmin(t);
  importRuntime.exportWorkspace = (async (opts: any) => {
    const d = sampleDump();
    d.manifest.status = 'partial';
    d.manifest.incomplete = { comments: { 1000: 'partial' } };
    writeDump(opts.outDir, d);
    return {} as any;
  }) as typeof importRuntime.exportWorkspace;
  const res = await admin.post('/workspaces/' + ws.id + '/import/twist', { token: SECRET });
  const job = await waitFor(admin, res.json.job.id);
  assert.equal(job.status, 'incomplete');
  assert.match(job.error, /1 threads have incomplete comments/);
});

test('failures are recorded without leaking the token', async () => {
  const { admin, workspace: ws } = await setupAdmin(t);
  importRuntime.exportWorkspace = (async () => {
    throw new Error('rejected ' + SECRET);
  }) as typeof importRuntime.exportWorkspace;
  const res = await admin.post('/workspaces/' + ws.id + '/import/twist', { token: SECRET });
  const job = await waitFor(admin, res.json.job.id);
  assert.equal(job.status, 'failed');
  assert.equal(job.error, 'rejected [redacted]');
});

test('only admins can start or read imports, one at a time', async () => {
  const { admin, workspace: ws } = await setupAdmin(t);
  const { client: user } = await inviteUser(t, admin, ws.id, 'user@example.com', 'USER');
  let release!: () => void;
  importRuntime.exportWorkspace = (() => new Promise((resolve) => (release = () => resolve({} as any)))) as typeof importRuntime.exportWorkspace;
  importRuntime.loadTwistDump = (async () => ({ workspaceId: ws.id, ownerUserId: null, complete: true, incomplete: [], attachments: {}, counts: {} })) as unknown as typeof importRuntime.loadTwistDump;

  assert.equal((await user.post('/workspaces/' + ws.id + '/import/twist', { token: SECRET })).status, 403);
  assert.equal((await admin.post('/workspaces/' + ws.id + '/import/twist', {})).status, 400);
  const first = await admin.post('/workspaces/' + ws.id + '/import/twist', { token: SECRET });
  assert.equal(first.status, 202);
  const again = await admin.post('/workspaces/' + ws.id + '/import/twist', { token: SECRET });
  assert.equal(again.status, 409);
  assert.equal((await user.get('/import-jobs/' + first.json.job.id)).status, 403);
  assert.equal((await admin.get('/import-jobs/999')).status, 404);
  release();
  assert.equal((await waitFor(admin, first.json.job.id)).status, 'done');
});

test('workspace and DM imports are refused while Twist sync is on for the workspace', async () => {
  const { admin, workspace: ws } = await setupAdmin(t);
  importRuntime.exportWorkspace = (async (opts: any) => {
    writeDump(opts.outDir, sampleDump());
    return {} as any;
  }) as typeof importRuntime.exportWorkspace;
  const first = await admin.post('/workspaces/' + ws.id + '/import/twist', { token: SECRET });
  await waitFor(admin, first.json.job.id);
  run(t.db, 'INSERT INTO twist_sync (workspace_id, enabled, created_at, updated_at) VALUES (?, 1, 0, 0)', ws.id);
  let exported = 0;
  importRuntime.exportWorkspace = (async () => {
    exported++;
    return {} as any;
  }) as typeof importRuntime.exportWorkspace;
  importRuntime.twistIdentity = (async () => ({ workspaceId: 900, userId: 501, email: '' })) as typeof importRuntime.twistIdentity;

  const again = await admin.post('/workspaces/' + ws.id + '/import/twist', { token: SECRET });
  assert.equal(again.status, 409);
  assert.equal(again.json.error.code, 'twist_sync_enabled');
  const dms = await admin.post('/me/import/twist-conversations', { token: SECRET });
  assert.equal(dms.status, 409);
  assert.equal(dms.json.error.code, 'twist_sync_enabled');
  assert.equal(exported, 0);

  run(t.db, 'UPDATE twist_sync SET enabled = 0 WHERE workspace_id = ?', ws.id);
  importRuntime.exportWorkspace = (async (opts: any) => {
    writeDump(opts.outDir, sampleDump());
    return {} as any;
  }) as typeof importRuntime.exportWorkspace;
  const ok = await admin.post('/workspaces/' + ws.id + '/import/twist', { token: SECRET });
  assert.equal(ok.status, 202);
  assert.equal((await waitFor(admin, ok.json.job.id)).status, 'done');
});

test("an import that removes someone ends the apps they connected, closes their sockets and their agents', and says the agents are paused", async () => {
  const { admin, workspace: ws } = await setupAdmin(t);
  let dump = sampleDump();
  importRuntime.exportWorkspace = (async (opts: any) => {
    writeDump(opts.outDir, dump);
    return {} as any;
  }) as typeof importRuntime.exportWorkspace;
  const importNow = async () => waitFor(admin, (await admin.post('/workspaces/' + ws.id + '/import/twist', { token: SECRET })).json.job.id);
  await importNow();
  const { user: bob } = await inviteUser(t, admin, ws.id, 'bob@example.com');
  const agent = (await admin.post(`/workspaces/${ws.id}/agents`, { name: 'Bob bot', ownerId: bob.id })).json.agent;
  assert.equal((await admin.post(`/agents/${agent.id}/credentials`, { name: 'k', scopes: ['threads:read'] })).status, 201);
  const hashes = all<{ h: string }>(t.db, 'SELECT token_hash AS h FROM credentials WHERE user_id = ?', agent.id).map((r) => r.h);
  run(t.db, "INSERT INTO oauth_clients (client_id, kind, workspace_id, name, redirect_uris, created_at) VALUES ('c', 'registered', ?, 'App', '[]', 0)", ws.id);
  const clientId = one<{ id: number }>(t.db, "SELECT id FROM oauth_clients WHERE client_id = 'c'")!.id;
  const grantId = Number(run(t.db, "INSERT INTO oauth_grants (client_id, workspace_id, user_id, actor, scopes, resource, created_at) VALUES (?, ?, ?, ?, 'threads:read', 'api', 0)",
    clientId, ws.id, bob.id, bob.id).lastInsertRowid);
  const app = issueCredential(t.db, { userId: bob.id, kind: 'oat', scopes: ['threads:read'], workspaceId: ws.id, clientId, grantId });
  const appToken = () => one<{ h: string; revoked: number | null }>(t.db, 'SELECT token_hash AS h, revoked_at AS revoked FROM credentials WHERE id = ?', app.id)!;
  hashes.push(appToken().h);
  assert.equal(hashes.length, 2);
  const closed: string[] = [];
  const signedOut: number[] = [];
  const told: any[] = [];
  const { hub, events } = t.deps;
  const [revoke, revokeUser, toWorkspace] = [hub.revoke.bind(hub), hub.revokeUser.bind(hub), events.toWorkspace.bind(events)];
  hub.revokeUser = (id) => (signedOut.push(id), revokeUser(id));
  hub.revoke = ((h: string) => (closed.push(h), revoke(h))) as typeof hub.revoke;
  events.toWorkspace = ((...a: Parameters<typeof toWorkspace>) => (told.push(a), toWorkspace(...a))) as typeof events.toWorkspace;
  dump = sampleDump();
  dump.users.find((u) => u.id === 502)!.removed = true;
  assert.equal((await importNow()).status, 'done');
  assert.deepEqual(closed.sort(), hashes.sort());
  assert.deepEqual(signedOut, [bob.id]);
  assert.notEqual(appToken().revoked, null);
  assert.notEqual(one<{ r: number | null }>(t.db, 'SELECT revoked_at AS r FROM oauth_grants WHERE id = ?', grantId)!.r, null);
  const [update] = told.filter((a) => a[1] === 'agent.updated');
  assert.deepEqual([update?.[2].agent.id, update?.[2].agent.status, update?.[2].agent.ownerId], [agent.id, 'paused', null]);
});
