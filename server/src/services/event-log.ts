import { randomBytes } from 'node:crypto';
import type { Boundary } from '../api/boundary.ts';
import { channelFenced, hasScope, isScoped, type Credential } from '../auth/credentials.ts';
import { legacyRetired, sessionStillValid } from '../auth/sessions.ts';
import { all, getSetting, jsonParse, now, one, run, setSetting, type DB } from '../db/db.ts';
import { blockView, DROP } from './blocks.ts';
import { canSeeChannel, canSeeConversation, workspaceRole } from '../permissions.ts';

// The persisted, ordered change log every live channel reads from (API-SPEC 3.10). Rows hold ids
// only; WebSocket, SSE and polling decide per credential, at delivery, who may see each one.

export const RETENTION_DAYS = 30;
export const REPLAY_PAGE = 500;
const PUMP_PAGE = 500;
const PRUNE_CHUNK = 1000;
const PRUNE_MAX_CHUNKS = 50;
const PRUNED_KEY = 'events_pruned_through';

// These never enter the log or webhooks.
export const EPHEMERAL_TYPES: ReadonlySet<string> = new Set(['typing', 'presence', 'post.delta', 'notification']);

export type EventRow = {
  seq: number;
  id: string;
  workspace_id: number | null;
  type: string;
  object_type: string | null;
  object_id: number | null;
  object_version: number | null;
  channel_id: number | null;
  thread_id: number | null;
  conversation_id: number | null;
  audience: string;
  actor_user_id: number | null;
  credential_id: number | null;
  run_id: number | null;
  payload: string | null;
  created_at: number;
};

// Who an event is for, evaluated when it's delivered. users are addressed directly (a removed
// member, a per-viewer payload); the rest are whoever can see the scope at that moment.
export type Audience = { channel?: number; conversation?: number; workspace?: number; users?: number[] };

export type RealtimeEvent = { type: string; workspaceId: number | null; data: unknown };
export type LiveCopy = { userIds: number[]; event: RealtimeEvent };
export type EventInfo = { type: string; workspaceId: number | null; channelId: number | null; conversationId: number | null };

export type LogInput = {
  type: string;
  workspaceId: number | null;
  data: unknown;
  audience: Audience;
  channelId?: number | null;
  threadId?: number | null;
  conversationId?: number | null;
};

export type RowListener = (rows: readonly EventRow[], live: ReadonlyMap<string, LiveCopy>) => void;
export type ViewerSpec = {
  userId: number;
  credential: Credential;
  workspaceId?: number | null;
  types?: readonly string[] | null;
  channelIds?: readonly number[] | null;
};
// Projects an object into the shape a live channel sends at delivery; undefined keeps the ids.
export type Projector = (row: EventRow, viewer: ViewerSpec) => unknown;
export type CredentialCheck = (credential: Credential) => boolean;

export function encodeCursor(seq: number): string {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(seq));
  return `c_${b.toString('base64url')}`;
}

export function decodeCursor(cursor: string | null | undefined): number | null {
  const m = /^c_([A-Za-z0-9_-]{11})$/.exec(cursor ?? '');
  if (!m) return null;
  const b = Buffer.from(m[1]!, 'base64url');
  if (b.length !== 8) return null;
  const n = b.readBigUInt64BE();
  return n > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(n);
}

const int = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null);

