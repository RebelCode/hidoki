import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { makeTestApp, setupAdmin } from '../testing.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

// An <img src="/api/v1/workspaces/1/export"> in a post makes every admin's browser send this GET
// with their cookie and image headers, and no X-Requested-With.
test('a cookie session needs the CSRF header to start an export', async () => {
  const { admin, workspace: ws, token } = await setupAdmin(t);
  const url = `/api/v1/workspaces/${ws.id}/export`;
  const asImage = await t.app.request(url, { headers: { cookie: admin.cookie!, 'sec-fetch-dest': 'image' } });
  assert.equal(asImage.status, 403);
  assert.equal((await admin.req('GET', `/workspaces/${ws.id}/export`)).status, 200);
  const bearer = await t.app.request(url, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(bearer.status, 200);
});

test('exports are rate limited per workspace', async () => {
  const { admin, workspace: ws } = await setupAdmin(t);
  const statuses: number[] = [];
  for (let i = 0; i < 4; i++) {
    const res = await admin.req('GET', `/workspaces/${ws.id}/export`);
    if (!res.res.bodyUsed) await res.res.arrayBuffer();
    statuses.push(res.status);
  }
  assert.deepEqual(statuses, [200, 200, 429, 429]);
  const other = (await admin.post('/workspaces', { name: 'Other' })).json.workspace;
  assert.equal((await admin.req('GET', `/workspaces/${other.id}/export`)).status, 200);
});
