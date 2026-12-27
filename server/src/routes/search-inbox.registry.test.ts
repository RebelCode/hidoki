import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueCredential } from '../auth/credentials.ts';
import { makeApiApp } from '../api/testkit.ts';
import { comment, mention, newThread, world } from './threads.testkit.ts';

type T = ReturnType<typeof makeApiApp>;

const pat = (t: T, userId: number, scopes: string[], extra: { channelIds?: number[]; workspaceId?: number } = {}) =>
  issueCredential(t.db, { userId, kind: 'pat', scopes, ...extra }).token;

async function call(t: T, method: string, url: string, bearer: string, body?: unknown) {
  const headers: Record<string, string> = { authorization: `Bearer ${bearer}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await t.app.request(`/api/v1${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text, headers: res.headers };
}

async function pageAll(t: T, url: string, bearer: string) {
  const items: any[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 50; i++) {
    const sep = url.includes('?') ? '&' : '?';
    const res = await call(t, 'GET', cursor ? `${url}${sep}cursor=${encodeURIComponent(cursor)}` : url, bearer);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.object, 'list');
    items.push(...res.json.data);
    cursor = res.json.nextCursor;
    if (!cursor) return items;
  }
  throw new Error('pagination never ended');
}

async function zebraWorld(t: T) {
  const w = await world(t as unknown as Parameters<typeof world>[0]);
  const pub = await newThread(w.admin, w.pub, { title: 'Zebra launch', content: 'zebra plans for the launch' });
  await comment(w.cara, pub.id, { content: 'zebra comment in public' });
  const priv = await newThread(w.admin, w.priv, { title: 'Secret zebra', content: 'zebra secret roadmap' });
  const conv = (await w.admin.post(`/workspaces/${w.ws}/conversations`, { userIds: [w.ids.bob], content: 'zebra in a DM' })).json.conversation.id as number;
  return { w, pub, priv, conv };
}

const kinds = (hits: any[]) => [...new Set(hits.map((h) => h.kind))].sort();

test('search filters hits by the read scopes and the channel allowlist', async () => {
  const t = makeApiApp();
  try {
    const { w, conv } = await zebraWorld(t);
    const everything = await pageAll(t, `/workspaces/${w.ws}/search?q=zebra`, pat(t, w.ids.bob, ['search:read', 'threads:read', 'messages:read']));
    assert.deepEqual(kinds(everything), ['comment', 'message', 'thread']);
    assert.equal(everything.length, 4);
    assert.equal(everything[0].object, 'search_result');

    const threadsOnly = await pageAll(t, `/workspaces/${w.ws}/search?q=zebra`, pat(t, w.ids.bob, ['search:read', 'threads:read']));
    assert.deepEqual(kinds(threadsOnly), ['comment', 'thread'], 'a threads:read-only token gets no message hits');
    assert.equal(threadsOnly.length, 3);

    const messagesOnly = await pageAll(t, `/workspaces/${w.ws}/search?q=zebra`, pat(t, w.ids.bob, ['search:read', 'messages:read']));
    assert.deepEqual(messagesOnly.map((h) => [h.kind, h.conversationId]), [['message', conv]]);

    const narrowToken = pat(t, w.ids.bob, ['search:read', 'threads:read', 'messages:read'], { channelIds: [w.pub] });
    const narrow = await pageAll(t, `/workspaces/${w.ws}/search?q=zebra`, narrowToken);
    assert.ok(narrow.length > 0);
    for (const h of narrow) assert.equal(h.channelId, w.pub, `${h.kind} ${h.id} is outside the channel list`);
    const asked = await pageAll(t, `/workspaces/${w.ws}/search?q=zebra&channelIds=${w.priv}`, narrowToken);
    assert.deepEqual(asked, [], 'asking for a channel outside the list finds nothing');

    assert.deepEqual(await pageAll(t, `/workspaces/${w.ws}/search?q=zebra`, pat(t, w.ids.bob, ['search:read'])), []);
    assert.equal((await call(t, 'GET', `/workspaces/${w.ws}/search?q=zebra`, pat(t, w.ids.bob, ['threads:read']))).status, 403);

    const legacy = (await w.bob.get(`/workspaces/${w.ws}/search?q=zebra`)).json;
    assert.deepEqual(Object.keys(legacy), ['results'], 'a plain session keeps the legacy shape');
    assert.equal(legacy.results.length, 4);
  } finally {
    t.cleanup();
  }
});

