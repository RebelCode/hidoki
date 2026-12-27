import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { hashToken } from '../auth/crypto.ts';
import { resolveCredential, SCOPES } from '../auth/credentials.ts';
import { resolveToken } from '../auth/sessions.ts';
import { all, getSetting, now, one, openDb, run, setSetting } from '../db/db.ts';
import { migrate } from '../db/migrate.ts';
import { createPasswordReset } from '../services/users.ts';
import { setupAdmin } from '../testing.ts';
import { makeApiApp } from '../api/testkit.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const PASSWORD = 'correct horse';

async function setup() {
  const t = makeApiApp();
  const { admin, user, workspace } = await setupAdmin(t as any);
  const legacy = (await admin.post('/me/tokens', { name: 'script' })).json.token as string;
  const bearer = (token: string) => {
    const c = t.client();
    c.bearer = token;
    c.csrf = false;
    return c;
  };
  return { t, admin, user, workspace, legacy, bearer };
}

// Date is faked from here; timers and I/O run normally.
function fakeClock() {
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  return { tick: (ms: number) => mock.timers.tick(ms), reset: () => mock.timers.reset() };
}

const status = (db: Parameters<typeof resolveCredential>[0], token: string) => resolveCredential(db, token, 'api')?.status ?? 'unknown';
const codeOf = (json: any) => json?.code ?? json?.error?.code;

test("a PAT and a legacy token can't create credentials, change password or email, or sign out sessions", async () => {
  const { t, admin, user, legacy, bearer } = await setup();
  try {
    const other = t.client();
    assert.equal((await other.post('/auth/login', { email: 'admin@example.com', password: PASSWORD })).status, 200);
    const otherSession = (await admin.get('/me/sessions')).json.sessions.find((s: any) => !s.current).id as string;
    const pat = t.mint(user.id, { kind: 'pat', scopes: [...SCOPES] });
    const credentialsBefore = all(t.db, 'SELECT id FROM credentials').length;
    for (const [label, token] of [['pat', pat], ['legacy', legacy]] as const) {
      const c = bearer(token);
      const attempts: [string, string, unknown][] = [
        ['POST', '/me/tokens', { name: 'more' }],
        ['POST', '/me/credentials', { name: 'more', scopes: ['threads:read'] }],
        ['POST', '/me/password', { currentPassword: PASSWORD, newPassword: 'a different password' }],
        ['POST', '/me/email', { email: 'new@example.com', password: PASSWORD }],
        ['POST', '/me/sessions/sign-out-others', {}],
        ['DELETE', `/me/sessions/${otherSession}`, undefined],
      ];
      for (const [method, url, body] of attempts) {
        const res = await c.req(method, url, body);
        assert.equal(res.status, 403, `${label} ${method} ${url}`);
        assert.ok(['session_required', 'insufficient_scope'].includes(codeOf(res.json)), `${label} ${method} ${url}: ${codeOf(res.json)}`);
      }
    }
    assert.equal(all(t.db, 'SELECT id FROM credentials').length, credentialsBefore, 'no credential was created');
    assert.equal(all(t.db, 'SELECT 1 FROM email_changes').length, 0);
    assert.equal((await other.get('/auth/me')).status, 200, 'the other session is still signed in');
    assert.equal((await t.client().post('/auth/login', { email: 'admin@example.com', password: PASSWORD })).status, 200, 'password unchanged');
    assert.equal(status(t.db, legacy), 'ok');
  } finally {
    t.cleanup();
  }
});

test('credential creation needs a session re-authenticated in the last 10 minutes', async () => {
  const clock = fakeClock();
  const { t, admin } = await setup();
  try {
    const fresh = await admin.post('/me/credentials', { name: 'fresh', scopes: ['threads:read'] });
    assert.equal(fresh.status, 201, JSON.stringify(fresh.json));
    clock.tick(11 * MINUTE);
    const stale = await admin.post('/me/credentials', { name: 'stale', scopes: ['threads:read'] });
    assert.equal(stale.status, 403);
    assert.equal(stale.json.code, 'reauth_required');
    assert.match(stale.json.type, /\/problems\/reauth-required$/);
    const staleLegacy = await admin.post('/me/tokens', { name: 'stale' });
    assert.equal(staleLegacy.status, 403);
    assert.equal(codeOf(staleLegacy.json), 'reauth_required');
    const rotate = await admin.post(`/me/credentials/${fresh.json.credential.id}/rotate`);
    assert.equal(rotate.status, 403);
    assert.equal(codeOf(rotate.json), 'reauth_required');

    const wrong = await admin.post('/me/reauth', { password: 'not my password' });
    assert.equal(wrong.status, 403, 'a wrong password is not a 401, so clients keep the session');
    assert.equal((await admin.post('/me/credentials', { name: 'still stale', scopes: ['threads:read'] })).status, 403);
    const reauth = await admin.post('/me/reauth', { password: PASSWORD });
    assert.equal(reauth.status, 200);
    assert.equal((await admin.post('/me/credentials', { name: 'after reauth', scopes: ['threads:read'] })).status, 201);
    clock.tick(9 * MINUTE);
    assert.equal((await admin.post('/me/tokens', { name: 'still fresh' })).status, 201);
    clock.tick(2 * MINUTE);
    assert.equal((await admin.post('/me/credentials', { name: 'stale again', scopes: ['threads:read'] })).status, 403);
  } finally {
    clock.reset();
    t.cleanup();
  }
});

