import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TwistClient } from './client.ts';
import type { DownloadOptions } from './download.ts';
import { exportWorkspace, pageByTs, type ExportOptions } from './export.ts';

type Row = Record<string, any>;

interface Fake {
  workspaceId: number;
  userId: number;
  threads: Row[];
  comments: Record<number, Row[]>;
  conversations: Row[];
  messages: Row[];
  inboxActive: Row[];
  cap: number;
  failArchivedUsers: boolean;
  rateLimitFirst: boolean;
}

const th = (id: number, channel_id: number, ts: number, extra: Row = {}): Row => ({
  id,
  channel_id,
  title: `Thread ${id}`,
  comment_count: 0,
  last_obj_index: -1,
  last_updated_ts: ts,
  is_archived: false,
  attachments: [],
  ...extra,
});
const cm = (id: number, thread_id: number, obj_index: number, posted_ts: number): Row => ({
  id,
  thread_id,
  obj_index,
  posted_ts,
  deleted: false,
  content: `c${id}`,
});
const mg = (id: number, obj_index: number, posted_ts: number): Row => ({
  id,
  conversation_id: 70,
  obj_index,
  posted_ts,
  deleted: false,
  content: `m${id}`,
});

function fixture(): Fake {
  return {
    workspaceId: 1,
    userId: 5,
    threads: [
      ...Array.from({ length: 7 }, (_, i) =>
        th(100 + i, 10, 1000 + i, i === 0 ? { comment_count: 5, last_obj_index: 4 } : {}),
      ),
      th(107, 10, 900, { is_archived: true }),
      th(200, 12, 800, { is_archived: true }),
    ],
    comments: { 100: Array.from({ length: 5 }, (_, i) => cm(500 + i, 100, i, 2000 + Math.floor(i / 2))) },
    conversations: [{ id: 70, last_obj_index: 5, last_active_ts: 3005, archived: false }],
    messages: Array.from({ length: 6 }, (_, i) => mg(900 + i, i, 3000 + i)),
    inboxActive: [],
    cap: 500,
    failArchivedUsers: false,
    rateLimitFirst: false,
  };
}

function fakeApi(state: Fake = fixture()) {
  const calls: string[] = [];
  const queries: Array<{ path: string; q: Record<string, string> }> = [];
  let limited = false;
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const page = (rows: Row[], key: string, q: URLSearchParams) => {
    const older = q.get('older_than_ts');
    const limit = Math.min(Number(q.get('limit') ?? 20), state.cap);
    return rows
      .filter((r) => older === null || r[key] < Number(older))
      .sort((a, b) => b[key] - a[key] || b.id - a.id)
      .slice(0, limit);
  };
  const fetchFn = (async (input: any) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/api\/v\d\//, '');
    const q = url.searchParams;
    calls.push(path);
    queries.push({ path, q: Object.fromEntries(q) });
    if (state.rateLimitFirst && !limited) {
      limited = true;
      return new Response('slow down', { status: 429, headers: { 'retry-after': '0' } });
    }
    switch (path) {
      case 'workspaces/get':
        return json([{ id: state.workspaceId, name: 'Acme' }]);
      case 'users/get_session_user':
        return json({ id: state.userId });
      case 'workspace_users/get':
        if (q.get('archived') === 'true' && state.failArchivedUsers) return new Response('boom', { status: 400 });
        return json(
          q.get('archived') === 'true'
            ? []
            : [{ id: 5, name: 'Ann', avatar_urls: { s35: 'https://cdn.example.com/a.jpg' } }],
        );
      case 'groups/get':
        return json([]);
      case 'channels/get':
        return json(q.get('archived') === 'true' ? [{ id: 12, archived: true }] : [{ id: 10, archived: false }]);
      case 'channels/getone':
        return json({ id: Number(q.get('id')), name: 'hidden' });
      case 'threads/get': {
        let rows = state.threads;
        if (q.get('channel_id')) rows = rows.filter((t) => t.channel_id === Number(q.get('channel_id')));
        if (q.get('archived')) rows = rows.filter((t) => t.is_archived === (q.get('archived') === 'true'));
        if (q.get('newer_than_ts')) rows = rows.filter((t) => t.last_updated_ts > Number(q.get('newer_than_ts')));
        return json(page(rows, 'last_updated_ts', q));
      }
      case 'comments/get':
        return json(page(state.comments[Number(q.get('thread_id'))] ?? [], 'posted_ts', q).sort((a, b) => a.obj_index - b.obj_index));
      case 'conversations/get': {
        const rows = state.conversations.filter((c) => c.archived === (q.get('archived') === 'true'));
        const older = q.get('older_than_ts');
        const limit = Math.min(Number(q.get('limit') ?? 2), state.cap);
        return json(
          rows
            .filter((c) => older === null || c.last_active_ts <= Number(older))
            .sort((a, b) => b.last_active_ts - a.last_active_ts || b.id - a.id)
            .slice(0, limit),
        );
      }
      case 'conversation_messages/get':
        return json(page(state.messages.filter((m) => m.conversation_id === Number(q.get('conversation_id'))), 'posted_ts', q).sort((a, b) => a.obj_index - b.obj_index));
      case 'inbox/get':
        return json(q.get('archive_filter') === 'active' ? state.inboxActive : []);
      case 'threads/get_unread':
      case 'conversations/get_unread':
        return json([]);
      default:
        return new Response('nope', { status: 404 });
    }
  }) as typeof fetch;
  return { fetchFn, calls, queries, state };
}

