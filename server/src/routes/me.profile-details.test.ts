import assert from 'node:assert/strict';
import { test } from 'node:test';
import { one } from '../db/db.ts';
import { makeTestApp } from '../testing.ts';
import { world } from './threads.testkit.ts';

test('PATCH /me stores About, Contact and Display email, and everyone sees them on the person', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const before = (await w.bob.get('/auth/me')).json.user;
    assert.equal(before.about, '');
    assert.equal(before.contact, '');
    assert.equal(before.displayEmail, false);

    const res = await w.bob.req('PATCH', '/me', { about: ' Runs the docs. ', contact: 'Phone +356 7900 0000\nMastodon @bo', displayEmail: true });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.user.about, 'Runs the docs.');
    assert.equal(res.json.user.contact, 'Phone +356 7900 0000\nMastodon @bo');
    assert.equal(res.json.user.displayEmail, true);
    assert.deepEqual({ ...one<Record<string, unknown>>(t.db, 'SELECT about, contact, display_email AS d FROM users WHERE id = ?', w.ids.bob)! }, {
      about: 'Runs the docs.', contact: 'Phone +356 7900 0000\nMastodon @bo', d: 1,
    });

    const seen = (await w.admin.get('/workspaces/' + w.ws + '/users')).json;
    const row = (seen.users ?? seen.data).find((u: { id: number }) => u.id === w.ids.bob);
    assert.equal(row.about, 'Runs the docs.');
    assert.equal(row.displayEmail, true);

    // A field left out is left alone; an empty string clears it.
    const again = await w.bob.req('PATCH', '/me', { about: '' });
    assert.equal(again.json.user.about, '');
    assert.equal(again.json.user.contact, 'Phone +356 7900 0000\nMastodon @bo');
    assert.equal((await w.bob.req('PATCH', '/me', { about: 'x'.repeat(1001) })).status, 400);
  } finally {
    t.cleanup();
  }
});