test('PAT expiry holds on a fake clock: 90 days by default, one year at most, no expiry only when allowed', async () => {
  const clock = fakeClock();
  const { t, admin, bearer } = await setup();
  try {
    assert.equal((await admin.post('/test/notes', { key: 'a', value: 'b' })).status, 201);
    const created = await admin.post('/me/credentials', { name: 'ci', scopes: ['threads:read'] });
    assert.equal(created.status, 201);
    assert.match(created.json.token, /^hdk_pat_/);
    assert.equal(created.json.credential.expiresAt, now() + 90 * 86400);
    assert.equal((await admin.post('/me/credentials', { name: 'long', scopes: ['threads:read'], expiresInDays: 366 })).status, 422);
    const year = await admin.post('/me/credentials', { name: 'year', scopes: ['threads:read'], expiresInDays: 365 });
    assert.equal(year.json.credential.expiresAt, now() + 365 * 86400);
    assert.equal((await admin.post('/me/credentials', { name: 'forever', scopes: ['threads:read'], expiresInDays: null })).status, 422);
    setSetting(t.db, 'pat_allow_no_expiry', '1');
    const forever = await admin.post('/me/credentials', { name: 'forever', scopes: ['threads:read'], expiresInDays: null });
    assert.equal(forever.status, 201);
    assert.equal(forever.json.credential.expiresAt, null);

    const ci = bearer(created.json.token);
    assert.equal((await ci.get('/test/notes/a')).status, 200);
    clock.tick(89 * DAY);
    assert.equal((await ci.get('/test/notes/a')).status, 200);
    clock.tick(DAY + MINUTE);
    const expired = await ci.get('/test/notes/a');
    assert.equal(expired.status, 401);
    assert.equal(expired.json.code, 'unauthorized');
    assert.equal(status(t.db, forever.json.token), 'ok');
  } finally {
    clock.reset();
    t.cleanup();
  }
});

test('legacy tokens keep working until the cut-off and stop after it, on REST and the socket', async () => {
  const clock = fakeClock();
  const { t, admin, legacy, bearer } = await setup();
  try {
    const cutoff = Number(getSetting(t.db, 'legacy_token_cutoff'));
    assert.ok(Math.abs(cutoff - (now() + 90 * 86400)) < 86400, 'the cut-off is 90 days out');
    const listed = (await admin.get('/me/credentials')).json.data.find((c: any) => c.legacy);
    assert.equal(listed.expiresAt, cutoff, 'Settings shows the cut-off as the legacy expiry');
    assert.deepEqual(listed.scopes, ['*']);
    assert.equal((await bearer(legacy).get('/auth/me')).status, 200);
    assert.ok(resolveToken(t.db, legacy));
    clock.tick((cutoff - now() - 60) * 1000);
    assert.equal((await bearer(legacy).get('/auth/me')).status, 200);
    clock.tick(2 * MINUTE);
    assert.equal((await bearer(legacy).get('/auth/me')).status, 401);
    assert.equal(resolveToken(t.db, legacy), null, 'the socket path refuses it too');
  } finally {
    clock.reset();
    t.cleanup();
  }
});