const offline = (fail = false): DownloadOptions => ({
  resolve: async () => ['93.184.216.34'],
  transport: async () =>
    fail
      ? { status: 500, headers: {}, body: (async function* () {})(), destroy: () => {} }
      : {
          status: 200,
          headers: { 'content-type': 'image/jpeg' },
          body: (async function* () {
            yield Buffer.from('imgdata');
          })(),
          destroy: () => {},
        },
});

const tmp = () => mkdtemp(join(tmpdir(), 'twist-export-'));
const read = async (dir: string, f: string) => JSON.parse(await readFile(join(dir, f), 'utf8'));
const run = (dir: string, api: ReturnType<typeof fakeApi>, extra: Partial<ExportOptions> = {}) =>
  exportWorkspace({
    token: 't',
    outDir: dir,
    fetch: api.fetchFn,
    baseDelayMs: 1,
    pageSize: 3,
    downloadOptions: offline(),
    ...extra,
  });
const count = (api: ReturnType<typeof fakeApi>, path: string) => api.calls.filter((c) => c === path).length;

test('pageByTs paginates and dedupes overlapping pages', async () => {
  const all = Array.from({ length: 5 }, (_, i) => ({ id: i, ts: 10 + i }));
  const r = await pageByTs(async (older) => all.filter((x) => older === undefined || x.ts < older).sort((a, b) => b.ts - a.ts).slice(0, 2), 'ts', 2);
  assert.deepEqual(r.rows.map((x) => x.id).sort(), [0, 1, 2, 3, 4]);
  assert.equal(r.complete, true);
});

test('pageByTs keeps going when the server caps pages below the requested limit', async () => {
  const all = Array.from({ length: 7 }, (_, i) => ({ id: i, ts: 10 + i }));
  const r = await pageByTs(async (older) => all.filter((x) => older === undefined || x.ts < older).sort((a, b) => b.ts - a.ts).slice(0, 2), 'ts', 500);
  assert.equal(r.rows.length, 7);
  assert.equal(r.complete, true);
});

test('pageByTs flags the unit incomplete when a full page shares one timestamp', async () => {
  const all = [1, 2, 3, 4].map((id) => ({ id, ts: 50 }));
  const r = await pageByTs(async (older) => all.filter((x) => older === undefined || x.ts < older).sort((a, b) => b.id - a.id).slice(0, 3), 'ts', 3);
  assert.equal(r.complete, false);
  assert.match(r.reason ?? '', /timestamp 50/);
  assert.ok(r.rows.length < 4);
});

test('pageByTs pages to the end even when a stale count says it already has every row', async () => {
  const all = [1, 2, 3, 4].map((id) => ({ id, ts: 10 + id }));
  const r = await pageByTs(async (older) => all.filter((x) => older === undefined || x.ts < older).sort((a, b) => b.ts - a.ts).slice(0, 3), 'ts', 3, 3);
  assert.deepEqual(r.rows.map((x) => x.id).sort(), [1, 2, 3, 4]);
  assert.equal(r.complete, true);
});

