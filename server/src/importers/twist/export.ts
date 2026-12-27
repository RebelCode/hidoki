import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isHttpUrl } from '../../services/content.ts';
import { TwistClient, type FetchFn } from './client.ts';
import type { DownloadOptions } from './download.ts';
import { absentIn, holesBetween, mergeRanges, rangesFor, readByIndex, sizeOf, without, type Held, type Range } from './by-index.ts';
import { missingComments, missingMessages } from './shortage.ts';
import { findUnlisted, ThreadRefs, unlistedByChannel, unlistedReason } from './unlisted.ts';

const V4 = 'https://api.twist.com/api/v4/';

export interface Progress {
  step: string;
  done: number;
  total: number;
  message?: string;
}

export interface ExportOptions {
  token: string;
  workspaceId?: number;
  outDir: string;
  onProgress?: (p: Progress) => void;
  fetch?: FetchFn;
  refresh?: boolean;
  since?: number;
  concurrency?: number;
  pageSize?: number;
  cookie?: string;
  maxFileBytes?: number;
  // Attachment bytes this export may download in total (the workspace's remaining quota).
  maxTotalBytes?: number;
  downloadOptions?: DownloadOptions;
  baseDelayMs?: number;
}

type Row = Record<string, any>;
type StepState = {
  status: 'running' | 'done' | 'partial';
  count?: number;
  note?: string;
  // Users only: every current member was read, whether or not the removed ones were.
  currentComplete?: boolean;
  startedAt: string;
  finishedAt?: string;
};
type Incomplete = Record<string, Record<number, string>>;

export interface Manifest {
  version: 1;
  status: 'running' | 'complete' | 'partial';
  sourceWorkspaceId: number | null;
  exportedByUserId: number | null;
  startedAt: string;
  finishedAt: string | null;
  since: number | null;
  steps: Record<string, StepState>;
  counts: Record<string, number>;
  verification: Record<string, any>;
  files: Record<string, any>;
  incomplete: Incomplete;
  warnings: string[];
  deletions: { threads: number[]; conversations: number[] };
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch (err: any) {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  }
}

async function need<T>(path: string): Promise<T> {
  const v = await readJson<T>(path);
  if (v === undefined) throw new Error(`export checkpoint is missing: ${path}`);
  return v;
}

async function writeJson(path: string, data: unknown): Promise<void> {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(data));
  await rename(tmp, path);
}

export async function pool<T>(items: T[], n: number, fn: (item: T, i: number) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}

export interface PagedResult {
  rows: Row[];
  complete: boolean;
  // A page was full of rows sharing one timestamp, so others at that time may be hidden behind it.
  saturated?: boolean;
  reason?: string;
}

export async function pageByTs(
  fetchPage: (olderThan: number | undefined) => Promise<Row[]>,
  tsKey: string,
  limit: number,
  expected?: number,
): Promise<PagedResult> {
  const byId = new Map<number, Row>();
  let older: number | undefined;
  let complete = true;
  let reason: string | undefined;
  let saturated = false;
  let largest = 0;
  let probing: number | undefined;
  for (;;) {
    const page = await fetchPage(older);
    if (page.length === 0) break;
    let added = 0;
    for (const item of page) {
      if (!byId.has(item.id)) added++;
      byId.set(item.id, item);
    }
    const unmet = expected !== undefined && byId.size < expected;
    const min = page.reduce((a, r) => Math.min(a, r[tsKey]), Infinity);
    if (probing !== undefined) {
      if (added === 0) break;
      complete = false;
      reason = `rows sharing timestamp ${probing} fill a page`;
      saturated = true;
      probing = undefined;
    }
    if (added === 0 && page.length < limit && !unmet) {
      if (expected !== undefined) break;
      // Nothing says how many there are, and Twist may return fewer than asked for: only an empty page
      // before this second shows it's the last one.
      probing = older = min;
      if (!Number.isFinite(min)) break;
      continue;
    }
    let next = min + 1;
    if (added === 0) {
      complete = false;
      reason = `rows sharing timestamp ${min} fill a page`;
      if (page.length >= limit || (page.length > 1 && page.length >= largest)) saturated = true;
      next = min;
      if (next === older) break;
    }
    older = next;
    largest = Math.max(largest, page.length);
  }
  return { rows: [...byId.values()], complete, reason, saturated };
}

