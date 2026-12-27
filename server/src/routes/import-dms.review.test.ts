import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { hashPassword } from '../auth/crypto.ts';
import { one, run } from '../db/db.ts';
import { sampleDump, writeDump, type Dump } from '../importers/twist/testdump.ts';
import { makeTestApp, setupAdmin, type Client } from '../testing.ts';
import { importRuntime } from './import.ts';

type Row = Record<string, any>;
const real = { ...importRuntime };
let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => {
  Object.assign(importRuntime, real);
  t.cleanup();
});

async function waitFor(client: Client, id: number) {
  for (let i = 0; i < 300; i++) {
    const res = await client.get('/import-jobs/' + id);
    if (['done', 'failed', 'incomplete'].includes(res.json.job?.status)) return res.json.job;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('import job did not finish');
}

const conv = (d: Dump, id: number, userIds: number[], extra: Row = {}) => ({ ...d.conversations[0]!, id, title: 'Room ' + id, private: false, user_ids: userIds, last_obj_index: 0, ...extra });
const message = (d: Dump, id: number, conversationId: number) => ({ ...d.messages[3000]![0]!, id, conversation_id: conversationId, obj_index: 0, content: 'hello ' + id });

function workspaceDump() {
  const d = sampleDump();
  d.users[3]!.user_type = 'GUEST';
  d.conversations.push(conv(d, 3003, [501, 502, 504]), conv(d, 3004, [501, 504]));
  d.messages[3003] = [message(d, 4300, 3003)];
  d.messages[3004] = [message(d, 4400, 3004)];
  return d;
}

function writeDmDump(dir: string, owner: number, conversations: Row[], messages: Record<number, Row[]>) {
  const w = (rel: string, data: unknown) => {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), JSON.stringify(data));
  };
  w('manifest.json', { version: 1, scope: 'conversations', status: 'complete', sourceWorkspaceId: 900, exportedByUserId: owner,
    steps: { conversations: { status: 'done' }, messages: { status: 'done' } }, incomplete: { messages: {} }, files: { failures: {} } });
  w('workspace.json', sampleDump().workspace);
  w('conversations.json', conversations);
  for (const [id, list] of Object.entries(messages)) w('messages/' + id + '.json', list);
  w('inbox.json', { userId: owner, unreadConversations: [] });
}

async function login(email: string) {
  const id = one<{ id: number }>(t.db, 'SELECT id FROM users WHERE claim_email = ?', email)!.id;
  run(t.db, 'UPDATE users SET email = claim_email, claim_email = NULL, password_hash = ?, pending = 0 WHERE id = ?', await hashPassword('a long password'), id);
  const client = t.client();
  assert.equal((await client.post('/auth/login', { email, password: 'a long password' })).status, 200);
  return { client, id };
}

async function setup(dm: (owner: number) => { conversations: Row[]; messages: Record<number, Row[]> }) {
  const { admin, workspace: ws } = await setupAdmin(t);
  importRuntime.exportWorkspace = (async (opts: any) => {
    writeDump(opts.outDir, workspaceDump());
    return {} as any;
  }) as typeof importRuntime.exportWorkspace;
  const res = await admin.post('/workspaces/' + ws.id + '/import/twist', { token: 'admin-token' });
  assert.equal((await waitFor(admin, res.json.job.id)).status, 'done');
  let who = 0;
  importRuntime.twistIdentity = (async () => ({ workspaceId: 900, userId: who, email: '' })) as typeof importRuntime.twistIdentity;
  importRuntime.exportConversations = (async (opts: any) => {
    const { conversations, messages } = dm(who);
    writeDmDump(opts.outDir, who, conversations, messages);
    return { complete: true };
  }) as typeof importRuntime.exportConversations;
  return { admin, ws, as: (twistUserId: number) => (who = twistUserId) };
}