test('export writes a complete dump: both archive passes, paging, files, verification', async () => {
  const dir = await tmp();
  const manifest = await run(dir, fakeApi());
  assert.deepEqual((await read(dir, 'channels.json')).map((c: Row) => c.id).sort(), [10, 12]);
  const t10 = await read(dir, 'threads/10.json');
  assert.deepEqual(t10.map((t: Row) => t.id).sort(), [100, 101, 102, 103, 104, 105, 106, 107]);
  assert.deepEqual((await read(dir, 'threads/12.json')).map((t: Row) => t.id), [200]);
  assert.deepEqual((await read(dir, 'comments/100.json')).map((c: Row) => c.obj_index), [0, 1, 2, 3, 4]);
  assert.deepEqual((await read(dir, 'messages/70.json')).map((m: Row) => m.obj_index), [0, 1, 2, 3, 4, 5]);
  assert.equal(manifest.status, 'complete');
  assert.equal(manifest.verification.comments.mismatches, 0);
  assert.equal(manifest.verification.messages.mismatches, 0);
  assert.equal(manifest.files.downloaded, 1);
  assert.deepEqual(manifest.files.failures, {});
  assert.equal((await read(dir, 'files/index.json'))['https://cdn.example.com/a.jpg'].size, 7);
});

test('uploaded images and files are downloaded; link previews are not', async () => {
  const dir = await tmp();
  const state = fixture();
  const upload = (url_type: string, name: string, extra: Row = {}) => ({
    attachment_id: name,
    url_type,
    url: `https://files.twist.com/abc/${name}`,
    file_name: name,
    upload_state: 'uploaded',
    underlying_type: 'image/png',
    image: `https://files.twist.com/abc/thumb-${name}`,
    ...extra,
  });
  state.threads = state.threads.map((t) =>
    t.id === 101
      ? {
          ...t,
          attachments: [
            upload('image', 'pasted.png'),
            upload('file', 'doc.pdf', { underlying_type: 'application/pdf', image: undefined }),
            upload('image', 'legacy.png', { upload_state: undefined }),
            { url_type: 'website', url: 'https://blog.example.com/post', image: 'https://img.example.com/og.png' },
          ],
        }
      : t,
  );
  const requested: string[] = [];
  const downloadOptions: DownloadOptions = {
    resolve: async () => ['93.184.216.34'],
    transport: async ({ url }) => {
      requested.push(url.toString());
      return {
        status: 200,
        headers: { 'content-type': 'image/png' },
        body: (async function* () {
          yield Buffer.from(url.pathname);
        })(),
        destroy: () => {},
      };
    },
  };
  await run(dir, fakeApi(state), { downloadOptions });
  const index = await read(dir, 'files/index.json');
  for (const u of ['pasted.png', 'doc.pdf', 'legacy.png', 'thumb-pasted.png']) {
    assert.ok(index[`https://files.twist.com/abc/${u}`], u);
  }
  assert.ok(!requested.some((u) => u.includes('example.com/post') || u.includes('og.png')));
});

test('export is complete when the server caps pages below the requested size', async () => {
  const dir = await tmp();
  const state = fixture();
  state.cap = 3;
  const manifest = await run(dir, fakeApi(state), { pageSize: 500 });
  assert.equal((await read(dir, 'threads/10.json')).length, 8);
  assert.equal((await read(dir, 'comments/100.json')).length, 5);
  assert.equal(manifest.status, 'complete');
});

test('client retries on 429 and honors retry-after', async () => {
  const state = fixture();
  state.rateLimitFirst = true;
  const api = fakeApi(state);
  const client = new TwistClient({ token: 't', fetch: api.fetchFn, baseDelayMs: 1 });
  assert.equal((await client.get<Row[]>('workspaces/get'))[0].id, 1);
  assert.equal(api.calls.length, 2);
});

test('client refuses a request path that leaves the API origin', async () => {
  const api = fakeApi();
  const client = new TwistClient({ token: 't', fetch: api.fetchFn });
  await assert.rejects(() => client.get('https://attacker.example.com/x'), /escapes/);
  assert.equal(api.calls.length, 0);
});

test('client gives up on non-retryable errors', async () => {
  const client = new TwistClient({ token: 't', fetch: fakeApi().fetchFn, baseDelayMs: 1 });
  await assert.rejects(() => client.get('missing/get'), { status: 404 });
});

test('client respects the concurrency limit', async () => {
  let active = 0;
  let peak = 0;
  const fetchFn = (async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
    return new Response('[]', { status: 200 });
  }) as typeof fetch;
  const client = new TwistClient({ token: 't', fetch: fetchFn, concurrency: 2 });
  await Promise.all(Array.from({ length: 8 }, () => client.get('x/get')));
  assert.equal(peak, 2);
});