test('search pages by cursor and filters by kind', async () => {
  const t = makeApiApp();
  try {
    const { w } = await zebraWorld(t);
    const token = pat(t, w.ids.bob, ['search:read', 'threads:read', 'messages:read']);
    for (let i = 0; i < 4; i++) await comment(w.bob, (await newThread(w.bob, w.pub, { title: `Zebra ${i}`, content: 'zebra' })).id, { content: 'zebra again' });
    const all = await pageAll(t, `/workspaces/${w.ws}/search?q=zebra`, token);
    const paged = await pageAll(t, `/workspaces/${w.ws}/search?q=zebra&limit=3`, token);
    assert.equal(paged.length, all.length);
    assert.deepEqual(paged.map((h) => `${h.kind}:${h.id}`), all.map((h) => `${h.kind}:${h.id}`));
    assert.equal(new Set(paged.map((h) => `${h.kind}:${h.id}`)).size, paged.length, 'each hit once');
    const onlyThreads = await pageAll(t, `/workspaces/${w.ws}/search?q=zebra&kinds=thread`, token);
    assert.deepEqual(kinds(onlyThreads), ['thread']);
    const plain = await pageAll(t, `/workspaces/${w.ws}/search?q=zebra&highlight=none`, token);
    assert.ok(plain.every((h) => !h.snippet.includes('<mark>')));
    assert.equal((await call(t, 'GET', `/workspaces/${w.ws}/search?q=zebra&limit=500`, token)).status, 422);
    const first = await call(t, 'GET', `/workspaces/${w.ws}/search?q=zebra&limit=2`, token);
    assert.equal((await call(t, 'GET', `/workspaces/${w.ws}/search?q=other&limit=2&cursor=${first.json.nextCursor}`, token)).status, 422);
    const forge = (offset: number) => {
      const parsed = JSON.parse(Buffer.from(first.json.nextCursor, 'base64url').toString('utf8'));
      return Buffer.from(JSON.stringify({ ...parsed, k: [offset] })).toString('base64url');
    };
    const at = (offset: number) => call(t, 'GET', `/workspaces/${w.ws}/search?q=zebra&limit=2&cursor=${forge(offset)}`, token);
    assert.equal((await at(999)).status, 200, 'offset 999 is the last real position');
    for (const offset of [1000, 1001]) {
      const res = await at(offset);
      assert.equal(res.status, 422, 'offset ' + offset);
      assert.ok(res.text.includes('invalid_cursor'));
    }
  } finally {
    t.cleanup();
  }
});

