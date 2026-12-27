import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { makeTestApp } from './testing.ts';

test('serves the built web app with SPA fallback but never for /api', async () => {
  const dist = mkdtempSync(path.join(tmpdir(), 'dist-'));
  mkdirSync(path.join(dist, 'assets'));
  writeFileSync(path.join(dist, 'index.html'), '<!doctype html><div id=root></div>');
  writeFileSync(path.join(dist, 'assets', 'app-123.js'), 'console.log(1)');
  writeFileSync(path.join(path.dirname(dist), 'secret.txt'), 'nope');
  const t = makeTestApp({ webDistDir: dist });
  try {
    const home = await t.app.request('/');
    assert.equal(home.status, 200);
    assert.match(await home.text(), /id=root/);
    const deep = await t.app.request('/w/1/ch/2/t/3');
    assert.equal(deep.headers.get('content-type'), 'text/html; charset=utf-8');
    const asset = await t.app.request('/assets/app-123.js');
    assert.match(asset.headers.get('cache-control')!, /immutable/);
    assert.equal((await t.app.request('/missing.png')).status, 404);
    assert.equal((await t.app.request('/%2e%2e/secret.txt')).status, 404);
    const api = await t.app.request('/api/v1/unknown');
    assert.equal(api.status, 404);
    assert.equal(((await api.json()) as { error: { code: string } }).error.code, 'not_found');
  } finally {
    t.cleanup();
    rmSync(dist, { recursive: true, force: true });
    rmSync(path.join(path.dirname(dist), 'secret.txt'), { force: true });
  }
});
