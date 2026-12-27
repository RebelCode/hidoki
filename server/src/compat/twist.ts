import { Hono, type Context } from 'hono';
import { FRESH_POSITIONS, positionsChanged } from '../api/positions.ts';
import { LEGACY_VERSION, VERSION_HEADER } from '../api/versions.ts';
import { BRAND } from '../brand.ts';
import { one } from '../db/db.ts';
import { mayBeStale, POSTS, type HistoryKind } from '../sync/twist/history-store.ts';
import { TWIST_EVENTS, TWIST_HOOK } from './hooks.ts';
import { callerWorkspaces, registerSyncCompat } from './twist-sync.ts';
import type { Api, Deps } from '../http.ts';
import { trimTrailing } from '../services/content.ts';
import type { HookFilter } from '../services/webhook-delivery.ts';
import {
  attachmentIn, channelOut, commentOut, conversationOut, groupInternal, groupOut, mentionsIn, messageOut, searchOut, threadOut, userOut,
  workspaceOut, workspaceUserOut, type Obj,
} from './wire.ts';

class TwistError extends Error {
  status: number;
  retryAfter: string | null;
  constructor(status: number, message: string, retryAfter: string | null = null) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

// An API error is problem+json on a dated version and { error: { message } } on the legacy one.
// A field error leads with its field, the way the legacy message did.
function errorMessage(data: any): string | undefined {
  if (typeof data?.type === 'string' && typeof data.status === 'number') {
    const first = data.errors?.[0];
    if (first) return `${String(first.pointer).slice(1).replaceAll('/', '.') || 'request'}: ${first.detail}`;
    return data.detail ?? data.title;
  }
  return data?.error?.message;
}

const bad = (message: string) => new TwistError(400, message);
const notFound = (what: string) => new TwistError(404, what + ' not found');

function int(v: unknown, name: string): number {
  const n = Number(v);
  if (v === undefined || v === null || v === '' || !Number.isInteger(n)) throw bad(name + ' is required');
  return n;
}

// For an id that narrows a call: one that can't be read is refused, since leaving it out would widen it.
function optId(v: unknown, name: string): number | null {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 1) throw bad(name + ' must be an id');
  return n;
}

function optInt(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

const bool = (v: unknown) => v === true || v === 'true' || v === '1' || v === 1;

function list(v: unknown): (number | string)[] {
  let items: unknown = v;
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s) return [];
    try {
      items = JSON.parse(s);
    } catch {
      items = s.split(',');
    }
  }
  if (!Array.isArray(items)) items = items === undefined || items === null ? [] : [items];
  return (items as unknown[]).map((x) => (typeof x === 'number' || (typeof x === 'string' && x.trim() !== '' && Number.isFinite(Number(x))) ? Number(x) : String(x)));
}

const idList = (v: unknown): number[] => list(v).filter((x): x is number => typeof x === 'number');

function json(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v);
  } catch {
    return undefined;
  }
}

const AUDIENCE_GROUP: Record<number, 'channel' | 'thread'> = { 1: 'channel', 2: 'thread' };
const AUDIENCE_NAME: Record<string, 'channel' | 'thread'> = { EVERYONE: 'channel', EVERYONE_IN_THREAD: 'thread' };

function audience(p: Obj): { recipients?: number[]; groups?: number[]; notifyAudience?: 'channel' | 'thread' } {
  const rec = list(p.recipients);
  const grp = idList(p.groups);
  let notifyAudience: 'channel' | 'thread' | undefined;
  for (const r of rec) if (typeof r === 'string' && AUDIENCE_NAME[r.toUpperCase()]) notifyAudience = AUDIENCE_NAME[r.toUpperCase()];
  for (const g of grp) if (AUDIENCE_GROUP[g]) notifyAudience = AUDIENCE_GROUP[g];
  const recipients = rec.filter((x): x is number => typeof x === 'number');
  const groups = grp.filter((g) => !AUDIENCE_GROUP[g]).map(groupInternal);
  return {
    ...(recipients.length ? { recipients } : {}),
    ...(groups.length ? { groups } : {}),
    ...(notifyAudience ? { notifyAudience } : {}),
  };
}

const qs = (o: Record<string, string | number | undefined | null>) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null) s.set(k, String(v));
  const out = s.toString();
  return out ? '?' + out : '';
};

const day = (v: unknown): number | undefined => {
  if (v === undefined || v === '' || v === null) return undefined;
  const n = Number(v);
  if (Number.isFinite(n)) return n;
  const t = Date.parse(String(v));
  return Number.isNaN(t) ? undefined : Math.floor(t / 1000);
};

