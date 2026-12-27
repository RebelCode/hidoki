import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { openDb } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { prepareSetupCode, setupCodeMatches } from '../services/setup.ts';
import { makeTestApp, setupAdmin, TEST_SETUP_CODE } from '../testing.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

test('setup-status carries the support address only when the server sets one', async () => {
  assert.equal((await t.client().get('/setup-status')).json.supportEmail, null);
  t.deps.config.supportEmail = 'help@example.org';
  assert.equal((await t.client().get('/setup-status')).json.supportEmail, 'help@example.org');
});

test('setup creates the first admin, workspace and default channel once', async () => {
  const anon = t.client();
  assert.deepEqual((await anon.get('/setup-status')).json, { needsSetup: true, setupCodeRequired: true, signupAllowed: false, supportEmail: null });
  const { admin, user, workspace } = await setupAdmin(t);
  assert.equal(user.email, 'admin@example.com');
  assert.equal(workspace.role, 'ADMIN');
  assert.ok(workspace.defaultChannelId);
  assert.ok(admin.cookie?.startsWith('hidoki_session='));
  assert.deepEqual((await anon.get('/setup-status')).json, { needsSetup: false, setupCodeRequired: false, signupAllowed: false, supportEmail: null });
  const again = await t.client().post('/setup', { name: 'X', email: 'x@example.com', password: 'password123', workspaceName: 'Y', setupCode: TEST_SETUP_CODE });
  assert.equal(again.status, 409);
  assert.equal(again.json.error.code, 'already_setup');
  const me = await admin.get('/auth/me');
  assert.equal(me.status, 200);
  assert.equal(me.json.workspaces.length, 1);
});

test('login, session cookie, bearer session token and logout', async () => {
  await setupAdmin(t);
  const c = t.client();
  const bad = await c.post('/auth/login', { email: 'admin@example.com', password: 'nope-nope' });
  assert.equal(bad.status, 401);
  assert.equal(bad.json.error.code, 'invalid_credentials');
  const res = await c.post('/auth/login', { email: 'ADMIN@example.com', password: 'correct horse' });
  assert.equal(res.status, 200);
  assert.ok(res.json.token);
  assert.equal((await c.get('/auth/me')).status, 200);

  const bearer = t.client();
  bearer.bearer = res.json.token;
  bearer.csrf = false;
  assert.equal((await bearer.get('/auth/me')).json.user.email, 'admin@example.com');

  assert.equal((await c.post('/auth/logout')).status, 200);
  assert.equal(c.cookie, null);
  assert.equal((await c.get('/auth/me')).status, 401);
  assert.equal((await bearer.get('/auth/me')).status, 401);
});

test('api tokens authenticate until revoked', async () => {
  const { admin } = await setupAdmin(t);
  const created = await admin.post('/me/tokens', { name: 'ci' });
  assert.equal(created.status, 201);
  const api = t.client();
  api.bearer = created.json.token;
  api.csrf = false;
  assert.equal((await api.get('/auth/me')).status, 200);
  assert.equal((await api.patch('/me', { profession: 'Engineer' })).json.user.profession, 'Engineer');
  const list = await admin.get('/me/tokens');
  assert.equal(list.json.tokens.length, 1);
  assert.ok(list.json.tokens[0].lastUsedAt);
  assert.equal((await admin.del(`/me/tokens/${created.json.apiToken.id}`)).status, 200);
  assert.equal((await api.get('/auth/me')).status, 401);
});

test('cookie-authenticated mutations require the CSRF header; bearer ones do not', async () => {
  const { admin, token } = await setupAdmin(t);
  admin.csrf = false;
  const blocked = await admin.patch('/me', { profession: 'X' });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.json.error.code, 'csrf');
  assert.equal((await admin.get('/auth/me')).status, 200);
  admin.csrf = true;
  assert.equal((await admin.patch('/me', { profession: 'X' })).status, 200);
  const bearer = t.client();
  bearer.bearer = token;
  bearer.csrf = false;
  assert.equal((await bearer.patch('/me', { profession: 'Y' })).status, 200);
});

