import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { issueCredential } from '../auth/credentials.ts';
import { all, now, one, openDb, run, setSetting, tx } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { sampleDump, writeDump } from '../importers/twist/testdump.ts';
import { startServer } from '../server.ts';
import { exportWorkerUsed } from '../services/export-job.ts';
import { insertJob, installJobs, pruneResults } from '../services/jobs.ts';
import { inviteUser, makeTestApp, setupAdmin, testConfig } from '../testing.ts';
import { CURRENT_VERSION, VERSION_HEADER } from '../api/versions.ts';
import { importRuntime } from './import.ts';

const real = { ...importRuntime };
let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => {
  Object.assign(importRuntime, real);
  t.cleanup();
});

type App = { request(input: string, init?: RequestInit): Response | Promise<Response> };

async function call(app: App, method: string, url: string, bearer: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await app.request('/api/v1' + url, {
    method,
    headers: { authorization: `Bearer ${bearer}`, 'x-requested-with': 'hidoki', ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const type = res.headers.get('content-type') ?? '';
  const bytes = Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, bytes, json: type.includes('json') ? JSON.parse(bytes.toString()) : null };
}

async function settled(app: App, bearer: string, id: number) {
  for (let i = 0; i < 300; i++) {
    const res = await call(app, 'GET', `/jobs/${id}`, bearer);
    if (!['queued', 'running'].includes(res.json.status)) return res.json;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('job did not finish');
}

async function world() {
  const { admin, workspace, token } = await setupAdmin(t);
  const { user: member } = await inviteUser(t, admin, workspace.id, 'member@example.com', 'USER');
  const { user: other } = await inviteUser(t, admin, workspace.id, 'other@example.com', 'ADMIN');
  const ws = workspace.id as number;
  const adminId = one<{ id: number }>(t.db, "SELECT id FROM users WHERE email = 'admin@example.com'")!.id;
  const mint = (userId: number, scopes: string[], channelIds?: number[]) =>
    issueCredential(t.db, { userId, kind: 'pat', scopes: scopes as any, ...(channelIds ? { channelIds } : {}) }).token;
  return { admin, ws, session: token as string, adminId, memberId: member.id as number, otherId: other.id as number, mint };
}

test('an export runs as a job: 202 with Location, progress to done, and the zip from /result', async () => {
  const w = await world();
  const res = await call(t.app, 'POST', `/workspaces/${w.ws}/exports`, w.session);
  assert.equal(res.status, 202);
  assert.equal(res.headers.get('location'), `/api/v1/jobs/${res.json.id}`);
  assert.equal(res.json.object, 'job');
  assert.equal(res.json.kind, 'export');
  assert.ok(['queued', 'running'].includes(res.json.status));
  assert.equal(res.json.result, null);

  const job = await settled(t.app, w.session, res.json.id);
  assert.equal(job.status, 'done', job.error);
  assert.ok(job.progress.counts.channels >= 1, JSON.stringify(job.progress));
  assert.equal(job.result.url, `/api/v1/jobs/${job.id}/result`);
  assert.match(job.result.filename, /^[a-z]+-workspace-\d+-\d{4}-\d{2}-\d{2}\.zip$/);
  assert.ok(job.result.expiresAt > now());

  const zip = await call(t.app, 'GET', `/jobs/${job.id}/result`, w.session);
  assert.equal(zip.status, 200);
  assert.equal(zip.headers.get('content-type'), 'application/zip');
  assert.equal(zip.bytes.length, job.result.size);
  assert.equal(zip.bytes.subarray(0, 2).toString(), 'PK');
  assert.ok(zip.bytes.includes(Buffer.from('manifest.json')));

  // job.updated reaches the creator's feed and nobody else's.
  const types = (rows: any[]) => rows.map((e) => e.type);
  const mine = all<{ type: string; audience: string }>(t.db, "SELECT type, audience FROM events WHERE type = 'job.updated'");
  assert.ok(mine.length >= 2, `job.updated rows: ${mine.length}`);
  assert.ok(mine.every((e) => JSON.parse(e.audience).users?.join() === String(w.adminId)));
  const feed = await call(t.app, 'GET', `/workspaces/${w.ws}/events?after=c_AAAAAAAAAAA&types=job.updated`, w.session);
  assert.ok(types(feed.json.data).includes('job.updated'));
  const last = feed.json.data.at(-1);
  assert.equal(last.data.object.object, 'job');
  assert.equal(last.data.object.status, 'done', 'the feed projects the job as it is now');
  const otherFeed = await call(t.app, 'GET', `/workspaces/${w.ws}/events?after=c_AAAAAAAAAAA&types=job.updated`, w.mint(w.otherId, ['events:read']));
  assert.deepEqual(otherFeed.json.data, []);

  // A second export may start once the first is done; two at once may not.
  const again = await call(t.app, 'POST', `/workspaces/${w.ws}/exports`, w.session);
  assert.equal(again.status, 202);
  const third = await call(t.app, 'POST', `/workspaces/${w.ws}/exports`, w.session);
  assert.equal(third.status, 409);
  assert.equal(third.json.code, 'export_running');
  await settled(t.app, w.session, again.json.id);
});

test('who may read, cancel and download a job', async () => {
  const w = await world();
  const id = (await call(t.app, 'POST', `/workspaces/${w.ws}/exports`, w.session)).json.id;
  await settled(t.app, w.session, id);
  const member = w.mint(w.memberId, ['export:admin']);
  const otherAdmin = w.mint(w.otherId, ['export:admin']);
  assert.equal((await call(t.app, 'POST', `/workspaces/${w.ws}/exports`, member)).status, 403, 'members cannot export');
  assert.equal((await call(t.app, 'GET', `/jobs/${id}`, member)).status, 404, 'a member sees no one else\'s job');
  assert.equal((await call(t.app, 'GET', `/jobs/${id}`, otherAdmin)).status, 200, 'another admin sees its status');
  assert.equal((await call(t.app, 'GET', `/jobs/${id}/result`, otherAdmin)).status, 404, 'the zip is the creator\'s view, so only theirs');
  assert.equal((await call(t.app, 'GET', `/jobs/${id}/result`, w.mint(w.adminId, ['events:read']))).status, 403, 'the result needs export:admin');
  assert.equal((await call(t.app, 'GET', `/jobs/${id}/result`, w.mint(w.adminId, ['export:admin'], [1]))).status, 403, 'never to a channel-limited credential');
  assert.equal((await call(t.app, 'GET', `/jobs/${id}/result`, w.mint(w.adminId, ['export:admin']))).status, 200);
  assert.equal((await call(t.app, 'POST', `/jobs/${id}/cancel`, w.session)).status, 409, 'a finished job cannot be cancelled');
  assert.equal((await call(t.app, 'GET', '/jobs/999999', w.session)).status, 404);

  run(t.db, "UPDATE workspace_users SET role = 'USER' WHERE workspace_id = ? AND user_id = ?", w.ws, w.adminId);
  assert.equal((await call(t.app, 'GET', `/jobs/${id}/result`, w.session)).status, 403, 'a creator who is no longer an admin cannot download');
});

test('an expired result is removed and answers 404; a restart fails jobs it cut short', async () => {
  const w = await world();
  const id = (await call(t.app, 'POST', `/workspaces/${w.ws}/exports`, w.session)).json.id;
  await settled(t.app, w.session, id);
  const rel = one<{ result_path: string }>(t.db, 'SELECT result_path FROM jobs WHERE id = ?', id)!.result_path;
  assert.ok(existsSync(path.join(t.config.dataDir, rel)));
  run(t.db, 'UPDATE jobs SET expires_at = ? WHERE id = ?', now() - 1, id);
  assert.equal(await pruneResults(t.deps), 1);
  assert.ok(!existsSync(path.join(t.config.dataDir, rel)));
  assert.equal((await call(t.app, 'GET', `/jobs/${id}/result`, w.session)).status, 404);

  const stuck = tx(t.db, () => insertJob(t.db, { kind: 'export', workspaceId: w.ws, userId: w.adminId }));
  run(t.db, "UPDATE jobs SET status = 'running' WHERE id = ?", stuck);
  installJobs(t.deps);
  const job = (await call(t.app, 'GET', `/jobs/${stuck}`, w.session)).json;
  assert.equal(job.status, 'failed');
  assert.equal(job.error, 'Interrupted by a server restart');
});

test('a Twist import started through the registry is a job: Location, the job shape, and cancel while it downloads', async () => {
  const w = await world();
  const SECRET = 'twist-' + 'x'.repeat(24);
  let release!: () => void;
  let loaded = 0;
  importRuntime.exportWorkspace = (async (opts: any) => {
    await new Promise<void>((r) => (release = r));
    opts.onProgress?.({ step: 'threads', done: 1, total: 2 });
    writeDump(opts.outDir, sampleDump());
    return {} as any;
  }) as typeof importRuntime.exportWorkspace;
  importRuntime.loadTwistDump = (async (...args: Parameters<typeof importRuntime.loadTwistDump>) => {
    loaded++;
    return real.loadTwistDump(...args);
  }) as typeof importRuntime.loadTwistDump;

  const res = await call(t.app, 'POST', `/workspaces/${w.ws}/import/twist`, w.session, { token: SECRET }, { [VERSION_HEADER]: CURRENT_VERSION });
  assert.equal(res.status, 202);
  assert.equal(res.headers.get('location'), `/api/v1/jobs/${res.json.id}`);
  assert.equal(res.json.object, 'job');
  assert.equal(res.json.kind, 'import.twist');
  assert.equal(res.json.status, 'running');

  const alias = await call(t.app, 'GET', `/import-jobs/${res.json.id}`, w.session);
  assert.equal(alias.status, 200);
  assert.equal(alias.json.job.source, 'twist', 'the alias keeps the import shape');

  const cancel = await call(t.app, 'POST', `/jobs/${res.json.id}/cancel`, w.session);
  assert.equal(cancel.status, 202);
  assert.ok(cancel.json.cancelRequestedAt);
  release();
  const job = await settled(t.app, w.session, res.json.id);
  assert.equal(job.status, 'cancelled');
  assert.equal(loaded, 0, 'a cancelled import never loads');
  assert.ok(!JSON.stringify(all(t.db, 'SELECT * FROM jobs')).includes(SECRET), 'the token is never stored');

  // The legacy shape, for the shipped clients that send no version header.
  importRuntime.exportWorkspace = (async (opts: any) => {
    writeDump(opts.outDir, sampleDump());
    return {} as any;
  }) as typeof importRuntime.exportWorkspace;
  const legacy = await w.admin.post(`/workspaces/${w.ws}/import/twist`, { token: SECRET });
  assert.equal(legacy.status, 202);
  assert.equal(legacy.json.job.source, 'twist');
  assert.equal((await settled(t.app, w.session, legacy.json.job.id)).status, 'done');
});

test('a DM import refused before it starts leaves no job behind', async () => {
  const w = await world();
  run(t.db, "INSERT INTO import_id_map (source, workspace_id, kind, source_id, local_id, created, origin) VALUES ('twist', ?, 'workspace', 900, ?, 0, 'twist')", w.ws, w.ws);
  run(t.db, "INSERT INTO import_id_map (source, workspace_id, kind, source_id, local_id, created, origin) VALUES ('twist', ?, 'user', 501, ?, 0, 'twist')", w.ws, w.otherId);
  importRuntime.twistIdentity = (async () => ({ workspaceId: 900, userId: 501, email: '' })) as typeof importRuntime.twistIdentity;
  let exported = 0;
  importRuntime.exportConversations = (async () => {
    exported++;
    return { complete: true };
  }) as unknown as typeof importRuntime.exportConversations;
  const res = await call(t.app, 'POST', '/me/import/twist-conversations', w.session, { token: 'someone-elses' });
  assert.equal(res.status, 403);
  assert.equal(one<{ n: number }>(t.db, "SELECT count(*) AS n FROM jobs WHERE kind = 'import.twist_conversations'")!.n, 0);
  assert.equal(exported, 0);
});

test('scoped credentials cannot start imports, and channel-limited ones never reach a job', async () => {
  const w = await world();
  importRuntime.exportWorkspace = (async (opts: any) => {
    writeDump(opts.outDir, sampleDump());
    return {} as any;
  }) as typeof importRuntime.exportWorkspace;
  importRuntime.twistIdentity = (async () => {
    throw new Error('Twist must not be called');
  }) as typeof importRuntime.twistIdentity;
  const every = ['members:admin', 'messages:write', 'export:admin', 'events:read'];
  const scoped = w.mint(w.adminId, every);
  const fenced = w.mint(w.adminId, every, [1]);
  for (const token of [scoped, fenced]) {
    const ws = await call(t.app, 'POST', `/workspaces/${w.ws}/import/twist`, token, { token: 'twist' });
    assert.equal(ws.status, 403, 'workspace import: sessions and legacy tokens only');
    const dm = await call(t.app, 'POST', '/me/import/twist-conversations', token, { token: 'twist' });
    assert.equal(dm.status, 403, 'DM import: sessions and legacy tokens only');
  }
  assert.equal(one<{ n: number }>(t.db, "SELECT count(*) AS n FROM jobs WHERE kind LIKE 'import.%'")!.n, 0);

  const exportId = (await call(t.app, 'POST', `/workspaces/${w.ws}/exports`, w.session)).json.id;
  await settled(t.app, w.session, exportId);
  const importId = (await call(t.app, 'POST', `/workspaces/${w.ws}/import/twist`, w.session, { token: 'twist' })).json.job.id;
  await settled(t.app, w.session, importId);
  const queued = tx(t.db, () => insertJob(t.db, { kind: 'export', workspaceId: w.ws, userId: w.adminId }));
  for (const id of [exportId, importId]) {
    assert.equal((await call(t.app, 'GET', `/jobs/${id}`, fenced)).status, 403, `status of job ${id}`);
    assert.equal((await call(t.app, 'GET', `/jobs/${id}`, scoped)).status, 200, `an unfenced credential reads job ${id}`);
  }
  assert.equal((await call(t.app, 'GET', `/jobs/${exportId}/result`, fenced)).status, 403);
  assert.equal((await call(t.app, 'POST', `/jobs/${queued}/cancel`, fenced)).status, 403);
  assert.equal((await call(t.app, 'GET', `/jobs/${queued}`, w.session)).json.status, 'queued', 'the refused cancel changed nothing');
});

test('a queued job with no worker in this process is cancelled at once', async () => {
  const w = await world();
  const id = tx(t.db, () => insertJob(t.db, { kind: 'export', workspaceId: w.ws, userId: w.adminId }));
  const res = await call(t.app, 'POST', `/jobs/${id}/cancel`, w.session);
  assert.equal(res.status, 202);
  assert.equal(res.json.status, 'cancelled');
  assert.equal((await call(t.app, 'POST', `/jobs/${id}/cancel`, w.mint(w.memberId, ['export:admin']))).status, 404);
});

test('migration 55 carries import jobs across with their ids, and reruns cleanly', () => {
  const db = openDb(':memory:');
  migrate(db);
  run(db, "INSERT INTO import_jobs (id, workspace_id, source, status, progress, created_by, created_at, finished_at) VALUES (7, 1, 'twist', 'done', ?, 3, 100, 200)",
    JSON.stringify({ scope: 'conversations' }));
  run(db, "INSERT INTO import_jobs (id, workspace_id, source, status, progress, created_by, created_at) VALUES (8, 1, 'twist', 'failed', '{}', 3, 100)");
  for (let i = 0; i < 2; i++) {
    run(db, 'DELETE FROM schema_migrations WHERE version >= 55');
    setSetting(db, 'schema_version', '54');
    migrate(db);
  }
  const rows = all<{ id: number; kind: string; status: string; finished_at: number | null }>(db, 'SELECT id, kind, status, finished_at FROM jobs ORDER BY id').map((r) => ({ ...r }));
  assert.deepEqual(rows, [
    { id: 7, kind: 'import.twist_conversations', status: 'done', finished_at: 200 },
    { id: 8, kind: 'import.twist', status: 'failed', finished_at: null },
  ]);
  db.close();
});

test('on a file database the export runs in a worker thread with its own connection', async () => {
  const config = testConfig({ port: 0 });
  const srv = await startServer(config, { hostname: '127.0.0.1' });
  try {
    const base = `http://127.0.0.1:${srv.port}`;
    const app: App = { request: (url, init) => fetch(base + url, init) };
    const setup = await fetch(base + '/api/v1/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-requested-with': 'hidoki' },
      body: JSON.stringify({ setupCode: config.setupCode, name: 'Ada', email: 'admin@example.com', password: 'correct horse', workspaceName: 'Acme' }),
    }).then((r) => r.json()) as { token: string; workspace: { id: number } };
    const before = exportWorkerUsed;
    const res = await call(app, 'POST', `/workspaces/${setup.workspace.id}/exports`, setup.token);
    assert.equal(res.status, 202);
    const job = await settled(app, setup.token, res.json.id);
    assert.equal(job.status, 'done', job.error);
    assert.equal(exportWorkerUsed, before + 1, 'the worker ran it');
    const zip = await call(app, 'GET', `/jobs/${job.id}/result`, setup.token);
    assert.equal(zip.status, 200);
    assert.equal(zip.bytes.subarray(0, 2).toString(), 'PK');
    assert.equal(zip.bytes.length, job.result.size);
  } finally {
    await srv.close();
    rmSync(config.dataDir, { recursive: true, force: true });
  }
});
