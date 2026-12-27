import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { one, openDb, tx, type DB } from '../../db/db.ts';
import { migrate } from '../../db/migrate.ts';
import { insertUser } from '../../services/users.ts';
import { createWorkspace } from '../../services/workspaces.ts';
import { importTwistCommand } from './command.ts';
import { exportWorkspace } from './export.ts';
import { sampleDump } from './testdump.ts';
import { fakeTwist, noDownloads } from './testtwist.ts';

let root: string;
const saved = { fetch: globalThis.fetch, dataDir: process.env.HIDOKI_DATA_DIR, token: process.env.TWIST_TEST_TOKEN, log: console.log, error: console.error };
beforeEach(() => (root = mkdtempSync(path.join(tmpdir(), 'twist-members-'))));
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  globalThis.fetch = saved.fetch;
  console.log = saved.log;
  console.error = saved.error;
  for (const [k, v] of [['HIDOKI_DATA_DIR', saved.dataDir], ['TWIST_TEST_TOKEN', saved.token]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

// A small workspace with nothing to download, so no test reaches past the fake.
function small() {
  const d = sampleDump();
  for (const o of [d.workspace, ...d.users]) delete o.avatar_urls;
  d.threads = {};
  d.comments = {};
  d.conversations = [];
  d.messages = {};
  return d;
}
const out = () => path.join(root, 'out');
const read = (name: string) => JSON.parse(readFileSync(path.join(out(), name), 'utf8'));
const run1 = (fetch: typeof globalThis.fetch) =>
  exportWorkspace({ token: 'test', outDir: out(), fetch, baseDelayMs: 1, downloadOptions: noDownloads });

test('a rerun into the same directory reads the member list again, and nothing else it already has', async () => {
  const d = small();
  const twist = fakeTwist(d, { me: 501 });
  await run1(twist.fetch);
  assert.equal(read('users.json').find((u: any) => u.id === 502).removed, false);
  d.users.find((u) => u.id === 502)!.removed = true;
  twist.calls.length = 0;
  const m = await run1(twist.fetch);
  assert.equal(read('users.json').find((u: any) => u.id === 502).removed, true);
  assert.equal(m.steps.users!.status, 'done');
  assert.ok(!twist.calls.some((c) => c.startsWith('channels/get')), twist.calls.join());
});

test('the export records whether it read all of the current members', async () => {
  const d = small();
  const twist = fakeTwist(d, { me: 501 });
  const noRemoved = (async (input: any, init?: RequestInit) =>
    /workspace_users\/get.*archived=true/.test(String(input)) ? new Response('no', { status: 400 }) : twist.fetch(input, init)) as typeof fetch;
  const state = (m: any) => [m.steps.users.status, m.steps.users.currentComplete];
  assert.deepEqual(state(await run1(twist.fetch)), ['done', true]);
  assert.deepEqual(state(await run1(noRemoved)), ['partial', true]);
  assert.deepEqual(read('manifest.json').steps.users.currentComplete, true);
  d.users = d.users.filter((u) => u.id !== 501);
  assert.deepEqual(state(await run1(twist.fetch)), ['partial', false], "a list without the token's own account");
});

test('import-twist takes --refresh, and rereads members with or without it', async () => {
  const db: DB = openDb(':memory:');
  try {
    migrate(db);
    const owner = tx(db, () => insertUser(db, { email: 'owner@example.com', name: 'Owner', passwordHash: null }));
    const ws = createWorkspace(db, 'Here', owner);
    const d = small();
    globalThis.fetch = fakeTwist(d, { me: 501 }).fetch;
    process.env.HIDOKI_DATA_DIR = path.join(root, 'data');
    process.env.TWIST_TEST_TOKEN = 'test';
    console.log = console.error = () => {};
    const cli = (...more: string[]) => importTwistCommand.run(db, ['--workspace', String(ws), '--out', out(), '--token-env', 'TWIST_TEST_TOKEN', ...more]);
    const status = () => one<{ s: string }>(db, "SELECT twist_status AS s FROM workspace_users wu JOIN import_id_map m ON m.local_id = wu.user_id AND m.kind = 'user' WHERE m.source_id = 502")!.s;
    const channel = () => one<{ name: string }>(db, "SELECT c.name FROM channels c JOIN import_id_map m ON m.local_id = c.id AND m.kind = 'channel' WHERE m.source_id = 700")!.name;
    await cli();
    assert.deepEqual([status(), channel()], ['current', 'General']);
    d.users.find((u) => u.id === 502)!.removed = true;
    d.channels.find((c) => c.id === 700)!.name = 'Renamed';
    await cli();
    assert.deepEqual([status(), channel()], ['removed', 'General']);
    await cli('--refresh');
    assert.equal(channel(), 'Renamed');
    await assert.rejects(cli('--refresh', '--dump', out()), /--refresh/);
    assert.match(importTwistCommand.usage, /--refresh/);
  } finally {
    db.close();
  }
});
