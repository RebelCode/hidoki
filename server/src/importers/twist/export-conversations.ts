import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TwistClient, type FetchFn } from './client.ts';
import { checkShort, fillByIndex, pageByTs, pool, type Progress } from './export.ts';
import { missingComments, missingMessages } from './shortage.ts';
import { findUnlisted, ThreadRefs, unlistedByChannel, unlistedReason } from './unlisted.ts';

type Row = Record<string, any>;

export type TwistIdentity = { workspaceId: number; userId: number; email: string };

export type ConversationExportOptions = {
  token: string;
  workspaceId?: number;
  outDir: string;
  fetch?: FetchFn;
  pageSize?: number;
  // Also export the private channels Twist lists this person in.
  privateChannels?: boolean;
  onProgress?: (p: Progress) => void;
};

async function whoAmI(client: TwistClient, workspaceId?: number) {
  const visible = await client.get<Row[]>('workspaces/get');
  const ws = workspaceId ? visible.find((w) => w.id === workspaceId) : visible.length === 1 ? visible[0] : undefined;
  if (!ws) throw new Error('Pass the Twist workspace id; this token sees ' + visible.length + ' workspaces');
  const me = await client.get<Row>('users/get_session_user');
  return { ws, me };
}

type Reader = { get<T>(path: string, params?: Record<string, unknown>): Promise<T> };

// Every conversation, or with since at least those active after it.
export async function listConversations(client: Reader, workspaceId: number, archived: boolean | undefined, limit: number, since?: number): Promise<{ rows: Row[]; complete: boolean; reason?: string }> {
  const byId = new Map<number, Row>();
  let reason: string | undefined;
  const done = () => ({ rows: [...byId.values()], complete: !reason, ...(reason ? { reason } : {}) });
  // Asks up to and including the last second of the page before, which may hold more. When that brings
  // nothing new it goes past that second, and past says which one that was.
  let older: number | undefined;
  let past: number | undefined;
  for (;;) {
    const page = await client.get<Row[]>('conversations/get', { workspace_id: workspaceId, archived, limit, older_than_ts: older });
    let added = 0;
    for (const c of page) {
      if (!byId.has(c.id)) added++;
      byId.set(c.id, c);
    }
    const min = page.reduce((a, c) => Math.min(a, c.last_active_ts), Infinity);
    const shared = (ts: number) => { reason = 'a full page of conversations shares last_active_ts ' + ts; };
    if (past !== undefined && added === 0 && page.length >= limit) shared(min);
    if (page.length === 0 || (past !== undefined && added === 0) || (since !== undefined && min <= since)) return done();
    // Only older ones came back, so more than a page can share that second.
    if (past !== undefined && !page.some((c) => c.last_active_ts === past)) shared(past);
    past = added === 0 ? min : undefined;
    older = added === 0 ? min : min + 1;
  }
}

export async function twistIdentity(opts: { token: string; workspaceId?: number; fetch?: FetchFn }): Promise<TwistIdentity> {
  const { ws, me } = await whoAmI(new TwistClient({ token: opts.token, fetch: opts.fetch }), opts.workspaceId);
  return { workspaceId: ws.id, userId: me.id, email: String(me.email ?? '') };
}

// The private channels Twist lists this person in, archived ones too, with their threads and comments.
async function exportPrivateChannels(client: TwistClient, wsId: number, meId: number, PAGE: number, out: (...s: string[]) => string, refs: ThreadRefs, onProgress?: (p: Progress) => void) {
  await mkdir(out('threads'), { recursive: true });
  await mkdir(out('comments'), { recursive: true });
  const startedAt = Math.floor(Date.now() / 1000);
  const byId = new Map<number, Row>();
  for (const archived of [false, true]) {
    for (const c of await client.get<Row[]>('channels/get', { workspace_id: wsId, archived })) {
      if (c.public === false && Array.isArray(c.user_ids) && c.user_ids.includes(meId)) byId.set(c.id, c);
    }
  }
  const channels = [...byId.values()];
  const incomplete = { threads: {} as Record<number, string>, comments: {} as Record<number, string> };
  const threads: Row[] = [];
  const listedIn = new Map<number, Row[]>();
  let done = 0;
  await pool(channels, 4, async (c) => {
    const live = new Map<number, Row>();
    for (const archived of [false, true]) {
      const r = await pageByTs(
        (older) => client.get<Row[]>('threads/get', { channel_id: c.id, archived, limit: PAGE, older_than_ts: older }), 'last_updated_ts', PAGE);
      if (!r.complete) incomplete.threads[c.id] = r.reason ?? 'incomplete';
      for (const t of r.rows) live.set(t.id, t);
    }
    threads.push(...[...live.values()].filter((t) => !t.deleted));
    listedIn.set(c.id, [...live.values()]);
    onProgress?.({ step: 'threads', done: ++done, total: channels.length });
  });
  const fetchComments = async (t: Row) => {
    const listed = await fillByIndex(client, 'comment', t.id, await pageByTs(
      (older) => client.get<Row[]>('comments/get', { thread_id: t.id, limit: PAGE, older_than_ts: older }), 'posted_ts', PAGE, t.comment_count));
    const r = checkShort(listed, missingComments(t, listed.rows));
    if (!r.complete) incomplete.comments[t.id] = r.reason ?? 'incomplete';
    await writeFile(out('comments', t.id + '.json'), JSON.stringify(listed.rows.sort((a, b) => a.obj_index - b.obj_index)));
    refs.addLinks([t, ...listed.rows], wsId);
  };
  done = 0;
  await pool(threads, 4, async (t) => {
    await fetchComments(t);
    onProgress?.({ step: 'comments', done: ++done, total: threads.length });
  });
  const unreadThreads = await client.get<Row[]>('threads/get_unread', { workspace_id: wsId });
  let unchecked = 0;
  if (channels.length) {
    for (const t of unreadThreads) refs.add(t.thread_id, t.channel_id);
    for (const filter of ['active', 'archived']) {
      const inbox = await pageByTs(
        (older) => client.get<Row[]>('inbox/get', { workspace_id: wsId, archive_filter: filter, limit: PAGE, older_than_ts: older }), 'last_updated_ts', PAGE);
      for (const t of inbox.rows) refs.add(t.id, t.channel_id);
    }
    const extra = await findUnlisted(client, { startedAt, channels: new Set(byId.keys()), listed: new Set(threads.map((t) => t.id)), refs, load: fetchComments });
    unchecked = extra.unchecked;
    for (const [channelId, rows] of unlistedByChannel(extra.found)) {
      listedIn.get(channelId)!.push(...rows);
      incomplete.threads[channelId] = unlistedReason(rows.length);
    }
  }
  for (const [id, list] of listedIn) await writeFile(out('threads', id + '.json'), JSON.stringify(list));
  await writeFile(out('channels.json'), JSON.stringify(channels));
  return { incomplete, unreadThreads, unchecked };
}

