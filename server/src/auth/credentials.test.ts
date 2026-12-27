import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hashToken, newToken } from './crypto.ts';
import { all, one, openDb, run } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { hasScope, issueCredential, resolveCredential } from './credentials.ts';

function dbAt31() {
  const db = openDb(':memory:');
  migrate(db);
  db.exec('DROP TRIGGER IF EXISTS api_tokens_credentials_insert');
  db.exec('DROP TRIGGER IF EXISTS api_tokens_credentials_delete');
  db.exec('DROP TABLE IF EXISTS credentials');
  db.exec('DROP INDEX IF EXISTS push_subscriptions_credential');
  db.exec('ALTER TABLE push_subscriptions DROP COLUMN credential_id');
  db.exec('ALTER TABLE sessions DROP COLUMN reauth_at');
  run(db, "UPDATE settings SET value = '31' WHERE key = 'schema_version'");
  run(db, "INSERT INTO users (id, email, name, created_at) VALUES (1, 'a@example.com', 'A', 1)");
  return db;
}

test('migration 0033 copies api_tokens into credentials as legacy * pats pinned to legacy', () => {
  const db = dbAt31();
  const token = newToken();
  run(db, 'INSERT INTO api_tokens (id, user_id, name, token_hash, created_at, last_used_at) VALUES (5, 1, ?, ?, 100, 200)', 'script', hashToken(token));
  const result = migrate(db);
  assert.ok(result.applied.includes(33));
  const rows = all<Record<string, unknown>>(db, 'SELECT kind, user_id, name, token_hash, scopes, resource, legacy, api_version, created_at, last_used_at, expires_at, revoked_at FROM credentials').map((r) => ({ ...r }));
  assert.deepEqual(rows, [{
    kind: 'pat', user_id: 1, name: 'script', token_hash: hashToken(token), scopes: '*', resource: 'api', legacy: 1,
    api_version: 'legacy', created_at: 100, last_used_at: 200, expires_at: null, revoked_at: null,
  }]);
  const resolved = resolveCredential(db, token, 'api');
  assert.equal(resolved?.status, 'ok');
  assert.equal(resolved?.credential?.kind, 'pat');
  assert.equal(resolved?.credential?.legacy, true);
  assert.equal(resolved?.credential?.apiVersion, 'legacy');
  assert.ok(hasScope(resolved!.credential!, 'members:admin'));
});

test('migration 0033 keeps each legacy token\'s id, so a script that saved it can still revoke it', () => {
  const db = dbAt31();
  for (const id of [5, 9]) {
    run(db, 'INSERT INTO api_tokens (id, user_id, name, token_hash, created_at) VALUES (?, 1, ?, ?, 100)', id, `script ${id}`, hashToken(newToken()));
  }
  migrate(db);
  assert.deepEqual(all<{ id: number; name: string }>(db, 'SELECT id, name FROM credentials ORDER BY id').map((r) => ({ ...r })),
    [{ id: 5, name: 'script 5' }, { id: 9, name: 'script 9' }]);
  const next = issueCredential(db, { userId: 1, kind: 'pat', scopes: ['threads:read'] });
  assert.ok(next.id > 9, 'new credentials number past the kept ids');
});

test('issued credentials carry a kind prefix, store only the hash, and resolve with their scopes', () => {
  const db = openDb(':memory:');
  migrate(db);
  run(db, "INSERT INTO users (id, email, name, created_at) VALUES (1, 'a@example.com', 'A', 1)");
  const { token } = issueCredential(db, { userId: 1, kind: 'agk', scopes: ['threads:read'], resources: ['api', 'mcp'] });
  assert.match(token, /^hdk_agk_/);
  assert.equal(one(db, 'SELECT 1 FROM credentials WHERE token_hash = ?', token), undefined);
  const api = resolveCredential(db, token, 'api');
  assert.equal(api?.status, 'ok');
  assert.equal(api?.credential?.legacy, false);
  assert.ok(hasScope(api!.credential!, 'threads:read'));
  assert.ok(!hasScope(api!.credential!, 'threads:write'));
  assert.equal(resolveCredential(db, token, 'mcp')?.status, 'ok');
  run(db, 'UPDATE users SET removed = 1 WHERE id = 1');
  assert.equal(resolveCredential(db, token, 'api'), null);
});

test('scopes that are never grantable to a non-session credential are refused at issue time', () => {
  const db = openDb(':memory:');
  migrate(db);
  run(db, "INSERT INTO users (id, email, name, created_at) VALUES (1, 'a@example.com', 'A', 1)");
  assert.throws(() => issueCredential(db, { userId: 1, kind: 'pat', scopes: ['*'] }));
  assert.throws(() => issueCredential(db, { userId: 1, kind: 'agk', scopes: ['approvals:decide'] }));
  assert.throws(() => issueCredential(db, { userId: 1, kind: 'pat', scopes: ['nonsense:thing'] }));
});
