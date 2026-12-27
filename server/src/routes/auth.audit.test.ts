import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hashPassword } from '../auth/crypto.ts';
import { all, run } from '../db/db.ts';
import { makeTestApp, setupAdmin } from '../testing.ts';

type Row = { operation_id: string; actor_user_id: number | null; target_id: number | null; user_agent: string | null; status: string };
const rows = (db: Parameters<typeof all>[0], op: string) => all<Row>(db, 'SELECT * FROM audit_log WHERE operation_id = ? ORDER BY id', op);

test('a sign-in writes one audit row under the person who signed in, a failed one none, and a sign-out one more', async () => {
  const t = makeTestApp();
  try {
    const { user } = await setupAdmin(t);
    const secret = 'walk the line slowly';
    run(t.db, 'UPDATE users SET password_hash = ? WHERE id = ?', await hashPassword(secret), user.id);
    const before = rows(t.db, 'signIn').length;
    const client = t.client();
    const wrong = await client.req('POST', '/auth/login', { email: user.email, password: 'not it at all' }, { 'user-agent': 'audit-test/1' });
    assert.equal(wrong.status, 401);
    assert.equal(rows(t.db, 'signIn').length, before, 'a failed sign-in writes nothing');

    const ok = await client.req('POST', '/auth/login', { email: user.email, password: secret }, { 'user-agent': 'audit-test/1' });
    assert.equal(ok.status, 200);
    const signIns = rows(t.db, 'signIn');
    assert.equal(signIns.length, before + 1);
    const row = signIns.at(-1)!;
    assert.equal(row.actor_user_id, user.id);
    assert.equal(row.target_id, user.id);
    assert.equal(row.user_agent, 'audit-test/1');
    assert.equal(row.status, 'ok');

    assert.equal((await client.post('/auth/logout')).status, 200);
    assert.equal(rows(t.db, 'signOut').length, 1);
    assert.equal(rows(t.db, 'signOut')[0]!.actor_user_id, user.id);
  } finally {
    t.cleanup();
  }
});
