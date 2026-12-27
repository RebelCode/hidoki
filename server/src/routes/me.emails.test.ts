import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hashToken } from '../auth/crypto.ts';
import { all, now, one, run, tx } from '../db/db.ts';
import { insertUser } from '../services/users.ts';
import { makeTestApp, setupAdmin } from '../testing.ts';

async function setup() {
  const t = makeTestApp();
  t.deps.mailer.enabled = true;
  const { admin, user } = await setupAdmin(t);
  return { t, admin, user };
}
const tokenIn = (m: { text: string }) => /confirm-added-email\/(\S+)/.exec(m.text)![1]!;

test('an extra email joins the account only after its link is opened, and can be removed', async () => {
  const { t, admin, user } = await setup();
  try {
    const add = await admin.post('/me/emails', { email: 'Ada.Home@example.com', password: 'correct horse' });
    assert.equal(add.status, 202, JSON.stringify(add.json));
    assert.equal(t.mails.length, 1);
    assert.equal(t.mails[0]!.to, 'Ada.Home@example.com');
    assert.deepEqual((await admin.get('/me/emails')).json.emails, [], 'not linked before the link is opened');

    const token = tokenIn(t.mails[0]!);
    assert.equal((await t.client().post('/me/emails/confirm', { token })).status, 200);
    const list = (await admin.get('/me/emails')).json;
    assert.equal(list.primary, user.email);
    assert.deepEqual(list.emails.map((e: { email: string }) => e.email), ['Ada.Home@example.com']);
    assert.equal((await t.client().post('/me/emails/confirm', { token })).status, 400, 'a link works once');

    const del = await admin.del('/me/emails/' + list.emails[0].id);
    assert.equal(del.status, 200);
    assert.deepEqual(del.json.emails, []);
    assert.equal((await admin.del('/me/emails/' + list.emails[0].id)).status, 404);
  } finally {
    t.cleanup();
  }
});

test('adding needs the password and refuses addresses already on your account', async () => {
  const { t, admin, user } = await setup();
  try {
    assert.equal((await admin.post('/me/emails', { email: 'x@example.com', password: 'wrong' })).status, 401);
    const primary = await admin.post('/me/emails', { email: user.email.toUpperCase(), password: 'correct horse' });
    assert.equal(primary.status, 409);
    assert.equal(primary.json.error.code, 'email_already_linked');
    assert.equal(t.mails.length, 0, 'nothing was sent');
  } finally {
    t.cleanup();
  }
});

test('a confirmed extra email is taken: no second link, no account with it, and an expired link fails', async () => {
  const { t, admin, user } = await setup();
  try {
    await admin.post('/me/emails', { email: 'home@example.com', password: 'correct horse' });
    assert.equal((await t.client().post('/me/emails/confirm', { token: tokenIn(t.mails[0]!) })).status, 200);
    assert.equal((await admin.post('/me/emails', { email: 'home@example.com', password: 'correct horse' })).status, 409, 'already yours');

    // A new account can't take it.
    assert.throws(() => tx(t.db, () => insertUser(t.db, { email: 'HOME@example.com', name: 'Other', passwordHash: null })), /already exists/);

    run(t.db, 'INSERT INTO email_additions (token_hash, user_id, email, created_at) VALUES (?, ?, ?, ?)', hashToken('stale'), user.id, 'old@example.com', now() - 3 * 86400);
    assert.equal((await t.client().post('/me/emails/confirm', { token: 'stale' })).status, 400);
    assert.deepEqual(all<{ email: string }>(t.db, 'SELECT email FROM user_emails').map((r) => r.email), ['home@example.com']);
    assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM users WHERE email = ?', 'home@example.com')!.n, 0);
  } finally {
    t.cleanup();
  }
});