test('a completed dump re-runs without refetching content; refresh refetches', async () => {
  const dir = await tmp();
  await run(dir, fakeApi());
  const second = fakeApi();
  await run(dir, second);
  assert.equal(count(second, 'threads/get'), 0);
  assert.equal(count(second, 'comments/get'), 0);
  const third = fakeApi();
  await run(dir, third, { refresh: true });
  assert.ok(count(third, 'comments/get') > 0);
});

test('resume refetches units whose checkpoint files are missing', async () => {
  const dir = await tmp();
  await run(dir, fakeApi());
  await rm(join(dir, 'threads', '12.json'));
  await rm(join(dir, 'comments', '100.json'));
  const second = fakeApi();
  await run(dir, second);
  const threadChannels = second.queries.filter((c) => c.path === 'threads/get' && c.q.channel_id).map((c) => c.q.channel_id);
  assert.deepEqual([...new Set(threadChannels)], ['12']);
  assert.ok(count(second, 'comments/get') > 0);
  assert.deepEqual((await read(dir, 'threads/12.json')).map((t: Row) => t.id), [200]);
  assert.equal((await read(dir, 'comments/100.json')).length, 5);
});

test('resume refetches a step whose top-level file was removed', async () => {
  const dir = await tmp();
  await run(dir, fakeApi());
  await rm(join(dir, 'channels.json'));
  const second = fakeApi();
  await run(dir, second);
  assert.equal(count(second, 'channels/get'), 2);
  assert.equal((await read(dir, 'channels.json')).length, 2);
});

test('an output directory is bound to its source workspace and user', async () => {
  const dir = await tmp();
  await run(dir, fakeApi());
  const otherWorkspace = fixture();
  otherWorkspace.workspaceId = 2;
  const a = fakeApi(otherWorkspace);
  await assert.rejects(() => run(dir, a), /different workspace or user/);
  assert.equal(count(a, 'threads/get'), 0);
  const otherUser = fixture();
  otherUser.userId = 6;
  await assert.rejects(() => run(dir, fakeApi(otherUser)), /different workspace or user/);
  await assert.rejects(() => run(dir, fakeApi(otherUser), { refresh: true }), /different workspace or user/);
});

test('since mode refetches edited histories, records deletions and new messages', async () => {
  const dir = await tmp();
  await run(dir, fakeApi());
  const state = fixture();
  state.comments[100][2] = { ...state.comments[100][2], content: 'edited' };
  state.threads = state.threads.filter((t) => t.id !== 106).map((t) => (t.id === 100 ? { ...t, last_updated_ts: 5000 } : t));
  state.messages.push(mg(906, 6, 3006));
  state.conversations[0] = { ...state.conversations[0], last_obj_index: 6, last_active_ts: 3006 };
  const delta = fakeApi(state);
  const manifest = await run(dir, delta, { since: 4000 });
  const comments = await read(dir, 'comments/100.json');
  assert.equal(comments.find((c: Row) => c.id === 502).content, 'edited');
  assert.deepEqual([...new Set(delta.queries.filter((c) => c.path === 'comments/get').map((c) => c.q.thread_id))], ['100']);
  const t10 = await read(dir, 'threads/10.json');
  assert.equal(t10.find((t: Row) => t.id === 106).deleted, true);
  assert.equal(t10.find((t: Row) => t.id === 105).deleted, undefined);
  assert.deepEqual(manifest.deletions.threads, [106]);
  assert.equal((await read(dir, 'messages/70.json')).length, 7);
  assert.equal(manifest.status, 'complete');
});

test('conversations are paged, not read from a single default-sized response', async () => {
  const dir = await tmp();
  const state = fixture();
  state.conversations.push(
    ...Array.from({ length: 8 }, (_, i) => ({ id: 71 + i, last_obj_index: -1, last_active_ts: 3006 + i, archived: i % 4 === 0 })),
  );
  const manifest = await run(dir, fakeApi(state));
  const saved = await read(dir, 'conversations.json');
  assert.deepEqual(saved.map((c: Row) => c.id).sort((a: number, b: number) => a - b), [70, 71, 72, 73, 74, 75, 76, 77, 78]);
  assert.equal(manifest.counts.conversations, 9);
  assert.equal(manifest.status, 'complete');
});

test('since mode detects a deleted conversation', async () => {
  const dir = await tmp();
  await run(dir, fakeApi());
  const state = fixture();
  state.conversations = [];
  const manifest = await run(dir, fakeApi(state), { since: 4000 });
  assert.deepEqual(manifest.deletions.conversations, [70]);
});

