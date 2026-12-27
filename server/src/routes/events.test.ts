import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { issueCredential } from '../auth/credentials.ts';
import { now, run } from '../db/db.ts';
import { makeTestApp } from '../testing.ts';
import { openStream } from './events.testkit.ts';
import { newThread, world } from './threads.testkit.ts';

type T = ReturnType<typeof makeTestApp>;

const pat = (t: T, userId: number, scopes: string[], extra: { channelIds?: number[]; workspaceId?: number } = {}) =>
  issueCredential(t.db, { userId, kind: 'pat', scopes, ...extra });

async function poll(t: T, token: string, ws: number, query = '') {
  const res = await t.app.request(`/api/v1/workspaces/${ws}/events${query}`, { headers: { authorization: `Bearer ${token}` } });
  return { status: res.status, json: (await res.json()) as any };
}

test('the feed needs events:read and a workspace the credential can reach', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const noScope = pat(t, w.ids.bob, ['threads:read']);
    const r1 = await poll(t, noScope.token, w.ws);
    assert.equal(r1.status, 403);
    assert.equal(r1.json.code, 'insufficient_scope');
    const s1 = await openStream(t.app, `/workspaces/${w.ws}/events/stream`, noScope.token);
    assert.equal(s1.status, 403);

    const side = (await w.bob.post('/workspaces', { name: 'Side project' })).json.workspace.id as number;
    const adminOnly = (await w.admin.post('/workspaces', { name: 'Admins' })).json.workspace.id as number;
    const elsewhere = pat(t, w.ids.bob, ['events:read'], { workspaceId: side });
    assert.equal((await poll(t, elsewhere.token, w.ws)).status, 404);
    const ok = pat(t, w.ids.bob, ['events:read']);
    assert.equal((await poll(t, ok.token, adminOnly)).status, 404);
    const good = await poll(t, ok.token, w.ws);
    assert.equal(good.status, 200);
    assert.equal(good.json.object, 'list');
    assert.deepEqual(good.json.data, []);
    assert.equal(typeof good.json.nextCursor, 'string');
    assert.equal((await poll(t, ok.token, w.ws, '?limit=201')).status, 422);
    assert.equal((await poll(t, ok.token, w.ws, '?after=nonsense')).status, 422);
  } finally {
    t.cleanup();
  }
});

test('a PAT limited to one channel receives nothing from other channels on SSE and polling', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const everyRead = ['events:read', 'threads:read', 'messages:read', 'channels:read', 'workspace:read', 'users:read', 'inbox:read'];
    const narrow = pat(t, w.ids.bob, everyRead, { channelIds: [w.pub], workspaceId: w.ws });
    const start = (await poll(t, narrow.token, w.ws)).json.nextCursor as string;
    const stream = await openStream(t.app, `/workspaces/${w.ws}/events/stream`, narrow.token);
    assert.equal(stream.status, 200);
    assert.equal(stream.res.headers.get('content-type'), 'text/event-stream');

    const hidden = await newThread(w.admin, w.priv, { title: 'Private plans' });
    t.deps.events.toWorkspace(w.ws, 'workspace.updated', { id: w.ws, name: 'Acme' });
    t.deps.events.toUsers([w.ids.bob], 'unread.updated', w.ws, { channels: {} });
    const shown = await newThread(w.admin, w.pub, { title: 'Public plans' });

    const seen: any[] = [];
    for (;;) {
      const f = await stream.event();
      assert.ok(f, 'stream ended early');
      seen.push(f.data);
      if (f.data.type === 'thread.created' && f.data.data.object?.id === shown.id) break;
    }
    await stream.cancel();
    assert.ok(seen.length >= 1);
    for (const e of seen) assert.equal(e.data.channelId, w.pub, `${e.type} leaked from outside the channel list`);
    assert.equal(seen.some((e) => e.data.object?.id === hidden.id), false);

    const polled = await poll(t, narrow.token, w.ws, `?after=${start}&limit=200`);
    assert.equal(polled.status, 200);
    assert.ok(polled.json.data.some((e: any) => e.type === 'thread.created' && e.data.object.id === shown.id));
    for (const e of polled.json.data) assert.equal(e.data.channelId, w.pub, `${e.type} leaked from outside the channel list`);

    // The same user's unrestricted credential does see the private channel, so the filter is the credential's.
    const wide = pat(t, w.ids.bob, everyRead);
    const all = await poll(t, wide.token, w.ws, `?after=${start}&limit=200`);
    assert.ok(all.json.data.some((e: any) => e.type === 'thread.created' && e.data.object.id === hidden.id));
  } finally {
    t.cleanup();
  }
});

