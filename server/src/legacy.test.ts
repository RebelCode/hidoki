import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { legacyEnvWarning, loadConfig, readEnv } from './config.ts';
import { one, run } from './db/db.ts';
import * as legacyNames from './legacy.ts';
import { databaseFile, openDataDir } from './server.ts';
import { EXPORT_FORMAT, isWorkspaceExport } from './services/export.ts';
import { stripPrefix } from './sync/twist/content.ts';
import { isLocalOrigin } from './sync/twist/store.ts';
import { makeTestApp, setupAdmin, testConfig } from './testing.ts';

// Everything here covers installs, apps and browsers from before the rename to Hidoki.

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

const req = (url: string, headers: Record<string, string>, method = 'GET') => t.app.request('/api/v1' + url, { method, headers });

test('a pre-rename session cookie signs in and is re-issued under the new name', async () => {
  const { token } = await setupAdmin(t);
  const res = await req('/auth/me', { cookie: `filo_session=${token}` });
  assert.equal(res.status, 200);
  const cookies = res.headers.getSetCookie();
  assert.ok(cookies.some((c) => c.startsWith(`hidoki_session=${token};`)), 'new cookie carries the same session');
  assert.ok(cookies.some((c) => c.startsWith('filo_session=;') && /Max-Age=0/i.test(c)), 'old cookie is cleared');
  assert.equal((await req('/auth/me', { cookie: `hidoki_session=${token}` })).status, 200);
  assert.deepEqual((await req('/auth/me', { cookie: `hidoki_session=${token}` })).headers.getSetCookie(), [], 'nothing re-issued for the new cookie');
  assert.equal((await req('/auth/me', { cookie: 'filo_session=not-a-session' })).status, 401, 'control: an unknown old cookie is not accepted');
  assert.equal((await req('/auth/me', {})).status, 401, 'control: no cookie');
});

test('the CSRF header accepts the installed apps\' pre-rename value as well as the new one', async () => {
  for (const value of ['hidoki', 'filo']) {
    assert.equal((await req('/auth/logout', { 'x-requested-with': value }, 'POST')).status, 200, value);
  }
  for (const headers of [{}, { 'x-requested-with': 'other' }] as Record<string, string>[]) {
    const res = await req('/auth/logout', headers, 'POST');
    assert.equal(res.status, 403, 'control: ' + JSON.stringify(headers));
  }
});

test('sign-out clears both the new and the pre-rename cookies', async () => {
  const { token } = await setupAdmin(t);
  const res = await req('/auth/logout', { cookie: `filo_session=${token}`, 'x-requested-with': 'filo' }, 'POST');
  assert.equal(res.status, 200);
  const cookies = res.headers.getSetCookie();
  for (const name of ['hidoki_session', 'filo_session', 'hidoki_device', 'filo_device']) {
    assert.ok(cookies.some((c) => c.startsWith(name + '=;') && /Max-Age=0/i.test(c)), name + ' cleared');
  }
  assert.ok(!cookies.some((c) => c.startsWith(`hidoki_session=${token}`)), 'the signed-out session is not re-issued');
  assert.equal((await req('/auth/me', { cookie: `hidoki_session=${token}` })).status, 401);
});

test('FILO_ variables still configure the server, HIDOKI_ ones win, and startup names the ones to rename', () => {
  assert.equal(loadConfig({ FILO_PORT: '9001' }).port, 9001);
  assert.equal(loadConfig({ FILO_PORT: '9001', HIDOKI_PORT: '9002' }).port, 9002);
  assert.equal(loadConfig({ FILO_SESSION_LIFETIME_DAYS: '7' }).sessionLifetime, 7 * 86400);
  const { env, legacy } = readEnv({ FILO_PORT: '9001', FILO_MAX_UPLOAD_MB: '5', HIDOKI_MAX_UPLOAD_MB: '6', OTHER: 'x' });
  assert.deepEqual(legacy, ['FILO_PORT'], 'only FILO_ names without a HIDOKI_ twin');
  assert.equal(env.HIDOKI_PORT, '9001');
  assert.equal(env.HIDOKI_MAX_UPLOAD_MB, '6');
  const warning = legacyEnvWarning(legacy)!;
  assert.match(warning, /FILO_PORT/);
  assert.match(warning, /HIDOKI_PORT/);
  assert.doesNotMatch(warning, /9001/, 'names only, never values');
  assert.equal(warning.split('\n').length, 1);
  assert.equal(legacyEnvWarning(readEnv({ HIDOKI_PORT: '9002' }).legacy), null, 'control: nothing to warn about');
});