test('agent-key rotation keeps the old key for 24 hours; PAT rotation ends the old token at once', async () => {
  const clock = fakeClock();
  const { t, admin, user, bearer } = await setup();
  try {
    run(t.db, "INSERT INTO users (id, email, name, created_at) VALUES (900, 'agent-900@agents.invalid', 'Docs Bot', 1)");
    const old = t.mint(900, { kind: 'agk', scopes: ['threads:read'], resources: ['api', 'mcp'] });
    const oldId = one<{ id: number }>(t.db, 'SELECT id FROM credentials WHERE token_hash = ?', hashToken(old))!.id;
    const { rotateCredential } = await import('./credentials.ts');
    const rotated = rotateCredential(t.db, oldId);
    assert.match(rotated.token, /^hdk_agk_/);
    const next = one<any>(t.db, 'SELECT * FROM credentials WHERE id = ?', rotated.id);
    assert.equal(next.scopes, 'threads:read');
    assert.equal(next.resource, 'api mcp');
    assert.equal(next.family_id, oldId);
    assert.equal(status(t.db, old), 'ok');
    clock.tick(23 * HOUR);
    assert.equal(status(t.db, old), 'ok');
    assert.equal(status(t.db, rotated.token), 'ok');
    clock.tick(HOUR + MINUTE);
    assert.equal(status(t.db, old), 'invalid');
    assert.equal(status(t.db, rotated.token), 'ok');

    const login = t.client();
    await login.post('/auth/login', { email: 'admin@example.com', password: PASSWORD });
    const pat = await login.post('/me/credentials', { name: 'ci', scopes: ['threads:read'] });
    const rot = await login.post(`/me/credentials/${pat.json.credential.id}/rotate`);
    assert.equal(rot.status, 201);
    assert.match(rot.json.token, /^hdk_pat_/);
    assert.equal(status(t.db, pat.json.token), 'invalid');
    assert.equal(status(t.db, rot.json.token), 'ok');
    assert.equal((await bearer(rot.json.token).get('/test/notes/missing')).status, 404);
    void admin;
    void user;
  } finally {
    clock.reset();
    t.cleanup();
  }
});

// SEC12 reversed this test's old rule: a password change or reset now also ends the agent keys the
// person minted (whoever had the account could have minted them), and the response says how many.
test("password change and reset revoke the person's tokens and the agent keys they minted; others' agent keys and sign-out-others leave them", async () => {
  const { t, admin, user, legacy } = await setup();
  try {
    run(t.db, "INSERT INTO users (id, email, name, created_at) VALUES (900, 'agent-900@agents.invalid', 'Docs Bot', 1)");
    const agentKey = t.mint(900, { kind: 'agk', scopes: ['threads:read'] });
    const mintedKey = t.mint(900, { kind: 'agk', scopes: ['threads:read'], createdBy: user.id });
    const pat = (await admin.post('/me/credentials', { name: 'ci', scopes: ['threads:read'] })).json.token as string;
    const oat = t.mint(user.id, { kind: 'oat', scopes: ['threads:read'] });
    const ort = t.mint(user.id, { kind: 'ort', scopes: ['threads:read'] });
    assert.equal((await admin.post('/me/sessions/sign-out-others')).status, 200);
    for (const token of [legacy, pat, oat, ort, agentKey, mintedKey]) assert.equal(status(t.db, token), 'ok');

    const changed = await admin.post('/me/password', { currentPassword: PASSWORD, newPassword: 'battery staple' });
    assert.equal(changed.status, 200);
    assert.equal(changed.json.agentKeysRevoked, 1);
    for (const token of [legacy, pat, oat, ort, mintedKey]) assert.equal(status(t.db, token), 'invalid');
    assert.equal(status(t.db, agentKey), 'ok', 'an agent key someone else minted is untouched');
    assert.equal((await admin.get('/me/credentials')).json.data.length, 0, 'revoked credentials leave the list');

    const pat2 = await admin.post('/me/credentials', { name: 'ci2', scopes: ['threads:read'] });
    assert.equal(pat2.status, 201, 'a verified password counts as re-authentication');
    const minted2 = t.mint(900, { kind: 'agk', scopes: ['threads:read'], createdBy: user.id });
    const link = createPasswordReset(t.db, t.config.publicUrl, user.id);
    const reset = await t.client().post('/auth/password-reset/confirm', { token: link.split('/reset/')[1], password: 'a new password 1' });
    assert.equal(reset.status, 200);
    assert.equal(reset.json.agentKeysRevoked, 1, 'the reset confirmation says agent keys ended');
    assert.equal(status(t.db, pat2.json.token), 'invalid');
    assert.equal(status(t.db, minted2), 'invalid');
    assert.equal(status(t.db, agentKey), 'ok');
  } finally {
    t.cleanup();
  }
});

