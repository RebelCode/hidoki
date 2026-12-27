import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { exportConversations, twistIdentity } from './export-conversations.ts';

type Row = Record<string, any>;
const msg = (id: number, conversation_id: number, obj_index: number): Row => ({ id, conversation_id, obj_index, posted_ts: 1000 + obj_index, content: 'm' + id });

function fakeApi() {
  const calls: string[] = [];
  const convs: Row[] = [
    { id: 70, user_ids: [5, 6], last_obj_index: 2, archived: false },
    { id: 71, user_ids: [5, 7], last_obj_index: 0, archived: true },
    { id: 72, user_ids: [6, 7], last_obj_index: 0, archived: false },
  ];
  const messages: Record<number, Row[]> = { 70: [msg(1, 70, 0), msg(2, 70, 1), msg(3, 70, 2)], 71: [msg(4, 71, 0)], 72: [msg(5, 72, 0)] };
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push((init?.method ?? 'GET') + ' ' + url.pathname);
    const q = url.searchParams;
    const json = (b: unknown) => new Response(JSON.stringify(b), { headers: { 'content-type': 'application/json' } });
    const p = url.pathname.replace(/^\/api\/v3\//, '');
    if (p === 'workspaces/get') return json([{ id: 1, name: 'Acme' }]);
    if (p === 'users/get_session_user') return json({ id: 5, email: 'user@example.com' });
    if (p === 'conversations/get') return json(convs.filter((c) => String(c.archived) === q.get('archived')));
    if (p === 'conversations/get_unread') return json([{ conversation_id: 70, obj_index: 2 }]);
    if (p === 'conversation_messages/get') {
      const older = q.get('older_than_ts');
      return json((messages[Number(q.get('conversation_id'))] ?? []).filter((m) => !older || m.posted_ts < Number(older)).sort((a, b) => b.posted_ts - a.posted_ts));
    }
    return new Response('not found', { status: 404 });
  };
  return { fetch: fetch as typeof globalThis.fetch, calls };
}

test('exports only the token owner\'s conversations with a conversations-scoped manifest', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dm-export-'));
  try {
    const api = fakeApi();
    const r = await exportConversations({ token: 'tok', outDir: dir, fetch: api.fetch });
    assert.equal(r.complete, true);
    const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.scope, 'conversations');
    assert.equal(manifest.exportedByUserId, 5);
    assert.equal(manifest.status, 'complete');
    const convs = JSON.parse(await readFile(join(dir, 'conversations.json'), 'utf8'));
    assert.deepEqual(convs.map((c: Row) => c.id).sort(), [70, 71]);
    assert.deepEqual((await readdir(join(dir, 'messages'))).sort(), ['70.json', '71.json']);
    assert.equal(JSON.parse(await readFile(join(dir, 'messages', '70.json'), 'utf8')).length, 3);
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'inbox.json'), 'utf8')), { userId: 5, unreadConversations: [{ conversation_id: 70, obj_index: 2 }] });
    assert.ok(api.calls.every((c) => c.startsWith('GET ')));
    assert.deepEqual(await twistIdentity({ token: 'tok', fetch: api.fetch }), { workspaceId: 1, userId: 5, email: 'user@example.com' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('conversation listings are paginated and an incomplete listing is not marked done', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dm-export-'));
  try {
    const convs: Row[] = Array.from({ length: 5 }, (_, i) => ({ id: 80 + i, user_ids: [5], last_obj_index: -1, last_active_ts: 2000 - i, archived: false }));
    const json = (b: unknown) => new Response(JSON.stringify(b), { headers: { 'content-type': 'application/json' } });
    let stuck = false;
    const fetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const q = url.searchParams;
      const p = url.pathname.replace(/^\/api\/v3\//, '');
      if (p === 'workspaces/get') return json([{ id: 1 }]);
      if (p === 'users/get_session_user') return json({ id: 5 });
      if (p === 'conversations/get_unread') return json([]);
      if (p === 'conversation_messages/get') return json([]);
      if (p === 'conversations/get') {
        if (q.get('archived') === 'true') return json([]);
        const older = q.get('older_than_ts');
        const limit = Math.min(Number(q.get('limit') ?? 2), 2);
        const rows = convs.filter((c) => !older || c.last_active_ts <= Number(older));
        return json(stuck ? convs.slice(0, 2).map((c) => ({ ...c, last_active_ts: 1 })) : rows.slice(0, limit));
      }
      return new Response('nope', { status: 404 });
    }) as typeof globalThis.fetch;
    const r = await exportConversations({ token: 'tok', outDir: dir, fetch, pageSize: 2 });
    assert.equal(r.complete, true);
    assert.equal(JSON.parse(await readFile(join(dir, 'conversations.json'), 'utf8')).length, 5);

    stuck = true;
    const dir2 = dir + '-b';
    const r2 = await exportConversations({ token: 'tok', outDir: dir2, fetch, pageSize: 2 });
    assert.equal(r2.complete, false);
    const manifest = JSON.parse(await readFile(join(dir2, 'manifest.json'), 'utf8'));
    assert.equal(manifest.steps.conversations.status, 'partial');
    await rm(dir2, { recursive: true, force: true });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
