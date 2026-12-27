import assert from 'node:assert/strict';
import { test } from 'node:test';
import { now, one, run } from '../db/db.ts';
import { makeTestApp, setupAdmin } from '../testing.ts';

// An account made with Google or Apple has no password to confirm with; a fresh sign-in stands in.
test('an account without a password deletes itself and its team after signing in again, not before', async () => {
  const t = makeTestApp();
  try {
    const { admin, user, workspace } = await setupAdmin(t);
    run(t.db, 'UPDATE users SET password_hash = NULL WHERE id = ?', user.id);
    run(t.db, 'UPDATE sessions SET reauth_at = ? WHERE user_id = ?', now() - 3600, user.id);
    const stale = await admin.post(`/workspaces/${workspace.id}/delete`, {});
    assert.equal(stale.status, 403);
    assert.equal(stale.json.code, 'reauth_required');
    assert.equal((await admin.post('/me/delete', {})).json.code, 'reauth_required');
    assert.ok(one(t.db, 'SELECT 1 FROM workspaces WHERE id = ?', workspace.id));

    // Signing in again (here, as the Google callback's new session would) makes the session fresh.
    run(t.db, 'UPDATE sessions SET reauth_at = ? WHERE user_id = ?', now(), user.id);
    assert.equal((await admin.post(`/workspaces/${workspace.id}/delete`, {})).status, 200);
    assert.equal(one(t.db, 'SELECT 1 FROM workspaces WHERE id = ?', workspace.id), undefined);
    const gone = await admin.post('/me/delete', {});
    assert.equal(gone.status, 200, JSON.stringify(gone.json));
    const row = one<{ removed: number }>(t.db, 'SELECT removed FROM users WHERE id = ?', user.id);
    assert.ok(row, 'the account row stays, marked removed');
    assert.equal(row.removed, 1);
  } finally {
    t.cleanup();
  }
});

test('an account with a password still needs it, however fresh the session', async () => {
  const t = makeTestApp();
  try {
    const { admin, workspace } = await setupAdmin(t);
    const missing = await admin.post(`/workspaces/${workspace.id}/delete`, {});
    assert.equal(missing.status, 422);
    assert.equal(missing.json.errors[0].pointer, '/password');
    assert.equal((await admin.post('/me/delete', {})).status, 422);
    assert.equal((await admin.post('/me/delete', { password: 'wrong one' })).status, 401);
    assert.ok(one(t.db, 'SELECT 1 FROM workspaces WHERE id = ?', workspace.id));
  } finally {
    t.cleanup();
  }
});
