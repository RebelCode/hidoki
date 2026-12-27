import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueCredential, resolveCredential } from '../auth/credentials.ts';
import { makeTestApp } from '../testing.ts';
import { openStream } from './events.testkit.ts';
import { world } from './threads.testkit.ts';

type T = ReturnType<typeof makeTestApp>;

async function poll(t: T, token: string, ws: number, query = '') {
  const res = await t.app.request(`/api/v1/workspaces/${ws}/events${query}`, { headers: { authorization: `Bearer ${token}` } });
  return (await res.json()) as any;
}

test('a fresh SSE connection names its starting cursor, so a reconnect before any event misses nothing', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const reader = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['events:read', 'workspace:read'] });
    const head = (await poll(t, reader.token, w.ws)).nextCursor as string;
    const path = `/workspaces/${w.ws}/events/stream`;

    const first = await openStream(t.app, path, reader.token);
    let id: string | undefined;
    for (let i = 0; i < 3 && !id; i++) id = (await first.next(500).catch(() => null))?.id;
    await first.cancel();
    assert.equal(id, head, 'the first frame carries the high-water cursor as its id');

    // Committed while the client is offline, after a connection that saw no events at all.
    t.deps.events.toWorkspace(w.ws, 'workspace.updated', { id: w.ws, name: 'Renamed offline' });
    const second = await openStream(t.app, path, reader.token, { 'last-event-id': id! });
    const f = await second.event();
    await second.cancel();
    assert.equal(f?.data.type, 'workspace.updated');
  } finally {
    t.cleanup();
  }
});

test('the WebSocket ready event carries the cursor a client resumes the feed from', async () => {
  const t = makeTestApp();
  try {
    const w = await world(t);
    const token = issueCredential(t.db, { userId: w.ids.bob, kind: 'pat', scopes: ['events:read', 'workspace:read'] }).token;
    const head = (await poll(t, token, w.ws)).nextCursor as string;
    const sent: any[] = [];
    const ws = { OPEN: 1, readyState: 1, bufferedAmount: 0, send: (s: string) => sent.push(JSON.parse(s)), close() {} };
    const r = resolveCredential(t.db, token, 'api');
    assert.equal(r?.status, 'ok');
    const conn = { ws: ws as any, userId: null, credential: null, alive: true };
    t.deps.hub.conns.add(conn);
    t.deps.hub.authenticate(conn, w.ids.bob, r!.credential);
    const ready = sent.find((m) => m.type === 'ready');
    assert.equal(ready?.data.cursor, head);

    t.deps.events.toWorkspace(w.ws, 'workspace.updated', { id: w.ws, name: 'Renamed' });
    const missed = await poll(t, token, w.ws, `?after=${ready.data.cursor}`);
    assert.deepEqual(missed.data.map((e: any) => e.type), ['workspace.updated']);
    t.deps.hub.drop(conn);
  } finally {
    t.cleanup();
  }
});