test('the inbox lists by cursor within the scopes and the channel allowlist', async () => {
  const t = makeApiApp();
  try {
    const w = await world(t as unknown as Parameters<typeof world>[0]);
    const ids: number[] = [];
    for (let i = 0; i < 3; i++) ids.push((await newThread(w.admin, w.pub, { title: `Pub ${i}`, recipients: [w.ids.bob] })).id);
    for (let i = 0; i < 2; i++) ids.push((await newThread(w.admin, w.priv, { title: `Priv ${i}`, recipients: [w.ids.bob] })).id);
    const legacy = (await w.bob.get(`/workspaces/${w.ws}/inbox`)).json;
    assert.deepEqual(Object.keys(legacy).sort(), ['hasMore', 'threads']);
    assert.equal(legacy.threads.length, 5);

    const token = pat(t, w.ids.bob, ['inbox:read', 'threads:read']);
    const paged = await pageAll(t, `/workspaces/${w.ws}/inbox?limit=2`, token);
    assert.deepEqual(paged.map((x) => x.id), legacy.threads.map((x: any) => x.id));
    assert.equal(paged[0].object, 'thread');
    assert.equal((await call(t, 'GET', `/workspaces/${w.ws}/inbox?limit=201`, token)).status, 422);

    const narrow = await pageAll(t, `/workspaces/${w.ws}/inbox`, pat(t, w.ids.bob, ['inbox:read', 'threads:read'], { channelIds: [w.pub] }));
    assert.equal(narrow.length, 3);
    assert.ok(narrow.every((x) => x.channelId === w.pub));

    assert.equal((await call(t, 'GET', `/workspaces/${w.ws}/inbox`, pat(t, w.ids.bob, ['inbox:read']))).status, 403, 'thread content needs threads:read');
    const starred = await call(t, 'GET', `/workspaces/${w.ws}/starred`, token);
    assert.equal(starred.status, 200);
    assert.equal(starred.json.object, 'list');

    const counts = await call(t, 'GET', `/workspaces/${w.ws}/unread`, pat(t, w.ids.bob, ['inbox:read'], { channelIds: [w.pub] }));
    assert.equal(counts.status, 200);
    assert.deepEqual(Object.keys(counts.json.channels), [String(w.pub)], 'unread counts stay inside the channel list');
    assert.equal(counts.json.inbox, 3);

    assert.equal((await call(t, 'POST', `/workspaces/${w.ws}/inbox/mark-all-done`, token, {})).status, 403);
    const done = await call(t, 'POST', `/workspaces/${w.ws}/inbox/mark-all-done`, pat(t, w.ids.bob, ['inbox:write']), {});
    assert.equal(done.status, 200, done.text);
    assert.equal(done.json.count, 5);

    const side = (await w.bob.post('/workspaces', { name: 'Side' })).json.workspace.id as number;
    assert.equal((await call(t, 'GET', `/workspaces/${w.ws}/inbox`, pat(t, w.ids.bob, ['inbox:read', 'threads:read'], { workspaceId: side }))).status, 404);
  } finally {
    t.cleanup();
  }
});

test('mentions page by cursor and drop what the scopes and channel list hide', async () => {
  const t = makeApiApp();
  try {
    const w = await world(t as unknown as Parameters<typeof world>[0]);
    const at = mention('bob', w.ids.bob);
    const pubThread = await newThread(w.admin, w.pub, { content: `${at} look` });
    await comment(w.cara, pubThread.id, { content: `${at} and this` });
    await newThread(w.admin, w.priv, { content: `${at} secret` });
    await w.admin.post(`/workspaces/${w.ws}/conversations`, { userIds: [w.ids.bob], content: `${at} in a DM` });
    const legacy = (await w.bob.get(`/workspaces/${w.ws}/mentions`)).json;
    assert.deepEqual(Object.keys(legacy).sort(), ['mentions', 'threads']);
    assert.equal(legacy.mentions.length, 4);

    const all = await pageAll(t, `/workspaces/${w.ws}/mentions?limit=2`, pat(t, w.ids.bob, ['inbox:read', 'threads:read', 'messages:read']));
    assert.deepEqual(all.map((m) => m.id), legacy.mentions.map((m: any) => m.id));
    assert.equal(all[0].object, 'mention');

    const noDms = await pageAll(t, `/workspaces/${w.ws}/mentions`, pat(t, w.ids.bob, ['inbox:read', 'threads:read']));
    assert.deepEqual([...new Set(noDms.map((m) => m.targetType))].sort(), ['comment', 'thread']);
    const onlyDms = await pageAll(t, `/workspaces/${w.ws}/mentions`, pat(t, w.ids.bob, ['inbox:read', 'messages:read']));
    assert.deepEqual(onlyDms.map((m) => m.targetType), ['message']);
    const narrow = await pageAll(t, `/workspaces/${w.ws}/mentions`, pat(t, w.ids.bob, ['inbox:read', 'threads:read', 'messages:read'], { channelIds: [w.pub] }));
    assert.equal(narrow.length, 2);
    assert.ok(narrow.every((m) => m.channelId === w.pub));
  } finally {
    t.cleanup();
  }
});
