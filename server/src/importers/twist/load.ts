import { createHash, randomBytes } from 'node:crypto';
import { constants, renameSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { all, nextId, now, one, run, tx, type DB } from '../../db/db.ts';
import type { FileRow, Role } from '../../db/rows.ts';
import { conflict } from '../../errors.ts';
import { canSeeChannel, canSeeConversation, visibleUserIdsForChannel, visibleUserIdsForConversation, workspaceRole, workspaceUserIds } from '../../permissions.ts';
import { settleLastActive } from '../../services/conversations.ts';
import { releaseDepartingMember } from '../../services/agents.ts';
import { checkQuota, claimFile, fileRelPath, safeFileName, storedMime } from '../../services/files.ts';
import { httpUrl, isHttpUrl } from '../../services/content.ts';
import { replaceMentions, TWIST_MENTIONS } from '../../services/mentions.ts';
import { imageInfo } from '../../services/images.ts';
import { reindexWorkspace } from '../../services/search-index.ts';
import { twistPlaceholderEmail, twistStatus } from '../../services/users.ts';
import { isLastAdmin, recordDecision } from '../../services/workspaces.ts';
import { localHash } from '../../sync/twist/hash.ts';
import { isLocalOrigin, LOCAL_ORIGIN_SQL, mergeBaseline, WHOLE_THREAD_UNREAD } from '../../sync/twist/store.ts';
import { keepMaskPicture, withStoredPicture } from './mask-pictures.ts';
import { commentUnit, messageUnit, shortageOf, shortageText, type Shortage, type Unit } from './shortage.ts';
import { normalizeTwistSystem } from './system.ts';

type Row = Record<string, any>;

export type LoadProgress = { step: string; done: number; total: number };

export type LoadOptions = {
  dumpDir: string;
  dataDir: string;
  publicUrl: string;
  workspaceId?: number | 'new';
  linkExistingUsers?: boolean;
  // Who started a member's own import: the export has to be theirs.
  memberId?: number;
  quotaBytes?: number | null;
  onProgress?: (p: LoadProgress) => void;
  // Someone the import took out: their own sockets are to be closed, as are those of the tokens that
  // ended with them, and these agents of theirs were paused.
  onReleased?: (r: { userId: number; paused: number[]; hashes: string[] }) => void;
};

export type EntityCounts = { source: number; applied: number; deleted: number; skipped: number; total: number };
type Entity = 'users' | 'groups' | 'channels' | 'threads' | 'comments' | 'conversations' | 'messages';

export type LoadResult = {
  workspaceId: number;
  ownerUserId: number | null;
  complete: boolean;
  incomplete: string[];
  missing: Shortage;
  // Imported earlier and still here, but not in the lists Twist gives this account now.
  notListed: { threads: number; conversations: number };
  unlinkedUsers: number;
  attachments: { local: number; remote: number; linkPreviews: number; downloadFailures: Record<string, number> };
  counts: Record<Entity, EntityCounts>;
};

export type Kind = 'workspace' | 'user' | 'group' | 'channel' | 'thread' | 'comment' | 'conversation' | 'message';

export type RewriteContext = {
  lookup: (kind: Kind, sourceId: number) => number | undefined;
  threadChannels: Map<number, number>;
  localChannelOf?: (localThreadId: number) => number | undefined;
  sourceWorkspaceId: number;
  workspaceId: number;
  publicUrl: string;
};

type PostKind = 'thread' | 'comment' | 'message';

const SOURCE = 'twist';
const TABLES: Record<Kind, string> = {
  workspace: 'workspaces', user: 'users', group: 'groups', channel: 'channels', thread: 'threads',
  comment: 'comments', conversation: 'conversations', message: 'conversation_messages',
};

async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T;
  } catch (err: any) {
    if (err.code === 'ENOENT') return undefined;
    throw err;
  }
}

const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
const bool = (v: unknown) => (v ? 1 : 0);
const ts = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : null);
const camel = (k: string) => k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
const normEmail = (e: unknown) => String(e ?? '').trim().toLowerCase();
const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is number => typeof x === 'number') : []);

const TWIST_URL = /https?:\/\/(?:www\.)?twist\.com\/a\/(\d+)\/(?:ch\/(\d+)(?:\/t\/(\d+)(?:\/c\/(\d+))?)?|msg\/(\d+)(?:\/m\/(\d+))?|inbox\/t\/(\d+)(?:\/c\/(\d+))?)\/?/g;

export function twistAppPath(url: string, ctx: RewriteContext): string | null {
  const m = new RegExp(TWIST_URL.source).exec(url);
  if (!m || m.index !== 0 || m[0].length !== url.length) return null;
  return appPath(m, ctx);
}

function appPath(m: RegExpExecArray | string[], ctx: RewriteContext): string | null {
  const [, ws, ch, t, c, conv, msg, it, ic] = m;
  if (Number(ws) !== ctx.sourceWorkspaceId) return null;
  const base = '/w/' + ctx.workspaceId;
  if (conv) {
    const local = ctx.lookup('conversation', Number(conv));
    if (local === undefined) return null;
    const mid = msg ? ctx.lookup('message', Number(msg)) : undefined;
    return base + '/msg/' + local + (mid !== undefined ? '#m' + mid : '');
  }
  const threadId = t ?? it;
  if (threadId) {
    const channel = ctx.threadChannels.get(Number(threadId)) ?? (ch ? Number(ch) : undefined);
    const lt = ctx.lookup('thread', Number(threadId));
    const lc = (channel === undefined ? undefined : ctx.lookup('channel', Number(channel))) ?? (lt === undefined ? undefined : ctx.localChannelOf?.(lt));
    if (lt === undefined || lc === undefined) return null;
    const cid = c ?? ic;
    const lcid = cid ? ctx.lookup('comment', Number(cid)) : undefined;
    return base + '/ch/' + lc + '/t/' + lt + (lcid !== undefined ? '#c' + lcid : '');
  }
  const lc = ctx.lookup('channel', Number(ch));
  return lc === undefined ? null : base + '/ch/' + lc;
}

export function rewriteContent(text: string, ctx: RewriteContext): string {
  if (!text) return text;
  const mention = (raw: string, preferGroup: boolean) => {
    const id = Number(raw);
    const user = preferGroup ? undefined : ctx.lookup('user', id);
    if (user !== undefined) return 'mention://user/' + user;
    const group = ctx.lookup('group', id);
    return group !== undefined ? 'mention://group/' + group : null;
  };
  const linked = replaceMentions(text, TWIST_MENTIONS, (name, to) => {
    const target = mention(/\d+/.exec(to)![0], to.startsWith('twist-group-'));
    return target ? '[' + name + '](' + target + ')' : name;
  });
  return linked
    .replace(/twist-(group-)?mention:\/\/(\d+)/g, (m, g: string | undefined, id: string) => mention(id, !!g) ?? m)
    .replace(/twist-thread:\/\/(\d+)/g, (m, id: string) => {
      const channel = ctx.threadChannels.get(Number(id));
      const lt = ctx.lookup('thread', Number(id));
      const lc = (channel === undefined ? undefined : ctx.lookup('channel', channel)) ?? (lt === undefined ? undefined : ctx.localChannelOf?.(lt));
      return lt === undefined || lc === undefined ? m : '/w/' + ctx.workspaceId + '/ch/' + lc + '/t/' + lt;
    })
    .replace(/twist-channel:\/\/(\d+)/g, (m, id: string) => {
      const lc = ctx.lookup('channel', Number(id));
      return lc === undefined ? m : '/w/' + ctx.workspaceId + '/ch/' + lc;
    })
    .replace(TWIST_URL, (...args: any[]) => {
      const m = args.slice(0, 9) as string[];
      const offset = args[9] as number;
      const whole = args[10] as string;
      const p = appPath(m, ctx);
      if (!p) return m[0]!;
      return whole.slice(Math.max(0, offset - 2), offset) === '](' ? p : ctx.publicUrl + p;
    });
}

export function isUpload(a: Row): boolean {
  return a.url_type === 'file' || a.upload_state === 'uploaded' || typeof a.underlying_type === 'string';
}

export function fileAttachment(f: FileRow) {
  return {
    fileId: f.id,
    url: '/api/v1/files/' + f.id + '/' + encodeURIComponent(f.file_name),
    fileName: f.file_name,
    mime: f.mime,
    size: f.size,
    ...(f.width != null && f.height != null ? { width: f.width, height: f.height } : {}),
  };
}

export function guessName(url: string) {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop() || '') || 'file';
  } catch {
    return 'file';
  }
}

type AttachmentStats = { local: number; remote: number; links: number };

export function mapAttachments(list: unknown, files: Map<string, FileRow>, stats: AttachmentStats, ctx?: RewriteContext): object[] {
  if (!Array.isArray(list)) return [];
  return list.filter((a) => a && isHttpUrl(a.url)).map((a: Row) => {
    const dims = a.image_width && a.image_height ? { width: a.image_width, height: a.image_height } : {};
    if (isUpload(a)) {
      const local = files.get(a.url);
      if (local) {
        stats.local++;
        return { ...fileAttachment(local), ...(a.title && a.title !== local.file_name ? { title: a.title } : {}) };
      }
      stats.remote++;
      return {
        url: a.url,
        fileName: a.file_name || a.title || guessName(a.url),
        mime: typeof a.underlying_type === 'string' && a.underlying_type.includes('/') ? a.underlying_type : 'application/octet-stream',
        size: typeof a.file_size === 'number' ? a.file_size : 0,
        ...dims,
        ...(a.title ? { title: a.title } : {}),
        ...(isHttpUrl(a.image) ? { image: a.image } : {}),
        remote: true,
      };
    }
    stats.links++;
    const appLink = ctx ? twistAppPath(a.url, ctx) : null;
    const url = appLink ? ctx!.publicUrl + appLink : a.url;
    return {
      url,
      fileName: a.title || url,
      mime: 'text/html',
      size: 0,
      ...dims,
      ...(a.title ? { title: a.title } : {}),
      ...(a.description ? { description: a.description } : {}),
      ...(isHttpUrl(a.image) ? { image: a.image } : {}),
    };
  });
}

const ROLES = new Set<Role>(['ADMIN', 'USER', 'GUEST']);

