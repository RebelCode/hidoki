import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { now, one, run } from '../../db/db.ts';
import { migrate } from '../../db/migrate.ts';
import { exportConversations } from '../../importers/twist/export-conversations.ts';
import { loadTwistDump } from '../../importers/twist/load.ts';
import { routeFetch, syncPair } from './testkit.ts';
import { updateSync } from './store.ts';

type Pair = Awaited<ReturnType<typeof syncPair>>;

const DAY = 86400;
const lastActive = (p: Pair, id: number) => one<{ t: number }>(p.a.db, 'SELECT last_active_at AS t FROM conversations WHERE id = ?', id)!.t;
const localConv = (p: Pair, twistId: number) =>
  one<{ local_id: number }>(p.a.db, "SELECT local_id FROM import_id_map WHERE source = 'twist' AND kind = 'conversation' AND source_id = ?", twistId)?.local_id;

// A DM in Twist whose last message is months old, while Twist's own last_active_ts for it is recent.
async function oldDm(p: Pair) {
  const conv = (await p.B.admin.post(`/workspaces/${p.B.workspace.id}/conversations`, { userIds: [p.benB.user.id] })).json.conversation;
  for (const content of ['See you in June', 'Bye for now']) await p.B.admin.post(`/conversations/${conv.id}/messages`, { content });
  const old = now() - 190 * DAY;
  run(p.b.db, 'UPDATE conversation_messages SET posted_at = ? + obj_index WHERE conversation_id = ?', old, conv.id);
  run(p.b.db, 'UPDATE conversations SET created_at = ?, last_active_at = ? WHERE id = ?', old - 60, now() - 30, conv.id);
  const newest = one<{ t: number }>(p.b.db, 'SELECT max(posted_at) AS t FROM conversation_messages WHERE conversation_id = ?', conv.id)!.t;
  return { id: conv.id as number, newest };
}

async function importDms(p: Pair) {
  updateSync(p.a.db, p.ws, { enabled: 0 });
  const dir = mkdtempSync(path.join(tmpdir(), 'hidoki-last-active-'));
  try {
    const exported = await exportConversations({ token: p.B.token, workspaceId: p.B.workspace.id, outDir: dir, fetch: routeFetch({ 'api.twist.com': p.b.app }) });
    assert.equal(exported.complete, true);
    const r = await loadTwistDump(p.a.db, { dumpDir: dir, dataDir: p.a.config.dataDir, publicUrl: p.a.config.publicUrl, workspaceId: p.ws });
    assert.equal(r.complete, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    updateSync(p.a.db, p.ws, { enabled: 1 });
  }
}

test('a DM brought over by sync is last active when its newest message was posted, not when it was pulled', async () => {
  const p = await syncPair();
  const dm = await oldDm(p);
  assert.equal((await p.cycle()).ok, true);
  const local = localConv(p, dm.id);
  assert.ok(local, 'control: the DM was pulled');
  assert.equal(one<{ n: number }>(p.a.db, 'SELECT count(*) AS n FROM conversation_messages WHERE conversation_id = ?', local!)!.n, 2, 'control: both messages arrived');
  assert.equal(lastActive(p, local!), dm.newest);
  p.cleanup();
});

test('pulling an older Twist message never moves a conversation behind a newer local message', async () => {
  const p = await syncPair();
  const dm = await oldDm(p);
  assert.equal((await p.cycle()).ok, true);
  const local = localConv(p, dm.id)!;
  assert.equal((await p.A.admin.post(`/conversations/${local}/messages`, { content: 'Back from holiday' })).status, 201);
  const posted = lastActive(p, local);
  assert.ok(posted > dm.newest + 100 * DAY, 'control: the local post moved it forward');
  const late = (await p.benB.client.post(`/conversations/${dm.id}/messages`, { content: 'Sent from a plane' })).json.message.id;
  run(p.b.db, 'UPDATE conversation_messages SET posted_at = ? WHERE id = ?', dm.newest + DAY, late);
  assert.equal((await p.cycle()).ok, true);
  assert.ok(one(p.a.db, "SELECT 1 FROM import_id_map WHERE source = 'twist' AND kind = 'message' AND source_id = ?", late), 'control: the late message arrived');
  assert.equal(lastActive(p, local), posted);
  p.cleanup();
});

test('the DM import sets last activity from the newest message, and a re-import repairs a conversation stamped with the import time', async () => {
  const p = await syncPair();
  const dm = await oldDm(p);
  await importDms(p);
  const local = localConv(p, dm.id);
  assert.ok(local, 'control: the DM was imported');
  assert.equal(lastActive(p, local!), dm.newest, 'a first import');
  run(p.a.db, 'UPDATE conversations SET last_active_at = ? WHERE id = ?', now(), local!);
  await importDms(p);
  assert.equal(lastActive(p, local!), dm.newest, 'a re-import');
  p.cleanup();
});

test('migration 88 settles imported conversations from their messages, leaves the rest, and reruns cleanly', async () => {
  const p = await syncPair();
  const dm = await oldDm(p);
  assert.equal((await p.cycle()).ok, true);
  const imported = localConv(p, dm.id)!;
  const own = (await p.A.admin.post(`/workspaces/${p.ws}/conversations`, { userIds: [p.catA.user.id] })).json.conversation.id as number;
  const bumped = now() + 5;
  run(p.a.db, 'UPDATE conversations SET last_active_at = ? WHERE id IN (?, ?)', bumped, imported, own);
  run(p.a.db, 'DELETE FROM schema_migrations WHERE version = 88');
  assert.deepEqual(migrate(p.a.db).applied, [88]);
  assert.equal(lastActive(p, imported), dm.newest, 'the imported DM is back at its last message');
  assert.equal(lastActive(p, own), bumped, 'a conversation started here is left alone');
  run(p.a.db, 'DELETE FROM schema_migrations WHERE version = 88');
  assert.deepEqual(migrate(p.a.db).applied, [88]);
  assert.equal(lastActive(p, imported), dm.newest, 'rerun');
  p.cleanup();
});
