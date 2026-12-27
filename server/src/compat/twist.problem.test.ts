import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hono } from 'hono';
import { makeTestApp } from '../testing.ts';
import { twistCompat } from './twist.ts';
import { seed, v3 } from './twist.testkit.ts';

// A session bearer gets the newest API version, so registry routes answer problem+json to the
// adapter; a legacy token still gets the { error } shape. Both must reach the Twist client as
// the same error_string.
async function sessionToken(t: ReturnType<typeof makeTestApp>) {
  const res = await t.app.request('/api/v1/auth/login', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-requested-with': 'hidoki' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'correct horse' }),
  });
  return ((await res.json()) as { token: string }).token;
}

test('a problem+json error from the API becomes the Twist error_string', async () => {
  const t = makeTestApp({ twistCompat: true });
  try {
    const s = await seed(t);
    const session = await sessionToken(t);
    const missing = await v3(t, 'GET', 'threads/getone?id=999999', { token: session });
    assert.equal(missing.status, 404);
    assert.equal(missing.json.error_code, 404);
    assert.equal(missing.json.error_string, 'Not found');
    const legacy = await v3(t, 'GET', 'threads/getone?id=999999', { token: s.adminToken });
    assert.equal(legacy.status, 404);
    assert.equal(legacy.json.error_string, missing.json.error_string);
  } finally {
    t.cleanup();
  }
});

test('a validation problem reports the first failing field like the legacy message did', async () => {
  const t = makeTestApp({ twistCompat: true });
  try {
    const s = await seed(t);
    const session = await sessionToken(t);
    const res = await v3(t, 'POST', 'threads/add', { token: session, form: { channel_id: String(s.channel.id), title: '', content: 'x' } });
    assert.equal(res.status, 400);
    assert.match(res.json.error_string, /title/);
  } finally {
    t.cleanup();
  }
});

// The adapter re-dispatches through the API, and a registry route answers problem+json whenever
// the request carries a dated version, so the adapter reads that shape as well as the legacy one.
function compatOver(respond: () => Response) {
  const api = { request: async () => respond() } as never;
  const app = new Hono();
  app.route('/api/v3', twistCompat(api, { config: { publicUrl: 'http://localhost:8080' }, db: undefined } as never));
  return app;
}
const problem = (status: number, extra: Record<string, unknown> = {}) => new Response(JSON.stringify({
  type: '/problems/x', title: 'Title', status, detail: 'Detail from the problem', code: 'x', requestId: 'r', retryable: false, ...extra,
}), { status, headers: { 'content-type': 'application/problem+json' } });

test('the adapter reads problem+json from the API instead of the legacy error object', async () => {
  const app = compatOver(() => problem(404));
  const res = await app.request('/api/v3/threads/getone?id=1');
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error_code: 404, error_string: 'Detail from the problem' });
});

test('a problem+json validation error names the first failing field and keeps Retry-After', async () => {
  const withField = compatOver(() => problem(422, { errors: [{ pointer: '/title', detail: 'Required', code: 'required' }] }));
  const bad = await (await withField.request('/api/v3/threads/getone?id=1')).json() as { error_string: string };
  assert.equal(bad.error_string, 'title: Required');
  const limited = compatOver(() => { const r = problem(429); r.headers.set('retry-after', '7'); return r; });
  const res = await limited.request('/api/v3/threads/getone?id=1');
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('retry-after'), '7');
});
