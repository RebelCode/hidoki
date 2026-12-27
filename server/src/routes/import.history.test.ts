import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { hashPassword } from '../auth/crypto.ts';
import { all, one, run } from '../db/db.ts';
import { sampleDump } from '../importers/twist/testdump.ts';
import { fakeTwist, noDownloads } from '../importers/twist/testtwist.ts';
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
  for (let i = 0; i < 1000; i++) {
    const res = await client.get('/import-jobs/' + id);
    if (['done', 'failed', 'incomplete'].includes(res.json.job?.status)) return res.json.job;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('import job did not finish');
}

test('an import from a Twist that hides older posts ends incomplete and says what is missing', async () => {
  const { admin, workspace: ws } = await setupAdmin(t);
  const run = async (since?: number) => {
    const { fetch } = fakeTwist(sampleDump(), { me: 501, since });
    importRuntime.exportWorkspace = (opts) => real.exportWorkspace({ ...opts, fetch, baseDelayMs: 1, downloadOptions: noDownloads });
    const res = await admin.post('/workspaces/' + ws.id + '/import/twist', { token: 'tok' });
    assert.equal(res.status, 202);
    return waitFor(admin, res.json.job.id);
  };
  const full = await run();
  assert.deepEqual([full.status, full.error], ['done', null], 'control: nothing hidden');
  const cut = await run(1_700_000_300);
  assert.equal(cut.status, 'incomplete');
  assert.equal(cut.error, 'The import is incomplete: 2 comments are missing; the Twist account only returned comments and messages posted since 14 November 2023. '
    + 'Check whether that account can still open older posts in Twist, then run the import again.');
});

// Bob and Cleo (users) and Gina (a guest) share a private channel the importing admin isn't in.
function teamDump() {
  const d = sampleDump();
  Object.assign(d.users[2]!, { removed: false });
  Object.assign(d.users[3]!, { email: 'cleo@example.com', name: 'Cleo', bot: false });
  d.channels.push({ ...d.channels[1]!, id: 710, name: 'Secret', creator: 502, archived: false, user_ids: [502, 503, 504] });
  d.threads[710] = [{ ...d.threads[700]![1]!, id: 1200, channel_id: 710, creator: 502, title: 'Payroll', system_message: null, comment_count: 1, last_obj_index: 0 }];
  d.comments[1200] = [{ ...d.comments[1000]![0]!, id: 2200, thread_id: 1200, channel_id: 710, reactions: {} }];
  return d;
}

async function team() {
  const { admin, workspace: ws } = await setupAdmin(t);
  const byToken: Record<string, number> = { ada: 501, bob: 502, gina: 503, cleo: 504 };
  const twist = (token: string) => fakeTwist(teamDump(), { me: byToken[token]! }).fetch;
  importRuntime.exportWorkspace = (o) => real.exportWorkspace({ ...o, fetch: twist(o.token), baseDelayMs: 1, downloadOptions: noDownloads });
  importRuntime.exportConversations = (o) => real.exportConversations({ ...o, fetch: twist(o.token) });
  importRuntime.twistIdentity = (o) => real.twistIdentity({ ...o, fetch: twist(o.token) });
  const res = await admin.post('/workspaces/' + ws.id + '/import/twist', { token: 'ada' });
  assert.equal((await waitFor(admin, res.json.job.id)).status, 'done');
  const login = async (email: string) => {
    run(t.db, 'UPDATE users SET email = claim_email, claim_email = NULL, password_hash = ?, pending = 0 WHERE claim_email = ?', await hashPassword('a long password'), email);
    const client = t.client();
    assert.equal((await client.post('/auth/login', { email, password: 'a long password' })).status, 200);
    return client;
  };
  return { admin, ws, bob: await login('bob@example.com'), gina: await login('gina@example.com'), cleo: await login('cleo@example.com') };
}

test("a member's own import opens a private channel to its Twist members and nobody else", async () => {
  const { admin, ws, bob, gina } = await team();
  assert.equal((await bob.get('/channels/710/threads')).status, 404, 'control: not here yet');
  const wrong = await bob.post('/me/import/twist-conversations', { token: 'cleo' });
  assert.equal(wrong.status, 403, "someone else's token is refused");
  assert.equal((await gina.post('/me/import/twist-conversations', { token: 'gina' })).status, 403, 'guests still cannot import');

  const res = await bob.post('/me/import/twist-conversations', { token: 'bob' });
  const job = await waitFor(bob, res.json.job.id);
  assert.deepEqual([job.status, job.error], ['done', null]);
  assert.deepEqual([job.progress.counts.channels.applied, job.progress.counts.threads.applied, job.progress.counts.comments.applied], [1, 1, 1]);
  for (const client of [bob, gina]) assert.equal((await client.get('/channels/710/threads')).json.threads[0].title, 'Payroll');
  assert.equal((await admin.get('/channels/710/threads')).status, 404, "the admin isn't in it in Twist");
  assert.equal((await admin.get('/threads/1200')).status, 404);
  assert.equal(one<{ role: string }>(t.db, "SELECT role FROM workspace_users w JOIN users u ON u.id = w.user_id WHERE u.email = 'gina@example.com' AND w.workspace_id = ?", ws.id)!.role, 'GUEST');
});

test('two members bringing the same private channel over at once make one copy', async () => {
  const { bob, cleo } = await team();
  let active = 0;
  let most = 0;
  importRuntime.loadTwistDump = async (...args) => {
    most = Math.max(most, ++active);
    await new Promise((r) => setTimeout(r, 300));
    try {
      return await real.loadTwistDump(...args);
    } finally {
      active--;
    }
  };
  const started = await Promise.all([bob.post('/me/import/twist-conversations', { token: 'bob' }), cleo.post('/me/import/twist-conversations', { token: 'cleo' })]);
  const jobs = await Promise.all([waitFor(bob, started[0]!.json.job.id), waitFor(cleo, started[1]!.json.job.id)]);
  assert.deepEqual(jobs.map((j) => [j.status, j.error]), [['done', null], ['done', null]]);
  assert.equal(most, 1, 'the second load waits for the first');
  assert.deepEqual(jobs.map((j) => j.progress.counts.channels.applied).sort(), [0, 1]);
  assert.equal(all(t.db, "SELECT id FROM channels WHERE name = 'Secret'").length, 1);
  assert.deepEqual([all(t.db, "SELECT id FROM threads WHERE title = 'Payroll'").length, all(t.db, 'SELECT id FROM comments WHERE thread_id = 1200').length], [1, 1]);
});