// This workspace's own placeholder for a Twist person, made by an earlier import or the sync: by
// its scoped address, or by the email it's waiting to claim. Another workspace's never matches.
export function ownPlaceholder(db: DB, workspaceId: number, placeholderEmail: string, claimEmail: string): number | undefined {
  return one<{ id: number }>(db,
    `SELECT u.id FROM users u JOIN workspace_users wu ON wu.user_id = u.id AND wu.workspace_id = ?
     WHERE u.pending = 1 AND (u.email = ? OR (? != '' AND u.claim_email = ?)) ORDER BY u.email = ? DESC, u.id LIMIT 1`,
    workspaceId, placeholderEmail, claimEmail, claimEmail, placeholderEmail)?.id;
}

export function assertTwistSyncOff(db: DB, workspaceId: number): void {
  if (one(db, 'SELECT 1 FROM twist_sync WHERE workspace_id = ? AND enabled = 1', workspaceId)) {
    throw conflict('Twist sync is on for this workspace. Turn it off in the workspace settings before importing from Twist.', 'twist_sync_enabled');
  }
}

function createIdMap(db: DB, workspaceId: number, exporter: number | null) {
  const known = new Map<Kind, Map<number, { local: number; created: boolean; origin?: string | null }>>();
  const fresh = new Map<Kind, Map<number, number>>();
  const reserved = new Map<string, Set<number>>();
  const maxes = new Map<string, number>();
  const bucket = <V>(m: Map<Kind, Map<number, V>>, kind: Kind) => {
    let b = m.get(kind);
    if (!b) m.set(kind, (b = new Map()));
    return b;
  };
  tx(db, () => {
    for (const kind of Object.keys(TABLES) as Kind[]) {
      const table = TABLES[kind];
      const scoped = kind !== 'user' && kind !== 'workspace';
      run(db,
        'DELETE FROM import_id_map WHERE source = ? AND workspace_id = ? AND kind = ? AND NOT EXISTS (SELECT 1 FROM ' + table +
          ' x WHERE x.id = import_id_map.local_id' + (scoped ? ' AND x.workspace_id = import_id_map.workspace_id' : '') + ')',
        SOURCE, workspaceId, kind);
    }
  });
  for (const r of all<{ kind: Kind; source_id: number; local_id: number; created: number; origin: string | null }>(db,
    'SELECT kind, source_id, local_id, created, origin FROM import_id_map WHERE source = ? AND workspace_id = ?', SOURCE, workspaceId)) {
    bucket(known, r.kind).set(r.source_id, { local: r.local_id, created: !!r.created, origin: r.origin });
  }
  const res = (table: string) => {
    let s = reserved.get(table);
    if (!s) reserved.set(table, (s = new Set()));
    return s;
  };
  const taken = (table: string, id: number) => res(table).has(id) || !!one(db, 'SELECT 1 FROM ' + table + ' WHERE id = ?', id);
  const reserve = (kind: Kind, sourceId: number, local: number) => {
    const table = TABLES[kind];
    res(table).add(local);
    maxes.set(table, Math.max(maxes.get(table) ?? 0, local));
    bucket(fresh, kind).set(sourceId, local);
    return local;
  };
  const mapped = (kind: Kind, sourceId: number) => known.get(kind)?.get(sourceId)?.local ?? fresh.get(kind)?.get(sourceId);
  const self = {
    lookup: mapped,
    persisted: (kind: Kind, sourceId: number) => known.get(kind)?.get(sourceId),
    forget(kind: Kind, sourceId: number) {
      run(db, 'DELETE FROM import_id_map WHERE source = ? AND workspace_id = ? AND kind = ? AND source_id = ?', SOURCE, workspaceId, kind, sourceId);
      known.get(kind)?.delete(sourceId);
    },
    allocate(kind: Kind, sourceIds: number[]) {
      const table = TABLES[kind];
      const pending: number[] = [];
      for (const id of sourceIds) {
        if (mapped(kind, id) !== undefined) continue;
        if (Number.isSafeInteger(id) && id > 0 && !taken(table, id)) reserve(kind, id, id);
        else pending.push(id);
      }
      for (const id of pending) {
        if (mapped(kind, id) !== undefined) continue;
        let max = maxes.get(table) ?? 0;
        max = Math.max(max, one<{ m: number }>(db, 'SELECT coalesce(max(id), 0) AS m FROM ' + table)!.m);
        let next = max + 1;
        while (taken(table, next)) next++;
        reserve(kind, id, next);
      }
    },
    // The local id to write a row under, called in the transaction that writes it. People post while an
    // import runs, so an id set aside for a new row earlier can be taken by now; it then gets another.
    claim(kind: Kind, sourceId: number): number {
      const local = mapped(kind, sourceId)!;
      if (!self.isNew(kind, sourceId) || !one(db, 'SELECT 1 FROM ' + TABLES[kind] + ' WHERE id = ?', local)) return local;
      bucket(fresh, kind).delete(sourceId);
      self.allocate(kind, [sourceId]);
      return mapped(kind, sourceId)!;
    },
    // Forgets the ids set aside for rows that were never written.
    dropUnwritten() {
      fresh.clear();
    },
    assign(kind: Kind, sourceId: number, local: number) {
      bucket(fresh, kind).set(sourceId, local);
    },
    persist(kind: Kind, sourceId: number, created = false) {
      if (known.get(kind)?.has(sourceId)) return;
      const local = fresh.get(kind)?.get(sourceId);
      if (local === undefined) throw new Error('No local id allocated for ' + kind + ' ' + sourceId);
      run(db, 'INSERT INTO import_id_map (source, workspace_id, kind, source_id, local_id, created, exporter) VALUES (?, ?, ?, ?, ?, ?, ?)',
        SOURCE, workspaceId, kind, sourceId, local, bool(created), exporter);
      bucket(known, kind).set(sourceId, { local, created });
      fresh.get(kind)!.delete(sourceId);
    },
    isNew: (kind: Kind, sourceId: number) => !known.get(kind)?.has(sourceId),
    // The local id of a post written here that the sync sent to Twist. Twist's copy can have another
    // author and their name in the text, and a poll only as text, so it never replaces the post.
    writtenHere: (kind: PostKind, sourceId: number) => {
      const k = known.get(kind)?.get(sourceId);
      return k && isLocalOrigin(k.origin) ? k.local : undefined;
    },
    // Rows that came from Twist; one written here and sent there by the sync isn't one of them.
    importedIn: (kind: Kind, sql: string, ...params: (number | string)[]) =>
      all<{ id: number }>(db, 'SELECT x.id FROM ' + TABLES[kind] + ' x WHERE ' + sql + ' AND ' + fromTwist(kind),
        ...params, SOURCE, workspaceId).map((r) => r.id),
  };
  return self;
}

const fromTwist = (kind: Kind) =>
  "EXISTS (SELECT 1 FROM import_id_map m WHERE m.source = ? AND m.workspace_id = ? AND m.kind = '" + kind + "' AND m.local_id = x.id AND coalesce(m.origin, 'twist') NOT IN " + LOCAL_ORIGIN_SQL + ')';

function upsertSql(table: string, cols: string[], isNew: boolean, keep: string[] = [], extra = '') {
  const insert = 'INSERT INTO ' + table + ' (' + cols.join(', ') + ') VALUES (' + cols.map(() => '?').join(', ') + ')';
  if (isNew) return insert;
  const sets = cols.filter((c) => c !== 'id' && !keep.includes(c)).map((c) => c + ' = excluded.' + c);
  return insert + ' ON CONFLICT(id) DO UPDATE SET ' + [...sets, ...(extra ? [extra] : [])].join(', ');
}