type Call = (method: string, path: string, body?: unknown, env?: object) => Promise<any>;
type Handler = (x: { p: Obj; call: Call; c: Context }) => unknown | Promise<unknown>;

async function readParams(c: Context): Promise<Obj> {
  const out: Obj = { ...c.req.query() };
  if (c.req.method === 'GET') return out;
  const text = await c.req.text();
  if (!text) return out;
  if ((c.req.header('content-type') ?? '').includes('json')) {
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw bad('Request body must be valid JSON');
    }
    if (body && typeof body === 'object' && !Array.isArray(body)) Object.assign(out, body);
  } else {
    for (const [k, v] of new URLSearchParams(text)) out[k] = v;
  }
  return out;
}

export function twistCompat(api: Api, deps: Deps) {
  const app = new Hono();
  const ctx = { publicUrl: deps.config.publicUrl };
  const { db } = deps;

  const makeCall = (c: Context): Call => async (method, path, body, env) => {
    // The adapter reads the legacy shapes, whatever version the caller's credential is pinned to.
    const headers = new Headers({ 'x-requested-with': BRAND.slug, [VERSION_HEADER]: LEGACY_VERSION });
    const auth = c.req.header('authorization');
    if (auth) headers.set('authorization', auth);
    if (body !== undefined) headers.set('content-type', 'application/json');
    const res = await api.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, { [FRESH_POSITIONS]: true, ...env });
    const data: any = await res.json().catch(() => null);
    if (!res.ok) throw new TwistError(res.status, errorMessage(data) ?? res.statusText, res.headers.get('retry-after'));
    return data;
  };

  const route = (paths: string | string[], fn: Handler, methods: string[] = ['GET', 'POST']) => {
    for (const path of Array.isArray(paths) ? paths : [paths]) {
      app.on(methods, '/' + path, async (c) => {
        try {
          const out = await fn({ p: await readParams(c), call: makeCall(c), c });
          return c.json(out === undefined ? 'ok' : out);
        } catch (e) {
          if (e instanceof TwistError) {
            if (e.retryAfter) c.header('retry-after', e.retryAfter);
            return c.json({ error_code: e.status, error_string: e.message }, e.status as 400);
          }
          throw e;
        }
      });
    }
  };

  // Reading on from a position, with no end, is how a client asks what's new. From the newest one on there's
  // nothing it could miss, so that's answered.
  const refuseStale = (kind: HistoryKind, id: number, from: number | undefined, to: number | undefined) => {
    if (from === undefined || to !== undefined) return;
    const { ws, newest } = one<{ ws: number; newest: number }>(db, `SELECT workspace_id AS ws, last_obj_index AS newest FROM ${POSTS[kind].containers} WHERE id = ?`, id)!;
    if (from < newest && mayBeStale(db, ws, kind, id, from - 1)) throw new TwistError(409, positionsChanged(kind, 'from_obj_index', from));
  };

  const thread = async (call: Call, id: number) => threadOut(ctx, (await call('GET', '/threads/' + id)).thread);

  const hideMissing = async <R>(what: string, fn: () => Promise<R>): Promise<R> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof TwistError && e.status === 404) throw notFound(what);
      throw e;
    }
  };

  const commentById = (call: Call, id: number) => hideMissing('Comment', async () => {
    const row = one<{ thread_id: number; obj_index: number }>(db, 'SELECT thread_id, obj_index FROM comments WHERE id = ? AND deleted = 0', id);
    if (!row) throw notFound('Comment');
    const res = await call('GET', '/threads/' + row.thread_id + '/comments' + qs({ afterObjIndex: row.obj_index - 1, limit: 1 }));
    const found = res.comments.find((c: Obj) => c.id === id);
    if (!found) throw notFound('Comment');
    return found as Obj;
  });

  const messageById = (call: Call, id: number) => hideMissing('Message', async () => {
    const row = one<{ conversation_id: number; obj_index: number }>(db,
      'SELECT conversation_id, obj_index FROM conversation_messages WHERE id = ? AND deleted = 0', id);
    if (!row) throw notFound('Message');
    const res = await call('GET', '/conversations/' + row.conversation_id + '/messages' + qs({ afterObjIndex: row.obj_index - 1, limit: 1 }));
    const found = res.messages.find((m: Obj) => m.id === id);
    if (!found) throw notFound('Message');
    return found as Obj;
  });

  const target = (p: Obj): { targetType: 'thread' | 'comment' | 'message'; targetId: number } => {
    if (p.thread_id) return { targetType: 'thread', targetId: int(p.thread_id, 'thread_id') };
    if (p.comment_id) return { targetType: 'comment', targetId: int(p.comment_id, 'comment_id') };
    if (p.message_id) return { targetType: 'message', targetId: int(p.message_id, 'message_id') };
    throw bad('thread_id, comment_id or message_id is required');
  };

  const pagedList = async (call: Call, path: string, query: Record<string, string | number | undefined>, limit: number): Promise<Obj[]> => {
    const out: Obj[] = [];
    let cursor: { before?: number; beforeId?: number } = { before: query.before as number | undefined };
    while (out.length < limit) {
      const take = Math.min(100, limit - out.length);
      const res = await call('GET', path + qs({ ...query, ...cursor, limit: take }));
      const rows = res.threads as Obj[];
      out.push(...rows);
      if (rows.length < take || !rows.length) break;
      const last = rows[rows.length - 1]!;
      cursor = { before: last.lastUpdatedAt, beforeId: last.id };
    }
    return out;
  };

  const channelThreads = async (call: Call, wsId: number, channelId: number | undefined, p: Obj) => {
    const limit = Math.min(optInt(p.limit) ?? 50, 500);
    const older = optInt(p.older_than_ts);
    const newer = optInt(p.newer_than_ts);
    const channelIds = channelId
      ? [channelId]
      : (await call('GET', '/workspaces/' + wsId + '/channels?archived=0')).channels.map((ch: Obj) => ch.id as number);
    const rows: Obj[] = [];
    for (const id of channelIds) rows.push(...await pagedList(call, '/channels/' + id + '/threads', { before: older }, limit));
    let out = rows.sort((a, b) => b.lastUpdatedAt - a.lastUpdatedAt || b.id - a.id);
    if (newer !== undefined) out = out.filter((t) => t.lastUpdatedAt > newer);
    if (p.archived !== undefined && p.archived !== '') out = out.filter((t) => !!t.done === bool(p.archived));
    return out.slice(0, limit).map((t) => threadOut(ctx, t));
  };

  const inboxThreads = async (call: Call, wsId: number, filter: string, p: Obj, extra: Record<string, string | number | undefined> = {}) => {
    const rows = await pagedList(call, '/workspaces/' + wsId + '/inbox', {
      filter, before: optInt(p.older_than_ts) ?? optInt(p.until_ts), ...extra,
    }, Math.min(optInt(p.limit) ?? 30, 500));
    const newer = optInt(p.newer_than_ts) ?? optInt(p.since_ts);
    return rows.filter((t) => newer === undefined || t.lastUpdatedAt > newer);
  };

  const requireWorkspace = (p: Obj) => int(p.workspace_id ?? p.id, 'workspace_id');

  route('users/get_session_user', async ({ call }) => {
    const me = await call('GET', '/auth/me');
    return userOut(me.user, me.workspaces[0]?.id);
  });

  route('users/update', async ({ p, call }) => {
    const patch: Obj = {};
    for (const k of ['name', 'timezone', 'profession'] as const) if (p[k] !== undefined) patch[k] = p[k];
    if (Object.keys(patch).length) await call('PATCH', '/me', patch);
    if ('away_mode' in p) {
      const away = json(p.away_mode) as Obj | null | undefined;
      if (away && away.type) {
        await call('PUT', '/me/away', { type: away.type, from: day(away.date_from) ?? null, to: day(away.date_to) ?? null });
      } else {
        await call('DELETE', '/me/away');
      }
    }
    const me = await call('GET', '/auth/me');
    return userOut(me.user, me.workspaces[0]?.id);
  });

  route('workspaces/get', async ({ call }) => (await call('GET', '/workspaces')).workspaces.map(workspaceOut));
  route('workspaces/getone', async ({ p, call }) => workspaceOut((await call('GET', '/workspaces/' + int(p.id, 'id'))).workspace));

  const members = async (call: Call, p: Obj) => (await call('GET', '/workspaces/' + requireWorkspace(p) + '/users')).users as Obj[];
  route('workspace_users/get', async ({ p, call }) => (await members(call, p)).map(workspaceUserOut));
  route('workspace_users/get_ids', async ({ p, call }) => (await members(call, p)).filter((u) => !u.removed).map((u) => u.id));
  route('workspace_users/getone', async ({ p, call }) => {
    const id = int(p.user_id, 'user_id');
    const user = (await members(call, p)).find((u) => u.id === id);
    if (!user) throw notFound('User');
    return workspaceUserOut(user);
  });
  route('workspace_users/get_by_email', async ({ p, call }) => {
    const email = String(p.email ?? '').toLowerCase();
    const user = (await members(call, p)).find((u) => String(u.email).toLowerCase() === email);
    if (!user) throw notFound('User');
    return workspaceUserOut(user);
  });

  route('groups/get', async ({ p, call }) => (await call('GET', '/workspaces/' + int(p.workspace_id, 'workspace_id') + '/groups')).groups.map(groupOut));
  route('groups/getone', async ({ p, call }) => {
    const wire = int(p.id, 'id');
    if (wire === 1 || wire === 2) throw notFound('Group');
    const id = groupInternal(wire);
    for (const ws of (await call('GET', '/workspaces')).workspaces as Obj[]) {
      const group = (await call('GET', '/workspaces/' + ws.id + '/groups')).groups.find((g: Obj) => g.id === id);
      if (group) return groupOut(group);
    }
    throw notFound('Group');
  });

  route('channels/get', async ({ p, call }) => {
    const archived = p.archived === undefined || p.archived === '' ? '0' : bool(p.archived) ? '1' : '0';
    return (await call('GET', '/workspaces/' + int(p.workspace_id, 'workspace_id') + '/channels?archived=' + archived)).channels.map(channelOut);
  });
  route('channels/getone', async ({ p, call }) => channelOut((await call('GET', '/channels/' + int(p.id, 'id'))).channel));

  route('threads/get', ({ p, call }) => channelThreads(call, optInt(p.channel_id) ? optInt(p.workspace_id) ?? 0 : int(p.workspace_id, 'workspace_id'), optInt(p.channel_id), p));
  route('threads/getone', ({ p, call }) => thread(call, int(p.id, 'id')));
  route('threads/add', async ({ p, call }) => {
    const body = {
      title: String(p.title ?? ''),
      content: mentionsIn(String(p.content ?? '')),
      attachments: attachmentIn(json(p.attachments)),
      ...audience(p),
    };
    const res = await call('POST', '/channels/' + int(p.channel_id, 'channel_id') + '/threads', body);
    return threadOut(ctx, res.thread);
  });
  route('threads/update', async ({ p, call }) => {
    const body: Obj = {};
    if (p.title !== undefined && p.title !== null) body.title = String(p.title);
    if (p.content !== undefined && p.content !== null) body.content = mentionsIn(String(p.content));
    return threadOut(ctx, (await call('PATCH', '/threads/' + int(p.id, 'id'), body)).thread);
  });
  route('threads/remove', async ({ p, call }) => void (await call('DELETE', '/threads/' + int(p.id, 'id'))));
  route('threads/mark_read', async ({ p, call }) => void (await call('POST', '/threads/' + int(p.id, 'id') + '/read', { objIndex: optInt(p.obj_index) })));
  route('threads/mute', async ({ p, call }) => {
    const id = int(p.id, 'id');
    await call('POST', '/threads/' + id + '/mute', { until: Math.floor(Date.now() / 1000) + int(p.minutes, 'minutes') * 60 });
    return thread(call, id);
  });
  route('threads/unmute', async ({ p, call }) => {
    const id = int(p.id, 'id');
    await call('POST', '/threads/' + id + '/mute', { until: null });
    return thread(call, id);
  });
  route('threads/mark_unread', async ({ p, call }) => void (await call('POST', '/threads/' + int(p.id, 'id') + '/unread', {})));
  for (const action of ['star', 'unstar', 'pin', 'unpin'] as const) {
    route('threads/' + action, async ({ p, call }) => void (await call('POST', '/threads/' + int(p.id, 'id') + '/' + action, {})));
  }
  for (const [name, action] of [['archive', 'done'], ['unarchive', 'undone']] as const) {
    route(['threads/' + name, 'inbox/' + name], async ({ p, call }) => void (await call('POST', '/threads/' + int(p.id, 'id') + '/' + action, {})));
  }
  route('threads/move_to_channel', async ({ p, call }) =>
    void (await call('POST', '/threads/' + int(p.id, 'id') + '/move', { channelId: int(p.to_channel, 'to_channel') })));
  route(['threads/mark_all_read', 'threads/clear_unread', 'inbox/mark_all_read'], async ({ p, call }) => {
    const channelId = optInt(p.channel_id);
    if (channelId && !p.workspace_id) {
      await call('POST', '/channels/' + channelId + '/mark-all-read', {});
      return;
    }
    await call('POST', '/workspaces/' + int(p.workspace_id, 'workspace_id') + '/inbox/mark-all-read', {});
  });
  route('threads/get_unread', async ({ p, call }) =>
    (await inboxThreads(call, int(p.workspace_id, 'workspace_id'), 'active', { limit: 200 }, { unreadOnly: 1 })).map((t) => ({
      thread_id: t.id, channel_id: t.channelId, obj_index: t.lastReadObjIndex < 0 ? -1 : t.lastReadObjIndex + 1, direct_mention: false,
    })));

  route('comments/get', async ({ p, call }) => {
    const threadId = int(p.thread_id, 'thread_id');
    const limit = Math.min(optInt(p.limit) ?? 100, 500);
    const newer = optInt(p.newer_than_ts) ?? optInt(p.from_ts);
    const older = optInt(p.older_than_ts);
    const after = newer === undefined ? undefined
      : (one<{ i: number | null }>(db, 'SELECT max(obj_index) AS i FROM comments WHERE thread_id = ? AND posted_at <= ?', threadId, newer)?.i ?? -1);
    const from = optInt(p.from_obj_index);
    const to = optInt(p.to_obj_index);
    // With no bounds it answers the newest replies, as Twist does.
    const before = to !== undefined ? to + 1 : older === undefined ? (after === undefined ? Number.MAX_SAFE_INTEGER : undefined)
      : one<{ i: number | null }>(db, 'SELECT min(obj_index) AS i FROM comments WHERE thread_id = ? AND posted_at >= ?', threadId, older)?.i ?? undefined;
    const res = await call('GET', '/threads/' + threadId + '/comments' + qs({ afterObjIndex: after, beforeObjIndex: before, limit }));
    refuseStale('comment', threadId, from, to);
    return (res.comments as Obj[]).filter((c) => from === undefined || c.objIndex >= from).map((c) => commentOut(ctx, c));
  });
  route('comments/getone', async ({ p, call }) => ({ comment: commentOut(ctx, await commentById(call, int(p.id, 'id'))) }));
  route('comments/add', async ({ p, call }) => {
    const threadId = int(p.thread_id, 'thread_id');
    const threadAction = p.thread_action === 'close' || p.thread_action === 'reopen' ? p.thread_action : undefined;
    const body = { content: mentionsIn(String(p.content ?? '')), attachments: attachmentIn(json(p.attachments)), ...audience(p), threadAction };
    const res = await call('POST', '/threads/' + threadId + '/comments', body);
    return commentOut(ctx, res.comment);
  });
  route('comments/update', async ({ p, call }) =>
    hideMissing('Comment', async () =>
      commentOut(ctx, (await call('PATCH', '/comments/' + int(p.id, 'id'), { content: mentionsIn(String(p.content ?? '')) })).comment)));
  route('comments/remove', ({ p, call }) => hideMissing('Comment', async () => void (await call('DELETE', '/comments/' + int(p.id, 'id')))));

  // Read and unread alike, newest activity first; newer_than_ts and older_than_ts window it on last activity.
  route('conversations/get', async ({ p, call }) => {
    const newer = optInt(p.newer_than_ts) ?? optInt(p.since_ts);
    const older = optInt(p.older_than_ts) ?? optInt(p.until_ts);
    const limit = optInt(p.limit);
    const rows = ((await call('GET', '/workspaces/' + int(p.workspace_id, 'workspace_id') + '/conversations?archived=' + (bool(p.archived) ? '1' : '0')))
      .conversations as Obj[])
      .filter((v) => (newer === undefined || v.lastActiveAt > newer) && (older === undefined || v.lastActiveAt < older));
    return (limit !== undefined && limit > 0 ? rows.slice(0, limit) : rows).map(conversationOut);
  });
  route('conversations/getone', async ({ p, call }) => conversationOut((await call('GET', '/conversations/' + int(p.id, 'id'))).conversation));
  route('conversations/get_or_create', async ({ p, call }) => {
    const userIds = idList(p.user_ids);
    if (!userIds.length) throw bad('user_ids is required');
    const res = await call('POST', '/workspaces/' + int(p.workspace_id, 'workspace_id') + '/conversations', { userIds });
    return conversationOut(res.conversation);
  });
  route('conversations/update', async ({ p, call }) => {
    const id = int(p.id, 'id');
    if (p.title !== undefined) await call('PATCH', '/conversations/' + id, { title: p.title === null ? null : String(p.title) });
    if (p.archived !== undefined && p.archived !== '') await call('POST', '/conversations/' + id + (bool(p.archived) ? '/archive' : '/unarchive'), {});
    return conversationOut((await call('GET', '/conversations/' + id)).conversation);
  });
  for (const action of ['archive', 'unarchive'] as const) {
    route('conversations/' + action, async ({ p, call }) => void (await call('POST', '/conversations/' + int(p.id, 'id') + '/' + action, {})));
  }
  route('conversations/mark_read', async ({ p, call }) =>
    void (await call('POST', '/conversations/' + int(p.id, 'id') + '/read', { objIndex: optInt(p.obj_index) })));
  route('conversations/get_unread', async ({ p, call }) =>
    (await call('GET', '/workspaces/' + int(p.workspace_id, 'workspace_id') + '/conversations?archived=0')).conversations
      .filter((v: Obj) => v.unread)
      .map((v: Obj) => ({ conversation_id: v.id, obj_index: v.lastReadObjIndex + 1, direct_mention: false })));

  route('conversation_messages/get', async ({ p, call }) => {
    const convId = int(p.conversation_id, 'conversation_id');
    const limit = Math.min(optInt(p.limit) ?? 100, 200);
    const newer = optInt(p.newer_than_ts);
    const older = optInt(p.older_than_ts);
    const after = newer === undefined ? undefined
      : (one<{ i: number | null }>(db, 'SELECT max(obj_index) AS i FROM conversation_messages WHERE conversation_id = ? AND posted_at <= ?', convId, newer)?.i ?? -1);
    const from = optInt(p.from_obj_index);
    const to = optInt(p.to_obj_index);
    const before = to !== undefined ? to + 1 : older === undefined ? undefined
      : one<{ i: number | null }>(db, 'SELECT min(obj_index) AS i FROM conversation_messages WHERE conversation_id = ? AND posted_at >= ?', convId, older)?.i ?? undefined;
    const res = await call('GET', '/conversations/' + convId + '/messages' + qs({ afterObjIndex: after, beforeObjIndex: before, limit }));
    refuseStale('message', convId, from, to);
    return (res.messages as Obj[]).filter((m) => from === undefined || m.objIndex >= from).map((m) => messageOut(ctx, m));
  });
  route('conversation_messages/getone', async ({ p, call }) => messageOut(ctx, await messageById(call, int(p.id, 'id'))));
  route('conversation_messages/add', async ({ p, call }) => {
    const res = await call('POST', '/conversations/' + int(p.conversation_id, 'conversation_id') + '/messages',
      { content: mentionsIn(String(p.content ?? '')), attachments: attachmentIn(json(p.attachments)) });
    return messageOut(ctx, res.message);
  });
  route('conversation_messages/update', async ({ p, call }) =>
    hideMissing('Message', async () =>
      messageOut(ctx, (await call('PATCH', '/messages/' + int(p.id, 'id'), { content: mentionsIn(String(p.content ?? '')) })).message)));
  route('conversation_messages/remove', ({ p, call }) => hideMissing('Message', async () => void (await call('DELETE', '/messages/' + int(p.id, 'id')))));

  route('inbox/get', async ({ p, call }) => {
    const filter = p.archive_filter === 'archived' ? 'done' : p.archive_filter === 'all' ? 'all' : 'active';
    return (await inboxThreads(call, int(p.workspace_id, 'workspace_id'), filter, p)).map((t) => threadOut(ctx, t));
  });
  route('inbox/get_count', async ({ p, call }) => ({
    data: (await call('GET', '/workspaces/' + int(p.workspace_id, 'workspace_id') + '/unread')).inbox,
  }));
  route('inbox/archive_all', async ({ p, call }) => {
    const wsId = int(p.workspace_id, 'workspace_id');
    const channels = idList(p.channel_ids);
    const older = optInt(p.older_than_ts) ?? optInt(p.until_ts);
    const since = optInt(p.since_ts);
    if (!channels.length && older === undefined && since === undefined) {
      await call('POST', '/workspaces/' + wsId + '/inbox/mark-all-done', {});
      return;
    }
    for (const t of await inboxThreads(call, wsId, 'active', { limit: 100 })) {
      if (channels.length && !channels.includes(t.channelId)) continue;
      if (older !== undefined && t.lastUpdatedAt >= older) continue;
      if (since !== undefined && t.lastUpdatedAt < since) continue;
      await call('POST', '/threads/' + t.id + '/done', {});
    }
  });

  for (const action of ['add', 'remove'] as const) {
    route('reactions/' + action, async ({ p, call }) => {
      if (!p.reaction) throw bad('reaction is required');
      const tg = target(p);
      await hideMissing(tg.targetType[0]!.toUpperCase() + tg.targetType.slice(1),
        () => call(action === 'add' ? 'POST' : 'DELETE', '/reactions', { ...tg, emoji: String(p.reaction) }));
    });
  }
  route('reactions/get', async ({ p, call }) => {
    const t = target(p);
    if (t.targetType === 'thread') return (await call('GET', '/threads/' + t.targetId)).thread.reactions;
    if (t.targetType === 'comment') return (await commentById(call, t.targetId)).reactions;
    return (await messageById(call, t.targetId)).reactions;
  });

  route(['search', 'search/query'], async ({ p, call }) => {
    const wsId = int(p.workspace_id, 'workspace_id');
    const limit = Math.min(Math.max(optInt(p.limit) ?? 50, 1), 99);
    const cursor = p.cursor === undefined || p.cursor === '' ? undefined : /^o:(\d{1,9})$/.exec(String(p.cursor));
    if (p.cursor !== undefined && p.cursor !== '' && !cursor) throw bad('cursor is not valid');
    const offset = cursor ? Number(cursor[1]) : 0;
    let results: Obj[];
    if (bool(p.mention_self) && !p.query) {
      const res = await call('GET', '/workspaces/' + wsId + '/mentions' + qs({ limit: limit + 1, offset, since: day(p.date_from), until: day(p.date_to) }));
      results = (res.mentions as Obj[]).map((m) => ({
        kind: m.targetType, id: m.targetId, threadId: m.threadId, conversationId: m.conversationId, channelId: m.channelId,
        title: m.title, snippet: m.snippet, postedAt: m.postedAt, creator: m.creator,
      }));
    } else {
      const res = await call('GET', '/workspaces/' + wsId + '/search' + qs({
        q: String(p.query ?? ''),
        channelIds: idList(p.channel_ids).join(','),
        authorIds: idList(p.author_ids).join(','),
        after: day(p.date_from),
        before: day(p.date_to),
        limit: limit + 1,
        offset,
      }));
      results = res.results;
    }
    const hasMore = results.length > limit;
    return {
      items: results.slice(0, limit).map(searchOut),
      has_more: hasMore,
      ...(hasMore ? { next_cursor_mark: 'o:' + (offset + limit) } : {}),
      is_plan_restricted: false,
    };
  });

  route('integration_incoming/post_data', async ({ p, call, c }) => {
    const token = String(c.req.header('x-install-token') ?? p.install_token ?? p.token ?? '');
    if (!token) throw bad('install_token is required');
    const body = {
      content: mentionsIn(String(p.content ?? '')),
      ...(p.title ? { title: String(p.title) } : {}),
      ...(optInt(p.thread_id) ? { threadId: optInt(p.thread_id) } : {}),
    };
    return call('POST', '/hooks/' + encodeURIComponent(token), body);
  }, ['POST']);

  const hookUrl = (p: Obj): string => {
    const raw = String(p.target_url ?? '').trim();
    if (!raw) throw bad('target_url is required');
    return URL.canParse(raw) ? new URL(raw).href : raw;
  };
  const hookType = (event: unknown): string => {
    const type = TWIST_EVENTS.get(String(event));
    if (!type) throw bad(`${BRAND.name} can't send the event ${String(event).slice(0, 100)}. Supported events: ${[...TWIST_EVENTS.keys()].join(', ')}`);
    return type;
  };
  const hookFilter = (p: Obj): HookFilter => ({
    channelId: optId(p.channel_id, 'channel_id'), threadId: optId(p.thread_id, 'thread_id'), conversationId: optId(p.conversation_id, 'conversation_id'),
  });
  const hookWorkspaces = async (p: Obj, c: Context, call: Call): Promise<number[]> => {
    const asked = optId(p.workspace_id, 'workspace_id');
    const own = callerWorkspaces(deps, c.req.header('authorization'));
    if (!own.length) await call('GET', '/workspaces');
    const ids = own.filter((id) => asked === null || id === asked);
    if (!ids.length) throw notFound('Workspace');
    return ids;
  };
  // The one of these workspaces that has what the filter names, or all of them without a filter.
  const filterWorkspace = (ids: number[], f: HookFilter): number[] => {
    const holds = (what: string, sql: string, ...args: (number | null)[]) => {
      const found = one<{ ws: number }>(db, sql + ' AND workspace_id IN (SELECT value FROM json_each(?))', ...args, JSON.stringify(ids));
      if (!found) throw notFound(what);
      return [found.ws];
    };
    if (f.threadId !== null) {
      return holds('Thread', 'SELECT workspace_id AS ws FROM threads WHERE id = ? AND deleted = 0 AND channel_id = coalesce(?, channel_id)', f.threadId, f.channelId);
    }
    if (f.channelId !== null) return holds('Channel', 'SELECT workspace_id AS ws FROM channels WHERE id = ?', f.channelId);
    if (f.conversationId !== null) return holds('Conversation', 'SELECT workspace_id AS ws FROM conversations WHERE id = ?', f.conversationId);
    return ids;
  };

  route('hooks/subscribe', async ({ p, call, c }) => {
    const url = hookUrl(p);
    if (!p.event) throw bad('event is required');
    const type = hookType(p.event);
    const filter = hookFilter(p);
    const direct = type.startsWith('message.');
    if (direct && (filter.channelId ?? filter.threadId) !== null) throw bad(`${p.event} takes conversation_id, not channel_id or thread_id`);
    if (!direct && filter.conversationId !== null) throw bad(`${p.event} takes channel_id or thread_id, not conversation_id`);
    const what = filter.threadId !== null ? 'Thread' : filter.channelId !== null ? 'Channel' : filter.conversationId !== null ? 'Conversation' : 'Workspace';
    const workspaces = filterWorkspace(await hookWorkspaces(p, c, call), filter);
    const added: number[] = [];
    try {
      for (const ws of workspaces) {
        const made = await hideMissing(what, () => call('POST', '/workspaces/' + ws + '/webhook-endpoints', { url, types: [type] }, { [TWIST_HOOK]: filter }));
        if (made.secret !== null) added.push(made.id);
      }
    } catch (e) {
      for (const id of added) await call('DELETE', '/webhook-endpoints/' + id);
      throw e;
    }
    c.status(201);
    return undefined;
  });
  route('hooks/unsubscribe', async ({ p, call, c }) => {
    const url = hookUrl(p);
    const type = p.event ? hookType(p.event) : null;
    const filter = Object.entries(hookFilter(p)).filter(([, id]) => id !== null);
    let removed = 0;
    for (const ws of await hookWorkspaces(p, c, call)) {
      const { data } = await call('GET', '/workspaces/' + ws + '/webhook-endpoints');
      for (const e of data as Obj[]) {
        if (e.kind !== 'twist' || e.url !== url || (type && e.types[0] !== type) || !filter.every(([k, id]) => e.filter[k] === id)) continue;
        await call('DELETE', '/webhook-endpoints/' + e.id);
        removed++;
      }
    }
    if (!removed) throw notFound('Subscription');
  });

  const itemError = (message: string) => ({ code: 400, headers: 'Content-Type: application/json', body: JSON.stringify({ error_code: 400, error_string: message }) });

  const parseBatchItem = (r: unknown): { path: string; search: string; method: 'GET' | 'POST'; body?: string } | { error: string } => {
    if (!r || typeof r !== 'object' || Array.isArray(r)) return { error: 'Each request must be an object' };
    const item = r as Obj;
    const method = item.method === undefined ? 'GET' : String(item.method).toUpperCase();
    if (method !== 'GET' && method !== 'POST') return { error: 'method must be GET or POST' };
    if (typeof item.url !== 'string' || !item.url) return { error: 'url is required' };
    if (item.body !== undefined && item.body !== null && typeof item.body !== 'string') return { error: 'body must be a string' };
    let url: URL;
    let decoded: string;
    try {
      url = new URL(item.url, 'http://localhost');
      decoded = decodeURIComponent(url.pathname);
    } catch {
      return { error: 'url is not valid' };
    }
    const path = url.pathname.replace(/^\/api\/v[34]/, '');
    if (trimTrailing(decoded.replace(/^\/api\/v[34]/, ''), '/').toLowerCase() === '/batch') return { error: 'Nested batch requests are not allowed' };
    return { path, search: url.search, method, ...(item.body ? { body: item.body } : {}) };
  };

  app.post('/batch', async (c) => {
    const p = await readParams(c);
    const requests = json(p.requests);
    if (!Array.isArray(requests) || requests.length > 25) return c.json({ error_code: 400, error_string: 'requests must be a list of at most 25' }, 400);
    const items = requests.map(parseBatchItem);
    const run = async (item: ReturnType<typeof parseBatchItem>) => {
      if ('error' in item) return itemError(item.error);
      try {
        const headers = new Headers();
        const auth = c.req.header('authorization');
        if (auth) headers.set('authorization', auth);
        if (item.body) headers.set('content-type', 'application/x-www-form-urlencoded');
        const res = await app.request(item.path + item.search, { method: item.method, headers, body: item.body });
        return { code: res.status, headers: 'Content-Type: application/json', body: await res.text() };
      } catch {
        return { code: 500, headers: 'Content-Type: application/json', body: JSON.stringify({ error_code: 500, error_string: 'Internal error' }) };
      }
    };
    const out: Obj[] = new Array(items.length);
    let next = 0;
    const worker = async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await run(items[i]!);
      }
    };
    await Promise.all(Array.from({ length: bool(p.parallel) ? Math.min(4, items.length) : 1 }, worker));
    return c.json(out);
  });

  registerSyncCompat(app, api, deps);
  app.notFound((c) => c.json({ error_code: 404, error_string: 'Not found' }, 404));
  return app;
}
