import assert from 'node:assert/strict';
import { test } from 'node:test';
import { all } from '../db/db.ts';
import { makeTestApp, setupAdmin } from '../testing.ts';
import { CURRENT_VERSION, VERSION_HEADER } from './versions.ts';

test('a reused Idempotency-Key under another API version gets 409 and does not run again', async () => {
  const t = makeTestApp();
  try {
    const { admin, workspace } = await setupAdmin(t);
    const path = `/channels/${workspace.defaultChannelId}/threads`;
    const body = { title: 'Launch', content: 'Ship it' };
    const count = () => all(t.db, 'SELECT id FROM threads WHERE title = ?', 'Launch').length;

    const first = await admin.req('POST', path, body, { 'idempotency-key': 'k1' });
    assert.equal(first.status, 201);
    assert.ok(first.json.thread, 'a plain session gets the legacy envelope');

    const dated = await admin.req('POST', path, body, { 'idempotency-key': 'k1', [VERSION_HEADER]: CURRENT_VERSION });
    assert.equal(dated.status, 409);
    assert.equal(dated.res.headers.get('idempotent-replayed'), null);
    assert.equal(count(), 1, 'the write did not run again');

    const same = await admin.req('POST', path, body, { 'idempotency-key': 'k1' });
    assert.equal(same.status, 201);
    assert.equal(same.res.headers.get('idempotent-replayed'), 'true');
    assert.deepEqual(same.json, first.json);

    const changed = await admin.req('POST', path, { ...body, title: 'Other' }, { 'idempotency-key': 'k1' });
    assert.equal(changed.status, 422, 'changed input under the same version is still key-reused');
    assert.equal(count(), 1);
  } finally {
    t.cleanup();
  }
});
