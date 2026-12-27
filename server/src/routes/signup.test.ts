import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { makeTestApp, setupAdmin } from '../testing.ts';

let t: ReturnType<typeof makeTestApp>;
afterEach(() => t.cleanup());

const email = 'sam@example.com';
const linkToken = (text: string) => /\/verify\/(\S+)/.exec(text)![1]!;
const finish = { name: 'Sam', password: 'password123', workspaceName: 'Sam Co' };

test('sign-up is off by default', async () => {
  t = makeTestApp();
  await setupAdmin(t);
  const res = await t.client().post('/signup', { email });
  assert.equal(res.status, 403);
  assert.equal(res.json.error.code, 'signup_disabled');
  assert.equal((await t.client().get('/setup-status')).json.signupAllowed, false);
});

test('sign-up needs setup finished first', async () => {
  t = makeTestApp({ allowSignup: true });
  assert.equal((await t.client().post('/signup', { email })).json.error.code, 'setup_required');
});

test('sign-up takes only an email; the link leads to choosing a password, which creates the account and workspace', async () => {
  t = makeTestApp({ allowSignup: true });
  const { admin, workspace: acme } = await setupAdmin(t);
  const anon = t.client();
  const res = await anon.post('/signup', { email, password: 'ignored-here', name: 'Sam', workspaceName: 'Sneaky <b>Name</b>' });
  assert.equal(res.status, 202);
  assert.equal(anon.cookie, null);
  const cols = (t.db.prepare('PRAGMA table_info(signups)').all() as { name: string }[]).map((c) => c.name);
  assert.deepEqual(cols.sort(), ['created_at', 'email', 'token_hash']);
  const mail = t.mails.at(-1)!;
  assert.equal(mail.to, email);
  assert.doesNotMatch(mail.subject + mail.text, /Sneaky|Sam Co|Sam\b/);
  assert.equal(t.db.prepare("SELECT count(*) AS n FROM users WHERE email = 'sam@example.com'").get()!.n, 0);

  const token = linkToken(mail.text);
  assert.deepEqual((await anon.get(`/signup/${token}`)).json.email, email);
  assert.equal((await anon.get('/signup/nope')).status, 404);
  assert.equal((await anon.post('/signup/complete', { ...finish, token: 'wrong' })).status, 400);
  const done = await anon.post('/signup/complete', { ...finish, token });
  assert.equal(done.status, 201);
  assert.equal(done.json.workspace.name, 'Sam Co');
  assert.equal(done.json.workspace.role, 'ADMIN');
  assert.ok(anon.cookie);
  assert.equal((await anon.get(`/workspaces/${acme.id}`)).status, 404);
  assert.equal((await admin.get(`/workspaces/${done.json.workspace.id}`)).status, 404);
  assert.equal((await anon.post('/signup/complete', { ...finish, token })).status, 400);
  assert.equal((await t.client().post('/auth/login', { email, password: finish.password })).status, 200);
});

test('existing and new emails get the same immediate answer, even when mail is slow', { timeout: 5000 }, async () => {
  t = makeTestApp({ allowSignup: true });
  await setupAdmin(t);
  const sent: string[] = [];
  t.deps.mailer.send = (m) => {
    sent.push(m.to);
    return new Promise(() => {});
  };
  const existing = await t.client().post('/signup', { email: 'ADMIN@example.com' });
  const fresh = await t.client().post('/signup', { email });
  assert.equal(existing.status, 202);
  assert.equal(fresh.status, 202);
  assert.deepEqual(existing.json, fresh.json);
  assert.deepEqual(sent, ['ADMIN@example.com', email]);
  assert.equal(t.db.prepare("SELECT count(*) AS n FROM signups WHERE email = 'ADMIN@example.com'").get()!.n, 0);
});

test('only the latest link for an email works', async () => {
  t = makeTestApp({ allowSignup: true });
  await setupAdmin(t);
  await t.client().post('/signup', { email });
  const first = linkToken(t.mails.at(-1)!.text);
  await t.client().post('/signup', { email });
  const second = linkToken(t.mails.at(-1)!.text);
  assert.equal((await t.client().post('/signup/complete', { ...finish, token: first })).status, 400);
  assert.equal((await t.client().post('/signup/complete', { ...finish, token: second })).status, 201);
});

test('an existing email gets the same answer when its mail cannot be put together', async () => {
  t = makeTestApp({ allowSignup: true });
  await setupAdmin(t);
  // Every email looks up the recipient's language; without the column that lookup throws.
  t.db.exec('ALTER TABLE users RENAME COLUMN lang TO lang_unreadable');
  const existing = await t.client().post('/signup', { email: 'admin@example.com' });
  const fresh = await t.client().post('/signup', { email });
  assert.equal(existing.status, 202);
  assert.equal(fresh.status, 202);
  assert.deepEqual(existing.json, fresh.json);
});
