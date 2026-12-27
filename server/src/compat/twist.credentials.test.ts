import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { issueCredential, SCOPES } from '../auth/credentials.ts';
import { now, one, run, setSetting } from '../db/db.ts';
import { createAgentRecord } from '../services/agents.ts';
import { makeTestApp } from '../testing.ts';
import { seed as seedKit, v3 as v3Kit } from './twist.testkit.ts';

// Which credentials the Twist-compatible routes take (issue #78): sessions, legacy tokens and
// personal access tokens. Agent keys and OAuth tokens use /api/v1.

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp({ twistCompat: true })));
afterEach(() => t.cleanup());

const seed = () => seedKit(t);
const v3 = (method: string, path: string, o: Parameters<typeof v3Kit>[3] = {}) => v3Kit(t, method, path, o);
const v4 = async (path: string, token: string) => {
  const res = await t.app.request('/api/v4/' + path, { headers: { authorization: 'Bearer ' + token } });
  return { status: res.status, json: (await res.json()) as any };
};
const v1 = async (method: string, path: string, token: string, body?: unknown) => {
  const headers: Record<string, string> = { authorization: 'Bearer ' + token };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await t.app.request('/api/v1' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
};

const READ = ['workspace:read', 'users:read', 'channels:read', 'threads:read', 'messages:read', 'inbox:read', 'search:read'];
const pat = (userId: number, scopes: readonly string[], channelIds?: number[]) =>
  issueCredential(t.db, { userId, kind: 'pat', scopes: [...scopes], ...(channelIds ? { channelIds } : {}) }).token;
const threadCount = () => one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM threads')!.n;

test('a personal access token works on a v3 and a v4 route', async () => {
  const s = await seed();
  const token = pat(s.ada, [...READ, 'threads:write']);
  const me = await v3('GET', 'users/get_session_user', { token });
  assert.equal(me.status, 200, JSON.stringify(me.json));
  assert.equal(me.json.id, s.ada);
  const created = await v3('POST', 'threads/add', { token, form: { channel_id: String(s.channel.id), title: 'From a script', content: 'Hi' } });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  assert.equal(created.json.title, 'From a script');
  assert.equal(one<{ creator: number }>(t.db, 'SELECT creator FROM threads WHERE id = ?', created.json.id)!.creator, s.ada);
  const ws = await v4('workspaces/get', token);
  assert.equal(ws.status, 200, JSON.stringify(ws.json));
  assert.equal(ws.json[0].id, s.ws);
});

test("a personal access token's scopes and channel list apply as on /api/v1", async () => {
  const s = await seed();
  const readOnly = pat(s.ada, READ);
  const before = threadCount();
  const viaV1 = await v1('POST', `/channels/${s.channel.id}/threads`, readOnly, { title: 'No', content: 'x' });
  assert.equal(viaV1.status, 403);
  assert.equal(viaV1.json.code, 'insufficient_scope');
  const viaV3 = await v3('POST', 'threads/add', { token: readOnly, form: { channel_id: String(s.channel.id), title: 'No', content: 'x' } });
  assert.equal(viaV3.status, 403, JSON.stringify(viaV3.json));
  assert.equal(viaV3.json.error_code, 403);
  assert.equal(threadCount(), before, 'nothing was written');
  assert.equal((await v3('GET', 'workspaces/get', { token: readOnly })).status, 200, 'its read scopes still work');

  // A token fenced to one channel can't reach another, the same way on both surfaces.
  const other = (await s.admin.post('/workspaces/' + s.ws + '/channels', { name: 'Other', public: true })).json.channel;
  const fenced = pat(s.ada, READ, [s.channel.id]);
  assert.equal((await v3('GET', 'channels/getone?id=' + s.channel.id, { token: fenced })).status, 200);
  const outV1 = await v1('GET', '/channels/' + other.id, fenced);
  const outV3 = await v3('GET', 'channels/getone?id=' + other.id, { token: fenced });
  assert.ok(outV1.status >= 400, 'control: /api/v1 refuses the other channel');
  assert.equal(outV3.status, outV1.status, JSON.stringify(outV3.json));

  // Profile changes need a signed-in session on /api/v1, so they do here too.
  const full = pat(s.ada, SCOPES);
  assert.equal((await v1('PATCH', '/me', full, { name: 'Ada B' })).status, 403);
  assert.equal((await v3('POST', 'users/update', { token: full, form: { name: 'Ada B' } })).status, 403);
});

test('approval policies apply to a personal access token as on /api/v1', async () => {
  const s = await seed();
  run(t.db, 'UPDATE sessions SET reauth_at = ? WHERE user_id = ?', now(), s.ada);
  const policy = await s.admin.post('/workspaces/' + s.ws + '/approval-policies', { channelId: s.channel.id });
  assert.equal(policy.status, 201, JSON.stringify(policy.json));
  const token = pat(s.bob, [...READ, 'threads:write']);
  // Policies gate agents, not people: a person's token posts straight away on both surfaces.
  const viaV1 = await v1('POST', `/channels/${s.channel.id}/threads`, token, { title: 'v1', content: 'x' });
  assert.equal(viaV1.status, 201, JSON.stringify(viaV1.json));
  const viaV3 = await v3('POST', 'threads/add', { token, form: { channel_id: String(s.channel.id), title: 'v3', content: 'x' } });
  assert.equal(viaV3.status, 200, JSON.stringify(viaV3.json));
  assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM approvals')!.n, 0, 'nothing waits for approval');
});

test('agent keys and OAuth access tokens are refused on v3 and v4 with insufficient_scope', async () => {
  const s = await seed();
  const agentId = createAgentRecord(t.db, { workspaceId: s.ws, ownerId: s.ada, name: 'Docs Bot', channelIds: [s.channel.id] });
  const agentKey = issueCredential(t.db, { userId: agentId, kind: 'agk', workspaceId: s.ws, scopes: [...READ, 'threads:write'] }).token;
  const oauth = issueCredential(t.db, { userId: s.ada, kind: 'oat', scopes: [...READ, 'threads:write'] }).token;
  for (const token of [agentKey, oauth]) {
    assert.equal((await v1('GET', '/workspaces', token)).status, 200, 'control: /api/v1 takes it');
    const before = threadCount();
    const add = await t.app.request('/api/v3/threads/add', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ channel_id: String(s.channel.id), title: 'No', content: 'x' }).toString(),
    });
    assert.equal(add.status, 403);
    assert.match(add.headers.get('www-authenticate') ?? '', /insufficient_scope/);
    const body = (await add.json()) as any;
    assert.equal(body.code ?? body.error?.code, 'insufficient_scope', JSON.stringify(body));
    assert.equal(threadCount(), before, 'nothing was written');
    assert.equal((await v4('workspaces/get', token)).status, 403);
  }
});

