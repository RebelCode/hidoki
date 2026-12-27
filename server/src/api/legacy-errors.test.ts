import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeTestApp, setupAdmin } from '../testing.ts';

// Captured from main at 80049e8 before the registry existed. Legacy routes and legacy-pinned
// credentials must keep answering with these exact bytes.
const SNAPSHOT: [string, string, string, number, string][] = [
  ['GET', '/api/v1/does-not-exist', 'none', 404, '{"error":{"code":"not_found","message":"Not found"}}'],
  ['GET', '/api/v1/workspaces', 'none', 401, '{"error":{"code":"unauthorized","message":"Authentication required"}}'],
  ['POST', '/api/v1/auth/login', 'no-csrf', 403, '{"error":{"code":"csrf","message":"Missing X-Requested-With header"}}'],
  ['POST', '/api/v1/auth/login', 'bad-json', 400, '{"error":{"code":"invalid_json","message":"Request body must be valid JSON"}}'],
  ['POST', '/api/v1/setup', 'empty', 400, '{"error":{"code":"validation_error","message":"name: Invalid input: expected string, received undefined"}}'],
  ['GET', '/api/v1/workspaces', 'bad-bearer', 401, '{"error":{"code":"unauthorized","message":"Authentication required"}}'],
  ['DELETE', '/api/v1/me/tokens/999', 'legacy', 404, '{"error":{"code":"not_found","message":"Token not found"}}'],
  ['GET', '/api/v1/workspaces/9999', 'legacy', 404, '{"error":{"code":"not_found","message":"Workspace not found"}}'],
  ['POST', '/api/v1/workspaces/:ws/channels', 'legacy:{"name":""}', 400, '{"error":{"code":"validation_error","message":"name: Too small: expected string to have >=1 characters"}}'],
  ['POST', '/api/v1/workspaces/:ws/channels', 'legacy:{"name":"x","public":"maybe"}', 400, '{"error":{"code":"validation_error","message":"public: Invalid input: expected boolean, received string"}}'],
];

async function runSnapshot(onEach?: (res: Response) => void) {
  const t = makeTestApp();
  try {
    const { admin, workspace } = await setupAdmin(t);
    const legacy = (await admin.post('/me/tokens', { name: 'script' })).json.token as string;
    for (const [method, url, how, status, body] of SNAPSHOT) {
      const headers: Record<string, string> = { 'x-requested-with': 'hidoki' };
      let payload: string | undefined;
      if (how === 'no-csrf') delete headers['x-requested-with'];
      if (how === 'no-csrf' || how === 'empty') payload = '{}';
      if (how === 'bad-json') payload = '{nope';
      if (how === 'bad-bearer') headers.authorization = 'Bearer not-a-real-token';
      if (how.startsWith('legacy')) {
        headers.authorization = `Bearer ${legacy}`;
        if (how.includes(':')) payload = how.slice('legacy:'.length);
      }
      if (payload !== undefined) headers['content-type'] = 'application/json';
      const res = await t.app.request(url.replace(':ws', String(workspace.id)), { method, headers, body: payload });
      onEach?.(res);
      assert.equal(res.status, status, `${method} ${url} ${how}`);
      assert.equal(res.headers.get('content-type'), 'application/json');
      assert.equal(await res.text(), body, `${method} ${url} ${how}`);
    }
  } finally {
    t.cleanup();
  }
}

test('legacy error bodies match the snapshot from main byte for byte', async () => {
  await runSnapshot();
});

test('every response carries an X-Request-Id', async () => {
  const ids = new Set<string>();
  await runSnapshot((res) => {
    const id = res.headers.get('x-request-id');
    assert.match(id ?? '', /^req_[A-Za-z0-9_-]{8,}$/);
    ids.add(id!);
  });
  assert.equal(ids.size, SNAPSHOT.length, 'each request gets its own id');
  const t = makeTestApp({ twistCompat: true });
  try {
    const { admin } = await setupAdmin(t);
    for (const url of ['/api/v1/health', '/api/v3/workspaces/get', '/not-an-api-path']) {
      const res = await admin.req('GET', url);
      assert.match(res.res.headers.get('x-request-id') ?? '', /^req_/, url);
    }
  } finally {
    t.cleanup();
  }
});
