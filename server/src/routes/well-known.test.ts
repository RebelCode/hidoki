import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { makeTestApp } from '../testing.ts';

// With the web app built, so a miss would fall through to index.html the way it did on hidoki.app.
function withWebApp() {
  const dist = mkdtempSync(path.join(tmpdir(), 'dist-'));
  writeFileSync(path.join(dist, 'index.html'), '<!doctype html><div id=root></div>');
  const t = makeTestApp({ webDistDir: dist });
  return { t, done: () => { t.cleanup(); rmSync(dist, { recursive: true, force: true }); } };
}

test('serves the apple-app-site-association file as JSON, so the iOS app can offer saved passwords', async () => {
  const { t, done } = withWebApp();
  try {
    const res = await t.app.request('/.well-known/apple-app-site-association');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/json');
    assert.equal(res.headers.get('location'), null);
    assert.deepEqual(await res.json(), { webcredentials: { apps: ['V39FW47X6K.com.jeangalea.hidoki'] } });
  } finally {
    done();
  }
});

test('serves the web app for the direct reset address', async () => {
  const { t, done } = withWebApp();
  try {
    const res = await t.app.request('/login?forgot=1');
    assert.equal(res.status, 200);
    assert.match(await res.text(), /id=root/);
  } finally {
    done();
  }
});