test('after the legacy cut-off a personal access token keeps working and the legacy token stops', async () => {
  const s = await seed();
  const exchanged = await v1('POST', '/me/tokens/exchange', s.adminToken, {});
  assert.equal(exchanged.status, 201, JSON.stringify(exchanged.json));
  const fromLegacy = exchanged.json.token as string;
  const created = pat(s.ada, READ);
  assert.equal((await v3('GET', 'workspaces/get', { token: s.bobToken })).status, 200, 'before the cut-off a legacy token works');

  setSetting(t.db, 'legacy_token_cutoff', String(now() - 60));
  for (const legacy of [s.adminToken, s.bobToken]) {
    const res = await v3('GET', 'workspaces/get', { token: legacy });
    assert.equal(res.status, 401, JSON.stringify(res.json));
    assert.equal(res.json.error_code, 401);
  }
  for (const token of [fromLegacy, created]) {
    assert.equal((await v3('GET', 'workspaces/get', { token })).status, 200);
    assert.equal((await v4('workspaces/get', token)).status, 200);
  }
  const posted = await v3('POST', 'threads/add', { token: fromLegacy, form: { channel_id: String(s.channel.id), title: 'Still here', content: 'x' } });
  assert.equal(posted.status, 200, 'the exchanged token holds every scope: ' + JSON.stringify(posted.json));
});

test('an expired or revoked personal access token gets 401, not 403', async () => {
  const s = await seed();
  const token = pat(s.ada, READ);
  run(t.db, 'UPDATE credentials SET revoked_at = ? WHERE kind = ? AND legacy = 0', now(), 'pat');
  const res = await v3('GET', 'workspaces/get', { token });
  assert.equal(res.status, 401, JSON.stringify(res.json));
});

test('a legacy token gets a Sunset header on the Twist-compatible routes too; a personal access token gets none', async () => {
  const s = await seed();
  const cutoff = Number(one<{ value: string }>(t.db, "SELECT value FROM settings WHERE key = 'legacy_token_cutoff'")!.value);
  const get = (token: string) => t.app.request('/api/v3/workspaces/get', { headers: { authorization: 'Bearer ' + token } });
  const legacy = await get(s.adminToken);
  assert.equal(legacy.status, 200);
  assert.equal(legacy.headers.get('sunset'), new Date(cutoff * 1000).toUTCString());
  const modern = await get(pat(s.ada, READ));
  assert.equal(modern.status, 200);
  assert.equal(modern.headers.get('sunset'), null);
});
