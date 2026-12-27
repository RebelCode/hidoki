import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { issueCredential } from '../auth/credentials.ts';
import { one } from '../db/db.ts';
import { makeTestApp } from '../testing.ts';
import { world } from './threads.testkit.ts';

const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('DELETE /me/avatar clears the photo and its stored file, and is a no-op without one', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const form = new FormData();
    form.append('file', new Blob([Buffer.from(PIXEL, 'base64')], { type: 'image/png' }), 'me.png');
    const up = await w.bob.req('PUT', '/me/avatar', form);
    assert.equal(up.status, 200);
    assert.ok(up.json.user.avatarUrl, 'control: the avatar was set');
    const file = one<{ id: string; path: string }>(t.db, 'SELECT f.id, f.path FROM users u JOIN files f ON f.id = u.avatar_file_id WHERE u.id = ?', w.ids.bob)!;
    assert.ok(existsSync(path.join(t.config.dataDir, file.path)), 'control: the file is on disk');

    const res = await w.bob.del('/me/avatar');
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.ok(!res.json.user.avatarUrl);
    assert.equal(one(t.db, 'SELECT 1 FROM files WHERE id = ?', file.id), undefined);
    assert.equal(existsSync(path.join(t.config.dataDir, file.path)), false);
    assert.equal((await w.bob.del('/me/avatar')).status, 200, 'nothing to remove is not an error');

    const scoped = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['files:write'] }).token;
    const denied = await t.app.request('/api/v1/me/avatar', { method: 'DELETE', headers: { authorization: `Bearer ${scoped}` } });
    assert.equal(denied.status, 403);
  } finally {
    t.cleanup();
  }
});