test('channels only reachable through the inbox are discovered and exported', async () => {
  const dir = await tmp();
  const state = fixture();
  state.inboxActive = [th(999, 11, 1)];
  const manifest = await run(dir, fakeApi(state));
  assert.deepEqual((await read(dir, 'channels.json')).map((c: Row) => c.id).sort(), [10, 11, 12]);
  assert.deepEqual(await read(dir, 'threads/11.json'), []);
  assert.equal(manifest.counts.hiddenChannels, 1);
});

test('failed downloads leave the export partial and a rerun retries them', async () => {
  const dir = await tmp();
  const first = await run(dir, fakeApi(), { downloadOptions: offline(true) });
  assert.equal(first.status, 'partial');
  assert.equal(first.steps.files.status, 'partial');
  assert.equal(first.files.downloaded, 0);
  const second = await run(dir, fakeApi());
  assert.equal(second.status, 'complete');
  assert.equal(second.files.downloaded, 1);
});

test('a comment unit whose page saturates on one timestamp is flagged incomplete and retried on resume', async () => {
  const dir = await tmp();
  const state = fixture();
  state.threads = state.threads.map((t) => (t.id === 100 ? { ...t, comment_count: 5, last_obj_index: 4 } : t));
  state.comments[100] = Array.from({ length: 5 }, (_, i) => cm(500 + i, 100, i, 2000));
  const first = await run(dir, fakeApi(state));
  assert.equal(first.status, 'partial');
  assert.ok(first.incomplete.comments[100]);
  assert.equal(first.verification.comments.mismatches, 1);
  const retry = fakeApi(state);
  await run(dir, retry);
  assert.deepEqual([...new Set(retry.queries.filter((c) => c.path === 'comments/get').map((c) => c.q.thread_id))], ['100']);
});

test('a failed archived-user fetch is recorded, not swallowed', async () => {
  const dir = await tmp();
  const state = fixture();
  state.failArchivedUsers = true;
  const manifest = await run(dir, fakeApi(state));
  assert.equal(manifest.steps.users.status, 'partial');
  assert.equal(manifest.status, 'partial');
  assert.match(manifest.warnings[0], /archived users/);
});

test('manifest json is written to disk with the final status', async () => {
  const dir = await tmp();
  await run(dir, fakeApi());
  const m = await read(dir, 'manifest.json');
  assert.equal(m.status, 'complete');
  assert.equal(m.sourceWorkspaceId, 1);
  assert.equal(m.exportedByUserId, 5);
  await writeFile(join(dir, 'x'), '');
});

test('attachment downloads stop at the import byte budget and leave nothing on disk', async () => {
  const dir = await tmp();
  const manifest = await run(dir, fakeApi(), { maxTotalBytes: 5 });
  assert.equal(manifest.files.downloaded, 0);
  assert.equal(manifest.files.failures['over-budget'], 1);
  assert.deepEqual((await readdir(join(dir, 'files'))).filter((f) => f !== 'index.json'), []);
  const roomy = await run(dir, fakeApi(), { maxTotalBytes: 7 });
  assert.equal(roomy.files.downloaded, 1);
});

test('one malformed attachment URL is skipped and recorded instead of aborting the export', async () => {
  const dir = await tmp();
  const state = fixture();
  state.threads = state.threads.map((t) =>
    t.id === 101
      ? { ...t, attachments: [{ attachment_id: 'bad', url_type: 'file', url: 'not a url', file_name: 'x.pdf', upload_state: 'uploaded' }] }
      : t,
  );
  const manifest = await run(dir, fakeApi(state));
  assert.equal(manifest.files.downloaded, 1);
  assert.equal(manifest.files.failures.invalidUrl, 1);
});

test('a directory read again in full takes the new start time; a plain resume keeps the first', async () => {
  const dir = await tmp();
  await run(dir, fakeApi());
  const old = '2020-01-01T00:00:00.000Z';
  const reset = async () => {
    const m = await read(dir, 'manifest.json');
    await writeFile(join(dir, 'manifest.json'), JSON.stringify({ ...m, startedAt: old }));
  };
  await reset();
  assert.equal((await run(dir, fakeApi())).startedAt, old);
  for (const opts of [{ since: 4000 }, { refresh: true }]) {
    await reset();
    const began = Math.floor(Date.now() / 1000) * 1000;
    assert.ok(Date.parse((await run(dir, fakeApi(), opts)).startedAt) >= began, JSON.stringify(opts));
  }
});