// The ids an event carries in the log: the object, its thread, channel or conversation, and a
// removal flag. Never content, so the log can't outlive what it points at.
export function refsOf(type: string, data: unknown, hint: Pick<LogInput, 'channelId' | 'threadId' | 'conversationId'> = {}) {
  const d = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>;
  const prefix = type.split('.')[0]!;
  let objectType: string | null = null;
  let objectId: number | null = null;
  if (['thread', 'comment', 'message', 'channel', 'conversation', 'group', 'user', 'run', 'job', 'interaction'].includes(prefix)) {
    objectType = prefix;
    objectId = int(d.id);
  } else if (type === 'workspace.users_updated') {
    objectType = 'user';
    objectId = int(d.userId);
  } else if (prefix === 'workspace') {
    objectType = 'workspace';
    objectId = int(d.id);
  } else if (prefix === 'reaction' && typeof d.targetType === 'string' && /^[a-z]+$/.test(d.targetType)) {
    objectType = d.targetType;
    objectId = int(d.targetId);
  } else if (prefix === 'inbox') {
    objectType = 'thread';
    objectId = int(d.threadId);
  } else if (prefix === 'approval') {
    objectType = 'approval';
    objectId = int(d.id);
  } else if (prefix === 'poll') {
    objectType = 'poll';
    objectId = int(d.id);
  } else if (prefix === 'follow_up') {
    objectType = 'follow_up';
    objectId = int((d.followUp as { id?: unknown } | undefined)?.id) ?? int(d.id);
  } else if (prefix === 'scheduled_post') {
    objectType = 'scheduled_post';
    objectId = int((d.scheduledPost as { id?: unknown } | undefined)?.id) ?? int(d.id);
  } else if (prefix === 'saved_item') {
    // Keyed by its post: the type is in the payload, the post's id is the object id.
    objectType = 'saved_item';
    objectId = int((d.item as { targetId?: unknown } | undefined)?.targetId) ?? int(d.targetId);
  } else if (prefix === 'thread_template') {
    objectType = 'thread_template';
    objectId = int((d.template as { id?: unknown } | undefined)?.id) ?? int(d.id);
  } else if (prefix === 'recurring_thread') {
    objectType = 'recurring_thread';
    objectId = int((d.recurringThread as { id?: unknown } | undefined)?.id) ?? int(d.id);
  } else if (type === 'agent.budget_warning') {
    objectType = 'agent';
    objectId = int(d.agentId);
  }
  const threadId = hint.threadId ?? int(d.threadId) ?? (objectType === 'thread' ? objectId : null);
  const channelId = hint.channelId ?? int(d.channelId) ?? (objectType === 'channel' ? objectId : null);
  const conversationId = hint.conversationId ?? int(d.conversationId) ?? (objectType === 'conversation' ? objectId : null);
  const payload: Record<string, unknown> = {};
  if (objectType && objectId) payload.object = { object: objectType, id: objectId };
  if (threadId) payload.threadId = threadId;
  if (channelId) payload.channelId = channelId;
  if (conversationId) payload.conversationId = conversationId;
  if (objectType === 'user' && objectId) payload.userId = objectId;
  if (d.removed === true) payload.removed = true;
  if (objectType === 'saved_item' && typeof d.targetType === 'string' && /^[a-z]+$/.test(d.targetType)) payload.targetType = d.targetType;
  // A thin budget warning still says which ceiling and when it resets; the rest is GET /agents/:id/usage.
  if (type === 'agent.budget_warning') Object.assign(payload, { subject: d.subject, period: d.period, level: d.level, resetsAt: d.resetsAt });
  return { objectType: objectId ? objectType : null, objectId, threadId, channelId, conversationId, payload };
}

// The read scope a scoped credential needs for an event, besides events:read. Unknown types need
// a scope nothing grants, so new types stay hidden from scoped credentials until they're mapped.
export function readScopeFor(info: Pick<EventInfo, 'type' | 'channelId' | 'conversationId'>): string | null {
  const prefix = info.type.split('.')[0];
  switch (prefix) {
    case 'thread':
    case 'comment':
      return 'threads:read';
    case 'message':
    case 'conversation':
      return 'messages:read';
    case 'reaction':
    case 'typing':
    case 'run':
      return info.conversationId != null ? 'messages:read' : 'threads:read';
    case 'channel':
      return 'channels:read';
    case 'member':
      return info.conversationId != null ? 'messages:read' : info.channelId != null ? 'channels:read' : 'users:read';
    case 'workspace':
      return 'workspace:read';
    case 'user':
    case 'group':
    case 'presence':
      return 'users:read';
    case 'unread':
    case 'inbox':
      return 'inbox:read';
    case 'approval':
      return 'approvals:request';
    case 'job':
      // Only ever addressed to the job's creator.
      return 'events:read';
    case 'saved_item':
      // Only ever addressed to the person who saved it.
      return 'inbox:read';
    case 'poll':
      // Read like the post it sits on.
      return info.conversationId != null ? 'messages:read' : 'threads:read';
    case 'follow_up':
      // To the post's audience; read like the post.
      return info.conversationId != null ? 'messages:read' : 'threads:read';
    case 'scheduled_post':
      // Only ever addressed to its author; read like the post it will become.
      return info.conversationId != null ? 'messages:read' : 'threads:read';
    case 'thread_template':
    case 'recurring_thread':
      // Sent to whoever can see the channel, like its threads.
      return 'threads:read';
    case 'interaction':
      return 'interactions:write';
    default:
      return null;
  }
}

