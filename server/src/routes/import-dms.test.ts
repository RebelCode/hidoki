import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { hashPassword } from '../auth/crypto.ts';
import { one, run } from '../db/db.ts';
import { sampleDump, writeDump } from '../importers/twist/testdump.ts';
import { makeTestApp, setupAdmin, type Client } from '../testing.ts';
import { importRuntime } from './import.ts';

const real = { ...importRuntime };
let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => {
  Object.assign(importRuntime, real);
  t.cleanup();
});

async function waitFor(client: Client, id: number) {
  for (let i = 0; i < 200; i++) {
    const res = await client.get('/import-jobs/' + id);
    if (['done', 'failed', 'incomplete'].includes(res.json.job?.status)) return res.json.job;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('import job did not finish');
}

function writeDmDump(dir: string, ownerTwistId: number) {
  const d = sampleDump();
  const w = (rel: string, data: unknown) => {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), JSON.stringify(data));
  };
  const group = { ...d.conversations[0]!, id: 3002, title: 'Launch crew', private: false, user_ids: [501, 502, 504], last_obj_index: 1 };
  w('manifest.json', { version: 1, scope: 'conversations', status: 'complete', sourceWorkspaceId: 900, exportedByUserId: ownerTwistId,
    steps: { conversations: { status: 'done' }, messages: { status: 'done' } }, incomplete: { messages: {} }, files: { failures: {} } });
  w('workspace.json', d.workspace);
  w('conversations.json', [d.conversations[0], group]);
  w('messages/3000.json', d.messages[3000]);
  w('messages/3002.json', [
    { ...d.messages[3000]![0]!, id: 4200, conversation_id: 3002, obj_index: 0, content: 'Kickoff with [Bob Builder](twist-mention://502)' },
    { ...d.messages[3000]![1]!, id: 4201, conversation_id: 3002, obj_index: 1, creator: 502, content: 'On it' },
  ]);
  w('inbox.json', { userId: ownerTwistId, unreadConversations: ownerTwistId === 502 ? [{ conversation_id: 3002, obj_index: 1 }] : [] });
}

async function importedWorkspace() {
  const { admin, workspace: ws } = await setupAdmin(t);
  importRuntime.exportWorkspace = (async (opts: any) => {
    writeDump(opts.outDir, sampleDump());
    return {} as any;
  }) as typeof importRuntime.exportWorkspace;
  const res = await admin.post('/workspaces/' + ws.id + '/import/twist', { token: 'admin-token' });
  assert.equal((await waitFor(admin, res.json.job.id)).status, 'done');
  const bobId = one<{ id: number }>(t.db, "SELECT id FROM users WHERE claim_email = 'bob@example.com'")!.id;
  run(t.db, 'UPDATE users SET email = claim_email, claim_email = NULL, password_hash = ?, pending = 0 WHERE id = ?', await hashPassword('bob secret pass'), bobId);
  const bob = t.client();
  assert.equal((await bob.post('/auth/login', { email: 'bob@example.com', password: 'bob secret pass' })).status, 200);
  let who = 0;
  importRuntime.twistIdentity = (async () => ({ workspaceId: 900, userId: who, email: '' })) as typeof importRuntime.twistIdentity;
  importRuntime.exportConversations = (async (opts: any) => {
    writeDmDump(opts.outDir, who);
    return { complete: true };
  }) as typeof importRuntime.exportConversations;
  return { admin, bob, ws, bobId, as: (twistUserId: number) => (who = twistUserId) };
}

test('a token belonging to someone else is rejected', async () => {
  const { bob, as } = await importedWorkspace();
  as(501);
  const res = await bob.post('/me/import/twist-conversations', { token: 'adas-token' });
  assert.equal(res.status, 403);
  assert.equal(one<{ n: number }>(t.db, "SELECT count(*) AS n FROM jobs WHERE created_by != 1")!.n, 0);
});

test('a token for a workspace nobody imported, or one Twist rejects, is refused', async () => {
  const { bob } = await importedWorkspace();
  importRuntime.twistIdentity = (async () => ({ workspaceId: 12345, userId: 502, email: '' })) as typeof importRuntime.twistIdentity;
  assert.equal((await bob.post('/me/import/twist-conversations', { token: 'x' })).status, 409);
  importRuntime.twistIdentity = (async () => {
    throw new Error('Twist API users/get_session_user failed with HTTP 401 for bad-token');
  }) as typeof importRuntime.twistIdentity;
  const res = await bob.post('/me/import/twist-conversations', { token: 'bad-token' });
  assert.equal(res.status, 400);
  assert.ok(!JSON.stringify(res.json).includes('bad-token'));
});

test('two members importing the same group DM converge on one conversation', async () => {
  const { admin, bob, ws, bobId, as } = await importedWorkspace();
  as(502);
  const first = await bob.post('/me/import/twist-conversations', { token: 'bobs-token' });
  assert.equal(first.status, 202);
  const job = await waitFor(bob, first.json.job.id);
  assert.equal(job.status, 'done', job.error);
  assert.equal(job.progress.scope, 'conversations');
  assert.equal(job.progress.counts.messages.applied, 4);
  assert.equal((await bob.get('/import-jobs/' + first.json.job.id)).status, 200);

  as(501);
  const second = await admin.post('/me/import/twist-conversations', { token: 'adas-token' });
  assert.equal((await waitFor(admin, second.json.job.id)).status, 'done');

  const local = one<{ local_id: number }>(t.db, "SELECT local_id FROM import_id_map WHERE kind = 'conversation' AND source_id = 3002")!.local_id;
  assert.equal(one<{ n: number }>(t.db, "SELECT count(*) AS n FROM conversations WHERE title = 'Launch crew'")!.n, 1);
  assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM conversation_messages WHERE conversation_id = ?', local)!.n, 2);
  assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM conversation_users WHERE conversation_id = ?', local)!.n, 3);
  assert.equal(one<{ l: number }>(t.db, 'SELECT last_read_obj_index AS l FROM conversation_users WHERE conversation_id = ? AND user_id = ?', local, bobId)!.l, 0);
  const listed = await bob.get('/workspaces/' + ws.id + '/conversations');
  assert.ok(listed.json.conversations.some((c: any) => c.id === local));
  const msg = one<{ content: string }>(t.db, 'SELECT content FROM conversation_messages WHERE conversation_id = ? AND obj_index = 0', local)!;
  assert.equal(msg.content, 'Kickoff with [Bob Builder](mention://user/' + bobId + ')');
  assert.equal((await bob.get('/import-jobs/' + second.json.job.id)).status, 403);
});