test('an existing filo.db is opened where it is when there is no hidoki.db', () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'rename-db-'));
  try {
    const config = testConfig({ dataDir });
    assert.equal(databaseFile(dataDir), path.join(dataDir, 'hidoki.db'), 'a fresh data dir gets hidoki.db');
    const first = openDataDir(config);
    run(first, "INSERT INTO settings (key, value) VALUES ('rename_marker', 'kept')");
    first.close();
    assert.ok(existsSync(path.join(dataDir, 'hidoki.db')));
    renameSync(path.join(dataDir, 'hidoki.db'), path.join(dataDir, 'filo.db'));

    assert.equal(databaseFile(dataDir), path.join(dataDir, 'filo.db'));
    const legacy = openDataDir(config);
    assert.equal(one<{ value: string }>(legacy, "SELECT value FROM settings WHERE key = 'rename_marker'")?.value, 'kept');
    legacy.close();
    assert.ok(existsSync(path.join(dataDir, 'filo.db')), 'not renamed');
    assert.ok(!existsSync(path.join(dataDir, 'hidoki.db')), 'no empty hidoki.db created beside it');

    openDataDir({ ...config, dataDir: path.join(dataDir, 'other') }).close();
    renameSync(path.join(dataDir, 'other', 'hidoki.db'), path.join(dataDir, 'hidoki.db'));
    assert.equal(databaseFile(dataDir), path.join(dataDir, 'hidoki.db'), 'with both files, hidoki.db wins');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Twist sync rows and exports written before the rename are still recognised', () => {
  assert.equal(isLocalOrigin('hidoki'), true);
  assert.equal(isLocalOrigin('filo'), true);
  assert.equal(isLocalOrigin('twist'), false, 'control');
  assert.equal(isLocalOrigin(null), false, 'control');
  assert.equal(EXPORT_FORMAT, 'hidoki-workspace-export');
  assert.equal(isWorkspaceExport('filo-workspace-export'), true);
  assert.equal(isWorkspaceExport('hidoki-workspace-export'), true);
  assert.equal(isWorkspaceExport('slack-export'), false, 'control');
});

test('the pre-rename names are exactly the ones shipped builds, browsers and receivers use', () => {
  assert.deepEqual({ ...legacyNames }, {
    LEGACY_CSRF_VALUE: 'filo',
    LEGACY_ENV_PREFIX: 'FILO_',
    LEGACY_DB_FILE: 'filo.db',
    LEGACY_SESSION_COOKIE: 'filo_session',
    LEGACY_DEVICE_COOKIE: 'filo_device',
    LEGACY_WEBHOOK_EVENT_HEADER: 'x-filo-event',
    LEGACY_WEBHOOK_SIGNATURE_HEADER: 'x-filo-signature',
    LEGACY_EXPORT_FORMAT: 'filo-workspace-export',
    LEGACY_TWIST_ORIGIN: 'filo',
    LEGACY_PRODUCT_NAME: 'Filo',
  });
});

test('a Twist post sent before the rename has its "via Filo:" prefix stripped', () => {
  assert.equal(stripPrefix('Ann via Hidoki:', 'Ann via Filo: hello'), 'hello');
  assert.equal(stripPrefix('Ann via Hidoki:', 'Ann via Other: hello'), 'Ann via Other: hello', 'control: another prefix is kept');
});