test('login is rate limited', async () => {
  await setupAdmin(t);
  const c = t.client();
  const statuses: number[] = [];
  for (let i = 0; i < 12; i++) statuses.push((await c.post('/auth/login', { email: 'admin@example.com', password: 'wrong-pass' })).status);
  assert.deepEqual(statuses.slice(0, 5), Array(5).fill(401));
  assert.deepEqual(statuses.slice(5), Array(7).fill(429));
});

test('password reset sends a link that sets a new password and ends sessions', async () => {
  const { admin } = await setupAdmin(t);
  const anon = t.client();
  assert.equal((await anon.post('/auth/password-reset', { email: 'nobody@example.com' })).status, 200);
  assert.equal(t.mails.length, 0);
  assert.equal((await anon.post('/auth/password-reset', { email: 'admin@example.com' })).status, 200);
  assert.equal(t.mails.length, 1);
  const token = /\/reset\/(\S+)/.exec(t.mails[0]!.text)![1]!;
  const confirm = await anon.post('/auth/password-reset/confirm', { token, password: 'brand new pass' });
  assert.equal(confirm.status, 200);
  assert.equal((await anon.post('/auth/password-reset/confirm', { token, password: 'another pass' })).status, 400);
  assert.equal((await admin.get('/auth/me')).status, 401);
  assert.equal((await anon.post('/auth/login', { email: 'admin@example.com', password: 'brand new pass' })).status, 200);
});

test('errors use the standard shape and unknown api routes 404', async () => {
  const res = await t.client().get('/nope');
  assert.equal(res.status, 404);
  assert.equal(res.json.error.code, 'not_found');
  const invalid = await t.client().post('/setup', { email: 'not-an-email' });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.error.code, 'validation_error');
});

test('changing or resetting the password revokes api tokens and other sessions', async () => {
  const { admin } = await setupAdmin(t);
  const api = t.client();
  api.csrf = false;
  api.bearer = (await admin.post('/me/tokens', { name: 'ci' })).json.token;
  const second = t.client();
  await second.post('/auth/login', { email: 'admin@example.com', password: 'correct horse' });
  assert.equal((await api.get('/auth/me')).status, 200);

  assert.equal((await admin.post('/me/password', { currentPassword: 'correct horse', newPassword: 'battery staple' })).status, 200);
  assert.equal((await api.get('/auth/me')).status, 401);
  assert.equal((await second.get('/auth/me')).status, 401);
  assert.equal((await admin.get('/auth/me')).status, 200);
  assert.equal((await admin.get('/me/tokens')).json.tokens.length, 0);

  api.bearer = (await admin.post('/me/tokens', { name: 'ci2' })).json.token;
  assert.equal((await api.get('/auth/me')).status, 200);
  await t.client().post('/auth/password-reset', { email: 'admin@example.com' });
  const token = /\/reset\/(\S+)/.exec(t.mails.at(-1)!.text)![1]!;
  assert.equal((await t.client().post('/auth/password-reset/confirm', { token, password: 'another one' })).status, 200);
  assert.equal((await api.get('/auth/me')).status, 401);
  assert.equal((await admin.get('/auth/me')).status, 401);
});

test('cookie-less browser requests also need the CSRF header (login CSRF)', async () => {
  await setupAdmin(t);
  const c = t.client();
  c.csrf = false;
  const forged = await c.req('POST', '/auth/login', undefined, { 'content-type': 'text/plain' });
  assert.equal(forged.status, 403);
  const raw = await t.app.request('/api/v1/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'correct horse' }),
  });
  assert.equal(raw.status, 403);
  assert.equal(raw.headers.get('set-cookie'), null);
  c.csrf = true;
  assert.equal((await c.post('/auth/login', { email: 'admin@example.com', password: 'correct horse' })).status, 200);
  const hook = await t.app.request('/api/v1/hooks/not-a-token', { method: 'POST', body: '{}' });
  assert.notEqual(hook.status, 403);
});

