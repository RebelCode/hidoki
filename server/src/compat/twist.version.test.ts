import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LEGACY_VERSION, VERSION_HEADER } from '../api/versions.ts';
import type { Api } from '../http.ts';
import { makeTestApp } from '../testing.ts';
import { twistCompat } from './twist.ts';

// The adapter reads the legacy shapes it was written against, so every call it makes asks for
// them, whatever version the caller's credential is pinned to.
test('the Twist adapter asks the API for the legacy version on every call', async () => {
  const t = makeTestApp({ twistCompat: true });
  try {
    const seen: (string | null)[] = [];
    const api = {
      request: (_path: string, init: RequestInit) => {
        seen.push(new Headers(init.headers).get(VERSION_HEADER));
        return Promise.resolve(new Response(JSON.stringify({ workspaces: [] }), { headers: { 'content-type': 'application/json' } }));
      },
    } as unknown as Api;
    const res = await twistCompat(api, t.deps).request('/workspaces/get', { headers: { authorization: 'Bearer x' } });
    assert.equal(res.status, 200);
    assert.deepEqual(seen, [LEGACY_VERSION]);
  } finally {
    t.cleanup();
  }
});
