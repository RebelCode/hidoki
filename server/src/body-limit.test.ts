import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BRAND } from './brand.ts';
import { makeTestApp, setupAdmin } from './testing.ts';

const MB = 1024 * 1024;

// A body the client streams with no Content-Length, which is what a chunked upload looks like.
function streamed(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 64 * 1024) controller.enqueue(bytes.subarray(i, i + 64 * 1024));
      controller.close();
    },
  });
}

const rawPost = (t: ReturnType<typeof makeTestApp>, url: string, body: RequestInit['body'], headers: Record<string, string> = {}) =>
  t.app.request(url, { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-requested-with': BRAND.slug, ...headers }, duplex: 'half' } as RequestInit);

test('an oversized login body is refused with 413 before it is parsed, rate limited or hashed', async () => {
  const t = makeTestApp();
  try {
    await setupAdmin(t);
    const huge = JSON.stringify({ email: 'admin@example.com', password: 'x'.repeat(2 * MB) });
    const declared = await rawPost(t, '/api/v1/auth/login', huge, { 'content-length': String(Buffer.byteLength(huge)) });
    assert.equal(declared.status, 413);
    assert.equal(((await declared.json()) as { error: { code: string } }).error.code, 'too_large');
    // Well past the per-IP and per-account failure limits: none of these may count as an attempt.
    for (let i = 0; i < 12; i++) {
      const res = await rawPost(t, '/api/v1/auth/login', streamed(huge));
      assert.equal(res.status, 413, 'a streamed body is counted as it arrives');
    }
    const login = await t.client().post('/auth/login', { email: 'admin@example.com', password: 'correct horse' });
    assert.equal(login.status, 200, 'the refused requests were never charged to the login limiter');
  } finally {
    t.cleanup();
  }
});

test('an ordinary JSON route refuses a body over 1 MB and still takes one under it', async () => {
  const t = makeTestApp();
  try {
    const { token } = await setupAdmin(t);
    const auth = { authorization: `Bearer ${token}` };
    const over = JSON.stringify({ name: 'y'.repeat(MB + 1) });
    const streamedOver = await rawPost(t, '/api/v1/reactions', streamed(over), auth);
    assert.equal(streamedOver.status, 413);
    const declaredOver = await t.app.request('/api/v1/me', { method: 'PATCH', body: over, headers: { ...auth, 'content-type': 'application/json', 'content-length': String(over.length) } });
    assert.equal(declaredOver.status, 413);
    const under = JSON.stringify({ name: 'y'.repeat(MB - 100) });
    const ok = await t.app.request('/api/v1/me', { method: 'PATCH', body: streamed(under), headers: { ...auth, 'content-type': 'application/json' }, duplex: 'half' } as RequestInit);
    assert.notEqual(ok.status, 413, 'a body under the cap reaches the route');
    assert.equal(ok.status, 400, 'and the route judges it (the name is too long)');
  } finally {
    t.cleanup();
  }
});

test('uploads keep their own larger limit', async () => {
  const t = makeTestApp({ maxUploadBytes: 3 * MB });
  try {
    const { admin, workspace } = await setupAdmin(t);
    const form = new FormData();
    form.append('workspaceId', String(workspace.id));
    form.append('file', new Blob([new Uint8Array(2 * MB).fill(65)], { type: 'text/plain' }), 'big.txt');
    const up = await admin.req('POST', '/files', form);
    assert.equal(up.status, 201, JSON.stringify(up.json));
    assert.equal(up.json.size ?? up.json.file?.size ?? 2 * MB, 2 * MB);

    const tooBig = new FormData();
    tooBig.append('workspaceId', String(workspace.id));
    tooBig.append('file', new Blob([new Uint8Array(4 * MB)], { type: 'text/plain' }), 'huge.txt');
    const refused = await admin.req('POST', '/files', tooBig, { 'idempotency-key': 'upload-1' });
    assert.equal(refused.status, 413, 'an upload past its own cap is refused even when a fingerprint would read it first');
  } finally {
    t.cleanup();
  }
});

test('password fields have a maximum length', async () => {
  const t = makeTestApp();
  try {
    const { admin } = await setupAdmin(t);
    const long = 'p'.repeat(1025);
    const login = await t.client().post('/auth/login', { email: 'admin@example.com', password: long });
    assert.equal(login.status, 400);
    assert.equal(login.json.error.code, 'validation_error');
    const change = await admin.post('/me/password', { currentPassword: long, newPassword: 'another horse' });
    assert.equal(change.status, 400);
    const email = await admin.post('/me/email', { email: 'new@example.com', password: long });
    assert.equal(email.status, 400);
    const okLogin = await t.client().post('/auth/login', { email: 'admin@example.com', password: 'correct horse' });
    assert.equal(okLogin.status, 200);
  } finally {
    t.cleanup();
  }
});
