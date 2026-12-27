import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueCredential } from '../auth/credentials.ts';
import { makeTestApp } from '../testing.ts';
import { comment, newThread, world } from './threads.testkit.ts';

type T = ReturnType<typeof makeTestApp>;

const shape = (status: number, json: any) => {
  const { requestId: _r, instance: _i, ...rest } = json ?? {};
  return { status, ...rest };
};

async function bearer(t: T, token: string, method: string, url: string) {
  const res = await t.app.request(`/api/v1${url}`, { method, headers: { authorization: `Bearer ${token}`, ...(method === 'GET' ? {} : { 'content-type': 'application/json' }) }, body: method === 'GET' ? undefined : '{}' });
  return shape(res.status, await res.json().catch(() => null));
}

// A hidden id and a missing one must answer the same, or ids become an existence oracle.
test('a thread or comment you cannot see answers exactly like one that does not exist', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const hidden = await newThread(w.bob, w.priv);
    const c = await comment(w.bob, hidden.id);
    const ask = async (method: string, url: string) => {
      const r = await w.cara.req(method, url, method === 'GET' ? undefined : {});
      return shape(r.status, r.json);
    };
    assert.deepEqual(await ask('GET', `/threads/${hidden.id}`), await ask('GET', '/threads/999999'));
    assert.deepEqual(await ask('GET', `/threads/${hidden.id}/comments`), await ask('GET', '/threads/999999/comments'));
    assert.deepEqual(await ask('PATCH', `/comments/${c.id}`), await ask('PATCH', '/comments/999999'));
    assert.deepEqual(await ask('GET', `/channels/${w.priv}/threads`), await ask('GET', '/channels/999999/threads'));

    const fenced = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['threads:read'], channelIds: [w.pub] }).token;
    const viaKey = await bearer(t, fenced, 'GET', `/threads/${hidden.id}`);
    assert.equal(viaKey.status, 404);
    assert.deepEqual(viaKey, await bearer(t, fenced, 'GET', '/threads/999999'));
  } finally {
    t.cleanup();
  }
});
