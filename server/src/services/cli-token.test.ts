import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { makeApiApp } from '../api/testkit.ts';
import { all, now, one, run } from '../db/db.ts';
import { setupAdmin } from '../testing.ts';
import { createToken } from './cli-token.ts';

const DAY = 86400;

async function setup() {
  const t = makeApiApp();
  const { admin, user } = await setupAdmin(t as any);
  const bearer = (token: string) => {
    const c = t.client();
    c.bearer = token;
    c.csrf = false;
    return c;
  };
  return { t, admin, user, bearer };
}

const args = (user: { email: string }, extra: string[] = []) => ['--email', user.email, '--name', 'keychain', '--scopes', 'threads:read', ...extra];

test('the token works as a Bearer credential and is listed and revocable like one made in Settings', async () => {
  const { t, admin, user, bearer } = await setup();
  const made = createToken(t.db, args(user, ['--scopes', 'threads:read,threads:write']));
  await admin.post('/test/notes', { key: 'a', value: 'x' });
  assert.equal((await bearer(made.token).get('/test/notes/a')).status, 200);

  const list = (await admin.get('/me/credentials')).json.data as any[];
  const mine = list.find((c) => c.id === made.id);
  assert.equal(mine.name, 'keychain');
  assert.equal(mine.kind, 'pat');
  assert.deepEqual(mine.scopes, ['threads:read', 'threads:write']);

  assert.equal((await admin.req('DELETE', `/me/credentials/${made.id}`)).status, 200);
  assert.equal((await bearer(made.token).get('/test/notes/a')).status, 401);
});

test('expiry defaults and limits match the route', async () => {
  const { t, admin, user } = await setup();
  const viaRoute = (await admin.post('/me/credentials', { name: 'route', scopes: ['threads:read'] })).json.credential;
  const viaCli = createToken(t.db, args(user));
  assert.ok(Math.abs(viaCli.expiresAt! - viaRoute.expiresAt) <= 5);
  assert.ok(Math.abs(viaCli.expiresAt! - (now() + 90 * DAY)) <= 5);

  const longest = createToken(t.db, args(user, ['--days', '365']));
  assert.ok(Math.abs(longest.expiresAt! - (now() + 365 * DAY)) <= 5);
  const before = all(t.db, 'SELECT id FROM credentials').length;
  for (const days of ['366', '0', '1.5', 'abc']) assert.throws(() => createToken(t.db, args(user, ['--days', days])), /expiresInDays|days/i);
  assert.equal(all(t.db, 'SELECT id FROM credentials').length, before);
});

test('an invalid scope, an unknown email and a removed user are refused without minting', async () => {
  const { t, user } = await setup();
  const before = all(t.db, 'SELECT id FROM credentials').length;
  assert.throws(() => createToken(t.db, ['--email', user.email, '--name', 'x', '--scopes', 'threads:read,nope']), /Invalid scopes/);
  assert.throws(() => createToken(t.db, ['--email', 'ghost@example.com', '--name', 'x', '--scopes', 'threads:read']), /No active user/);
  run(t.db, 'UPDATE users SET removed = 1 WHERE id = ?', user.id);
  assert.throws(() => createToken(t.db, args(user)), /No active user/);
  assert.equal(all(t.db, 'SELECT id FROM credentials').length, before);
});

test('the creation is audited against the user, marked as coming from the CLI', async () => {
  const { t, user } = await setup();
  run(t.db, 'DELETE FROM audit_log');
  const made = createToken(t.db, args(user));
  const row = one<any>(t.db, 'SELECT * FROM audit_log');
  assert.equal(row.operation_id, 'createCredential');
  assert.equal(row.actor_user_id, user.id);
  assert.equal(row.target_id, made.id);
  assert.equal(JSON.parse(row.detail).via, 'cli');
});

test('the command prints only the token on stdout and the details on stderr', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hidoki-cli-'));
  try {
    const env = { PATH: process.env.PATH ?? '', HIDOKI_DATA_DIR: dir, HIDOKI_ADMIN_PASSWORD: 'correct horse battery' };
    const cli = (...a: string[]) => spawnSync(process.execPath, ['server/src/cli.ts', ...a], { env, encoding: 'utf8', cwd: path.resolve(import.meta.dirname, '../../..') });
    assert.equal(cli('create-admin', '--email', 'ops@example.com', '--name', 'Ops', '--workspace-name', 'Acme').status, 0);
    const ok = cli('create-token', '--email', 'ops@example.com', '--name', 'keychain', '--scopes', 'threads:read');
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /^\S+\n$/);
    assert.ok(ok.stderr.includes('keychain') && !ok.stderr.includes(ok.stdout.trim()));
    const bad = cli('create-token', '--email', 'nobody@example.com', '--name', 'k', '--scopes', 'threads:read');
    assert.notEqual(bad.status, 0);
    assert.equal(bad.stdout, '');
    assert.match(bad.stderr, /No active user/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