test('1,000 events across a forced disconnect, with writes committed during the replay, arrive once each in order', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const thread = await newThread(w.admin, w.pub);
    const reader = pat(t, w.ids.bob, ['events:read', 'threads:read']);
    const start = (await poll(t, reader.token, w.ws)).json.nextCursor as string;
    let k = 0;
    const emit = (n: number) => {
      for (let i = 0; i < n; i++, k++) {
        t.deps.events.toThread(thread.id, 'comment.updated', { id: 100_000 + k, threadId: thread.id, channelId: w.pub, content: 'x' });
      }
    };
    const path = `/workspaces/${w.ws}/events/stream`;

    const first = await openStream(t.app, path, reader.token);
    emit(400);
    const got: { id: string; obj: number }[] = [];
    for (let i = 0; i < 150; i++) {
      const f = await first.event();
      got.push({ id: f!.id!, obj: f!.data.data.object.id });
    }
    await first.cancel();
    emit(400);

    const second = await openStream(t.app, path, reader.token, { 'last-event-id': got.at(-1)!.id });
    const f0 = await second.event();
    got.push({ id: f0!.id!, obj: f0!.data.data.object.id });
    const writer = (async () => {
      for (let i = 0; i < 200; i++) {
        emit(1);
        await tick();
      }
    })();
    while (got.length < 1000) {
      const f = await second.event(5000);
      assert.ok(f, `stream ended after ${got.length} events`);
      got.push({ id: f.id!, obj: f.data.data.object.id });
    }
    await writer;
    const extra = await second.next(200).catch(() => null);
    assert.equal(extra?.data, undefined, 'an event arrived twice or out of the expected set');
    await second.cancel();
    assert.deepEqual(got.map((g) => g.obj), Array.from({ length: 1000 }, (_, i) => 100_000 + i));
    assert.equal(new Set(got.map((g) => g.id)).size, 1000);

    // Polling the same feed from before the first event, with more writes landing between pages.
    const polled: number[] = [];
    let cursor = start;
    for (let page = 0; page < 50 && polled.length < 1200; page++) {
      const r = await poll(t, reader.token, w.ws, `?after=${cursor}&limit=200`);
      assert.equal(r.status, 200);
      polled.push(...r.json.data.map((e: any) => e.data.object.id));
      cursor = r.json.nextCursor;
      if (k < 1200) emit(50);
    }
    assert.deepEqual(polled, Array.from({ length: 1200 }, (_, i) => 100_000 + i));
  } finally {
    t.cleanup();
  }
});

test('removing a member stops delivery after a minimal member.removed', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const bob = pat(t, w.ids.bob, ['events:read', 'threads:read', 'channels:read']);
    const stream = await openStream(t.app, `/workspaces/${w.ws}/events/stream`, bob.token);
    const removed = await w.admin.put(`/channels/${w.priv}/members`, { userIds: [w.ids.admin] });
    assert.equal(removed.status, 200);
    const after = await newThread(w.admin, w.priv, { title: 'After Bob left' });
    const marker = await newThread(w.admin, w.pub, { title: 'Marker' });

    const seen: any[] = [];
    for (;;) {
      const f = await stream.event();
      assert.ok(f, 'stream ended early');
      seen.push(f.data);
      if (f.data.type === 'thread.created' && f.data.data.object?.id === marker.id) break;
    }
    await stream.cancel();
    const i = seen.findIndex((e) => e.type === 'member.removed');
    assert.ok(i >= 0, `no member.removed in ${seen.map((e) => e.type).join(', ')}`);
    assert.deepEqual(seen[i].data, { object: { object: 'member', id: w.ids.bob }, userId: w.ids.bob, channelId: w.priv });
    const later = seen.slice(i + 1);
    assert.ok(later.length > 0);
    assert.equal(later.some((e) => e.data.channelId === w.priv), false, 'delivery from the channel continued after removal');
    assert.equal(seen.some((e) => e.data.object?.id === after.id && e.type === 'thread.created'), false);
  } finally {
    t.cleanup();
  }
});

test('a consumer that stops reading gets resync while server memory stays bounded', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const thread = await newThread(w.admin, w.pub);
    const reader = pat(t, w.ids.bob, ['events:read', 'threads:read']);
    const stream = await openStream(t.app, `/workspaces/${w.ws}/events/stream`, reader.token);
    assert.equal(t.deps.hub.streams.size, 1);
    for (let i = 0; i < 8000; i++) {
      t.deps.events.toThread(thread.id, 'comment.updated', { id: i + 1, threadId: thread.id, channelId: w.pub });
    }
    assert.equal(t.deps.hub.streams.size, 0, 'a stalled consumer is still subscribed');
    const frames: any[] = [];
    for (;;) {
      const f = await stream.next();
      if (!f) break;
      if (f.data) frames.push(f.data);
    }
    assert.ok(frames.length > 100 && frames.length < 8000, `${frames.length} frames`);
    assert.equal(frames.at(-1).type, 'resync');
    assert.equal(typeof frames.at(-1).cursor, 'string');
    assert.ok(stream.bytes < 1.2 * 1024 * 1024, `${stream.bytes} bytes were held for one consumer`);
  } finally {
    t.cleanup();
  }
});

test('revoking or expiring a credential closes its stream within one sweep', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const revoked = pat(t, w.ids.bob, ['events:read']);
    const expiring = pat(t, w.ids.bob, ['events:read'], {});
    const kept = pat(t, w.ids.bob, ['events:read']);
    const path = `/workspaces/${w.ws}/events/stream`;
    const a = await openStream(t.app, path, revoked.token);
    const b = await openStream(t.app, path, expiring.token);
    const c = await openStream(t.app, path, kept.token);
    assert.equal(t.deps.hub.streams.size, 3);
    run(t.db, 'UPDATE credentials SET revoked_at = ? WHERE id = ?', now(), revoked.id);
    run(t.db, 'UPDATE credentials SET expires_at = ? WHERE id = ?', now() - 1, expiring.id);
    t.deps.hub.sweep();
    const ended = async (s: Awaited<ReturnType<typeof openStream>>) => {
      for (;;) {
        const f = await s.next(1000);
        if (!f) return true;
      }
    };
    assert.equal(await ended(a), true);
    assert.equal(await ended(b), true);
    assert.equal(t.deps.hub.streams.size, 1);
    await c.cancel();
    assert.equal(t.deps.hub.streams.size, 0);
  } finally {
    t.cleanup();
  }
});
