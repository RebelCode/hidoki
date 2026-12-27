import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueCredential } from '../auth/credentials.ts';
import { makeTestApp } from '../testing.ts';
import { world } from './threads.testkit.ts';

const get = (t: ReturnType<typeof makeTestApp>, token: string, url: string) =>
  Promise.resolve(t.app.request(`/api/v1${url}`, { headers: { authorization: `Bearer ${token}` } }));

test('file downloads and exports answer scoped credentials by their scopes, never a channel-limited one', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const form = new FormData();
    form.append('workspaceId', String(w.ws));
    form.append('file', new Blob(['hello there'], { type: 'text/plain' }), 'note.txt');
    const up = await w.admin.req('POST', '/files', form);
    assert.equal(up.status, 201);
    const url = (up.json.url as string).replace('/api/v1', '');

    const reader = issueCredential(t.db, { userId: w.ids.admin, kind: 'pat', scopes: ['files:read'] }).token;
    const ok = await get(t, reader, url);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), 'hello there');
    const fenced = issueCredential(t.db, { userId: w.ids.admin, kind: 'pat', scopes: ['files:read', 'export:admin'], channelIds: [w.pub] }).token;
    assert.equal((await get(t, fenced, url)).status, 404);
    const noScope = issueCredential(t.db, { userId: w.ids.admin, kind: 'pat', scopes: ['threads:read'] }).token;
    assert.equal((await get(t, noScope, url)).status, 403);

    assert.equal((await get(t, reader, `/workspaces/${w.ws}/export`)).status, 403, 'export needs export:admin');
    assert.equal((await get(t, fenced, `/workspaces/${w.ws}/export`)).status, 403, 'a channel-limited credential gets no export');
    const exporter = issueCredential(t.db, { userId: w.ids.admin, kind: 'pat', scopes: ['export:admin'] }).token;
    const zip = await get(t, exporter, `/workspaces/${w.ws}/export`);
    assert.equal(zip.status, 200);
    assert.equal(zip.headers.get('content-type'), 'application/zip');
    await zip.arrayBuffer();
  } finally {
    t.cleanup();
  }
});
