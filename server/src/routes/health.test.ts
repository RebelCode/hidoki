import assert from 'node:assert/strict';
import { test } from 'node:test';
import { run } from '../db/db.ts';
import { makeTestApp } from '../testing.ts';

test('GET /api/v1/health is public and reports the schema version', async () => {
  const t = makeTestApp();
  try {
    const res = await t.app.request('/api/v1/health');
    assert.equal(res.status, 200);
    const body = (await res.json()) as { status: string; schemaVersion: number };
    assert.equal(body.status, 'ok');
    assert.ok(body.schemaVersion >= 1);
  } finally {
    t.cleanup();
  }
});

test('health is unavailable when the schema is not at the expected version', async () => {
  const t = makeTestApp();
  try {
    run(t.db, "UPDATE settings SET value = '1' WHERE key = 'schema_version'");
    assert.equal((await t.app.request('/api/v1/health')).status, 503);
    t.db.exec('DROP TABLE settings');
    assert.equal((await t.app.request('/api/v1/health')).status, 503);
  } finally {
    t.cleanup();
  }
});
