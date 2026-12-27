import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { afterEach, mock, test } from 'node:test';
import { hashToken } from './crypto.ts';
import { loadConfig } from '../config.ts';
import { all, one, run } from '../db/db.ts';
import { openDataDir } from '../server.ts';
import { makeTestApp, setupAdmin, testConfig, type Client } from '../testing.ts';

const DAY = 86400;
let t: ReturnType<typeof makeTestApp>;
afterEach(() => {
  mock.timers.reset();
  t?.cleanup();
  t = undefined!;
});

const clock = () => Math.floor(Date.now() / 1000);
const advance = (seconds: number) => mock.timers.tick(seconds * 1000);
type Row = { created_at: number; last_seen_at: number; expires_at: number };
const rows = () => all<Row & { token_hash: string }>(t.db, 'SELECT token_hash, created_at, last_seen_at, expires_at FROM sessions');
let appHash = '';
// The app's session; the admin's web session from setup is a separate row.
const only = () => {
  const r = rows().find((x) => x.token_hash === appHash);
  assert.ok(r, "the app's session exists");
  return r;
};
const appSessions = () => rows().filter((x) => x.token_hash === appHash).length;

// A signed-in admin whose app holds the session as a bearer token, the way the native apps do.
async function signedIn() {
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t = makeTestApp();
  const { admin } = await setupAdmin(t);
  const app = t.client();
  const login = await app.post('/auth/login', { email: 'admin@example.com', password: 'correct horse' });
  assert.equal(login.status, 200);
  app.cookie = null;
  app.bearer = login.json.token;
  appHash = hashToken(login.json.token);
  return { admin, app };
}

const status = async (c: Client) => (await c.get('/auth/me')).status;

test('a session used now and then stays signed in past its first lifetime', async () => {
  const { app } = await signedIn();
  const signedInAt = only().created_at;
  for (let day = 1; day <= 75; day++) {
    advance(DAY);
    assert.equal(await status(app), 200, `day ${day}`);
  }
  const row = only();
  assert.equal(row.created_at, signedInAt);
  assert.ok(row.expires_at >= clock() + 29 * DAY, 'a used session runs a full idle lifetime from its last use');
});

test('the first use after the upgrade extends a session made under the fixed lifetime', async () => {
  const { app } = await signedIn();
  run(t.db, 'UPDATE sessions SET created_at = created_at - ?, last_seen_at = last_seen_at - ?, expires_at = expires_at - ? WHERE token_hash = ?', 26 * DAY, 2 * DAY, 26 * DAY, appHash);
  assert.equal(await status(app), 200);
  assert.equal(only().expires_at, clock() + 30 * DAY);
});

test('an idle session ends a lifetime after its last use', async () => {
  const { app } = await signedIn();
  advance(29 * DAY);
  assert.equal(await status(app), 200);
  assert.equal(only().expires_at, clock() + 30 * DAY);
  advance(29 * DAY);
  assert.equal(await status(app), 200, 'day 58 is still within 30 days of the last use');
  advance(30 * DAY + 1);
  assert.equal(await status(app), 401);
  assert.equal(appSessions(), 0, 'the expired session is gone');
});

test('a session ends at the absolute cap since sign-in however active it is', async () => {
  const { app } = await signedIn();
  const signedInAt = only().created_at;
  let day = 0;
  while (day < 200 && (await status(app)) === 200) {
    advance(DAY);
    day++;
  }
  assert.equal(day, 180, 'used every day, it still ends 180 days after sign-in');
  assert.equal(appSessions(), 0);
  assert.equal(clock() - signedInAt, 180 * DAY);
});

test('a session near the cap is extended only up to the cap', async () => {
  const { app } = await signedIn();
  run(t.db, 'UPDATE sessions SET created_at = created_at - ?, expires_at = expires_at - ? WHERE token_hash = ?', 170 * DAY, 25 * DAY, appHash);
  assert.equal(await status(app), 200);
  const row = only();
  assert.equal(row.expires_at, row.created_at + 180 * DAY);
});

test('a fresh session is not written to', async () => {
  const { app } = await signedIn();
  advance(90);
  assert.equal(await status(app), 200);
  const before = only();
  advance(30);
  const changes = one<{ n: number }>(t.db, 'SELECT total_changes() AS n')!.n;
  const res = await app.get('/auth/me');
  assert.equal(res.status, 200);
  assert.equal(one<{ n: number }>(t.db, 'SELECT total_changes() AS n')!.n, changes, 'no write at all within the minute');
  advance(12 * 3600);
  assert.equal(await status(app), 200);
  assert.equal(only().expires_at, before.expires_at, 'expiry is left alone until a day of it has gone');
});