// The credential's own limits: workspace binding, scopes and channel list. Sessions and legacy
// tokens pass, as they always have; the caller still applies the user's visibility.
export function credentialAllows(credential: Credential, info: EventInfo): boolean {
  if (credential.workspaceId != null && info.workspaceId !== credential.workspaceId) return false;
  if (!isScoped(credential)) return true;
  if (!hasScope(credential, 'events:read')) return false;
  const scope = readScopeFor(info);
  if (!scope || !hasScope(credential, scope)) return false;
  if (credential.channelIds && (info.channelId == null ? channelFenced(credential) : !credential.channelIds.includes(info.channelId))) return false;
  return true;
}

export const rowInfo = (row: EventRow): EventInfo =>
  ({ type: row.type, workspaceId: row.workspace_id, channelId: row.channel_id, conversationId: row.conversation_id });

const typeMatches = (types: readonly string[], type: string) =>
  types.some((t) => t === type || (t.endsWith('.*') && type.startsWith(t.slice(0, -1))));

const isRemoval = (row: EventRow, payload: Record<string, unknown> | null) =>
  row.type === 'member.removed' || row.type.endsWith('.deleted') || payload?.removed === true;

// Objects a channel keeps from its guests, though they see the channel (toChannelMembers).
const NOT_FOR_GUESTS: ReadonlySet<string> = new Set(['recurring_thread']);

// Decides, per credential and at the moment of delivery, whether a row reaches a subscriber.
// Visibility answers are cached until reset(), which streams call once per batch.
export class Viewer {
  readonly spec: ViewerSpec;
  private readonly db: DB;
  private seen = new Map<string, boolean | number>();

  constructor(db: DB, spec: ViewerSpec) {
    this.db = db;
    this.spec = spec;
  }

  reset(): void {
    this.seen.clear();
  }

  private memo<T extends boolean | number>(key: string, fn: () => T): T {
    if (this.seen.has(key)) return this.seen.get(key) as T;
    const v = fn();
    this.seen.set(key, v);
    return v;
  }

  private seesChannel = (id: number) => this.memo(`c${id}`, () => canSeeChannel(this.db, this.spec.userId, id));
  private seesConversation = (id: number) => this.memo(`v${id}`, () => canSeeConversation(this.db, this.spec.userId, id));
  private inWorkspace = (id: number) => this.memo(`w${id}`, () => workspaceRole(this.db, id, this.spec.userId) !== null);
  private isGuest = (id: number) => this.memo(`g${id}`, () => workspaceRole(this.db, id, this.spec.userId) === 'GUEST');

  // The seq of the user's latest member.added for a scope: replay never backfills what a new
  // member couldn't see when the event happened.
  private joinedAt(scope: 'channel' | 'conversation' | 'workspace', id: number): number {
    return this.memo(`j${scope}${id}`, () => {
      const where = scope === 'channel' ? 'channel_id = ?'
        : scope === 'conversation' ? 'conversation_id = ?'
        : 'workspace_id = ? AND channel_id IS NULL AND conversation_id IS NULL';
      return one<{ s: number | null }>(this.db,
        `SELECT max(seq) AS s FROM events WHERE type = 'member.added' AND object_id = ? AND ${where}`, this.spec.userId, id)?.s ?? 0;
    });
  }

  allows(row: EventRow): boolean {
    const { spec } = this;
    if (EPHEMERAL_TYPES.has(row.type)) return false;
    if (spec.workspaceId != null && row.workspace_id !== spec.workspaceId) return false;
    if (!credentialAllows(spec.credential, rowInfo(row))) return false;
    if (spec.types && !typeMatches(spec.types, row.type)) return false;
    if (spec.channelIds && (row.channel_id == null || !spec.channelIds.includes(row.channel_id))) return false;
    if (blockView(this.db, spec.userId, row.type, jsonParse<unknown>(row.payload, null)) === DROP) return false;
    if (row.actor_user_id != null && row.type.endsWith('.created') && blockView(this.db, spec.userId, row.type, { creator: row.actor_user_id }) === DROP) return false;
    if (row.object_type && NOT_FOR_GUESTS.has(row.object_type) && row.workspace_id != null && this.isGuest(row.workspace_id)) return false;
    const audience = jsonParse<Audience>(row.audience, {});
    const uid = spec.userId;
    const ws = row.workspace_id;
    const joinedWorkspaceLater = () => ws != null && this.joinedAt('workspace', ws) > row.seq;
    if (audience.users?.includes(uid)) {
      if (isRemoval(row, jsonParse<Record<string, unknown> | null>(row.payload, null))) return true;
      if (row.channel_id != null) return this.seesChannel(row.channel_id);
      if (row.conversation_id != null) return this.seesConversation(row.conversation_id);
      return ws == null || this.inWorkspace(ws);
    }
    if (audience.channel != null) {
      return this.seesChannel(audience.channel) && this.joinedAt('channel', audience.channel) <= row.seq && !joinedWorkspaceLater();
    }
    if (audience.conversation != null) {
      return this.seesConversation(audience.conversation) && this.joinedAt('conversation', audience.conversation) <= row.seq;
    }
    if (audience.workspace != null) return this.inWorkspace(audience.workspace) && !joinedWorkspaceLater();
    return false;
  }
}

