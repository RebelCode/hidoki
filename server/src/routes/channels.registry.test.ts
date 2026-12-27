import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueCredential } from '../auth/credentials.ts';
import { one } from '../db/db.ts';
import { makeTestApp } from '../testing.ts';
import { world } from './threads.testkit.ts';

const bearer = (t: ReturnType<typeof makeTestApp>, token: string, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) =>
  Promise.resolve(t.app.request(`/api/v1${url}`, {
    method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })).then(async (r) => ({ status: r.status, json: (await r.json().catch(() => null)) as any, res: r }));

test('channel routes keep the legacy shapes for the apps and give scoped tokens the new ones', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const legacy = await w.bob.get(`/workspaces/${w.ws}/channels`);
    assert.equal(legacy.status, 200);
    assert.ok(Array.isArray(legacy.json.channels));
    assert.equal('object' in legacy.json.channels[0], false);

    const { token } = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['channels:read', 'channels:write'] });
    const list = await bearer(t, token, 'GET', `/workspaces/${w.ws}/channels?limit=1`);
    assert.equal(list.status, 200);
    assert.equal(list.json.object, 'list');
    assert.equal(list.json.data.length, 1);
    assert.equal(list.json.data[0].object, 'channel');
    assert.equal(typeof list.json.data[0].version, 'number');
    assert.ok(list.json.nextCursor);

    const got = await bearer(t, token, 'GET', `/channels/${w.pub}`);
    assert.equal(got.status, 200);
    assert.equal(got.json.channel.object, 'channel');
    const tag = got.res.headers.get('etag')!;
    assert.equal(got.json.channel.version, Number(tag.slice(2, -1)));

    const renamed = await bearer(t, token, 'PATCH', `/channels/${w.pub}`, { description: 'Dev talk' }, { 'if-match': tag });
    assert.equal(renamed.status, 200);
    const stale = await bearer(t, token, 'PATCH', `/channels/${w.pub}`, { description: 'Lost' }, { 'if-match': tag });
    assert.equal(stale.status, 412);
    assert.equal(one<{ description: string }>(t.db, 'SELECT description FROM channels WHERE id = ?', w.pub)!.description, 'Dev talk');

    const readOnly = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['channels:read'] }).token;
    assert.equal((await bearer(t, readOnly, 'POST', `/channels/${w.pub}/archive`)).status, 403);
    assert.equal((await bearer(t, readOnly, 'POST', `/workspaces/${w.ws}/channels`, { name: 'Nope' })).status, 403);
  } finally {
    t.cleanup();
  }
});

test('a channel-limited token lists and reads only its channels', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const { token } = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['channels:read'], channelIds: [w.pub] });
    const list = await bearer(t, token, 'GET', `/workspaces/${w.ws}/channels`);
    assert.deepEqual(list.json.data.map((c: { id: number }) => c.id), [w.pub]);
    assert.equal((await bearer(t, token, 'GET', `/channels/${w.priv}`)).status, 404);
  } finally {
    t.cleanup();
  }
});

test('membership changes move a channel version; favoriting is audited', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const version = () => one<{ version: number }>(t.db, 'SELECT version FROM channels WHERE id = ?', w.pub)!.version;
    const before = version();
    assert.equal((await w.admin.put(`/channels/${w.pub}/members`, { userIds: [w.ids.admin, w.ids.bob] })).status, 200);
    assert.ok(version() > before, 'removing cara changed the stored channel');
    const fav = await w.bob.post(`/channels/${w.pub}/favorite`);
    assert.equal(fav.status, 200);
    assert.equal(fav.json.channel.favorited, true);
    assert.equal(one<{ n: number }>(t.db, "SELECT count(*) AS n FROM audit_log WHERE operation_id = 'favoriteChannel'")!.n, 1);
  } finally {
    t.cleanup();
  }
});
