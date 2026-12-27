import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { now, one, openDb, run, type DB } from '../../db/db.ts';
import { migrate } from '../../db/migrate.ts';
import { getRun, runJsonFor } from '../../services/dispatch.ts';
import { loadTwistDump } from './load.ts';
import { sampleDump, writeDump } from './testdump.ts';

let db: DB;
let root: string;
const load = (dump: ReturnType<typeof sampleDump>, extra: Record<string, unknown> = {}) => {
  const dumpDir = mkdtempSync(path.join(root, 'dump-'));
  writeDump(dumpDir, dump);
  return loadTwistDump(db, { dumpDir, dataDir: path.join(root, 'data'), publicUrl: 'https://chat.example.com', ...extra } as any) as Promise<any>;
};
const local = (ws: number, kind: string, src: number) =>
  one<{ local_id: number }>(db, 'SELECT local_id FROM import_id_map WHERE kind = ? AND workspace_id = ? AND source_id = ?', kind, ws, src)!.local_id;

beforeEach(() => {
  db = openDb(':memory:');
  migrate(db);
  root = mkdtempSync(path.join(tmpdir(), 'twist-run-channel-'));
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

test('re-importing a thread into another channel moves its runs, so the new channel policy redacts them', async () => {
  const first = await load(sampleDump());
  const ws = first.workspaceId as number;
  const thread = local(ws, 'thread', 1002);
  const priv = local(ws, 'channel', 701);
  const pub = local(ws, 'channel', 700);
  const bob = local(ws, 'user', 502);
  const agent = local(ws, 'user', 504);
  assert.equal(one<any>(db, 'SELECT channel_id FROM threads WHERE id = ?', thread).channel_id, priv, 'control: starts in the private channel');
  run(db, `INSERT INTO runs (agent_id, workspace_id, trigger, trigger_key, source_type, source_id, thread_id, channel_id, status, status_text, chain_depth, created_at, updated_at)
    VALUES (?, ?, 'mention', 'seed:1', 'thread', ?, ?, ?, 'working', 'SECRET: acquisition memo', 0, ?, ?)`, agent, ws, thread, thread, priv, now(), now());
  run(db, "INSERT INTO approval_policies (workspace_id, kind, channel_id, created_at) VALUES (?, 'agent_post', ?, ?)", ws, pub, now());

  const moved = sampleDump();
  const t = moved.threads[701]!.splice(0);
  for (const th of t) th.channel_id = 700;
  moved.threads[700]!.push(...t);
  for (const c of moved.comments[1002] ?? []) c.channel_id = 700;
  await load(moved, { workspaceId: ws });

  assert.equal(one<any>(db, 'SELECT channel_id FROM threads WHERE id = ?', thread).channel_id, pub, 'control: the import moved the thread');
  const r = getRun(db, one<any>(db, 'SELECT id FROM runs WHERE thread_id = ?', thread).id)!;
  assert.equal(r.channel_id, pub, 'the run moved with it');
  const shown = runJsonFor(db, r, bob)!;
  assert.equal(shown.status, 'working');
  assert.equal(shown.statusText, '');
  assert.equal(shown.plan, null);

  run(db, 'UPDATE runs SET channel_id = ? WHERE id = ?', priv, r.id);
  assert.equal(runJsonFor(db, getRun(db, r.id)!, bob)!.statusText, '', 'a stale channel on the run row does not matter');
});