const members = (sourceConversationId: number) => one<{ n: number }>(t.db,
  "SELECT count(*) AS n FROM conversation_users WHERE conversation_id = (SELECT local_id FROM import_id_map WHERE kind = 'conversation' AND source_id = ?)", sourceConversationId)!.n;
const liveMessages = (sourceConversationId: number) => one<{ n: number }>(t.db,
  "SELECT count(*) AS n FROM conversation_messages WHERE deleted = 0 AND conversation_id = (SELECT local_id FROM import_id_map WHERE kind = 'conversation' AND source_id = ?)", sourceConversationId)!.n;

test('a member import never hides, empties or shrinks conversations for other participants', async () => {
  const d = workspaceDump();
  const { as } = await setup(() => ({
    conversations: [{ ...d.conversations[0]!, user_ids: [502] }, conv(d, 3004, [501, 504], { deleted: true })],
    messages: { 3000: d.messages[3000]! },
  }));
  const { client: bob } = await login('bob@example.com');
  as(502);
  assert.deepEqual([members(3000), members(3003), members(3004), liveMessages(3003), liveMessages(3004)], [2, 3, 2, 1, 1]);
  const res = await bob.post('/me/import/twist-conversations', { token: 'bobs-token' });
  assert.equal(res.status, 202);
  assert.equal((await waitFor(bob, res.json.job.id)).status, 'done');
  assert.deepEqual([members(3000), members(3003), members(3004), liveMessages(3003), liveMessages(3004)], [2, 3, 2, 1, 1]);
});

test('a member job reports only what it applied, never workspace totals', async () => {
  const d = workspaceDump();
  const { as } = await setup(() => ({ conversations: [d.conversations[0]!], messages: { 3000: d.messages[3000]! } }));
  const { client: bob } = await login('bob@example.com');
  as(502);
  const res = await bob.post('/me/import/twist-conversations', { token: 'bobs-token' });
  const job = await waitFor(bob, res.json.job.id);
  assert.equal(job.status, 'done');
  assert.deepEqual(Object.keys(job.progress.counts).sort(), ['conversations', 'messages']);
  assert.deepEqual(job.progress.counts.messages, { source: 2, applied: 2, deleted: 0, skipped: 0 });
  assert.ok(!JSON.stringify(job.progress).includes('total'));
});

test('member imports have their own per-user lock, never block the admin, are rate limited and closed to guests', async () => {
  const d = workspaceDump();
  const { admin, ws, as } = await setup(() => ({ conversations: [d.conversations[0]!], messages: { 3000: d.messages[3000]! } }));
  const { client: bob } = await login('bob@example.com');
  const fast = importRuntime.exportConversations;
  let release!: () => void;
  importRuntime.exportConversations = ((opts: any) => new Promise((resolve) => (release = () => resolve(fast(opts))))) as typeof importRuntime.exportConversations;
  as(502);
  const first = await bob.post('/me/import/twist-conversations', { token: 'bobs-token' });
  assert.equal(first.status, 202);
  assert.equal((await bob.post('/me/import/twist-conversations', { token: 'bobs-token' })).status, 409);
  const adminJob = await admin.post('/workspaces/' + ws.id + '/import/twist', { token: 'admin-token' });
  assert.equal(adminJob.status, 202);
  release();
  await waitFor(bob, first.json.job.id);
  await waitFor(admin, adminJob.json.job.id);
  importRuntime.exportConversations = fast;

  const { client: guest } = await login('bot@example.com');
  as(504);
  assert.equal((await guest.post('/me/import/twist-conversations', { token: 'guest-token' })).status, 403);

  as(502);
  const statuses: number[] = [];
  for (let i = 0; i < 6; i++) {
    const res = await bob.post('/me/import/twist-conversations', { token: 'bobs-token' });
    statuses.push(res.status);
    if (res.status === 202) await waitFor(bob, res.json.job.id);
  }
  assert.equal(statuses.filter((s) => s === 202).length, 4);
  assert.equal(statuses.at(-1), 429);
});