export class EventLog {
  readonly db: DB;
  private last: number | null = null;
  private live = new Map<string, LiveCopy>();
  private txSeqs: number[] = [];
  private listeners = new Set<RowListener>();
  private projectors = new Map<string, Projector>();
  private checks: CredentialCheck[] = [];
  private scheduled = false;
  private pumping = false;
  private again = false;

  constructor(db: DB) {
    this.db = db;
  }

  // The highest seq ever committed, pruned or not.
  highWater(): number {
    return one<{ s: number }>(this.db, "SELECT seq AS s FROM sqlite_sequence WHERE name = 'events'")?.s ?? 0;
  }

  prunedThrough(): number {
    return Number(getSetting(this.db, PRUNED_KEY) ?? 0);
  }

  // Whether posts someone can see changed position after a cursor. A client that carries on from there
  // would keep the old positions, so it's told to reload instead.
  renumberedSince(after: number, viewer: Viewer): boolean {
    return all<EventRow>(this.db, "SELECT * FROM events WHERE seq > ? AND type IN ('conversation.renumbered', 'thread.renumbered')", after)
      .some((row) => viewer.allows(row));
  }

  private lastSeq(): number {
    if (this.last === null) this.last = this.highWater();
    return this.last;
  }

  addListener(fn: RowListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  // Extension points: P6 and later packages add projections of their objects and credential
  // conditions (a paused agent) without editing this file.
  addProjector(objectType: string, fn: Projector): void {
    this.projectors.set(objectType, fn);
  }

  addCredentialCheck(fn: CredentialCheck): void {
    this.checks.push(fn);
  }

  // Still valid, unexpired and unrevoked, past no legacy cut-off, its user still active, and every
  // added check passing. Sockets, SSE streams and the hub's sweep all ask this.
  stillValid(credential: Credential): boolean {
    if (credential.legacy && legacyRetired(this.db)) return false;
    if (credential.id == null) {
      if (!sessionStillValid(this.db, credential.tokenHash)) return false;
    } else {
      const row = one<{ revoked_at: number | null; expires_at: number | null }>(this.db,
        'SELECT c.revoked_at, c.expires_at FROM credentials c JOIN users u ON u.id = c.user_id AND u.removed = 0 WHERE c.id = ?', credential.id);
      if (!row || row.revoked_at != null || (row.expires_at != null && row.expires_at <= now())) return false;
    }
    return this.checks.every((check) => check(credential));
  }

  // Writes one event. Inside a transaction it commits or vanishes with the write around it, and
  // live delivery waits for the commit; outside one it's delivered at once.
  record(input: LogInput, live?: LiveCopy): void {
    if (EPHEMERAL_TYPES.has(input.type)) throw new Error(`${input.type} is ephemeral and never enters the log`);
    this.lastSeq();
    const refs = refsOf(input.type, input.data, input);
    const id = `evt_${randomBytes(12).toString('base64url')}`;
    const res = run(this.db,
      `INSERT INTO events (id, workspace_id, type, object_type, object_id, channel_id, thread_id, conversation_id, audience, payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, input.workspaceId, input.type, refs.objectType, refs.objectId, refs.channelId, refs.threadId, refs.conversationId,
      JSON.stringify(input.audience), JSON.stringify(refs.payload), now());
    if (this.db.isTransaction) this.txSeqs.push(Number(res.lastInsertRowid));
    if (live) this.live.set(id, live);
    this.schedulePump();
  }

  // Stamps the acting user, credential and run on the events a boundary mutation wrote. An anonymous
  // poll's events stay unstamped: a vote's actor would name the voter in every feed and stream.
  attach(boundary: Boundary): void {
    boundary.addCommitHook((ctx) => {
      if (!this.txSeqs.length) return;
      const seqs = this.txSeqs.splice(0);
      run(this.db,
        `UPDATE events SET actor_user_id = ?, credential_id = ?, run_id = ? WHERE seq IN (SELECT value FROM json_each(?)) AND actor_user_id IS NULL
         AND NOT (object_type = 'poll' AND EXISTS (SELECT 1 FROM polls p WHERE p.id = events.object_id AND p.anonymous = 1))`,
        ctx.user?.id ?? null, ctx.credential?.id ?? null, ctx.delegation?.runId ?? null, JSON.stringify(seqs));
    });
  }

  schedulePump(): void {
    if (!this.db.isTransaction) return this.pump();
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      if (this.db.isTransaction) setImmediate(() => this.schedulePump());
      else this.pump();
    });
  }

  // Tails the log past the last delivered seq and hands committed rows to the listeners in seq
  // order. Rows from a rolled-back transaction never appear, and their live copies are dropped.
  pump(): void {
    if (this.db.isTransaction) return this.schedulePump();
    if (this.pumping) {
      this.again = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.again = false;
        const rows = all<EventRow>(this.db, 'SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?', this.lastSeq(), PUMP_PAGE);
        if (!rows.length) break;
        this.last = rows[rows.length - 1]!.seq;
        for (const listener of this.listeners) {
          try {
            listener(rows, this.live);
          } catch (err) {
            console.error('event listener failed', err);
          }
        }
        if (rows.length === PUMP_PAGE) this.again = true;
      } while (this.again);
      this.live.clear();
      this.txSeqs.length = 0;
    } finally {
      this.pumping = false;
    }
  }

  // Resolves true once a committed row for the workspace is handed to the listeners, false after ms
  // or when signal aborts. Long-poll waits on this instead of rescanning.
  waitForRows(workspaceId: number, ms: number, signal?: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      let off = () => {};
      const done = (v: boolean) => {
        off();
        clearTimeout(timer);
        signal?.removeEventListener('abort', aborted);
        resolve(v);
      };
      const aborted = () => done(false);
      const timer = setTimeout(() => done(false), Math.max(0, ms));
      off = this.addListener((rows) => {
        if (rows.some((r) => r.workspace_id === workspaceId)) done(true);
      });
      if (signal?.aborted) return done(false);
      signal?.addEventListener('abort', aborted, { once: true });
    });
  }

  // workspaceId null reads every workspace (a WebSocket subscribed to all of its user's); the
  // viewer still decides each row.
  page(after: number, upTo: number, workspaceId: number | null, limit = REPLAY_PAGE): EventRow[] {
    if (workspaceId === null) return all<EventRow>(this.db, 'SELECT * FROM events WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?', after, upTo, limit);
    return all<EventRow>(this.db, 'SELECT * FROM events WHERE workspace_id = ? AND seq > ? AND seq <= ? ORDER BY seq LIMIT ?',
      workspaceId, after, upTo, limit);
  }

  envelope(row: EventRow, viewer: ViewerSpec) {
    const payload = jsonParse<Record<string, unknown> | null>(row.payload, null);
    const shown = payload ? blockView(this.db, viewer.userId, row.type, payload) : payload;
    let data: Record<string, unknown> = ((shown === DROP ? payload : shown) as Record<string, unknown> | null) ?? {};
    const project = payload && row.object_type ? this.projectors.get(row.object_type) : undefined;
    if (project) {
      const object = project(row, viewer);
      if (object !== undefined) data = { ...data, object };
    }
    return {
      id: row.id,
      type: row.type,
      createdAt: row.created_at,
      workspaceId: row.workspace_id,
      cursor: encodeCursor(row.seq),
      actor: row.actor_user_id == null ? null : { userId: row.actor_user_id, runId: row.run_id, via: null },
      data,
    };
  }

  // Drops events older than retention in capped chunks and remembers the highest seq dropped, so
  // a cursor from before it gets resync rather than a silent gap.
  prune(at = now(), retentionDays = RETENTION_DAYS): number {
    const cutoff = at - retentionDays * 86400;
    let removed = 0;
    for (let i = 0; i < PRUNE_MAX_CHUNKS; i++) {
      const seqs = all<{ seq: number }>(this.db, 'SELECT seq FROM events WHERE created_at < ? ORDER BY seq LIMIT ?', cutoff, PRUNE_CHUNK)
        .map((r) => r.seq);
      if (!seqs.length) break;
      const top = seqs[seqs.length - 1]!;
      run(this.db, 'DELETE FROM events WHERE seq IN (SELECT value FROM json_each(?))', JSON.stringify(seqs));
      if (top > this.prunedThrough()) setSetting(this.db, PRUNED_KEY, String(top));
      removed += seqs.length;
      if (seqs.length < PRUNE_CHUNK) break;
    }
    return removed;
  }
}

const logs = new WeakMap<DB, EventLog>();

export function eventLogFor(db: DB): EventLog {
  let log = logs.get(db);
  if (!log) logs.set(db, (log = new EventLog(db)));
  return log;
}
