import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { SCOPES } from '../auth/credentials.ts';
import { getSetting, now, one } from '../db/db.ts';
import { hashToken } from '../auth/crypto.ts';
import { setupAdmin } from '../testing.ts';
import { makeApiApp } from '../api/testkit.ts';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

async function setup() {
  const t = makeApiApp();
  const { admin, user } = await setupAdmin(t as any);
  const legacy = (await admin.post('/me/tokens', { name: 'script' })).json.token as string;
  const bearer = (token: string) => {
    const c = t.client();
    c.bearer = token;
    c.csrf = false;
    return c;
  };
  return { t, admin, user, legacy, bearer };
}

function fakeClock() {
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  return { tick: (ms: number) => mock.timers.tick(ms), reset: () => mock.timers.reset() };
}

const codeOf = (json: any) => json?.code ?? json?.error?.code;

const live = (db: Parameters<typeof one>[0]) => one<{ n: number }>(db, "SELECT count(*) AS n FROM credentials WHERE kind = 'pat' AND legacy = 0 AND revoked_at IS NULL")!.n;

test('a legacy token trades itself for a prefixed token that ends 14 days after the cut-off; the old one works for one more day', async () => {
  const clock = fakeClock();
  const { t, admin, legacy, bearer } = await setup();
  try {
    const cutoff = Number(getSetting(t.db, 'legacy_token_cutoff'));
    const res = await bearer(legacy).post('/me/tokens/exchange', {});
    assert.equal(res.status, 201, JSON.stringify(res.json));
    const { token, credential } = res.json;
    assert.match(token, /^hdk_pat_/);
    assert.equal(credential.legacy, false);
    assert.equal(credential.apiVersion, 'legacy', 'answers keep the shapes the script was written against');
    assert.deepEqual([...credential.scopes].sort(), [...SCOPES].sort());
    assert.equal(credential.expiresAt, cutoff + 14 * 86400, 'capped at the cut-off plus the grace, never a fresh full lifetime');
    assert.equal((await bearer(token).get('/workspaces')).status, 200);

    const listed = (await admin.get('/me/credentials')).json.data.find((c: any) => c.id === credential.id);
    assert.equal(listed?.name, 'script (from legacy token)', 'the owner sees it, and where it came from');
    const audited = one<{ n: number }>(t.db, "SELECT count(*) AS n FROM audit_log WHERE operation_id = 'exchangeLegacyToken' AND status = 'ok'")!.n;
    assert.equal(audited, 1, 'the exchange is in the audit log');

    assert.equal((await bearer(legacy).get('/workspaces')).status, 200, 'the old token still works, in case the answer was lost');
    clock.tick(DAY + MINUTE);
    assert.equal((await bearer(legacy).get('/workspaces')).status, 401, 'a day later the old token is done');

    clock.tick((cutoff - now() + 60) * 1000);
    assert.equal((await bearer(token).get('/workspaces')).status, 200, 'past the cut-off the new token keeps working for the grace');
    clock.tick(14 * DAY);
    assert.equal((await bearer(token).get('/workspaces')).status, 401, 'and stops when the grace ends');
  } finally {
    clock.reset();
    t.cleanup();
  }
});

test('a legacy token is exchanged once: a second exchange is refused and mints nothing', async () => {
  const { t, legacy, bearer } = await setup();
  try {
    const first = (await bearer(legacy).post('/me/tokens/exchange', {})).json.token as string;
    const second = await bearer(legacy).post('/me/tokens/exchange', {});
    assert.equal(second.status, 409);
    assert.equal(codeOf(second.json), 'already_exchanged');
    assert.equal((await bearer(first).get('/workspaces')).status, 200);
    assert.equal(live(t.db), 1);
  } finally {
    t.cleanup();
  }
});

test('revoking the legacy token ends the token traded for it and closes its sockets', async () => {
  const { t, admin, legacy, bearer } = await setup();
  try {
    const exchanged = (await bearer(legacy).post('/me/tokens/exchange', {})).json.token as string;
    const legacyId = one<{ id: number }>(t.db, 'SELECT id FROM credentials WHERE token_hash = ?', hashToken(legacy))!.id;
    const revoked = mock.method(t.deps.hub, 'revoke');
    assert.equal((await admin.del(`/me/tokens/${legacyId}`)).status, 200);
    assert.equal((await bearer(exchanged).get('/workspaces')).status, 401);
    assert.ok(revoked.mock.calls.some((c) => c.arguments[0] === hashToken(exchanged)), 'its socket was told to close');
    assert.equal(live(t.db), 0);
  } finally {
    t.cleanup();
  }
});