test('two confirmations of one reset token: only one changes the password', async () => {
  await setupAdmin(t);
  await t.client().post('/auth/password-reset', { email: 'admin@example.com' });
  const token = /\/reset\/(\S+)/.exec(t.mails.at(-1)!.text)![1]!;
  const [a, b] = await Promise.all([
    t.client().post('/auth/password-reset/confirm', { token, password: 'first password' }),
    t.client().post('/auth/password-reset/confirm', { token, password: 'second password' }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 400]);
  const winner = a.status === 200 ? 'first password' : 'second password';
  const loser = a.status === 200 ? 'second password' : 'first password';
  assert.equal((await t.client().post('/auth/login', { email: 'admin@example.com', password: loser })).status, 401);
  assert.equal((await t.client().post('/auth/login', { email: 'admin@example.com', password: winner })).status, 200);
});

test('setup requires the one-time setup code, which stops working afterwards', async () => {
  const body = { name: 'Eve', email: 'eve@example.com', password: 'password123', workspaceName: 'Evil' };
  const anon = t.client();
  const missing = await anon.post('/setup', body);
  assert.equal(missing.status, 400);
  const wrong = await anon.post('/setup', { ...body, setupCode: 'AAAA-BBBB-CCCC' });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.json.error.code, 'invalid_setup_code');
  assert.equal(anon.cookie, null);
  assert.deepEqual((await anon.get('/setup-status')).json.needsSetup, true);

  const ok = await anon.post('/setup', { ...body, name: 'Ada', email: 'ada@example.com', setupCode: 'test setup code' });
  assert.equal(ok.status, 201);
  assert.equal(t.db.prepare("SELECT count(*) AS n FROM settings WHERE key = 'setup_code_hash'").get()!.n, 0);
  const reuse = await t.client().post('/setup', { ...body, setupCode: TEST_SETUP_CODE });
  assert.equal(reuse.status, 409);
});

