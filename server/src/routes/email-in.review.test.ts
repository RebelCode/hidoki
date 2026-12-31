import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { one, run } from '../db/db.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';

const SECRET = ['inbound', 'email', 'review', 'value', '0123456789'].join('-');

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp({ inboundEmailDomain: 'in.example.com', inboundEmailSecret: SECRET, inboundEmailMaxBytes: 2000 })));
afterEach(() => t.cleanup());

const post = (path: string, headers: Record<string, string> = {}, body = 'x') => t.app.request(path, { method: 'POST', headers: { 'content-type': 'message/rfc822', ...headers }, body });

test('only the exact mail and Apple callback paths skip the CSRF header and the API meter', async () => {
  for (const path of ['/api/v1/inbound/email-settings', '/api/v1/inbound/emailx', '/api/v1/auth/oauth/apple/callbackx', '/api/v1/auth/oauth/apple/callback-other']) {
    const res = await post(path);
    assert.equal(res.status, 403, path);
    assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'csrf', path);
  }
  const exact = await post('/api/v1/inbound/email');
  assert.equal(exact.status, 401, 'the exact path reaches the handler, which wants the secret');
  assert.equal(exact.headers.get('ratelimit'), null, 'the mail webhook meters itself');
  const near = await t.app.request('/api/v1/inbound/email-settings');
  assert.ok(near.headers.get('ratelimit'), 'a longer path is on the API meter');
});

test('the mail limits are spent before the body limit, so oversized posts are limited too', async () => {
  const big = 'x'.repeat(5000);
  const statuses = new Set<number>();
  let first429 = 0;
  for (let i = 1; i <= 125; i++) {
    const res = await post('/api/v1/inbound/email', { authorization: `Bearer ${SECRET}` }, big);
    statuses.add(res.status);
    if (res.status === 429 && !first429) first429 = i;
  }
  assert.ok(statuses.has(413), 'control: the body is over the limit');
  assert.equal(first429, 121, 'the limit of 120 a minute from one address covers oversized posts');
});

async function place() {
  const { admin, user, workspace } = await setupAdmin(t);
  const ann = await inviteUser(t, admin, workspace.id, 'ann@example.com');
  const channel = (await admin.post(`/workspaces/${workspace.id}/channels`, { name: 'Plans' })).json.channel;
  const thread = (await admin.post(`/channels/${channel.id}/threads`, { title: 'Roadmap', content: 'First' })).json.thread;
  const dm = (await ann.client.post(`/workspaces/${workspace.id}/conversations`, { userIds: [user.id] })).json.conversation;
  return { admin, user, workspace, ann, channel, thread, dm };
}

const address = async (client: { post(u: string): Promise<any> }, path: string) => {
  const res = await client.post(`${path}/email-address`);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.json.address as string;
};
const letter = (to: string, extra: string[] = []) => ['From: ann@example.com', `To: ${to}`, 'Subject: Hello', ...extra, 'Content-Type: text/plain', '', 'Hi there'].join('\r\n');
const deliver = (body: string) => post('/api/v1/inbound/email', { authorization: `Bearer ${SECRET}` }, body);
const comments = (threadId: number) => one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM comments WHERE thread_id = ? AND deleted = 0', threadId)!.n;

test('a message with no Message-ID sent to two addresses posts at both, and a retry posts at neither', async () => {
  const w = await place();
  const second = (await w.admin.post(`/channels/${w.channel.id}/threads`, { title: 'Other', content: 'x' })).json.thread;
  const a = await address(w.ann.client, `/threads/${w.thread.id}`);
  const b = await address(w.ann.client, `/threads/${second.id}`);
  const raw = letter(`${a}, ${b}`);
  const res = await deliver(raw);
  assert.equal(res.status, 200);
  assert.deepEqual(((await res.json()) as { results: { status: string }[] }).results.map((r) => r.status), ['posted', 'posted']);
  assert.deepEqual([comments(w.thread.id), comments(second.id)], [1, 1]);
  const retry = await deliver(raw);
  assert.deepEqual(((await retry.json()) as { results: { reason?: string }[] }).results.map((r) => r.reason), ['duplicate', 'duplicate']);
  assert.deepEqual([comments(w.thread.id), comments(second.id)], [1, 1]);
});

test('an address goes with its thread, channel or conversation, so a later one with the same id gets none of its mail', async () => {
  const w = await place();
  const threadAddr = await address(w.ann.client, `/threads/${w.thread.id}`);
  const convAddr = await address(w.ann.client, `/conversations/${w.dm.id}`);
  const addresses = () => one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM email_in_addresses')!.n;
  assert.equal(addresses(), 2);

  run(t.db, 'DELETE FROM threads WHERE id = ?', w.thread.id);
  run(t.db, 'UPDATE id_marks SET highest_deleted = 0');
  const reused = (await w.admin.post(`/channels/${w.channel.id}/threads`, { title: 'New', content: 'x' })).json.thread;
  assert.equal(reused.id, w.thread.id, 'control: with its mark gone, the thread id is handed out again');
  assert.equal((await deliver(letter(threadAddr))).status, 404);
  assert.equal(comments(reused.id), 0);

  run(t.db, 'DELETE FROM conversations WHERE id = ?', w.dm.id);
  assert.equal((await deliver(letter(convAddr))).status, 404);
  assert.equal(addresses(), 0);

  // Deleting a channel takes its own address and those of its threads.
  const doomed = (await w.admin.post(`/workspaces/${w.workspace.id}/channels`, { name: 'Doomed' })).json.channel;
  const inside = (await w.admin.post(`/channels/${doomed.id}/threads`, { title: 'In', content: 'x' })).json.thread;
  const chAddr = await address(w.admin, `/channels/${doomed.id}`);
  const inAddr = await address(w.admin, `/threads/${inside.id}`);
  assert.equal(addresses(), 2);
  const del = await w.admin.del(`/channels/${doomed.id}`);
  assert.ok(del.status >= 200 && del.status < 300, String(del.status));
  assert.equal(addresses(), 0);
  for (const a of [chAddr, inAddr]) assert.equal((await deliver(letter(a))).status, 404);
});

test('a reset retried with the same Idempotency-Key returns the first new address and mints no other', async () => {
  const w = await place();
  const original = await address(w.admin, `/threads/${w.thread.id}`);
  const path = `/threads/${w.thread.id}/email-address/reset`;
  const first = await w.admin.req('POST', path, undefined, { 'idempotency-key': 'reset-1' });
  const retry = await w.admin.req('POST', path, undefined, { 'idempotency-key': 'reset-1' });
  assert.equal(first.status, 200);
  assert.equal(retry.status, 200);
  assert.notEqual(first.json.address, original);
  assert.equal(retry.json.address, first.json.address, 'the retry replays the first answer');
  assert.equal(await address(w.admin, `/threads/${w.thread.id}`), first.json.address, 'and the address in use is that one');
  const fresh = await w.admin.req('POST', path, undefined, { 'idempotency-key': 'reset-2' });
  assert.notEqual(fresh.json.address, first.json.address, 'control: a new key resets again');
});