export async function exportConversations(opts: ConversationExportOptions): Promise<{ complete: boolean }> {
  const client = new TwistClient({ token: opts.token, fetch: opts.fetch });
  const PAGE = opts.pageSize ?? 500;
  const { ws, me } = await whoAmI(client, opts.workspaceId);
  const out = (...s: string[]) => join(opts.outDir, ...s);
  await mkdir(out('messages'), { recursive: true });

  const byId = new Map<number, Row>();
  let listing: string | undefined;
  for (const archived of [false, true]) {
    const r = await listConversations(client, ws.id, archived, PAGE);
    if (!r.complete) listing = (archived ? 'archived' : 'active') + ' conversation list: ' + (r.reason ?? 'incomplete');
    for (const c of r.rows) {
      if (Array.isArray(c.user_ids) && c.user_ids.includes(me.id)) byId.set(c.id, c);
    }
  }
  const conversations = [...byId.values()];
  const incomplete: Record<number, string> = {};
  const refs = new ThreadRefs();
  let done = 0;
  await Promise.all(conversations.map(async (c) => {
    const listed = await fillByIndex(client, 'message', c.id, await pageByTs(
      (older) => client.get<Row[]>('conversation_messages/get', { conversation_id: c.id, limit: PAGE, older_than_ts: older }),
      'posted_ts',
      PAGE,
      c.last_obj_index + 1,
    ));
    const r = checkShort(listed, missingMessages(c, listed.rows));
    if (!r.complete) incomplete[c.id] = r.reason ?? 'incomplete';
    await writeFile(out('messages', c.id + '.json'), JSON.stringify(listed.rows.sort((a, b) => a.obj_index - b.obj_index)));
    if (opts.privateChannels) refs.addLinks(listed.rows, ws.id);
    opts.onProgress?.({ step: 'messages', done: ++done, total: conversations.length });
  }));
  const unread = await client.get<Row[]>('conversations/get_unread', { workspace_id: ws.id });

  await writeFile(out('workspace.json'), JSON.stringify(ws));
  await writeFile(out('conversations.json'), JSON.stringify(conversations));
  const shared = opts.privateChannels ? await exportPrivateChannels(client, ws.id, me.id, PAGE, out, refs, opts.onProgress) : undefined;
  await writeFile(out('inbox.json'), JSON.stringify({ userId: me.id, unreadConversations: unread, ...(shared ? { unreadThreads: shared.unreadThreads } : {}) }));
  const units = { messages: incomplete, ...shared?.incomplete };
  const complete = !listing && !shared?.unchecked && Object.values(units).every((u) => Object.keys(u).length === 0);
  const state = (u: object) => ({ status: Object.keys(u).length ? 'partial' : 'done' });
  await writeFile(out('manifest.json'), JSON.stringify({
    version: 1,
    scope: 'conversations',
    status: complete ? 'complete' : 'partial',
    sourceWorkspaceId: ws.id,
    exportedByUserId: me.id,
    finishedAt: new Date().toISOString(),
    steps: {
      conversations: { status: listing ? 'partial' : 'done', count: conversations.length, ...(listing ? { note: listing } : {}) },
      messages: state(incomplete),
      ...(shared ? { threads: state(shared.incomplete.threads), comments: state(shared.incomplete.comments), unlistedThreads: { status: shared.unchecked ? 'partial' : 'done' } } : {}),
    },
    incomplete: units,
    files: { failures: {} },
  }));
  return { complete };
}