test('setup code: generated when unset, env code must be long enough, cleared once users exist', () => {
  const db = openDb(':memory:');
  migrate(db);
  const generated = prepareSetupCode(db, null);
  assert.equal(generated.source, 'generated');
  assert.match(generated.code!, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.ok(setupCodeMatches(db, generated.code!.toLowerCase()));
  assert.equal(String(db.prepare("SELECT value FROM settings WHERE key = 'setup_code_hash'").get()!.value).includes(generated.code!), false);
  const next = prepareSetupCode(db, null);
  assert.equal(setupCodeMatches(db, generated.code!), false);
  assert.ok(setupCodeMatches(db, next.code!));
  assert.throws(() => prepareSetupCode(db, 'short'), /at least 12/);
  db.exec("INSERT INTO users (id, email, name, created_at) VALUES (1, 'a@example.com', 'A', 0)");
  assert.equal(prepareSetupCode(db, 'LONG-ENOUGH-CODE').source, 'none');
  assert.equal(setupCodeMatches(db, next.code!), false);
});

test('changing email needs the password and a confirmation link sent to the new address', async () => {
  const { admin } = await setupAdmin(t);
  const direct = await admin.patch('/me', { email: 'new@example.com' });
  assert.equal(direct.status, 400);
  assert.equal(direct.json.error.code, 'email_change_requires_confirmation');
  assert.equal((await admin.patch('/me', { email: 'Admin@Example.com', profession: 'Ops' })).status, 200);

  assert.equal((await admin.post('/me/email', { email: 'new@example.com', password: 'correct horse' })).json.error.code, 'email_change_unavailable');
  t.deps.mailer.enabled = true;
  assert.equal((await admin.post('/me/email', { email: 'new@example.com', password: 'wrong' })).status, 401);
  const sent = t.mails.length;
  assert.equal((await admin.post('/me/email', { email: 'new@example.com', password: 'correct horse' })).status, 202);
  const [toNew, toOld] = t.mails.slice(sent);
  assert.equal(toNew!.to, 'new@example.com');
  assert.equal(toOld!.to.toLowerCase(), 'admin@example.com');
  assert.doesNotMatch(toOld!.text, /confirm-email/);
  assert.equal((await admin.get('/auth/me')).json.user.email.toLowerCase(), 'admin@example.com');

  const token = /\/confirm-email\/(\S+)/.exec(toNew!.text)![1]!;
  const confirmed = await t.client().post('/me/email/confirm', { token });
  assert.equal(confirmed.status, 200);
  assert.equal(confirmed.json.user.email, 'new@example.com');
  assert.equal((await t.client().post('/me/email/confirm', { token })).status, 400);
  assert.equal((await t.client().post('/auth/login', { email: 'new@example.com', password: 'correct horse' })).status, 200);
});

test('asking to move to an email that is taken looks the same and sends nothing to it', async () => {
  const { admin, workspace } = await setupAdmin(t);
  const inv = await admin.post(`/workspaces/${workspace.id}/invites`, { email: 'taken@example.com' });
  await t.client().post(`/invites/${inv.json.link.split('/invite/')[1]}/accept`, { name: 'T', password: 'password123' });
  t.deps.mailer.enabled = true;
  const sent = t.mails.length;
  assert.equal((await admin.post('/me/email', { email: 'taken@example.com', password: 'correct horse' })).status, 202);
  assert.equal(t.mails.slice(sent).some((m) => m.to === 'taken@example.com'), false);
  assert.equal(t.db.prepare('SELECT count(*) AS n FROM email_changes').get()!.n, 0);
});

async function startEmailChange(t: ReturnType<typeof makeTestApp>, admin: Awaited<ReturnType<typeof setupAdmin>>['admin'], password = 'correct horse') {
  t.deps.mailer.enabled = true;
  const sent = t.mails.length;
  assert.equal((await admin.post('/me/email', { email: 'new@example.com', password })).status, 202);
  const [toNew, toOld] = t.mails.slice(sent);
  return {
    confirm: /\/confirm-email\/(\S+)/.exec(toNew!.text)![1]!,
    cancel: /\/cancel-email\/(\S+)/.exec(toOld!.text)![1]!,
  };
}

test('a password change drops a pending email change', async () => {
  const { admin } = await setupAdmin(t);
  const { confirm } = await startEmailChange(t, admin);
  assert.equal((await admin.post('/me/password', { currentPassword: 'correct horse', newPassword: 'battery staple' })).status, 200);
  assert.equal((await t.client().post('/me/email/confirm', { token: confirm })).status, 400);
});

test('a password reset drops a pending email change', async () => {
  const { admin } = await setupAdmin(t);
  const { confirm } = await startEmailChange(t, admin);
  await t.client().post('/auth/password-reset', { email: 'admin@example.com' });
  const reset = /\/reset\/(\S+)/.exec(t.mails.at(-1)!.text)![1]!;
  assert.equal((await t.client().post('/auth/password-reset/confirm', { token: reset, password: 'brand new pass' })).status, 200);
  assert.equal((await t.client().post('/me/email/confirm', { token: confirm })).status, 400);
});

test('confirming an email change ends other sessions and outstanding reset links', async () => {
  const { admin } = await setupAdmin(t);
  const other = t.client();
  await other.post('/auth/login', { email: 'admin@example.com', password: 'correct horse' });
  await t.client().post('/auth/password-reset', { email: 'admin@example.com' });
  const reset = /\/reset\/(\S+)/.exec(t.mails.at(-1)!.text)![1]!;
  const { confirm } = await startEmailChange(t, admin);
  assert.equal((await admin.post('/me/email/confirm', { token: confirm })).status, 200);
  assert.equal((await admin.get('/auth/me')).status, 200);
  assert.equal((await other.get('/auth/me')).status, 401);
  assert.equal((await t.client().post('/auth/password-reset/confirm', { token: reset, password: 'hijacked pass' })).status, 400);
});

test('the notice to the old address carries a working cancel link', async () => {
  const { admin } = await setupAdmin(t);
  const { confirm, cancel } = await startEmailChange(t, admin);
  assert.equal((await t.client().post('/me/email/cancel', { token: cancel })).status, 200);
  assert.equal((await t.client().post('/me/email/confirm', { token: confirm })).status, 400);
  assert.equal((await t.client().post('/me/email/cancel', { token: cancel })).status, 400);
  assert.equal((await admin.get('/auth/me')).json.user.email, 'admin@example.com');
});

test('a password reset answers the same for an account whose mail cannot be put together', async () => {
  await setupAdmin(t);
  t.db.exec('ALTER TABLE users RENAME COLUMN lang TO lang_unreadable');
  const anon = t.client();
  const unknown = await anon.post('/auth/password-reset', { email: 'nobody@example.com' });
  const known = await anon.post('/auth/password-reset', { email: 'admin@example.com' });
  assert.equal(known.status, 200);
  assert.deepEqual(known.json, unknown.json);
});
