import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hashPassword, hashToken } from '../auth/crypto.ts';
import { now, one, run } from '../db/db.ts';
import { inviteUser, makeTestApp, setupAdmin } from '../testing.ts';

// An address someone confirmed as an extra on their account is theirs for invites: an invite to it
// is accepted as that account, and the person counts as already in the team. Sign-in still goes by
// the primary email, and an address that was only asked for, never confirmed, belongs to nobody.

async function setup() {
  const t = makeTestApp();
  const { admin, workspace } = await setupAdmin(t);
  const ws = workspace.id as number;
  const bo = await inviteUser(t, admin, ws, 'bo@example.com', 'USER');
  run(t.db, 'INSERT INTO user_emails (user_id, email, added_at) VALUES (?, ?, ?)', bo.user.id, 'bo.work@example.com', now());
  // Someone asked to add this one but never opened the link.
  run(t.db, 'INSERT INTO email_additions (token_hash, user_id, email, created_at) VALUES (?, ?, ?, ?)', hashToken('pending-token'), bo.user.id, 'maybe@example.com', now());
  const other = await setupOther(t, admin);
  return { t, admin, ws, bo, other };
}

// A second team, where bo isn't a member yet.
async function setupOther(t: ReturnType<typeof makeTestApp>, admin: ReturnType<ReturnType<typeof makeTestApp>['client']>) {
  const res = await admin.post('/workspaces', { name: 'Other' });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json.workspace.id as number;
}

const tokenOf = (link: string) => link.split('/invite/')[1]!;

test('an invite to a confirmed extra address is accepted by its owner, signed in', async () => {
  const { t, admin, bo, other } = await setup();
  try {
    const inv = await admin.post('/workspaces/' + other + '/invites', { email: 'bo.work@example.com', role: 'USER' });
    assert.equal(inv.status, 201, JSON.stringify(inv.json));
    const preview = await t.client().get('/invites/' + tokenOf(inv.json.link));
    assert.equal(preview.json.accountExists, true, 'the preview sends them to sign in');
    const accepted = await bo.client.post('/invites/' + tokenOf(inv.json.link) + '/accept', {});
    assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
    assert.equal(one<{ role: string }>(t.db, 'SELECT role FROM workspace_users WHERE workspace_id = ? AND user_id = ? AND removed = 0', other, bo.user.id)?.role, 'USER');
  } finally {
    t.cleanup();
  }
});

test('signed out, an invite to an extra address asks its owner to sign in', async () => {
  const { t, admin, other } = await setup();
  try {
    const inv = await admin.post('/workspaces/' + other + '/invites', { email: 'bo.work@example.com', role: 'USER' });
    const res = await t.client().post('/invites/' + tokenOf(inv.json.link) + '/accept', { name: 'Someone', password: 'a long password' });
    assert.equal(res.status, 409);
    assert.equal(res.json.error.code, 'login_required');
  } finally {
    t.cleanup();
  }
});

test('inviting an extra address of someone already in the team says so', async () => {
  const { t, admin, ws } = await setup();
  try {
    const res = await admin.post('/workspaces/' + ws + '/invites', { email: 'BO.work@example.com', role: 'USER' });
    assert.equal(res.status, 409, JSON.stringify(res.json));
    assert.equal(res.json.error.code, 'already_member');
  } finally {
    t.cleanup();
  }
});

test('the join link sends no invite to an extra address of a member', async () => {
  const { t, admin, ws } = await setup();
  try {
    t.deps.mailer.enabled = true;
    const link = (await admin.get('/workspaces/' + ws + '/invite-link')).json.link as string;
    const before = t.mails.length;
    assert.equal((await t.client().post('/join/' + link.split('/join/')[1] + '/request', { email: 'bo.work@example.com' })).status, 202);
    assert.equal(t.mails.length, before, 'no mail for a member');
    assert.equal(one(t.db, "SELECT 1 FROM invites WHERE email = 'bo.work@example.com'"), undefined);
  } finally {
    t.cleanup();
  }
});

test('an unconfirmed extra blocks nobody, and the extra is not a way to sign in', async () => {
  const { t, admin, bo, other } = await setup();
  try {
    const inv = await admin.post('/workspaces/' + other + '/invites', { email: 'maybe@example.com', role: 'USER' });
    const created = await t.client().post('/invites/' + tokenOf(inv.json.link) + '/accept', { name: 'Maybe', password: 'a long password' });
    assert.equal(created.status, 200, 'the address was never confirmed, so a new account takes it');
    const refused = await bo.client.post('/invites/' + tokenOf((await admin.post('/workspaces/' + other + '/invites', { email: 'nobody@example.com' })).json.link) + '/accept', {});
    assert.equal(refused.json.error.code, 'invite_email_mismatch', 'control: an address that isn\'t yours is refused');

    run(t.db, 'UPDATE users SET password_hash = ? WHERE id = ?', await hashPassword('correct horse'), bo.user.id);
    assert.equal((await t.client().post('/auth/login', { email: 'bo@example.com', password: 'correct horse' })).status, 200, 'control: the primary signs in');
    assert.equal((await t.client().post('/auth/login', { email: 'bo.work@example.com', password: 'correct horse' })).status, 401);
  } finally {
    t.cleanup();
  }
});