test('a web session gets a fresh cookie when it is extended, and none when it is not', async () => {
  const { admin } = await signedIn();
  advance(3600);
  assert.equal((await admin.get('/auth/me')).res.headers.getSetCookie().length, 0);
  advance(5 * DAY);
  const res = await admin.get('/auth/me');
  assert.equal(res.status, 200);
  const cookie = res.res.headers.getSetCookie().find((c) => c.startsWith('hidoki_session='));
  assert.ok(cookie, 'the session cookie is set again');
  assert.match(cookie!, new RegExp(`Max-Age=${30 * DAY}`));
  assert.equal(await status(admin), 200);
});

test('ending a session wins over extending it in the same request', async () => {
  const { admin, app } = await signedIn();
  advance(5 * DAY);
  const out = await admin.post('/auth/logout');
  assert.equal(out.status, 200);
  const cookies = out.res.headers.getSetCookie().filter((c) => c.startsWith('hidoki_session='));
  assert.ok(cookies.length > 0 && cookies.every((c) => /Max-Age=0/i.test(c)), 'sign-out only clears the cookie');
  assert.equal(await status(admin), 401, 'the web session is over');
  assert.equal(await status(app), 200, 'the app session is unaffected');
  assert.equal(rows().length, 1);
});

test('a revoked session is not revived by its next use', async () => {
  const { admin, app } = await signedIn();
  advance(5 * DAY);
  assert.equal((await admin.post('/me/sessions/sign-out-others')).json.ended, 1);
  assert.equal(await status(app), 401);
  advance(DAY);
  assert.equal(await status(app), 401);
  assert.equal(appSessions(), 0);
  assert.equal(rows().length, 1, 'only the session that signed the others out remains');
});

test('a password change still ends the other sessions', async () => {
  const { admin, app } = await signedIn();
  advance(5 * DAY);
  const res = await admin.post('/me/password', { currentPassword: 'correct horse', newPassword: 'a much better horse' });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(await status(app), 401);
});

test('the absolute cap is its own setting and never shorter than the idle lifetime', () => {
  assert.equal(loadConfig({}).sessionMaxLifetime, 180 * DAY);
  assert.equal(loadConfig({ HIDOKI_SESSION_MAX_LIFETIME_DAYS: '90' }).sessionMaxLifetime, 90 * DAY);
  assert.equal(loadConfig({ HIDOKI_SESSION_LIFETIME_DAYS: '60', HIDOKI_SESSION_MAX_LIFETIME_DAYS: '14' }).sessionMaxLifetime, 60 * DAY);
});

test('restarting keeps extended sessions, and a lowered idle lifetime or cap still shortens them', () => {
  const config = testConfig();
  let db = openDataDir(config);
  const t0 = clock();
  run(db, "INSERT INTO users (id, email, name, created_at) VALUES (1, 'user@example.com', 'User', 0)");
  run(db, "INSERT INTO sessions (token_hash, user_id, created_at, last_seen_at, expires_at) VALUES ('active', 1, ?, ?, ?), ('idle', 1, ?, ?, ?)",
    t0 - 40 * DAY, t0, t0 + 30 * DAY, t0 - 40 * DAY, t0 - 10 * DAY, t0 + 20 * DAY);
  db.close();
  const expiries = () => Object.fromEntries(all<{ token_hash: string; expires_at: number }>(db, 'SELECT token_hash, expires_at FROM sessions').map((r) => [r.token_hash, r.expires_at]));
  db = openDataDir(config);
  assert.deepEqual(expiries(), { active: t0 + 30 * DAY, idle: t0 + 20 * DAY }, 'a restart keeps what use earned');
  db.close();
  db = openDataDir({ ...config, sessionLifetime: 7 * DAY });
  assert.deepEqual(expiries(), { active: t0 + 7 * DAY, idle: t0 - 3 * DAY });
  db.close();
  db = openDataDir({ ...config, sessionLifetime: 7 * DAY, sessionMaxLifetime: 42 * DAY });
  assert.deepEqual(expiries(), { active: t0 + 2 * DAY, idle: t0 - 3 * DAY });
  db.close();
  rmSync(config.dataDir, { recursive: true, force: true });
});