// Reads by position what pageByTs couldn't get past by time: more posts in one second than a page holds.
export async function fillByIndex(client: Pick<TwistClient, 'get'>, kind: 'message' | 'comment', parentId: number, r: PagedResult): Promise<PagedResult> {
  if (r.complete || !r.rows.length) return r;
  const byId = new Map(r.rows.map((row) => [row.id as number, row]));
  const held = new Map(r.rows.map((row): [number, Held] => [row.obj_index, { i: row.obj_index, live: true }]));
  let absent: Range[] = [];
  let unsettled: Range[] = [];
  try {
    for (;;) {
      const here = [...held.values()].sort((a, b) => a.i - b.i);
      const holes = without(holesBetween(here), mergeRanges([...absent, ...unsettled]));
      const hole = holes.at(-1);
      if (!hole) break;
      const before = sizeOf(holes);
      let left = before;
      for (const range of rangesFor(here, holes)) {
        const rows = await readByIndex((p, q) => client.get(p, q), kind, parentId, range);
        for (const row of rows) {
          byId.set(row.id, row);
          held.set(row.obj_index, { i: row.obj_index, live: true });
        }
        absent = mergeRanges([...absent, ...absentIn(rows)]);
        left = sizeOf(without(holes, mergeRanges([...absent, ...rows.map((row): Range => [row.obj_index, row.obj_index])])));
        if (left < before) break;
      }
      if (left === before) unsettled = mergeRanges([...unsettled, hole]);
    }
  } catch {
    return r;
  }
  // Posts missing before the first one are counted by whoever asked.
  const rows = [...byId.values()];
  return unsettled.some(([from]) => from > 0) ? { ...r, rows } : { rows, complete: true };
}

// A row an earlier export had that Twist no longer lists. It may be deleted, or only left out, so the
// importer decides which: unlisted says Twist never called it deleted.
const noLongerListed = (old: Row): Row => (old.deleted && !old.unlisted ? old : { ...old, deleted: true, unlisted: true });

// Twist can end a listing early without saying so; a short unit is retried by the next run. Without a
// shortage, a listing is only in doubt when a page was full: pageByTs also stops at a stale count.
export function checkShort(r: PagedResult, missing: number): { complete: boolean; reason?: string } {
  if (missing) return { complete: false, reason: r.reason ?? `${missing} posts Twist counts were not returned` };
  return r.saturated || r.complete ? { complete: r.complete, reason: r.reason } : { complete: true };
}

const byIndex = (a: Row, b: Row) => a.obj_index - b.obj_index;

function* urlsIn(node: unknown): Generator<{ url: string; fileName?: string }> {
  if (Array.isArray(node)) {
    for (const v of node) yield* urlsIn(v);
  } else if (node && typeof node === 'object') {
    const o = node as Row;
    const uploaded = o.url_type === 'file' || o.upload_state === 'uploaded' || typeof o.underlying_type === 'string';
    if (uploaded && typeof o.url === 'string') {
      yield { url: o.url, fileName: o.file_name ?? undefined };
      if (typeof o.image === 'string') yield { url: o.image, fileName: o.file_name ?? undefined };
    }
    if (o.avatar_urls && typeof o.avatar_urls === 'object') {
      for (const u of Object.values(o.avatar_urls)) if (typeof u === 'string') yield { url: u };
    }
    for (const [k, v] of Object.entries(o)) if (k !== 'parent' && v && typeof v === 'object') yield* urlsIn(v);
  }
}

const extOf = (name: string | undefined, mime: string) => {
  const m = name?.match(/\.[A-Za-z0-9]{1,8}$/);
  if (m) return m[0].toLowerCase();
  const sub = mime.split(';')[0].split('/')[1];
  return sub && /^[a-z0-9]+$/i.test(sub) ? `.${sub === 'jpeg' ? 'jpg' : sub}` : '';
};