test('revoking the legacy token from the credentials list ends the token traded for it too', async () => {
  const { t, admin, legacy, bearer } = await setup();
  try {
    const exchanged = (await bearer(legacy).post('/me/tokens/exchange', {})).json.token as string;
    const legacyId = one<{ id: number }>(t.db, 'SELECT id FROM credentials WHERE token_hash = ?', hashToken(legacy))!.id;
    assert.equal((await admin.del(`/me/credentials/${legacyId}`)).status, 200);
    assert.equal((await bearer(exchanged).get('/workspaces')).status, 401);
  } finally {
    t.cleanup();
  }
});

test('revoking the legacy token from the credentials list also closes the sockets of the token traded for it', async () => {
  const { t, admin, legacy, bearer } = await setup();
  try {
    const exchanged = (await bearer(legacy).post('/me/tokens/exchange', {})).json.token as string;
    const legacyId = one<{ id: number }>(t.db, 'SELECT id FROM credentials WHERE token_hash = ?', hashToken(legacy))!.id;
    const revoked = mock.method(t.deps.hub, 'revoke');
    assert.equal((await admin.del(`/me/credentials/${legacyId}`)).status, 200);
    assert.ok(revoked.mock.calls.some((c) => c.arguments[0] === hashToken(exchanged)), 'its socket was told to close');
    assert.equal((await bearer(exchanged).get('/workspaces')).status, 401);
  } finally {
    t.cleanup();
  }
});

test('a password change ends the token traded for a legacy one and closes its sockets', async () => {
  const { t, admin, legacy, bearer } = await setup();
  try {
    const exchanged = (await bearer(legacy).post('/me/tokens/exchange', {})).json.token as string;
    const revoked = mock.method(t.deps.hub, 'revoke');
    const res = await admin.post('/me/password', { currentPassword: 'correct horse', newPassword: 'a different password' });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.ok(revoked.mock.calls.some((c) => c.arguments[0] === hashToken(exchanged)), 'its socket was told to close');
    assert.equal((await bearer(exchanged).get('/workspaces')).status, 401);
  } finally {
    t.cleanup();
  }
});

test("a session, a scoped token or a retired legacy token can't exchange", async () => {
  const clock = fakeClock();
  const { t, admin, user, legacy, bearer } = await setup();
  try {
    const pat = t.mint(user.id, { kind: 'pat', scopes: [...SCOPES] });
    const before = one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM credentials')!.n;
    const session = await admin.post('/me/tokens/exchange', {});
    assert.equal(session.status, 409);
    assert.equal(codeOf(session.json), 'not_legacy');
    const scoped = await bearer(pat).post('/me/tokens/exchange', {});
    assert.equal(scoped.status, 409);
    assert.equal(codeOf(scoped.json), 'not_legacy');
    assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM credentials')!.n, before, 'nothing was minted');

    const cutoff = Number(getSetting(t.db, 'legacy_token_cutoff'));
    clock.tick((cutoff - now() + 60) * 1000);
    assert.equal((await bearer(legacy).post('/me/tokens/exchange', {})).status, 401);
  } finally {
    clock.reset();
    t.cleanup();
  }
});

test('answers to a legacy token carry a Sunset header with the cut-off; other credentials get none', async () => {
  const { t, admin, user, legacy, bearer } = await setup();
  try {
    const cutoff = Number(getSetting(t.db, 'legacy_token_cutoff'));
    const res = await bearer(legacy).get('/workspaces');
    assert.equal(res.status, 200);
    assert.equal(res.res.headers.get('sunset'), new Date(cutoff * 1000).toUTCString());
    const pat = t.mint(user.id, { kind: 'pat', scopes: [...SCOPES] });
    assert.equal((await bearer(pat).get('/workspaces')).res.headers.get('sunset'), null);
    assert.equal((await admin.get('/workspaces')).res.headers.get('sunset'), null);
  } finally {
    t.cleanup();
  }
});