test('the credential list shows scopes, channels, audience and expiry; revoking stops a credential at once', async () => {
  const { t, admin, workspace, bearer } = await setup();
  try {
    const channelId = workspace.defaultChannelId as number;
    const created = await admin.post('/me/credentials', {
      name: 'reader', scopes: ['threads:read', 'threads:write'], channelIds: [channelId], resources: ['api', 'mcp'], expiresInDays: 30,
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const listed = (await admin.get('/me/credentials')).json;
    assert.equal(listed.object, 'list');
    const item = listed.data.find((c: any) => c.id === created.json.credential.id);
    assert.deepEqual(
      { object: item.object, kind: item.kind, name: item.name, scopes: item.scopes, channelIds: item.channelIds, workspaceId: item.workspaceId, resources: item.resources, legacy: item.legacy },
      { object: 'credential', kind: 'pat', name: 'reader', scopes: ['threads:read', 'threads:write'], channelIds: [channelId], workspaceId: workspace.id, resources: ['api', 'mcp'], legacy: false },
    );
    assert.equal(item.expiresAt, item.createdAt + 30 * 86400);
    assert.equal(JSON.stringify(listed).includes(created.json.token), false, 'the list never carries a token');

    const unseen = await admin.post('/me/credentials', { name: 'x', scopes: ['threads:read'], channelIds: [999999] });
    assert.equal(unseen.status, 422);
    assert.equal(unseen.json.errors[0].pointer, '/channelIds/0');
    assert.equal((await admin.post('/me/credentials', { name: 'x', scopes: ['approvals:decide'] })).status, 422);

    assert.equal((await bearer(created.json.token).get('/test/notes/missing')).status, 404);
    assert.equal((await admin.del(`/me/credentials/${created.json.credential.id}`)).status, 200);
    assert.equal((await bearer(created.json.token).get('/test/notes/missing')).status, 401);
    assert.equal((await admin.get('/me/credentials')).json.data.some((c: any) => c.id === created.json.credential.id), false);
  } finally {
    t.cleanup();
  }
});

test('/me/tokens writes legacy credentials directly; the api_tokens mirror triggers are gone', async () => {
  const { t, admin, legacy } = await setup();
  try {
    const row = one<any>(t.db, 'SELECT * FROM credentials WHERE token_hash = ?', hashToken(legacy));
    assert.deepEqual({ kind: row.kind, legacy: row.legacy, scopes: row.scopes, resource: row.resource, api_version: row.api_version },
      { kind: 'pat', legacy: 1, scopes: '*', resource: 'api', api_version: 'legacy' });
    assert.equal(all(t.db, 'SELECT 1 FROM api_tokens').length, 0);
    assert.deepEqual(all(t.db, "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'api_tokens_%'"), []);
    const listed = (await admin.get('/me/tokens')).json.tokens;
    assert.deepEqual(listed.map((x: any) => [x.id, x.name]), [[row.id, 'script']]);
    assert.equal((await admin.del(`/me/tokens/${row.id}`)).status, 200);
    assert.equal(status(t.db, legacy), 'invalid');
    assert.equal((await admin.get('/me/tokens')).json.tokens.length, 0);
  } finally {
    t.cleanup();
  }
});

test('migration 0034 moves legacy-token push devices onto their credential and sets the cut-off', () => {
  const db = openDb(':memory:');
  migrate(db);
  db.exec('DROP INDEX push_subscriptions_credential');
  db.exec('ALTER TABLE push_subscriptions DROP COLUMN credential_id');
  db.exec('ALTER TABLE sessions DROP COLUMN reauth_at');
  run(db, "DELETE FROM settings WHERE key = 'legacy_token_cutoff'");
  run(db, "UPDATE settings SET value = '33' WHERE key = 'schema_version'");
  run(db, "INSERT INTO users (id, email, name, created_at) VALUES (1, 'a@example.com', 'A', 1)");
  run(db, "INSERT INTO api_tokens (id, user_id, name, token_hash, created_at) VALUES (7, 1, 'desk', 'h7', 1)");
  run(db, "INSERT INTO credentials (kind, user_id, name, token_hash, scopes, resource, legacy, api_version, created_at) VALUES ('pat', 1, 'desk', 'h7', '*', 'api', 1, 'legacy', 1)");
  run(db, "INSERT INTO push_subscriptions (id, user_id, api_token_id, kind, endpoint, created_at) VALUES (1, 1, 7, 'relay', 'device-1', 1)");
  run(db, "INSERT INTO push_subscriptions (id, user_id, kind, endpoint, created_at) VALUES (2, 1, 'webpush', 'https://push.example.com/2', 1)");
  assert.deepEqual(migrate(db).applied.filter((v) => v === 34), [34]);
  const legacyId = one<{ id: number }>(db, "SELECT id FROM credentials WHERE token_hash = 'h7'")!.id;
  assert.deepEqual(all<{ id: number; credential_id: number | null }>(db, 'SELECT id, credential_id FROM push_subscriptions ORDER BY id').map((r) => [r.id, r.credential_id]),
    [[1, legacyId], [2, null]]);
  assert.ok(Number(getSetting(db, 'legacy_token_cutoff')) > now() + 89 * 86400);
});
