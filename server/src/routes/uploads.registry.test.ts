import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueCredential } from '../auth/credentials.ts';
import { one } from '../db/db.ts';
import { makeTestApp } from '../testing.ts';
import { world } from './threads.testkit.ts';

const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const audited = (t: ReturnType<typeof makeTestApp>, op: string) => one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM audit_log WHERE operation_id = ?', op)!.n;

test('uploads are registry operations: files:write uploads, each upload and avatar is audited, scoped tokens keep off the avatar', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const file = () => {
      const form = new FormData();
      form.append('workspaceId', String(w.ws));
      form.append('file', new Blob(['hello'], { type: 'text/plain' }), 'note.txt');
      return form;
    };
    const writer = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['files:write'] }).token;
    const up = await t.app.request('/api/v1/files', { method: 'POST', headers: { authorization: `Bearer ${writer}` }, body: file() });
    assert.equal(up.status, 201, await up.clone().text());
    assert.equal(audited(t, 'uploadFile'), 1);
    const reader = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['files:read'] }).token;
    assert.equal((await t.app.request('/api/v1/files', { method: 'POST', headers: { authorization: `Bearer ${reader}` }, body: file() })).status, 403);

    const avatar = () => {
      const form = new FormData();
      form.append('file', new Blob([Buffer.from(PIXEL, 'base64')], { type: 'image/png' }), 'me.png');
      return form;
    };
    assert.equal((await t.app.request('/api/v1/me/avatar', { method: 'PUT', headers: { authorization: `Bearer ${writer}` }, body: avatar() })).status, 403);
    const mine = await w.bob.req('PUT', '/me/avatar', avatar());
    assert.equal(mine.status, 200, JSON.stringify(mine.json));
    assert.ok(mine.json.user.avatarUrl);
    assert.equal(audited(t, 'updateAvatar'), 1);
  } finally {
    t.cleanup();
  }
});

test("a channel-limited credential can't upload a workspace-wide file, and takes no upload slot trying", async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const fenced = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['files:write'], channelIds: [w.pub] }).token;
    const form = new FormData();
    form.append('workspaceId', String(w.ws));
    form.append('file', new Blob(['hello'], { type: 'text/plain' }), 'note.txt');
    let acquired = 0;
    const acquire = t.deps.uploadSlots.acquire.bind(t.deps.uploadSlots);
    t.deps.uploadSlots.acquire = (...args: Parameters<typeof acquire>) => {
      acquired++;
      return acquire(...args);
    };
    const before = one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM files')!.n;
    const res = await t.app.request('/api/v1/files', { method: 'POST', headers: { authorization: `Bearer ${fenced}` }, body: form });
    assert.equal(res.status, 403);
    assert.equal(acquired, 0, 'refused before taking an upload slot');
    assert.equal(one<{ n: number }>(t.db, 'SELECT count(*) AS n FROM files')!.n, before);
    assert.equal(audited(t, 'uploadFile'), 0);
  } finally {
    t.cleanup();
  }
});