export async function loadTwistDump(db: DB, opts: LoadOptions): Promise<LoadResult> {
  const dir = opts.dumpDir;
  const p = (...s: string[]) => path.join(dir, ...s);
  const progress = (step: string, done: number, total: number) => opts.onProgress?.({ step, done, total });
  const required = async <T>(name: string) => {
    const v = await readJson<T>(p(name));
    if (v === undefined) throw new Error('Not a complete Twist export: ' + name + ' is missing');
    return v;
  };

  const manifest = await required<Row>('manifest.json');
  const dmOnly = manifest.scope === 'conversations';
  const ws = await required<Row>('workspace.json');
  const twistUsers = dmOnly ? [] : await required<Row[]>('users.json');
  const twistGroups = dmOnly ? [] : await required<Row[]>('groups.json');
  const exported = dmOnly ? (await readJson<Row[]>(p('channels.json'))) ?? [] : await required<Row[]>('channels.json');
  const listedConversations = await required<Row[]>('conversations.json');
  const inbox = await required<Row>('inbox.json');
  const exporterSourceId = typeof manifest.exportedByUserId === 'number' ? manifest.exportedByUserId : typeof inbox.userId === 'number' ? inbox.userId : null;
  // A member's own export only counts for private channels Twist lists that member in.
  const sourceChannels = dmOnly ? exported.filter((c) => c.public === false && ids(c.user_ids).includes(exporterSourceId ?? -1)) : exported;
  const channels = dmOnly ? [] : sourceChannels;
  const fileIndex = (await readJson<Record<string, Row>>(p('files', 'index.json'))) ?? {};

  const incomplete: string[] = [];
  if (manifest.status === 'running') incomplete.push('the export did not finish');
  for (const [name, s] of Object.entries((manifest.steps ?? {}) as Record<string, Row>)) {
    // The threads, conversations and messages behind a partial step are reported below.
    const listed = s.status === 'partial' && Object.keys(manifest.incomplete?.[name] ?? {}).length > 0;
    if (name !== 'files' && s.status !== 'done' && !listed) incomplete.push('export step ' + name + ' is ' + s.status);
  }
  const flagged = (unit: string) => new Set(Object.keys(manifest.incomplete?.[unit] ?? {}).map(Number));
  const badThreadLists = flagged('threads');
  const badComments = flagged('comments');
  const badMessages = flagged('messages');
  const unread = { comments: new Set(badComments), messages: new Set(badMessages) };
  const units: Unit[] = [];
  const check = (unit: Unit, id: number) => {
    units.push(unit);
    if (unit.missing) unread[unit.kind].delete(id);
  };

  const threadsById = new Map<number, Row>();
  for (const ch of sourceChannels) {
    const list = await readJson<Row[]>(p('threads', ch.id + '.json'));
    if (!list) badThreadLists.add(ch.id);
    for (const t of list ?? []) {
      const prev = threadsById.get(t.id);
      if (!prev || (prev.deleted && !t.deleted) || (!!prev.deleted === !!t.deleted && (t.last_updated_ts ?? 0) >= (prev.last_updated_ts ?? 0))) {
        threadsById.set(t.id, { ...t, channel_id: t.channel_id ?? ch.id });
      }
    }
  }
  const channelIds = new Set(sourceChannels.map((c) => c.id as number));
  // An export that updates an earlier one keeps the rows Twist no longer lists. Those older than what
  // it lists now weren't necessarily deleted, so they count as still there.
  const keptThreads = new Set<number>();
  const keptConversations = new Set<number>();
  const oldestListed = (list: Row[], key: string) =>
    list.filter((r) => !r.deleted && !r.unlisted).reduce((least, r) => Math.min(least, ts(r[key]) ?? Infinity), Infinity);
  const keepOlder = (r: Row, oldest: number, key: string, kept: Set<number>): Row => {
    if (!r.deleted || !r.unlisted || (ts(r[key]) ?? 0) >= oldest) return r;
    kept.add(r.id);
    return { ...r, deleted: false };
  };
  const listedThreads = [...threadsById.values()].filter((t) => channelIds.has(t.channel_id));
  const oldestThread = new Map(sourceChannels.map((c) => [c.id as number, oldestListed(listedThreads.filter((t) => t.channel_id === c.id), 'last_updated_ts')]));
  const allThreads = listedThreads.map((t) => keepOlder(t, oldestThread.get(t.channel_id)!, 'last_updated_ts', keptThreads));
  const liveThreads = allThreads.filter((t) => !t.deleted);
  const commentsByThread = new Map<number, Row[]>();
  let skippedComments = 0;
  for (const t of liveThreads) {
    const list = await readJson<Row[]>(p('comments', t.id + '.json'));
    if (!list) {
      badComments.add(t.id);
      unread.comments.add(t.id);
      check(commentUnit(t, []), t.id);
      continue;
    }
    const own = list.filter((c) => c.thread_id === undefined || c.thread_id === t.id);
    skippedComments += list.length - own.length;
    const indexes = new Set(own.map((c) => c.obj_index));
    if (indexes.size !== own.length) throw new Error('Thread ' + t.id + ' has duplicate comment positions in the export');
    if (own.length !== t.comment_count) badComments.add(t.id);
    check(commentUnit(t, own), t.id);
    commentsByThread.set(t.id, own);
  }
  const oldestConversation = oldestListed(listedConversations, 'last_active_ts');
  const conversations = listedConversations.map((c) => keepOlder(c, oldestConversation, 'last_active_ts', keptConversations));
  const liveConvs = conversations.filter((c) => !c.deleted);
  const messagesByConv = new Map<number, Row[]>();
  let skippedMessages = 0;
  for (const c of liveConvs) {
    const list = await readJson<Row[]>(p('messages', c.id + '.json'));
    if (!list) {
      badMessages.add(c.id);
      unread.messages.add(c.id);
      check(messageUnit(c, []), c.id);
      continue;
    }
    const own = list.filter((m) => m.conversation_id === undefined || m.conversation_id === c.id);
    skippedMessages += list.length - own.length;
    const indexes = new Set(own.map((m) => m.obj_index));
    if (indexes.size !== own.length) throw new Error('Conversation ' + c.id + ' has duplicate message positions in the export');
    for (let i = 0; i <= (c.last_obj_index ?? -1); i++) {
      if (!indexes.has(i)) {
        badMessages.add(c.id);
        break;
      }
    }
    check(messageUnit(c, own), c.id);
    messagesByConv.set(c.id, own);
  }
  if (badThreadLists.size) incomplete.push(badThreadLists.size + ' channels have incomplete thread lists');
  // badComments and badMessages also hold any mismatch, which stops deletions below; only posts that
  // are missing, or that Twist never finished listing, make the import incomplete.
  if (unread.comments.size) incomplete.push(unread.comments.size + ' threads have incomplete comments');
  if (unread.messages.size) incomplete.push(unread.messages.size + ' conversations have incomplete messages');
  const missing = shortageOf(units);
  const shortage = shortageText(missing);
  if (shortage) incomplete.push(shortage);

  // Posts from this moment on aren't in the export because it's older than they are, so nothing they're
  // in was deleted in Twist. It's when the export began or, if it doesn't say, just after its newest post.
  const startedAt = Date.parse(manifest.startedAt) / 1000;
  const newestPost = [threadsById.values(), ...commentsByThread.values(), ...messagesByConv.values()]
    .reduce((max, rows) => [...rows].reduce((m, r) => Math.max(m, ts(r.posted_ts) ?? -Infinity), max), -Infinity);
  const exportedAt = Number.isFinite(startedAt) ? Math.floor(startedAt) : newestPost + 1;
  const undated = { threads: new Set<number>(), conversations: new Set<number>() };
  const predatesExport = (lastPost: number, entity: keyof typeof undated, id: number) => {
    if (Number.isFinite(exportedAt)) return lastPost < exportedAt;
    undated[entity].add(id);
    return false;
  };

  const t0 = now();
  const ownWorkspace = opts.workspaceId === undefined || opts.workspaceId === 'new';
  let wsId: number;
  if (!ownWorkspace) {
    wsId = opts.workspaceId as number;
    if (!one(db, 'SELECT 1 FROM workspaces WHERE id = ?', wsId)) throw new Error('No workspace ' + wsId);
  } else {
    const previous = all<{ w: number }>(db,
      "SELECT m.workspace_id AS w FROM import_id_map m JOIN workspaces x ON x.id = m.workspace_id WHERE m.source = ? AND m.kind = 'workspace' AND m.source_id = ? AND m.created = 1",
      SOURCE, ws.id);
    if (previous.length > 1) throw new Error('This Twist workspace was imported into workspaces ' + previous.map((r) => r.w).join(', ') + '; pass the one to update');
    wsId = previous[0]?.w ?? (one(db, 'SELECT 1 FROM workspaces WHERE id = ?', ws.id)
      ? one<{ m: number }>(db, 'SELECT coalesce(max(id), 0) + 1 AS m FROM workspaces')!.m
      : ws.id);
  }
  assertTwistSyncOff(db, wsId);
  if (dmOnly && !one(db, "SELECT 1 FROM import_id_map WHERE source = ? AND workspace_id = ? AND kind = 'workspace' AND source_id = ?", SOURCE, wsId, ws.id)) {
    throw new Error('Import the Twist workspace into this workspace before importing conversations');
  }
  const idmap = createIdMap(db, wsId, exporterSourceId);
  idmap.assign('workspace', ws.id, wsId);
  if (opts.memberId !== undefined && (!dmOnly || exporterSourceId === null || idmap.lookup('user', exporterSourceId) !== opts.memberId || !workspaceRole(db, wsId, opts.memberId))) {
    throw new Error('This Twist export belongs to a different person than your account');
  }
  // Called in each transaction a member's import writes in: an admin can remove them while it runs.
  const assertStillMember = () => {
    if (opts.memberId !== undefined && !workspaceRole(db, wsId, opts.memberId)) throw new Error('You are no longer in this workspace, so the import stopped');
  };
  tx(db, () => {
    assertStillMember();
    if (ownWorkspace) {
      run(db, 'INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name',
        wsId, ws.name ?? 'Workspace', ts(ws.created_ts) ?? t0);
    }
    idmap.persist('workspace', ws.id, ownWorkspace);
  });

  const files = new Map<string, FileRow>();
  const urls = Object.keys(fileIndex);
  let fileDone = 0;
  for (const url of urls) {
    const entry = fileIndex[url]!;
    const id = 'tw' + createHash('sha256').update(wsId + ' ' + url).digest('base64url').slice(0, 22);
    let row = claimFile(db, id);
    if (!row) {
      const src = p(entry.path);
      const data = await readFile(src);
      checkQuota(db, opts.quotaBytes ?? null, wsId, data.length);
      const rel = fileRelPath(wsId, id);
      const abs = path.join(opts.dataDir, rel);
      await mkdir(path.dirname(abs), { recursive: true });
      const staged = path.join(path.dirname(abs), `.${id}.${randomBytes(8).toString('hex')}.part`);
      await copyFile(src, staged, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      const img = imageInfo(data);
      const fresh: FileRow = {
        id,
        workspace_id: wsId,
        uploader: null,
        file_name: safeFileName(entry.fileName || guessName(url)),
        mime: storedMime(String(entry.mime ?? ''), img, data),
        size: data.length,
        sha256: createHash('sha256').update(data).digest('hex'),
        width: img?.width ?? null,
        height: img?.height ?? null,
        created_at: t0,
        path: rel,
      };
      let published = false;
      try {
        row = tx(db, () => {
          const committed = claimFile(db, id);
          if (committed) return committed;
          checkQuota(db, opts.quotaBytes ?? null, wsId, fresh.size);
          renameSync(staged, abs);
          published = true;
          run(db,
            'INSERT INTO files (id, workspace_id, uploader, file_name, mime, size, sha256, width, height, created_at, path) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            fresh.id, fresh.workspace_id, fresh.uploader, fresh.file_name, fresh.mime, fresh.size, fresh.sha256, fresh.width, fresh.height, fresh.created_at, fresh.path);
          return fresh;
        });
      } catch (err) {
        if (published) await rm(abs, { force: true });
        throw err;
      } finally {
        if (!published) await rm(staged, { force: true });
      }
    }
    files.set(url, row);
    progress('files', ++fileDone, urls.length);
  }
  const avatarFile = (urlsMap: unknown) => {
    if (!urlsMap || typeof urlsMap !== 'object') return null;
    const m = urlsMap as Record<string, string>;
    for (const size of ['s640', 's195', 's60', 's35']) {
      const f = m[size] ? files.get(m[size]) : undefined;
      if (f) return f.id;
    }
    return null;
  };

  const counts = {} as Record<Entity, EntityCounts>;
  const tally = (e: Entity, source: number) => (counts[e] = { source, applied: 0, deleted: 0, skipped: 0, total: 0 });
  for (const e of ['users', 'groups', 'channels'] as const) tally(e, e === 'users' ? twistUsers.length : e === 'groups' ? twistGroups.length : sourceChannels.length);
  tally('threads', allThreads.length);
  tally('comments', [...commentsByThread.values()].reduce((n, l) => n + l.length, 0) + skippedComments);
  tally('conversations', conversations.length);
  tally('messages', [...messagesByConv.values()].reduce((n, l) => n + l.length, 0) + skippedMessages);
  counts.comments.skipped = skippedComments;
  counts.messages.skipped = skippedMessages;

  // A member list older than the one the last import or sync's member check went by doesn't change who is in
  // the team: people joined and left since. A rerun of an export reads the list again, so it has its own date.
  const usersRead = Date.parse(manifest.steps?.users?.startedAt) / 1000;
  const membersAt = Math.min(Number.isFinite(usersRead) ? Math.floor(usersRead) : exportedAt, t0);
  const membersKnownAt = one<{ at: number }>(db,
    `SELECT max(coalesce((SELECT remote_updated_at FROM import_id_map WHERE source = ?1 AND workspace_id = ?2 AND kind = 'workspace' AND source_id = ?3), 0),
       coalesce((SELECT members_checked_at FROM twist_sync WHERE workspace_id = ?2 AND twist_workspace_id = ?3), 0)) AS at`, SOURCE, wsId, ws.id)!.at;
  const oldMembers = membersAt < membersKnownAt;
  let stayed = 0;
  const createdUsers = new Set<number>();
  let unlinkedUsers = 0;
  const released: { userId: number; paused: number[]; hashes: string[] }[] = [];
  tx(db, () => {
    const takenOut: number[] = [];
    const keep = bool(oldMembers);
    const setStatus = `twist_status = CASE WHEN ${keep} THEN twist_status ELSE excluded.twist_status END`;
    for (const u of twistUsers) {
      // The dump's email is only a claim: whoever runs the import chose it. A new placeholder gets
      // an address scoped to this workspace, and the real one binds once the person proves it.
      const email = normEmail(u.email);
      const placeholderEmail = twistPlaceholderEmail(u.id, wsId);
      const name = String(u.name || u.short_name || email || placeholderEmail).trim();
      const shortName = String(u.short_name || u.first_name || name.split(/\s+/)[0] || name);
      const prior = idmap.persisted('user', u.id);
      let local = prior && one<Row>(db, 'SELECT id, password_hash FROM users WHERE id = ?', prior.local) ? prior.local : undefined;
      let created = !!prior?.created && local !== undefined;
      if (local === undefined) {
        const match = email ? one<{ id: number; pending: number }>(db, 'SELECT id, pending FROM users WHERE lower(trim(email)) = ?', email) : undefined;
        // A placeholder belongs to the workspace that made it: one in another workspace is another
        // tenant's person (or an attacker's poisoned copy), so only an unattached one is reused.
        // An account already in use receives only a current member's history: whoever made it with a
        // former member's address may be someone else, so that person stays a separate placeholder.
        const linkable = match && (match.pending || u.removed === false) && (opts.linkExistingUsers ||
          !!one(db, 'SELECT 1 FROM workspace_users WHERE workspace_id = ? AND user_id = ?', wsId, match.id) ||
          (match.pending && !one(db, 'SELECT 1 FROM workspace_users WHERE user_id = ?', match.id)));
        const own = match && linkable ? undefined : ownPlaceholder(db, wsId, placeholderEmail, email);
        if (match && linkable) {
          local = match.id;
        } else if (own) {
          local = own;
        } else if (match) {
          unlinkedUsers++;
        }
        if (local !== undefined) {
          idmap.assign('user', u.id, local);
          if (prior) idmap.forget('user', u.id);
        }
      }
      if (local === undefined) {
        idmap.allocate('user', [u.id]);
        local = idmap.lookup('user', u.id)!;
        if (prior) idmap.forget('user', u.id);
        run(db,
          'INSERT INTO users (id, email, claim_email, name, short_name, password_hash, timezone, profession, bot, pending, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, 1, ?)',
          local, placeholderEmail, email || null, name, shortName, u.timezone || 'UTC', u.profession || '', bool(u.bot), t0);
        created = true;
      }
      if (!prior || prior.local !== local) idmap.persist('user', u.id, created);
      counts.users.applied++;
      const role: Role = ROLES.has(u.user_type) ? u.user_type : 'USER';
      if (created) {
        createdUsers.add(local);
        const current = one<Row>(db, 'SELECT password_hash FROM users WHERE id = ?', local)!;
        if (current.password_hash == null) {
          run(db, 'UPDATE users SET name = ?, short_name = ?, timezone = ?, profession = ?, bot = ?, avatar_file_id = coalesce(?, avatar_file_id) WHERE id = ?',
            name, shortName, u.timezone || 'UTC', u.profession || '', bool(u.bot), avatarFile(u.avatar_urls), local);
        }
        const removed = bool(u.removed && !isLastAdmin(db, wsId, local));
        const isIn = () => !!one(db, 'SELECT 1 FROM workspace_users WHERE workspace_id = ? AND user_id = ? AND removed = 0', wsId, local!);
        const wasIn = isIn();
        // Whoever has joined keeps their role, and so does anyone whose role was set here. A removal
        // made here stands, and so does an admin's invite that brought someone back. Someone who
        // joined and was then taken out comes back only by such an invite, whatever this dump lists.
        run(db,
          'INSERT INTO workspace_users (workspace_id, user_id, role, joined_at, removed, twist_status) VALUES (?, ?, ?, ?, ?, ?) ' +
            'ON CONFLICT(workspace_id, user_id) DO UPDATE SET role = CASE WHEN role_here = 1 OR (SELECT pending FROM users WHERE id = user_id) = 0 THEN role ELSE excluded.role END, ' +
            `removed = CASE WHEN ${keep} OR removed_here = 1 OR returned_here = 1 THEN removed WHEN (SELECT pending FROM users WHERE id = user_id) = 0 THEN max(removed, excluded.removed) ELSE excluded.removed END, ${setStatus}`,
          wsId, local, role, t0, removed, twistStatus(u.removed));
        if (wasIn && !isIn()) takenOut.push(local);
        if (wasIn && oldMembers && removed && one(db, 'SELECT 1 FROM workspace_users WHERE workspace_id = ? AND user_id = ? AND returned_here = 0', wsId, local)) stayed++;
      } else {
        run(db,
          'INSERT INTO workspace_users (workspace_id, user_id, role, joined_at, removed, twist_status) VALUES (?, ?, ?, ?, ?, ?) ' +
            'ON CONFLICT(workspace_id, user_id) DO UPDATE SET ' + setStatus,
          wsId, local, role, t0, bool(u.removed), twistStatus(u.removed));
      }
    }
    recordDecision(db, wsId, takenOut, 'removed');
    for (const uid of takenOut) released.push({ userId: uid, ...releaseDepartingMember(db, wsId, uid) });
    // Someone Twist listed before and doesn't now: nothing says they're still in the team, unless the
    // export couldn't read all of the current members. Exports from before that was recorded count
    // only when they read the whole list.
    if (!dmOnly && !oldMembers && (manifest.steps?.users?.currentComplete ?? (manifest.steps?.users?.status ?? 'done') === 'done')) {
      run(db,
        `UPDATE workspace_users SET twist_status = NULL WHERE workspace_id = ? AND twist_status = 'current'
           AND user_id IN (SELECT local_id FROM import_id_map WHERE source = ? AND workspace_id = ? AND kind = 'user'
             AND source_id NOT IN (SELECT value FROM json_each(?)))`,
        wsId, SOURCE, wsId, JSON.stringify(twistUsers.map((u) => u.id)));
    }
    if (!dmOnly && !oldMembers && Number.isFinite(membersAt)) {
      run(db, "UPDATE import_id_map SET remote_updated_at = ? WHERE source = ? AND workspace_id = ? AND kind = 'workspace' AND source_id = ?", membersAt, SOURCE, wsId, ws.id);
    }
    if (ownWorkspace) {
      run(db, 'UPDATE workspaces SET creator = coalesce(?, creator), avatar_file_id = coalesce(?, avatar_file_id) WHERE id = ?',
        typeof ws.creator === 'number' ? idmap.lookup('user', ws.creator) ?? null : null, avatarFile(ws.avatar_urls), wsId);
    }
    const avatarUrls = [ws, ...twistUsers].flatMap((o) => (o.avatar_urls && typeof o.avatar_urls === 'object' ? Object.values(o.avatar_urls as Record<string, string>) : []));
    for (const url of new Set(avatarUrls)) {
      const f = files.get(url);
      if (f) run(db, "INSERT OR IGNORE INTO file_refs (file_id, target_type, target_id, created_at) VALUES (?, 'workspace', ?, ?)", f.id, wsId, t0);
    }
  });
  for (const r of released) opts.onReleased?.(r);
  if (stayed) {
    incomplete.push('the export\'s member list is older than the last import or member check, so ' + stayed + (stayed === 1 ? ' person' : ' people')
      + ' it lists as removed stayed in the workspace');
  }
  progress('users', twistUsers.length, twistUsers.length);

  const mapUser = (id: unknown) => (typeof id === 'number' ? idmap.lookup('user', id) ?? null : null);
  const mapUsers = (v: unknown) => [...new Set(ids(v).map((id) => idmap.lookup('user', id)).filter((x): x is number => x !== undefined))];
  const mapGroups = (v: unknown) => [...new Set(ids(v).map((id) => idmap.lookup('group', id)).filter((x): x is number => x !== undefined))];
  const exporterId = exporterSourceId === null ? undefined : idmap.lookup('user', exporterSourceId);
  const ownerId = typeof inbox.userId === 'number' ? idmap.lookup('user', inbox.userId) ?? null : null;

  idmap.allocate('group', twistGroups.map((g) => g.id));
  idmap.allocate('channel', channels.map((c) => c.id));
  // Why a private channel from a member's own import can't be added to: its posts would reach people
  // Twist doesn't list in it, or the member isn't in it here. Channels that are new here have no such
  // conflict: they get Twist's members and nobody else.
  const held = { readers: 0, notIn: 0, moved: 0, conversationReaders: 0, conversationNotIn: 0 };
  const holdReason = (c: Row): 'readers' | 'notIn' | null => {
    const here = idmap.persisted('channel', c.id);
    if (!here) return null;
    // Checked first: someone who can't see the channel isn't told who can.
    if (exporterId === undefined || !canSeeChannel(db, exporterId, here.local)) return 'notIn';
    const listed = new Set(mapUsers(c.user_ids));
    return one(db, 'SELECT 1 FROM channels WHERE id = ? AND public = 1', here.local)
      || visibleUserIdsForChannel(db, here.local).some((uid) => !listed.has(uid)) ? 'readers' : null;
  };
  const conversationHoldReason = (conv: Row): 'readers' | 'notIn' | null => {
    const here = idmap.persisted('conversation', conv.id);
    if (!here) return null;
    if (exporterId === undefined || !canSeeConversation(db, exporterId, here.local)) return 'notIn';
    const listed = new Set(mapUsers(conv.user_ids));
    return visibleUserIdsForConversation(db, here.local).some((uid) => !listed.has(uid)) ? 'readers' : null;
  };
  const ownChannels = dmOnly ? sourceChannels.filter((c) => {
    const reason = holdReason(c);
    if (reason) held[reason]++;
    return !reason;
  }) : [];
  const writable = new Set((dmOnly ? ownChannels : channels).map((c) => c.id as number));
  const writableThreads = liveThreads.filter((t) => writable.has(t.channel_id));
  idmap.allocate('channel', ownChannels.map((c) => c.id));
  idmap.allocate('thread', writableThreads.map((t) => t.id));
  idmap.allocate('comment', writableThreads.flatMap((t) => (commentsByThread.get(t.id) ?? []).map((c) => c.id)));
  const ownConversation = (conv: Row) => ids(conv.user_ids).includes(exporterSourceId ?? -1);
  const writableConvs = dmOnly ? liveConvs.filter((c) => ownConversation(c) && !conversationHoldReason(c)) : liveConvs;
  idmap.allocate('conversation', writableConvs.map((c) => c.id));
  idmap.allocate('message', writableConvs.flatMap((c) => (messagesByConv.get(c.id) ?? []).map((m) => m.id)));

  tx(db, () => {
    // Someone an admin brought back starts without their old groups and channels, whatever Twist still
    // lists, so an import neither adds them to one nor takes them out.
    const returned = all<{ id: number }>(db, 'SELECT user_id AS id FROM workspace_users WHERE workspace_id = ? AND returned_here = 1', wsId).map((r) => r.id);
    const listed = (users: unknown) => mapUsers(users).filter((id) => !returned.includes(id));
    for (const g of twistGroups) {
      const id = idmap.claim('group', g.id);
      run(db, upsertSql('groups', ['id', 'workspace_id', 'name', 'description', 'created_at'], idmap.isNew('group', g.id), ['created_at']),
        id, wsId, g.name ?? '', g.description ?? '', t0);
      idmap.persist('group', g.id);
      run(db, 'DELETE FROM group_members WHERE group_id = ? AND user_id NOT IN (SELECT value FROM json_each(?))', id, JSON.stringify(returned));
      for (const uid of listed(g.user_ids)) run(db, 'INSERT INTO group_members (group_id, user_id) VALUES (?, ?)', id, uid);
      counts.groups.applied++;
    }
    for (const c of channels) {
      const id = idmap.claim('channel', c.id);
      const wasPublic = one<{ public: number }>(db, 'SELECT public FROM channels WHERE id = ?', id)?.public === 1;
      run(db,
        upsertSql('channels', ['id', 'workspace_id', 'name', 'description', 'creator', 'public', 'archived', 'color', 'icon', 'created_at',
          'default_recipients', 'default_groups', 'use_default_recipients'], idmap.isNew('channel', c.id), ['created_at']),
        id, wsId, c.name ?? '', c.description ?? '', mapUser(c.creator), bool(c.public), bool(c.archived),
        typeof c.color === 'number' ? c.color : null, typeof c.icon === 'number' ? c.icon : null, ts(c.created_ts) ?? t0,
        JSON.stringify(mapUsers(c.default_recipients)), JSON.stringify(mapGroups(c.default_groups)), bool(c.use_default_recipients));
      idmap.persist('channel', c.id);
      const members = listed(c.user_ids);
      // Being in a public channel is no sign they may read it once it's private: only Twist's list is.
      const inTwist = mapUsers(c.user_ids);
      // Whoever stayed on that ground leaves once Twist takes them out; anyone added here since stays.
      const onTwistsWord = all<{ id: number }>(db, 'SELECT user_id AS id FROM channel_members WHERE channel_id = ? AND twist_listed = 1', id).map((r) => r.id);
      const stay = bool(c.public) ? returned : returned.filter((uid) => inTwist.includes(uid) || !(wasPublic || onTwistsWord.includes(uid)));
      run(db, 'DELETE FROM channel_members WHERE channel_id = ? AND user_id NOT IN (SELECT value FROM json_each(?))', id, JSON.stringify([...members, ...stay]));
      if (wasPublic && !bool(c.public)) {
        run(db, 'UPDATE channel_members SET twist_listed = 1 WHERE channel_id = ? AND user_id IN (SELECT value FROM json_each(?))', id, JSON.stringify(stay));
      }
      for (const uid of members) {
        run(db, 'INSERT OR IGNORE INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, ?)', id, uid, ts(c.created_ts) ?? t0);
      }
      if (ownerId != null && members.includes(ownerId)) {
        run(db, 'UPDATE channel_members SET favorited = ? WHERE channel_id = ? AND user_id = ?', bool(c.is_favorited), id, ownerId);
      }
      counts.channels.applied++;
    }
    if (ownWorkspace && typeof ws.default_channel === 'number') {
      const dc = idmap.lookup('channel', ws.default_channel);
      if (dc !== undefined) run(db, 'UPDATE workspaces SET default_channel_id = ? WHERE id = ?', dc, wsId);
    }
  });
  progress('channels', channels.length, channels.length);

  // Ids of rows not written yet that the post being written points at. If one ends up under another id,
  // or isn't written at all, relink corrects the post at the end.
  let unwritten: { kind: Kind; sourceId: number; local: number }[] = [];
  const written: { kind: PostKind; sourceId: number; post: Row; links: typeof unwritten }[] = [];
  const ctx: RewriteContext = {
    lookup: (kind, sourceId) => {
      if (kind === 'workspace') return sourceId === ws.id ? wsId : undefined;
      const local = idmap.lookup(kind, sourceId);
      if (local !== undefined && idmap.isNew(kind, sourceId)) unwritten.push({ kind, sourceId, local });
      return local;
    },
    threadChannels: new Map(allThreads.map((t) => [t.id as number, t.channel_id as number])),
    localChannelOf: (localThreadId) => one<{ c: number }>(db, 'SELECT channel_id AS c FROM threads WHERE id = ? AND workspace_id = ?', localThreadId, wsId)?.c,
    sourceWorkspaceId: ws.id,
    workspaceId: wsId,
    publicUrl: opts.publicUrl.replace(/\/+$/, ''),
  };
  const stats: AttachmentStats = { local: 0, remote: 0, links: 0 };

  const systemAndMask = (sm: Row | null | undefined) => {
    if (!sm || typeof sm !== 'object') return { system: null, mask: null };
    if (sm.mask_type || sm.type === 'USER_MASK') {
      return { system: null, mask: JSON.stringify(withStoredPicture(db, wsId, { name: sm.poster ?? sm.initiator_name ?? '', avatarUrl: httpUrl(sm.avatar_url) })) };
    }
    return { system: normalizeTwistSystem(sm, ctx.lookup), mask: null };
  };
  const attach = (type: PostKind, targetId: number, list: unknown, into = stats) => {
    const mapped = mapAttachments(list, files, into, ctx) as { fileId?: string }[];
    const fileIds = [...new Set(mapped.map((a) => a.fileId).filter((x): x is string => !!x))];
    run(db, 'DELETE FROM file_refs WHERE target_type = ? AND target_id = ? AND file_id NOT IN (SELECT value FROM json_each(?))', type, targetId, JSON.stringify(fileIds));
    for (const f of fileIds) {
      run(db, 'INSERT OR IGNORE INTO file_refs (file_id, target_type, target_id, created_at) VALUES (?, ?, ?, ?)', f, type, targetId, t0);
    }
    keepMaskPicture(db, wsId, type, targetId);
    return JSON.stringify(mapped);
  };
  const baseline = (kind: PostKind, sourceId: number, localId: number) =>
    run(db, 'UPDATE import_id_map SET local_hash = ? WHERE source = ? AND workspace_id = ? AND kind = ? AND source_id = ?',
      localHash(one(db, 'SELECT * FROM ' + TABLES[kind] + ' WHERE id = ?', localId)!), SOURCE, wsId, kind, sourceId);
  const wrote = (kind: PostKind, post: Row, localId: number) => {
    baseline(kind, post.id, localId);
    if (unwritten.length) written.push({ kind, sourceId: post.id, post, links: unwritten });
    unwritten = [];
  };
  const relink = () => {
    idmap.dropUnwritten();
    for (const w of written) {
      if (w.links.every((l) => idmap.lookup(l.kind, l.sourceId) === l.local)) continue;
      const id = idmap.lookup(w.kind, w.sourceId)!;
      const row = one<Row>(db, 'SELECT * FROM ' + TABLES[w.kind] + ' WHERE id = ?', id);
      const imported = one<{ h: string }>(db, 'SELECT local_hash AS h FROM import_id_map WHERE source = ? AND workspace_id = ? AND kind = ? AND source_id = ?', SOURCE, wsId, w.kind, w.sourceId);
      // Someone changed it since: their text stays.
      if (!row || localHash(row) !== imported?.h) continue;
      run(db, 'UPDATE ' + TABLES[w.kind] + ' SET content = ?, system_message = ?, attachments = ? WHERE id = ?',
        rewriteContent(w.post.content ?? '', ctx), systemAndMask(w.post.system_message).system,
        attach(w.kind, id, w.post.attachments, { local: 0, remote: 0, links: 0 }), id);
      baseline(w.kind, w.sourceId, id);
    }
  };
  // Where a post goes among its siblings. One that's here keeps its position; a new one takes Twist's,
  // or goes at the end when a post written here has that.
  const positionsIn = (table: 'comments' | 'conversation_messages', parent: 'thread_id' | 'conversation_id', parentId: number) => {
    const here = new Map(all<{ id: number; i: number }>(db, 'SELECT id, obj_index AS i FROM ' + table + ' WHERE ' + parent + ' = ?', parentId).map((r) => [r.id, r.i]));
    const taken = new Set(here.values());
    let last = [...taken].reduce((a, b) => Math.max(a, b), -1);
    return (localId: number | undefined, wanted: number) => {
      const stored = localId === undefined ? undefined : here.get(localId);
      if (stored !== undefined) return stored;
      const position = taken.has(wanted) ? last + 1 : wanted;
      taken.add(position);
      last = Math.max(last, position);
      return position;
    };
  };
  // Whether anything in a thread or conversation was written here rather than in Twist.
  const writtenHere = (kind: 'comment' | 'message', parentId: number) => !!one(db,
    'SELECT 1 FROM ' + TABLES[kind] + ' x WHERE x.' + (kind === 'comment' ? 'thread_id' : 'conversation_id') + ' = ? AND x.deleted = 0 AND NOT ' + fromTwist(kind), parentId, SOURCE, wsId);
  // The newest post Twist had in it. Replies written here say nothing about where Twist lists it.
  const lastInTwist = (kind: 'comment' | 'message', parentId: number) => one<{ at: number | null }>(db,
    'SELECT max(x.posted_at) AS at FROM ' + TABLES[kind] + ' x WHERE x.' + (kind === 'comment' ? 'thread_id' : 'conversation_id') + ' = ? AND ' + fromTwist(kind), parentId, SOURCE, wsId)!.at ?? 0;
  // Posts missing from a complete listing were deleted in Twist, unless they're older than all it returned.
  const removeMissing = (kind: 'comment' | 'message', parent: 'thread_id' | 'conversation_id', parentId: number, listed: Row[], entity: 'comments' | 'messages') => {
    const present = new Set(listed.map((r) => idmap.lookup(kind, r.id)!));
    const oldest = listed.reduce((a, r) => Math.min(a, ts(r.posted_ts) ?? Infinity), Infinity);
    // A unit that lists a post dates the export, so this only runs with exportedAt known.
    for (const gone of idmap.importedIn(kind, 'x.' + parent + ' = ? AND x.deleted = 0 AND x.posted_at >= ? AND x.posted_at < ?', parentId, oldest, exportedAt)) {
      if (present.has(gone)) continue;
      run(db, 'UPDATE ' + TABLES[kind] + ' SET deleted = 1 WHERE id = ?', gone);
      counts[entity].deleted++;
    }
  };
  const setReactions = (type: string, targetId: number, map: unknown, at: number) => {
    run(db, 'DELETE FROM reactions WHERE target_type = ? AND target_id = ?', type, targetId);
    if (!map || typeof map !== 'object') return;
    for (const [emoji, users] of Object.entries(map as Record<string, unknown>)) {
      for (const uid of mapUsers(users)) {
        run(db, 'INSERT OR IGNORE INTO reactions (target_type, target_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?, ?)', type, targetId, uid, emoji, at);
      }
    }
  };
  const syncMentions = (type: string, targetId: number, users: unknown, at: number) => {
    const wanted = mapUsers(users);
    run(db, 'DELETE FROM mentions WHERE target_type = ? AND target_id = ? AND user_id NOT IN (SELECT value FROM json_each(?))', type, targetId, JSON.stringify(wanted));
    for (const uid of wanted) {
      if (one(db, 'SELECT 1 FROM mentions WHERE target_type = ? AND target_id = ? AND user_id = ?', type, targetId, uid)) continue;
      run(db, 'INSERT INTO mentions (id, workspace_id, user_id, target_type, target_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        nextId(db, 'mentions'), wsId, uid, type, targetId, at);
    }
  };
  const lastPostIn = (threadId: number) => Math.max(one<{ at: number }>(db, 'SELECT posted_at AS at FROM threads WHERE id = ?', threadId)!.at, lastInTwist('comment', threadId));
  const tombstoneThread = (id: number) => {
    if (!predatesExport(lastPostIn(id), 'threads', id)) return;
    if (run(db, 'UPDATE threads SET deleted = 1 WHERE id = ? AND deleted = 0', id).changes) counts.threads.deleted++;
  };

  const writeThread = (t: Row, channelId: number) => {
    const ours = idmap.writtenHere('thread', t.id);
    if (ours !== undefined) {
      run(db, 'UPDATE threads SET channel_id = ?, pinned = ?, pinned_at = ?, closed = ? WHERE id = ?', channelId, bool(t.pinned), ts(t.pinned_ts), bool(t.closed), ours);
      counts.threads.applied++;
      return ours;
    }
    const id = idmap.claim('thread', t.id);
    const posted = ts(t.posted_ts) ?? t0;
    const { system, mask } = systemAndMask(t.system_message);
    run(db,
      upsertSql('threads', ['id', 'workspace_id', 'channel_id', 'creator', 'title', 'content', 'posted_at', 'last_updated_at', 'last_edited_at',
        'pinned', 'pinned_at', 'closed', 'deleted', 'system_message', 'mask', 'recipients', 'groups', 'actions'],
      idmap.isNew('thread', t.id), ['last_updated_at'], 'last_updated_at = max(threads.last_updated_at, excluded.last_updated_at)'),
      id, wsId, channelId, mapUser(t.creator), t.title ?? '', rewriteContent(t.content ?? '', ctx), posted,
      ts(t.last_updated_ts) ?? posted, ts(t.last_edited_ts), bool(t.pinned), ts(t.pinned_ts), bool(t.closed), 0,
      system, mask, JSON.stringify(mapUsers(t.recipients)), JSON.stringify(mapGroups(t.groups)), JSON.stringify(Array.isArray(t.actions) ? t.actions : []));
    idmap.persist('thread', t.id);
    counts.threads.applied++;
    run(db, 'UPDATE threads SET attachments = ? WHERE id = ?', attach('thread', id, t.attachments), id);
    wrote('thread', t, id);
    setReactions('thread', id, t.reactions, posted);
    syncMentions('thread', id, t.direct_mentions, posted);
    return id;
  };
  const writeComment = (cm: Row, t: Row, id: number, channelId: number, place: ReturnType<typeof positionsIn>) => {
    if (idmap.writtenHere('comment', cm.id) !== undefined) {
      counts.comments.applied++;
      return;
    }
    const cid = idmap.claim('comment', cm.id);
    const position = place(idmap.isNew('comment', cm.id) ? undefined : cid, (cm.obj_index ?? 0) + 1);
    const at = ts(cm.posted_ts) ?? ts(t.posted_ts) ?? t0;
    const sm = systemAndMask(cm.system_message);
    run(db,
      upsertSql('comments', ['id', 'thread_id', 'channel_id', 'workspace_id', 'creator', 'content', 'posted_at', 'last_edited_at', 'obj_index',
        'deleted', 'deleted_by', 'system_message', 'mask', 'recipients', 'groups'], idmap.isNew('comment', cm.id)),
      cid, id, channelId, wsId, mapUser(cm.creator), rewriteContent(cm.content ?? '', ctx), at, ts(cm.last_edited_ts),
      position, bool(cm.deleted), mapUser(cm.deleted_by), sm.system, sm.mask,
      JSON.stringify(mapUsers(cm.recipients)), JSON.stringify(mapGroups(cm.groups)));
    idmap.persist('comment', cm.id);
    run(db, "UPDATE import_id_map SET remote_index = ? WHERE source = ? AND workspace_id = ? AND kind = 'comment' AND source_id = ?", cm.obj_index ?? null, SOURCE, wsId, cm.id);
    counts.comments.applied++;
    run(db, 'UPDATE comments SET attachments = ? WHERE id = ?', attach('comment', cid, cm.attachments), cid);
    wrote('comment', cm, cid);
    setReactions('comment', cid, cm.deleted ? null : cm.reactions, at);
    syncMentions('comment', cid, cm.deleted ? [] : cm.direct_mentions, at);
  };
  const addParticipants = (id: number) =>
    run(db,
      'INSERT OR IGNORE INTO thread_participants (thread_id, user_id) ' +
        'SELECT ?, creator FROM threads WHERE id = ? AND creator IS NOT NULL ' +
        'UNION SELECT ?, creator FROM comments WHERE thread_id = ? AND deleted = 0 AND creator IS NOT NULL ' +
        "UNION SELECT ?, user_id FROM reactions WHERE target_type = 'thread' AND target_id = ? " +
        "UNION SELECT ?, user_id FROM reactions WHERE target_type = 'comment' AND target_id IN (SELECT id FROM comments WHERE thread_id = ? AND deleted = 0)",
      id, id, id, id, id, id, id, id);

  // Everyone else starts with the thread read; the exporter keeps their own Twist state.
  const writeReadState = (t: Row, id: number, readers: number[], agg: { last: number; at: number }) => {
    const posted = ts(t.posted_ts) ?? t0;
    const lastObj = agg.last;
    for (const uid of readers) {
      run(db, 'INSERT OR IGNORE INTO thread_user_state (thread_id, user_id, last_read_obj_index, updated_at) VALUES (?, ?, ?, ?)',
        id, uid, lastObj, ts(t.last_updated_ts) ?? posted);
    }
    if (ownerId != null) {
      const unread = unreadThreads.get(t.id);
      const read = unread === undefined ? lastObj : unread < 0 ? -1 : Math.min(unread, lastObj - 1);
      run(db,
        'INSERT INTO thread_user_state (thread_id, user_id, last_read_obj_index, in_inbox, done, starred, muted_until, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ' +
          'ON CONFLICT(thread_id, user_id) DO UPDATE SET last_read_obj_index = excluded.last_read_obj_index, in_inbox = excluded.in_inbox, ' +
          'done = excluded.done, starred = excluded.starred, muted_until = excluded.muted_until, updated_at = excluded.updated_at',
        id, ownerId, read, bool(t.in_inbox), bool(t.is_archived),
        bool(t.starred || t.is_saved), ts(t.muted_until_ts), Math.max(ts(t.last_updated_ts) ?? posted, agg.at));
      mergeBaseline(db, wsId, ownerId, 'thread', id, {
        read: read < 0 ? WHOLE_THREAD_UNREAD : read - 1, done: !!t.is_archived, starred: typeof t.starred === 'boolean' ? t.starred : !!t.is_saved, muted: ts(t.muted_until_ts),
      });
    }
  };

  const unreadThreads = new Map<number, number>((inbox.unreadThreads ?? []).map((u: Row) => [u.thread_id, u.obj_index]));
  const liveThreadLocal = new Set<number>();
  const byChannel = new Map<number, Row[]>();
  for (const t of allThreads) {
    const list = byChannel.get(t.channel_id) ?? [];
    list.push(t);
    byChannel.set(t.channel_id, list);
  }
  let threadDone = 0;
  for (const c of channels) {
    const list = byChannel.get(c.id) ?? [];
    const channelId = idmap.lookup('channel', c.id)!;
    tx(db, () => {
      const readers = visibleUserIdsForChannel(db, channelId).filter((uid) => uid !== ownerId);
      for (const t of list) {
        if (t.deleted) {
          const prior = idmap.persisted('thread', t.id);
          const inDoubt = t.unlisted && (missing.since !== null || badThreadLists.has(c.id));
          if (!prior) counts.threads.skipped++;
          else if (!inDoubt && idmap.writtenHere('thread', t.id) === undefined && !writtenHere('comment', prior.local)) tombstoneThread(prior.local);
          continue;
        }
        const id = writeThread(t, channelId);
        liveThreadLocal.add(id);
        run(db, 'UPDATE comments SET channel_id = ? WHERE thread_id = ? AND channel_id != ?', channelId, id, channelId);
        run(db, 'UPDATE runs SET channel_id = ? WHERE thread_id = ? AND channel_id IS NOT ?', channelId, id, channelId);
        const comments = commentsByThread.get(t.id);
        const place = positionsIn('comments', 'thread_id', id);
        for (const cm of comments ?? []) writeComment(cm, t, id, channelId, place);
        if (comments && !badComments.has(t.id)) removeMissing('comment', 'thread_id', id, comments, 'comments');
        const agg = one<{ n: number | null; last: number | null; at: number | null }>(db,
          'SELECT sum(deleted = 0) AS n, max(obj_index) AS last, max(posted_at) AS at FROM comments WHERE thread_id = ?', id)!;
        const lastObj = agg.last ?? 0;
        run(db, 'UPDATE threads SET comment_count = ?, last_obj_index = ?, last_updated_at = max(last_updated_at, ?) WHERE id = ?',
          agg.n ?? 0, lastObj, agg.at ?? 0, id);
        run(db, 'DELETE FROM thread_participants WHERE thread_id = ?', id);
        addParticipants(id);
        writeReadState(t, id, readers, { last: lastObj, at: agg.at ?? 0 });
      }
    });
    threadDone += list.length;
    progress('threads', threadDone, allThreads.length);
    await yieldToLoop();
  }
  // A member's own import only adds what isn't here: it never changes a channel, its members, or a
  // thread or comment that's already here, and it leaves deleted ones deleted.
  const addOwnChannel = (c: Row) => {
    assertStillMember();
    const reason = holdReason(c);
    if (reason) {
      held[reason]++;
      return;
    }
    // As in a full import, someone an admin brought back isn't put in it on Twist's word, except by
    // their own import.
    const active = new Set(workspaceUserIds(db, wsId));
    const members = mapUsers(c.user_ids).filter((uid) => active.has(uid) && (uid === exporterId
      || !one(db, 'SELECT 1 FROM workspace_users WHERE workspace_id = ? AND user_id = ? AND returned_here = 1', wsId, uid)));
    const channelId = idmap.claim('channel', c.id);
    if (idmap.isNew('channel', c.id)) {
      const creator = mapUser(c.creator);
      run(db,
        upsertSql('channels', ['id', 'workspace_id', 'name', 'description', 'creator', 'public', 'archived', 'color', 'icon', 'created_at',
          'default_recipients', 'default_groups', 'use_default_recipients'], true),
        channelId, wsId, c.name ?? '', c.description ?? '', creator !== null && members.includes(creator) ? creator : null, 0, bool(c.archived),
        typeof c.color === 'number' ? c.color : null, typeof c.icon === 'number' ? c.icon : null, ts(c.created_ts) ?? t0,
        JSON.stringify(mapUsers(c.default_recipients)), JSON.stringify(mapGroups(c.default_groups)), bool(c.use_default_recipients));
      idmap.persist('channel', c.id);
      for (const uid of members) {
        run(db, 'INSERT OR IGNORE INTO channel_members (channel_id, user_id, favorited, joined_at) VALUES (?, ?, ?, ?)',
          channelId, uid, bool(uid === ownerId && c.is_favorited), ts(c.created_ts) ?? t0);
      }
      // Only Twist's list puts someone brought back in it, so they leave when Twist takes them out.
      run(db,
        `UPDATE channel_members SET twist_listed = 1 WHERE channel_id = ? AND user_id IN
           (SELECT user_id FROM workspace_users WHERE workspace_id = ? AND returned_here = 1)`, channelId, wsId);
      counts.channels.applied++;
    } else counts.channels.skipped++;

    const insiders = new Set<number | null>(visibleUserIdsForChannel(db, channelId));
    const inChannel = new Set(ids(c.user_ids).filter((id) => insiders.has(mapUser(id))));
    const mentionsInside = (post: Row) => ({ ...post, direct_mentions: ids(post.direct_mentions).filter((id) => inChannel.has(id)) });
    const readers = visibleUserIdsForChannel(db, channelId).filter((uid) => uid !== ownerId);
    for (const t of byChannel.get(c.id) ?? []) {
      const comments = commentsByThread.get(t.id) ?? [];
      const fresh = t.deleted ? [] : comments.filter((cm) => idmap.isNew('comment', cm.id));
      const here = idmap.persisted('thread', t.id);
      const row = here && one<{ channel_id: number; deleted: number }>(db, 'SELECT channel_id, deleted FROM threads WHERE id = ?', here.local);
      const elsewhere = !!row && row.channel_id !== channelId;
      if (t.deleted || (here && (!row || row.deleted || elsewhere || !fresh.length))) {
        if (elsewhere && !row.deleted && fresh.length) held.moved++;
        counts.threads.skipped++;
        counts.comments.skipped += comments.length;
        continue;
      }
      counts.comments.skipped += comments.length - fresh.length;
      const id = here ? here.local : writeThread(mentionsInside(t), channelId);
      if (here) counts.threads.skipped++;
      const place = positionsIn('comments', 'thread_id', id);
      for (const cm of fresh) writeComment(mentionsInside(cm), t, id, channelId, place);
      const { last, at: latest } = one<{ last: number; at: number }>(db,
        'SELECT coalesce(max(obj_index), 0) AS last, coalesce(max(posted_at), 0) AS at FROM comments WHERE thread_id = ?', id)!;
      run(db, 'UPDATE threads SET comment_count = comment_count + ?, last_obj_index = ?, last_updated_at = max(last_updated_at, ?) WHERE id = ?',
        fresh.filter((cm) => !cm.deleted).length, last, latest, id);
      addParticipants(id);
      if (!here) writeReadState(t, id, readers, { last, at: latest });
    }
  };
  for (const c of ownChannels) {
    tx(db, () => addOwnChannel(c));
    threadDone += byChannel.get(c.id)?.length ?? 0;
    progress('threads', threadDone, allThreads.length);
    await yieldToLoop();
  }
  const privateChannels = (n: number) => n + ' private channel' + (n === 1 ? '' : 's');
  if (held.readers) incomplete.push(privateChannels(held.readers) + ' can be read here by people Twist doesn\'t list as members, so nothing was added there');
  if (held.notIn) incomplete.push('you aren\'t a member here of ' + privateChannels(held.notIn) + ', so nothing was added there');
  const unknown = new Set(ownChannels.flatMap((c) => ids(c.user_ids)).filter((id) => idmap.lookup('user', id) === undefined)).size;
  if (unknown) {
    incomplete.push(unknown + (unknown === 1 ? ' member' : ' members') + ' Twist lists in private channels ' + (unknown === 1 ? 'isn\'t' : 'aren\'t')
      + ' in this workspace yet, so they can\'t see those channels here and their posts have no author');
  }
  if (held.moved) incomplete.push(held.moved + ' thread' + (held.moved === 1 ? ' was' : 's were') + ' moved to another channel here, so the missing comments weren\'t added');

  // A thread or conversation that's gone from the listing was deleted in Twist only if the listing
  // reached back to it: an account that stops showing older posts mustn't empty an earlier import. One
  // with something written here stays whatever Twist says.
  tx(db, () => {
    for (const c of missing.since === null ? channels : []) {
      if (badThreadLists.has(c.id)) continue;
      const channelId = idmap.lookup('channel', c.id)!;
      const oldest = oldestThread.get(c.id)!;
      const reached = (id: number) => lastPostIn(id) >= oldest;
      for (const gone of idmap.importedIn('thread', 'x.channel_id = ? AND x.deleted = 0', channelId)) {
        if (!liveThreadLocal.has(gone) && reached(gone) && !writtenHere('comment', gone)) tombstoneThread(gone);
      }
    }
  });

  const hideConversation = (id: number) => {
    if (!predatesExport(lastInTwist('message', id), 'conversations', id)) return;
    run(db, 'DELETE FROM conversation_users WHERE conversation_id = ?', id);
    run(db, 'UPDATE conversation_messages SET deleted = 1 WHERE conversation_id = ? AND deleted = 0', id);
    counts.conversations.deleted++;
  };
  const unreadConvs = new Map<number, number>((inbox.unreadConversations ?? []).map((u: Row) => [u.conversation_id, u.obj_index]));
  const conversationsListed = manifest.steps?.conversations?.status === 'done';
  const writeConversation = (conv: Row) => {
    const id = idmap.claim('conversation', conv.id);
    const created = ts(conv.created_ts) ?? t0;
    run(db,
      upsertSql('conversations', ['id', 'workspace_id', 'title', 'private', 'creator', 'created_at', 'last_active_at'], idmap.isNew('conversation', conv.id),
        ['last_active_at'], 'last_active_at = max(conversations.last_active_at, excluded.last_active_at)'),
      id, wsId, conv.title || null, bool(conv.private), mapUser(conv.creator), created, created);
    idmap.persist('conversation', conv.id);
    return id;
  };
  const writeMessage = (m: Row, conv: Row, id: number, place: ReturnType<typeof positionsIn>) => {
    if (idmap.writtenHere('message', m.id) !== undefined) {
      counts.messages.applied++;
      return;
    }
    const mid = idmap.claim('message', m.id);
    const position = place(idmap.isNew('message', m.id) ? undefined : mid, m.obj_index ?? 0);
    const at = ts(m.posted_ts) ?? ts(conv.created_ts) ?? t0;
    const sm = systemAndMask(m.system_message);
    run(db,
      upsertSql('conversation_messages', ['id', 'conversation_id', 'workspace_id', 'creator', 'content', 'posted_at', 'last_edited_at', 'obj_index',
        'deleted', 'system_message', 'mask'], idmap.isNew('message', m.id)),
      mid, id, wsId, mapUser(m.creator), rewriteContent(m.content ?? '', ctx), at, ts(m.last_edited_ts), position,
      bool(m.deleted), sm.system, sm.mask);
    idmap.persist('message', m.id);
    run(db, "UPDATE import_id_map SET remote_index = ? WHERE source = ? AND workspace_id = ? AND kind = 'message' AND source_id = ?", m.obj_index ?? null, SOURCE, wsId, m.id);
    counts.messages.applied++;
    run(db, 'UPDATE conversation_messages SET attachments = ? WHERE id = ?', attach('message', mid, m.attachments), mid);
    wrote('message', m, mid);
    setReactions('message', mid, m.deleted ? null : m.reactions, at);
    syncMentions('message', mid, m.deleted ? [] : m.direct_mentions, at);
  };
  const settleConversation = (id: number) => {
    const last = one<{ last: number }>(db, 'SELECT coalesce(max(obj_index), -1) AS last FROM conversation_messages WHERE conversation_id = ?', id)!.last;
    run(db, 'UPDATE conversations SET last_obj_index = ? WHERE id = ?', last, id);
    settleLastActive(db, id);
    return last;
  };
  // The exporter's own Twist read, done and muted state.
  const writeOwnState = (conv: Row, id: number, uid: number, last: number) => {
    const unread = unreadConvs.get(conv.id);
    const read = unread === undefined ? last : Math.min(unread - 1, last - 1);
    run(db,
      'INSERT INTO conversation_users (conversation_id, user_id, last_read_obj_index, archived, muted_until) VALUES (?, ?, ?, ?, ?) ' +
        'ON CONFLICT(conversation_id, user_id) DO UPDATE SET last_read_obj_index = excluded.last_read_obj_index, archived = excluded.archived, muted_until = excluded.muted_until',
      id, uid, read, bool(conv.archived), ts(conv.muted_until_ts));
    mergeBaseline(db, wsId, uid, 'conversation', id, { read, archived: !!conv.archived });
  };
  const addPeople = (conv: Row, id: number, members: number[], last: number) => {
    for (const uid of members) {
      if (uid === ownerId) writeOwnState(conv, id, uid, last);
      else run(db, 'INSERT OR IGNORE INTO conversation_users (conversation_id, user_id, last_read_obj_index) VALUES (?, ?, ?)', id, uid, last);
    }
  };
  const importConversation = (conv: Row) => {
    if (conv.deleted) {
      const prior = idmap.persisted('conversation', conv.id);
      const inDoubt = conv.unlisted && (missing.since !== null || !conversationsListed);
      if (!prior) counts.conversations.skipped++;
      else if (!inDoubt && !writtenHere('message', prior.local)
        && one(db, 'SELECT 1 FROM conversation_users WHERE conversation_id = ?', prior.local)) hideConversation(prior.local);
      return;
    }
    const id = writeConversation(conv);
    counts.conversations.applied++;
    const messages = messagesByConv.get(conv.id);
    const place = positionsIn('conversation_messages', 'conversation_id', id);
    for (const m of messages ?? []) writeMessage(m, conv, id, place);
    if (messages && !badMessages.has(conv.id)) removeMissing('message', 'conversation_id', id, messages, 'messages');
    const last = settleConversation(id);
    const members = mapUsers(conv.user_ids);
    run(db, 'DELETE FROM conversation_users WHERE conversation_id = ? AND user_id NOT IN (SELECT value FROM json_each(?))', id, JSON.stringify(members));
    addPeople(conv, id, members, last);
  };
  // As with channels, a member's own import adds the messages that aren't here and changes nothing
  // else: nobody is put in, or back in, a conversation that's already here.
  const strangers = new Set<number>();
  const addOwnConversation = (conv: Row) => {
    assertStillMember();
    const messages = messagesByConv.get(conv.id) ?? [];
    const fresh = messages.filter((m) => idmap.isNew('message', m.id));
    const reason = conv.deleted || !ownConversation(conv) ? 'skip' : conversationHoldReason(conv);
    if (reason) {
      if (reason === 'notIn') held.conversationNotIn++;
      if (reason === 'readers' && fresh.length) held.conversationReaders++;
      counts.conversations.skipped++;
      counts.messages.skipped += messages.length;
      return;
    }
    const isNew = idmap.isNew('conversation', conv.id);
    const id = isNew ? writeConversation(conv) : idmap.lookup('conversation', conv.id)!;
    counts.conversations.applied++;
    const place = positionsIn('conversation_messages', 'conversation_id', id);
    for (const m of messages) {
      if (idmap.isNew('message', m.id)) writeMessage(m, conv, id, place);
      else if (one(db, 'SELECT 1 FROM conversation_messages WHERE id = ? AND deleted = 0', idmap.lookup('message', m.id)!)) counts.messages.applied++;
      else counts.messages.skipped++;
    }
    const last = settleConversation(id);
    if (isNew) {
      addPeople(conv, id, mapUsers(conv.user_ids), last);
      for (const uid of ids(conv.user_ids)) if (idmap.lookup('user', uid) === undefined) strangers.add(uid);
    } else if (ownerId !== null && ownerId === exporterId && !writtenHere('message', id)
      && !one(db, "SELECT 1 FROM twist_user_state WHERE workspace_id = ? AND user_id = ? AND kind = 'conversation' AND local_id = ?", wsId, ownerId, id)) {
      // An admin's import brought it over without this person's own state, which comes with their first import.
      writeOwnState(conv, id, ownerId, last);
    }
  };
  let convDone = 0;
  for (const conv of conversations) {
    tx(db, () => (dmOnly ? addOwnConversation(conv) : importConversation(conv)));
    progress('conversations', ++convDone, conversations.length);
    await yieldToLoop();
  }
  const conversationCount = (n: number) => n + ' conversation' + (n === 1 ? '' : 's');
  if (held.conversationReaders) incomplete.push(conversationCount(held.conversationReaders) + ' can be read here by people Twist doesn\'t list in ' + (held.conversationReaders === 1 ? 'it' : 'them') + ', so nothing was added there');
  if (held.conversationNotIn) incomplete.push('you aren\'t a member here of ' + conversationCount(held.conversationNotIn) + ', so nothing was added there');
  if (strangers.size) {
    incomplete.push(strangers.size + (strangers.size === 1 ? ' person' : ' people') + ' Twist lists in new conversations ' + (strangers.size === 1 ? 'isn\'t' : 'aren\'t')
      + ' in this workspace yet, so they can\'t see those conversations here and their messages have no author');
  }
  const liveConversationLocal = new Set(liveConvs.filter((c) => !keptConversations.has(c.id)).map((c) => idmap.lookup('conversation', c.id)));
  if (!dmOnly && missing.since === null && conversationsListed && exporterId !== undefined && Number.isFinite(oldestConversation)) {
    tx(db, () => {
      for (const gone of idmap.importedIn('conversation', 'x.workspace_id = ?', wsId)) {
        if (liveConversationLocal.has(gone) || lastInTwist('message', gone) < oldestConversation || writtenHere('message', gone)) continue;
        if (canSeeConversation(db, exporterId, gone)) hideConversation(gone);
      }
    });
  }

  const kept = [...(undated.threads.size ? [undated.threads.size + ' thread' + (undated.threads.size === 1 ? '' : 's')] : []),
    ...(undated.conversations.size ? [conversationCount(undated.conversations.size)] : [])];
  if (kept.length) incomplete.push('the export doesn\'t say when it was made, so ' + kept.join(' and ') + ' it no longer has stayed here');

  const notListed = { threads: 0, conversations: 0 };
  if (exporterId !== undefined) {
    const listedChannels = new Set((dmOnly ? ownChannels : channels).map((c) => idmap.persisted('channel', c.id)?.local));
    const listedNow = new Set(liveThreads.filter((t) => !keptThreads.has(t.id)).map((t) => idmap.lookup('thread', t.id)));
    const mine = new Set(all<{ id: number }>(db, "SELECT local_id AS id FROM import_id_map WHERE source = ? AND workspace_id = ? AND kind = 'thread' AND exporter = ?", SOURCE, wsId, exporterSourceId).map((r) => r.id));
    // Only threads this account could list: in a channel it lists now, or brought over by it before. A
    // member's own import lists private channels only.
    for (const id of dmOnly && !manifest.steps?.threads ? [] : idmap.importedIn('thread', 'x.workspace_id = ? AND x.deleted = 0', wsId)) {
      if (listedNow.has(id)) continue;
      const { channelId, open } = one<{ channelId: number; open: number }>(db, 'SELECT c.id AS channelId, c.public AS open FROM threads t JOIN channels c ON c.id = t.channel_id WHERE t.id = ?', id)!;
      if ((listedChannels.has(channelId) || (mine.has(id) && !(dmOnly && open))) && canSeeChannel(db, exporterId, channelId)) notListed.threads++;
    }
    for (const id of conversationsListed ? idmap.importedIn('conversation', 'x.workspace_id = ?', wsId) : []) {
      if (!liveConversationLocal.has(id) && canSeeConversation(db, exporterId, id)) notListed.conversations++;
    }
  }

  tx(db, relink);
  tx(db, () => reindexWorkspace(db, wsId));
  progress('search', 1, 1);

  const total = (sql: string) => one<{ n: number }>(db, sql, wsId)!.n;
  counts.users.total = total('SELECT count(*) AS n FROM workspace_users WHERE workspace_id = ?');
  counts.groups.total = total('SELECT count(*) AS n FROM groups WHERE workspace_id = ?');
  counts.channels.total = total('SELECT count(*) AS n FROM channels WHERE workspace_id = ?');
  counts.threads.total = total('SELECT count(*) AS n FROM threads WHERE workspace_id = ?');
  counts.comments.total = total('SELECT count(*) AS n FROM comments WHERE workspace_id = ?');
  counts.conversations.total = total('SELECT count(*) AS n FROM conversations WHERE workspace_id = ?');
  counts.messages.total = total('SELECT count(*) AS n FROM conversation_messages WHERE workspace_id = ?');

  return {
    workspaceId: wsId,
    ownerUserId: ownerId,
    complete: incomplete.length === 0,
    incomplete,
    missing,
    notListed,
    unlinkedUsers,
    attachments: { local: stats.local, remote: stats.remote, linkPreviews: stats.links, downloadFailures: { ...(manifest.files?.failures ?? {}) } },
    counts,
  };
}