export async function exportWorkspace(opts: ExportOptions): Promise<Manifest> {
  const { outDir, since, refresh } = opts;
  const client = new TwistClient({
    token: opts.token,
    fetch: opts.fetch,
    concurrency: opts.concurrency ?? 4,
    baseDelayMs: opts.baseDelayMs,
  });
  const progress = (step: string, done: number, total: number, message?: string) =>
    opts.onProgress?.({ step, done, total, message });
  const workers = (opts.concurrency ?? 4) * 2;
  const PAGE = opts.pageSize ?? 500;
  const startedAt = Math.floor(Date.now() / 1000);

  for (const d of ['threads', 'comments', 'messages', 'files']) await mkdir(join(outDir, d), { recursive: true });
  const p = (...s: string[]) => join(outDir, ...s);

  const visible = await client.get<Row[]>('workspaces/get');
  const ws = opts.workspaceId ? visible.find((w) => w.id === opts.workspaceId) : visible.length === 1 ? visible[0] : undefined;
  if (!ws) throw new Error(`pass a workspaceId the token can see; the token sees ${visible.length} workspaces`);
  const workspace_id: number = ws.id;
  const sessionUser = await client.get<Row>('users/get_session_user');

  const previous = await readJson<Manifest>(p('manifest.json'));
  if (previous && (previous.sourceWorkspaceId !== workspace_id || previous.exportedByUserId !== sessionUser.id)) {
    throw new Error('output directory holds an export of a different workspace or user; use an empty directory');
  }
  const manifest: Manifest = {
    version: 1,
    status: 'running',
    sourceWorkspaceId: workspace_id,
    exportedByUserId: sessionUser.id,
    startedAt: previous?.startedAt ?? new Date().toISOString(),
    finishedAt: null,
    since: since ?? null,
    steps: refresh ? {} : { ...(previous?.steps ?? {}) },
    counts: { ...(previous?.counts ?? {}) },
    verification: {},
    files: { ...(previous?.files ?? {}) },
    incomplete: refresh ? {} : { ...(previous?.incomplete ?? {}) },
    warnings: [],
    deletions: previous?.deletions ?? { threads: [], conversations: [] },
  };
  const save = () => writeJson(p('manifest.json'), manifest);
  const flag = (unit: string, id: number, result: { complete: boolean; reason?: string }) => {
    manifest.incomplete[unit] ??= {};
    if (result.complete) delete manifest.incomplete[unit][id];
    else manifest.incomplete[unit][id] = result.reason ?? 'incomplete';
  };
  const retrying = (unit: string, id: number) => manifest.incomplete[unit]?.[id] !== undefined;

  const exists = async (path: string) => (await readJson(path)) !== undefined;
  const step = async (
    name: string,
    present: () => Promise<boolean>,
    fn: () => Promise<number | { count: number; partial?: string }>,
  ) => {
    if (!refresh && !since && manifest.steps[name]?.status === 'done' && (await present())) return;
    manifest.steps[name] = { status: 'running', startedAt: new Date().toISOString() };
    await save();
    const r = await fn();
    const out = typeof r === 'number' ? { count: r } : r;
    manifest.steps[name] = {
      ...manifest.steps[name],
      status: out.partial ? 'partial' : 'done',
      count: out.count,
      note: out.partial,
      finishedAt: new Date().toISOString(),
    };
    manifest.counts[name] = out.count;
    await save();
  };

  await step('workspace', () => exists(p('workspace.json')), async () => {
    await writeJson(p('workspace.json'), ws);
    return 1;
  });

  // Read again on every run: an old list would make people who left since then claimable again.
  await step('users', async () => false, async () => {
    const users = new Map<number, Row>();
    let partial: string | undefined;
    const current = await client.get<Row[]>('workspace_users/get', { id: workspace_id }, V4);
    for (const u of current) users.set(u.id, u);
    // The token's own account is a current member, so a list without it is missing people.
    const currentComplete = users.has(sessionUser.id);
    manifest.steps.users!.currentComplete = currentComplete;
    if (!currentComplete) {
      partial = "the member list Twist sent doesn't include the token's own account";
      manifest.warnings.push(partial);
    }
    try {
      for (const u of await client.get<Row[]>('workspace_users/get', { id: workspace_id, archived: true }, V4)) users.set(u.id, u);
    } catch (err: any) {
      partial = `archived users fetch failed: ${err.message}`;
      manifest.warnings.push(partial);
    }
    const list = [...users.values()];
    // New people can have pictures the files step hasn't fetched.
    if (JSON.stringify(await readJson(p('users.json'))) !== JSON.stringify(list)) delete manifest.steps.files;
    await writeJson(p('users.json'), list);
    return { count: users.size, partial };
  });

  await step('groups', () => exists(p('groups.json')), async () => {
    const groups = await client.get<Row[]>('groups/get', { workspace_id });
    await writeJson(p('groups.json'), groups);
    return groups.length;
  });

  await step('channels', () => exists(p('channels.json')), async () => {
    const byId = new Map<number, Row>();
    for (const archived of [false, true]) {
      for (const c of await client.get<Row[]>('channels/get', { workspace_id, archived })) byId.set(c.id, c);
    }
    await writeJson(p('channels.json'), [...byId.values()]);
    return byId.size;
  });

  await step('inbox', () => exists(p('inbox.json')), async () => {
    const inbox: Row = {};
    let partial: string | undefined;
    for (const filter of ['active', 'archived']) {
      const r = await pageByTs(
        (older) =>
          client.get<Row[]>('inbox/get', { workspace_id, archive_filter: filter, limit: PAGE, older_than_ts: older }),
        'last_updated_ts',
        PAGE,
      );
      inbox[filter] = r.rows;
      if (!r.complete) partial = `inbox ${filter}: ${r.reason}`;
    }
    inbox.unreadThreads = await client.get<Row[]>('threads/get_unread', { workspace_id });
    inbox.unreadConversations = await client.get<Row[]>('conversations/get_unread', { workspace_id });
    inbox.userId = sessionUser.id;
    await writeJson(p('inbox.json'), inbox);
    return { count: inbox.active.length + inbox.archived.length, partial };
  });

  await step('hiddenChannels', async () => true, async () => {
    const known = new Map<number, Row>(((await need<Row[]>(p('channels.json'))) ?? []).map((c) => [c.id, c]));
    const referenced = new Set<number>();
    const wide = await pageByTs(
      (older) => client.get<Row[]>('threads/get', { workspace_id, limit: PAGE, older_than_ts: older }),
      'last_updated_ts',
      PAGE,
    );
    for (const t of wide.rows) referenced.add(t.channel_id);
    const inbox = await need<Row>(p('inbox.json'));
    for (const t of [...inbox.active, ...inbox.archived, ...inbox.unreadThreads]) referenced.add(t.channel_id);
    let added = 0;
    for (const id of referenced) {
      if (known.has(id)) continue;
      known.set(id, await client.get<Row>('channels/getone', { id }));
      added++;
    }
    if (added) {
      await writeJson(p('channels.json'), [...known.values()]);
      delete manifest.steps.files;
    }
    manifest.counts.hiddenChannels = added;
    return added;
  });

  const channels = await need<Row[]>(p('channels.json'));
  const threadFile = (id: number) => p('threads', `${id}.json`);
  const refs = new ThreadRefs();
  const allPresent = async (paths: string[]) => (await Promise.all(paths.map(exists))).every(Boolean);

  await step('threads', () => allPresent(channels.map((c) => threadFile(c.id))), async () => {
    let done = 0;
    let deletedNow = 0;
    await pool(channels, workers, async (ch) => {
      const existing = await readJson<Row[]>(threadFile(ch.id));
      if (existing && !refresh && !since && !retrying('threads', ch.id)) {
        progress('threads', ++done, channels.length);
        return;
      }
      const live = new Map<number, Row>();
      let result: { complete: boolean; reason?: string } = { complete: true };
      for (const archived of [false, true]) {
        const r = await pageByTs(
          (older) => client.get<Row[]>('threads/get', { channel_id: ch.id, archived, limit: PAGE, older_than_ts: older }),
          'last_updated_ts',
          PAGE,
        );
        for (const t of r.rows) live.set(t.id, t);
        if (!r.complete) result = r;
      }
      const merged = [...live.values()];
      if (since && existing && result.complete) {
        for (const old of existing) {
          if (live.has(old.id)) continue;
          merged.push(noLongerListed(old));
          // One found outside the list before is checked again.
          if (old.unlisted && !old.deleted) refs.add(old.id);
          else if (!old.deleted) {
            manifest.deletions.threads.push(old.id);
            deletedNow++;
          }
        }
      }
      flag('threads', ch.id, result);
      await writeJson(threadFile(ch.id), merged);
      progress('threads', ++done, channels.length);
    });
    let total = 0;
    for (const ch of channels) total += (await need<Row[]>(threadFile(ch.id))).length;
    manifest.counts.deletedThreadsDetected = deletedNow;
    const bad = Object.keys(manifest.incomplete.threads ?? {}).length;
    return { count: total, partial: bad ? `${bad} channels have incomplete thread lists` : undefined };
  });

  const threads: Row[] = [];
  for (const ch of channels) threads.push(...(await need<Row[]>(threadFile(ch.id))).filter((t) => !t.deleted));
  const commentFile = (id: number) => p('comments', `${id}.json`);
  const maxIndex = (rows: Row[]) => (rows.length ? Math.max(...rows.map((r) => r.obj_index)) : -1);

  const fetchComments = async (t: Row) => {
    const r = await fillByIndex(client, 'comment', t.id, await pageByTs(
      (older) => client.get<Row[]>('comments/get', { thread_id: t.id, limit: PAGE, older_than_ts: older }),
      'posted_ts',
      PAGE,
      t.comment_count,
    ));
    flag('comments', t.id, checkShort(r, missingComments(t, r.rows)));
    await writeJson(commentFile(t.id), r.rows.sort(byIndex));
    return r.rows;
  };

  await step('comments', () => allPresent(threads.map((t) => commentFile(t.id))), async () => {
    let done = 0;
    await pool(threads, workers, async (t) => {
      const existing = await readJson<Row[]>(commentFile(t.id));
      const stale =
        refresh ||
        !existing ||
        retrying('comments', t.id) ||
        (since !== undefined &&
          (t.last_updated_ts > since || maxIndex(existing) !== t.last_obj_index || existing.length !== t.comment_count));
      if (!stale) {
        progress('comments', ++done, threads.length);
        return;
      }
      await fetchComments(t);
      progress('comments', ++done, threads.length);
    });
    const bad = Object.keys(manifest.incomplete.comments ?? {}).length;
    return { count: threads.length, partial: bad ? `${bad} threads have incomplete comments` : undefined };
  });

  await step('conversations', () => exists(p('conversations.json')), async () => {
    const byId = new Map<number, Row>();
    let partial: string | undefined;
    for (const archived of [false, true]) {
      const r = await pageByTs(
        (older) =>
          client.get<Row[]>('conversations/get', { workspace_id, archived, limit: PAGE, older_than_ts: older }),
        'last_active_ts',
        PAGE,
      );
      for (const c of r.rows) byId.set(c.id, c);
      if (!r.complete) partial = `conversations: ${r.reason}`;
    }
    const merged = [...byId.values()];
    const old = (await readJson<Row[]>(p('conversations.json'))) ?? [];
    if (since) {
      for (const o of old) {
        if (byId.has(o.id)) continue;
        merged.push(noLongerListed(o));
        if (!o.deleted) manifest.deletions.conversations.push(o.id);
      }
    }
    await writeJson(p('conversations.json'), merged);
    return { count: byId.size, partial };
  });
  const conversations = (await need<Row[]>(p('conversations.json'))).filter((c) => !c.deleted);
  const messageFile = (id: number) => p('messages', `${id}.json`);

  await step('messages', () => allPresent(conversations.map((c) => messageFile(c.id))), async () => {
    let done = 0;
    await pool(conversations, workers, async (c) => {
      const existing = await readJson<Row[]>(messageFile(c.id));
      const stale =
        refresh ||
        !existing ||
        retrying('messages', c.id) ||
        (since !== undefined &&
          (c.last_active_ts > since || maxIndex(existing) !== c.last_obj_index || existing.length !== c.last_obj_index + 1));
      if (!stale) {
        progress('messages', ++done, conversations.length);
        return;
      }
      const r = await fillByIndex(client, 'message', c.id, await pageByTs(
        (older) =>
          client.get<Row[]>('conversation_messages/get', { conversation_id: c.id, limit: PAGE, older_than_ts: older }),
        'posted_ts',
        PAGE,
        c.last_obj_index + 1,
      ));
      flag('messages', c.id, checkShort(r, missingMessages(c, r.rows)));
      await writeJson(messageFile(c.id), r.rows.sort(byIndex));
      progress('messages', ++done, conversations.length);
    });
    const bad = Object.keys(manifest.incomplete.messages ?? {}).length;
    return { count: conversations.length, partial: bad ? `${bad} conversations have incomplete messages` : undefined };
  });

  await step('unlistedThreads', async () => false, async () => {
    const inbox = await need<Row>(p('inbox.json'));
    for (const t of [...inbox.active, ...inbox.archived]) refs.add(t.id, t.channel_id);
    for (const t of inbox.unreadThreads) refs.add(t.thread_id, t.channel_id);
    const listed = threads.filter((t) => !t.unlisted);
    for (const t of threads) refs.addLinks([t, ...(await need<Row[]>(commentFile(t.id)))], workspace_id);
    for (const c of conversations) refs.addLinks(await need<Row[]>(messageFile(c.id)), workspace_id);
    const { found, unchecked } = await findUnlisted(client, {
      startedAt,
      channels: new Set(channels.map((c) => c.id)),
      listed: new Set(listed.map((t) => t.id)),
      refs,
      load: async (t) => {
        refs.addLinks([t, ...(await fetchComments(t))], workspace_id);
      },
    });
    for (const [channelId, rows] of unlistedByChannel(found)) {
      const ids = new Set(rows.map((t) => t.id));
      const rest = (await need<Row[]>(threadFile(channelId))).filter((t) => !ids.has(t.id));
      await writeJson(threadFile(channelId), [...rest, ...rows]);
      flag('threads', channelId, { complete: false, reason: unlistedReason(rows.length) });
    }
    if (found.length) {
      const ids = new Set(found.map((t) => t.id));
      threads.splice(0, threads.length, ...threads.filter((t) => !ids.has(t.id)), ...found);
      Object.assign(manifest.steps.threads!, { status: 'partial', note: unlistedReason(found.length) });
      delete manifest.steps.files;
    }
    return { count: found.length, partial: unchecked ? `${unchecked} threads could not be checked` : undefined };
  });

  const v: Row = {};
  const commentIssues: Row[] = [];
  let expected = 0;
  let fetched = 0;
  let deleted = 0;
  let commentsMissing = 0;
  for (const t of threads) {
    const list = await need<Row[]>(commentFile(t.id));
    expected += t.comment_count;
    fetched += list.length;
    commentsMissing += missingComments(t, list);
    deleted += list.filter((c) => c.deleted).length;
    if (list.length !== t.comment_count) commentIssues.push({ threadId: t.id, expected: t.comment_count, fetched: list.length });
  }
  v.comments = {
    threads: threads.length,
    sumCommentCount: expected,
    fetched,
    deleted,
    missing: commentsMissing,
    mismatches: commentIssues.length,
    mismatchSample: commentIssues.slice(0, 50),
  };
  const msgIssues: Row[] = [];
  let msgFetched = 0;
  let msgDeleted = 0;
  let sumExpected = 0;
  let messagesMissing = 0;
  for (const c of conversations) {
    const list = await need<Row[]>(messageFile(c.id));
    msgFetched += list.length;
    messagesMissing += missingMessages(c, list);
    msgDeleted += list.filter((m) => m.deleted).length;
    sumExpected += c.last_obj_index + 1;
    const indexes = new Set(list.map((m) => m.obj_index));
    let gaps = 0;
    for (let i = 0; i <= c.last_obj_index; i++) if (!indexes.has(i)) gaps++;
    if (gaps) msgIssues.push({ conversationId: c.id, expected: c.last_obj_index + 1, fetched: list.length, missingIndexes: gaps });
  }
  v.messages = {
    conversations: conversations.length,
    sumLastObjIndexPlusOne: sumExpected,
    fetched: msgFetched,
    deleted: msgDeleted,
    missing: messagesMissing,
    mismatches: msgIssues.length,
    mismatchSample: msgIssues.slice(0, 50),
  };
  manifest.verification = v;
  manifest.counts.comments = fetched;
  manifest.counts.messages = msgFetched;

  await step('files', async () => true, async () => {
    const wanted = new Map<string, string | undefined>();
    const invalid = new Set<string>();
    const scan = (node: unknown) => {
      for (const u of urlsIn(node)) {
        if (!isHttpUrl(u.url)) invalid.add(String(u.url));
        else if (!wanted.has(u.url) || !wanted.get(u.url)) wanted.set(u.url, u.fileName);
      }
    };
    for (const f of ['workspace', 'users', 'groups', 'channels', 'conversations', 'inbox']) scan(await readJson(p(`${f}.json`)));
    for (const sub of ['threads', 'comments', 'messages']) {
      for (const f of await readdir(p(sub))) if (f.endsWith('.json')) scan(await readJson(p(sub, f)));
    }
    const index = (await readJson<Record<string, Row>>(p('files', 'index.json'))) ?? {};
    const todo = [...wanted.keys()].filter((u) => !index[u]);
    const budget = opts.maxTotalBytes === undefined ? undefined
      : { remaining: opts.maxTotalBytes - Object.values(index).reduce((n, e) => n + e.size, 0) };
    const failures: Record<string, number> = invalid.size ? { invalidUrl: invalid.size } : {};
    let blocked = 0;
    let done = 0;
    await pool(todo, workers, async (url) => {
      const host = new URL(url).host;
      if (host === 'files.twist.com' && blocked >= 3 && !opts.cookie) {
        failures.needsSession = (failures.needsSession ?? 0) + 1;
        progress('files', ++done, todo.length);
        return;
      }
      const part = p('files', `.${randomBytes(8).toString('hex')}.part`);
      try {
        const { size, sha256, mime, finalUrl } = await client.downloadToFile(url, part, {
          maxBytes: opts.maxFileBytes,
          ...opts.downloadOptions,
          budget,
          cookie: opts.cookie,
        });
        if (
          new URL(finalUrl).pathname === '/login' ||
          (host === 'files.twist.com' && mime.startsWith('text/html') && !/\.html?$/i.test(wanted.get(url) ?? ''))
        ) {
          blocked++;
          failures.needsSession = (failures.needsSession ?? 0) + 1;
          if (budget) budget.remaining += size;
          await rm(part, { force: true });
        } else {
          const path = `files/${sha256}${extOf(wanted.get(url), mime)}`;
          await rename(part, p(path));
          index[url] = { path, size, mime, fileName: wanted.get(url) ?? null };
        }
      } catch (err: any) {
        await rm(part, { force: true });
        const key = err.reason ?? `http${err.status ?? 'error'}`;
        failures[key] = (failures[key] ?? 0) + 1;
      }
      progress('files', ++done, todo.length);
      if (done % 50 === 0) await writeJson(p('files', 'index.json'), index);
    });
    await writeJson(p('files', 'index.json'), index);
    const failed = Object.values(failures).reduce((n, x) => n + x, 0);
    manifest.files = {
      referenced: wanted.size,
      downloaded: Object.keys(index).length,
      totalBytes: Object.values(index).reduce((n, e) => n + e.size, 0),
      failures,
      referencedByHost: [...wanted.keys()].reduce<Record<string, number>>((acc, u) => {
        const h = new URL(u).host;
        acc[h] = (acc[h] ?? 0) + 1;
        return acc;
      }, {}),
    };
    return { count: Object.keys(index).length, partial: failed ? `${failed} files not downloaded` : undefined };
  });

  const incompleteUnits = Object.values(manifest.incomplete).some((u) => Object.keys(u).length);
  const partialSteps = Object.values(manifest.steps).some((s) => s.status !== 'done');
  manifest.status = incompleteUnits || partialSteps || commentsMissing || messagesMissing ? 'partial' : 'complete';
  // The import deletes nothing posted after this. Such a run read every list again; one that stopped
  // halfway keeps the earlier time, since files from before it are still there.
  if (refresh || since) manifest.startedAt = new Date(startedAt * 1000).toISOString();
  manifest.finishedAt = new Date().toISOString();
  await save();
  return manifest;
}
