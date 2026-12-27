import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { channelFenced, hasScope, isScoped, resolveCredential, type Credential } from '../auth/credentials.ts';
import { LEGACY_SESSION_COOKIE, readCookie, SESSION_COOKIE } from '../auth/sessions.ts';
import { one, type DB } from '../db/db.ts';
import { blockView, DROP } from '../services/blocks.ts';
import { TokenBucket } from '../ratelimit.ts';
import { canSeeConversation, canSeeThread, coworkerIds, visibleUserIdsForConversation, visibleUserIdsForThread, workspaceRole } from '../permissions.ts';
import {
  credentialAllows,
  decodeCursor,
  encodeCursor,
  eventLogFor,
  REPLAY_PAGE,
  Viewer,
  type EventInfo,
  type EventLog,
  type EventRow,
  type LiveCopy,
  type RealtimeEvent,
  type ViewerSpec,
} from '../services/event-log.ts';

export type { RealtimeEvent } from '../services/event-log.ts';

export const WS_PATH = '/api/v1/ws';
const AUTH_TIMEOUT_MS = 10_000;
const HEARTBEAT_MS = 30_000;
const PRUNE_EVERY_S = 3600;
// Per-consumer bounds (API-SPEC 3.10): a consumer that falls this far behind gets resync and is closed.
export const MAX_BUFFERED_BYTES = 1024 * 1024;
export const MAX_BUFFERED_EVENTS = 1000;
const STREAM_HIGH_WATER = 64 * 1024;
const EVENT_TYPE = /^[a-z_]+(\.([a-z_]+|\*))?$/;
const KEEPALIVE_MS = 15_000;

// The log row behind a WebSocket event, so each connection can be checked against its own credential.
const EVENT_INFO = Symbol('eventInfo');
type Tagged = RealtimeEvent & { [EVENT_INFO]?: EventInfo };

const tag = (event: RealtimeEvent, info: EventInfo): Tagged => {
  const tagged = { ...event };
  Object.defineProperty(tagged, EVENT_INFO, { value: info, enumerable: false });
  return tagged;
};

const int = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);

function infoOf(event: Tagged): EventInfo {
  const info = event[EVENT_INFO];
  if (info) return info;
  const d = (event.data && typeof event.data === 'object' ? event.data : {}) as Record<string, unknown>;
  return { type: event.type, workspaceId: event.workspaceId, channelId: int(d.channelId), conversationId: int(d.conversationId) };
}

// Each connection carries its own credential, checked on every delivery.
type Conn = { ws: WebSocket; userId: number | null; credential: Credential | null; alive: boolean; feed?: SocketFeed | null };

export type StreamSpec = ViewerSpec & { workspaceId: number | null; after: number | null };

const encoder = new TextEncoder();

type StartKind = 'fresh' | 'resumed' | 'resync';

// One log subscriber, on SSE or a subscribed WebSocket. It registers before it replays, buffers
// live rows during the replay, then flushes the ones past the replay's high-water mark, so nothing
// is lost or sent twice. The transports differ only in how they write frames.
export abstract class LogFeed {
  readonly spec: StreamSpec;
  readonly viewer: Viewer;
  closed = false;
  protected hub: Hub;
  private cursor = 0;
  private sentCursor = 0;
  private buffer: EventRow[] | null = [];
  private bufferBytes = 0;
  private keepalive: ReturnType<typeof setInterval> | null = null;

  constructor(hub: Hub, spec: StreamSpec) {
    this.hub = hub;
    this.spec = spec;
    this.viewer = new Viewer(hub.db, spec);
  }

  get credential(): Credential {
    return this.spec.credential;
  }

  // fresh: no cursor given, so the feed names its start at once (a client that drops before its
  // first visible event reconnects from it instead of a later head). resync: the cursor is older
  // than retention, not from this log, or from before posts it covers changed position.
  protected abstract started(seq: number, kind: StartKind): void;
  protected abstract sendEvent(seq: number, envelope: unknown): void;
  protected abstract sendCursor(seq: number): void;
  protected abstract keepAlive(): void;
  protected abstract sendResync(seq: number): void;
  protected abstract finish(reason: 'ended' | 'slow'): void;

  async run(): Promise<void> {
    const log = this.hub.log;
    const head = log.highWater();
    const after = this.spec.after;
    if (after === null) {
      this.cursor = this.sentCursor = head;
      this.started(head, 'fresh');
    } else if (after < log.prunedThrough() || after > head || log.renumberedSince(after, this.viewer)) {
      this.cursor = this.sentCursor = head;
      this.started(head, 'resync');
    } else {
      this.cursor = this.sentCursor = after;
      this.started(after, 'resumed');
      while (!this.closed) {
        if (!log.stillValid(this.credential)) return this.close();
        this.viewer.reset();
        const rows = log.page(this.cursor, head, this.spec.workspaceId, REPLAY_PAGE);
        for (const row of rows) this.deliver(row);
        if (rows.length < REPLAY_PAGE) break;
        await new Promise((r) => setImmediate(r));
      }
      this.cursor = Math.max(this.cursor, head);
    }
    if (this.closed) return;
    const buffered = this.buffer ?? [];
    this.buffer = null;
    this.viewer.reset();
    for (const row of buffered) this.deliver(row);
    this.advanceCursor();
    this.keepalive = setInterval(() => this.advanceCursor(true), KEEPALIVE_MS);
    this.keepalive.unref();
  }

  // A cursor-only frame moves the client's cursor past rows this subscriber can't see, so a
  // narrow consumer doesn't rescan them on reconnect.
  private advanceCursor(always = false): void {
    if (this.closed) return;
    if (this.cursor > this.sentCursor) {
      this.sendCursor(this.cursor);
      this.sentCursor = this.cursor;
    } else if (always) {
      this.keepAlive();
    }
  }

  beginBatch(): void {
    if (!this.hub.log.stillValid(this.credential)) return this.close();
    this.viewer.reset();
  }

  offer(row: EventRow): void {
    if (this.closed) return;
    if (this.buffer) {
      if (this.spec.workspaceId != null && row.workspace_id !== this.spec.workspaceId) return;
      this.buffer.push(row);
      this.bufferBytes += 300 + (row.payload?.length ?? 0);
      if (this.buffer.length > MAX_BUFFERED_EVENTS || this.bufferBytes > MAX_BUFFERED_BYTES) this.overflow();
      return;
    }
    this.deliver(row);
  }

  private deliver(row: EventRow): void {
    if (this.closed || row.seq <= this.cursor) return;
    this.cursor = row.seq;
    if (!this.viewer.allows(row)) return;
    this.sendEvent(row.seq, this.hub.log.envelope(row, this.spec));
    this.sentCursor = row.seq;
  }

  // Ends the feed of someone whose posts changed position, without moving its cursor, so the reconnect is
  // answered with resync.
  reload(row: EventRow): void {
    if (!this.closed && this.viewer.allows(row)) this.close('slow');
  }

  // The consumer stopped reading: what's queued stays bounded, ends with resync, and it's closed.
  overflow(): void {
    if (this.closed) return;
    this.sendResync(this.hub.log.highWater());
    this.close('slow');
  }

  close(reason: 'ended' | 'slow' = 'ended'): void {
    if (this.closed) return;
    this.end();
    this.finish(reason);
  }

  // Stops the feed without touching its transport (the client already went away).
  end(): void {
    this.closed = true;
    this.buffer = null;
    if (this.keepalive) clearInterval(this.keepalive);
    this.hub.streams.delete(this);
  }
}

// The SSE agent feed. The SSE id is the cursor, so Last-Event-ID resumes natively.
export class EventStream extends LogFeed {
  readonly readable: ReadableStream<Uint8Array>;
  private controller!: ReadableStreamDefaultController<Uint8Array>;

  constructor(hub: Hub, spec: StreamSpec) {
    super(hub, spec);
    this.readable = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.controller = controller;
      },
      cancel: () => this.end(),
    }, new ByteLengthQueuingStrategy({ highWaterMark: STREAM_HIGH_WATER }));
  }

  protected started(seq: number, kind: StartKind): void {
    this.write('retry: 3000\n\n');
    if (kind === 'fresh') this.write(`id: ${encodeCursor(seq)}\n: start\n\n`);
    if (kind === 'resync') this.write(`id: ${encodeCursor(seq)}\ndata: ${JSON.stringify({ type: 'resync', cursor: encodeCursor(seq) })}\n\n`);
  }

  protected sendEvent(seq: number, envelope: unknown): void {
    this.write(`id: ${encodeCursor(seq)}\ndata: ${JSON.stringify(envelope)}\n\n`);
  }

  protected sendCursor(seq: number): void {
    this.write(`id: ${encodeCursor(seq)}\n: keep-alive\n\n`);
  }

  protected keepAlive(): void {
    this.write(': keep-alive\n\n');
  }

  protected sendResync(seq: number): void {
    try {
      this.controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'resync', cursor: encodeCursor(seq) })}\n\n`));
    } catch {}
  }

  protected finish(): void {
    try {
      this.controller.close();
    } catch {}
  }

  private write(text: string): void {
    if (this.closed) return;
    this.controller.enqueue(encoder.encode(text));
    if (STREAM_HIGH_WATER - (this.controller.desiredSize ?? 0) > MAX_BUFFERED_BYTES) this.overflow();
  }
}

// A WebSocket that sent subscribe (or auth with resume or subscribe): it gets the log's envelopes,
// replayed from its cursor, instead of the live copies. Typing and presence still come as before.
export class SocketFeed extends LogFeed {
  private conn: Conn;

  constructor(hub: Hub, spec: StreamSpec, conn: Conn) {
    super(hub, spec);
    this.conn = conn;
  }

  protected started(seq: number, kind: StartKind): void {
    this.send({ type: 'subscribed', workspaceId: this.spec.workspaceId, data: { cursor: encodeCursor(seq), resumed: kind === 'resumed' } });
    if (kind === 'resync') this.sendResync(seq);
  }

  protected sendEvent(_seq: number, envelope: unknown): void {
    this.send(envelope);
  }

  protected sendCursor(seq: number): void {
    this.send({ type: 'cursor', workspaceId: this.spec.workspaceId, data: { cursor: encodeCursor(seq) } });
  }

  // The socket's own ping keeps it alive.
  protected keepAlive(): void {}

  protected sendResync(seq: number): void {
    this.send({ type: 'resync', workspaceId: null, data: { cursor: encodeCursor(seq) } });
  }

  protected finish(reason: 'ended' | 'slow'): void {
    if (reason === 'slow') this.conn.ws.close(4008, 'too slow');
    else this.conn.ws.close(4001, 'session ended');
  }

  private send(frame: unknown): void {
    const ws = this.conn.ws;
    if (this.closed || ws.readyState !== ws.OPEN) return;
    ws.send(JSON.stringify(frame));
    if (ws.bufferedAmount > MAX_BUFFERED_BYTES) this.overflow();
  }
}

export class Hub {
  db: DB;
  log: EventLog;
  allowedOrigins: Set<string>;
  wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  byUser = new Map<number, Set<Conn>>();
  conns = new Set<Conn>();
  streams = new Set<LogFeed>();
  typing = new TokenBucket(10, 1);
  heartbeat: ReturnType<typeof setInterval> | null = null;
  closing = false;
  lastPrune = 0;
  // Set by the app: narrows a user-level live copy to what a scoped credential may follow, so a
  // channel-fenced socket gets the redactions REST applies (routes/comments.ts limitCommentEvent).
  redact: (userId: number, credential: Credential, event: RealtimeEvent) => RealtimeEvent = (_u, _c, e) => e;

  constructor(db: DB, opts: { publicUrl?: string } = {}) {
    this.db = db;
    this.log = eventLogFor(db);
    this.log.addListener((rows, live) => this.onRows(rows, live));
    this.allowedOrigins = new Set(opts.publicUrl ? [new URL(opts.publicUrl).origin] : []);
  }

  attach(server: Server): void {
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      // null when the request target isn't a URL.
      const url = URL.parse(req.url ?? '/', 'http://localhost');
      if (url?.pathname !== WS_PATH) {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws, req));
    });
    this.heartbeat = setInterval(() => this.sweep(), HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  // Every 30 s: drop dead sockets, close sockets and streams whose credential was revoked or
  // expired, deliver anything the log holds that nothing announced, and prune the log hourly.
  sweep(): void {
    for (const conn of this.conns) {
      if (!conn.alive) {
        conn.ws.terminate();
        continue;
      }
      if (conn.credential && !this.log.stillValid(conn.credential)) {
        conn.ws.close(4001, 'session ended');
        continue;
      }
      conn.alive = false;
      conn.ws.ping();
    }
    for (const stream of this.streams) if (!this.log.stillValid(stream.credential)) stream.close();
    try {
      this.log.pump();
      const t = Math.floor(Date.now() / 1000);
      if (t - this.lastPrune >= PRUNE_EVERY_S) {
        this.lastPrune = t;
        this.log.prune(t);
      }
    } catch (err) {
      console.error('event log upkeep failed', err);
    }
  }

  revoke(tokenHash: string): void {
    for (const conn of this.conns) if (conn.credential?.tokenHash === tokenHash) conn.ws.close(4001, 'session ended');
    for (const stream of this.streams) if (stream.credential.tokenHash === tokenHash) stream.close();
  }

  revokeUser(userId: number): void {
    for (const conn of this.byUser.get(userId) ?? []) conn.ws.close(4001, 'session ended');
    for (const stream of this.streams) if (stream.spec.userId === userId) stream.close();
  }

  openStream(spec: StreamSpec): EventStream {
    const stream = new EventStream(this, spec);
    this.streams.add(stream);
    stream.run().catch((err) => {
      console.error('event stream failed', err);
      stream.close();
    });
    return stream;
  }

  originAllowed(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
      const o = new URL(origin);
      return o.host === req.headers.host || this.allowedOrigins.has(o.origin);
    } catch {
      return false;
    }
  }

  onConnection(ws: WebSocket, req: IncomingMessage): void {
    const conn: Conn = { ws, userId: null, credential: null, alive: true, feed: null };
    this.conns.add(conn);
    ws.on('pong', () => (conn.alive = true));
    ws.on('close', () => this.drop(conn));
    ws.on('error', () => ws.terminate());

    const cookieToken = readCookie(req.headers.cookie, SESSION_COOKIE)
      ?? readCookie(req.headers.cookie, LEGACY_SESSION_COOKIE); // compat: pre-rename cookie name
    if (cookieToken && this.originAllowed(req)) {
      const r = resolveCredential(this.db, cookieToken, 'api');
      if (r?.status === 'ok' && r.credential.kind === 'session') this.authenticate(conn, r.user.id, r.credential);
    }
    const timer = setTimeout(() => {
      if (conn.userId === null) ws.close(4001, 'auth timeout');
    }, AUTH_TIMEOUT_MS);
    timer.unref();

    ws.on('message', (raw) => {
      let msg: unknown;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) return;
      try {
        this.onMessage(conn, msg as Record<string, unknown>);
      } catch (err) {
        console.error('ws message failed', err);
      }
    });
  }

  onMessage(conn: Conn, msg: Record<string, unknown>): void {
    if (msg.type === 'auth') {
      if (conn.userId !== null) return;
      const r = resolveCredential(this.db, typeof msg.token === 'string' ? msg.token : null, 'api');
      if (!r || r.status !== 'ok') {
        conn.ws.close(4001, 'invalid token');
        return;
      }
      if (isScoped(r.credential) && !hasScope(r.credential, 'events:read')) {
        conn.ws.close(4003, 'insufficient scope');
        return;
      }
      this.authenticate(conn, r.user.id, r.credential);
      if (msg.resume !== undefined || msg.subscribe !== undefined) {
        const sub = msg.subscribe && typeof msg.subscribe === 'object' ? msg.subscribe as Record<string, unknown> : {};
        this.subscribe(conn, { ...sub, resume: msg.resume });
      }
      return;
    }
    if (conn.userId === null) return;
    if (msg.type === 'subscribe') {
      this.subscribe(conn, msg);
      return;
    }
    if (msg.type === 'ping') {
      if (conn.credential && !this.log.stillValid(conn.credential)) {
        conn.ws.close(4001, 'session ended');
        return;
      }
      this.send(conn, { type: 'pong', workspaceId: null, data: null });
      return;
    }
    if (msg.type === 'typing' && this.typing.take(String(conn.userId))) this.onTyping(conn, msg);
  }

  // Moves an authenticated socket onto the event log (API-SPEC 3.10 delivery): replay from resume,
  // then live, filtered to one workspace, some types and some channels, and checked per event
  // like SSE. Once per connection.
  subscribe(conn: Conn, msg: Record<string, unknown>): void {
    const fail = (code: string, message: string) => this.send(conn, { type: 'error', workspaceId: null, data: { code, message } });
    if (conn.feed) return fail('already_subscribed', 'This connection is already subscribed');
    const ints = (v: unknown, max: number) => Array.isArray(v) && v.length <= max && v.every((x) => Number.isSafeInteger(x) && (x as number) > 0);
    const { workspaceId, types, channelIds, resume } = msg;
    if (workspaceId != null && !ints([workspaceId], 1)) return fail('invalid_subscribe', 'workspaceId must be a workspace id');
    if (types != null && !(Array.isArray(types) && types.length <= 50 && types.every((x) => typeof x === 'string' && EVENT_TYPE.test(x)))) {
      return fail('invalid_subscribe', 'types must be a list of event types');
    }
    if (channelIds != null && !ints(channelIds, 200)) return fail('invalid_subscribe', 'channelIds must be a list of channel ids');
    const after = resume == null ? null : decodeCursor(typeof resume === 'string' ? resume : null);
    if (resume != null && after === null) return fail('invalid_cursor', 'resume is not a cursor from this feed');
    const credential = conn.credential!;
    const ws = (workspaceId as number | null | undefined) ?? null;
    if (ws != null && ((credential.workspaceId != null && credential.workspaceId !== ws) || workspaceRole(this.db, ws, conn.userId!) === null)) {
      return fail('not_found', 'Not found');
    }
    const feed = new SocketFeed(this, {
      userId: conn.userId!, credential, workspaceId: ws, after,
      types: (types as string[] | null | undefined) ?? null, channelIds: (channelIds as number[] | null | undefined) ?? null,
    }, conn);
    conn.feed = feed;
    this.streams.add(feed);
    feed.run().catch((err) => {
      console.error('socket feed failed', err);
      feed.close();
    });
  }

  onTyping(conn: Conn, msg: Record<string, unknown>): void {
    const userId = conn.userId!;
    const threadId = Number(msg.threadId);
    const conversationId = Number(msg.conversationId);
    let recipients: number[] = [];
    let info: EventInfo;
    let data: Record<string, number> = { userId };
    if (Number.isInteger(threadId) && threadId > 0 && canSeeThread(this.db, userId, threadId)) {
      recipients = visibleUserIdsForThread(this.db, threadId);
      const t = one<{ w: number; c: number }>(this.db, 'SELECT workspace_id AS w, channel_id AS c FROM threads WHERE id = ?', threadId);
      info = { type: 'typing', workspaceId: t?.w ?? null, channelId: t?.c ?? null, conversationId: null };
      data = { userId, threadId };
    } else if (Number.isInteger(conversationId) && conversationId > 0 && canSeeConversation(this.db, userId, conversationId)) {
      recipients = visibleUserIdsForConversation(this.db, conversationId);
      const w = one<{ w: number }>(this.db, 'SELECT workspace_id AS w FROM conversations WHERE id = ?', conversationId)?.w ?? null;
      info = { type: 'typing', workspaceId: w, channelId: null, conversationId };
      data = { userId, conversationId };
    } else {
      return;
    }
    const cred = conn.credential;
    if (cred && isScoped(cred)) {
      const write = info.conversationId != null ? 'messages:write' : 'threads:write';
      const listed = !cred.channelIds || (info.channelId != null ? cred.channelIds.includes(info.channelId) : !channelFenced(cred));
      const bound = cred.workspaceId == null || cred.workspaceId === info.workspaceId;
      if (!hasScope(cred, write) || !listed || !bound) return;
    }
    this.publish(recipients.filter((id) => id !== userId), tag({ type: 'typing', workspaceId: info.workspaceId, data }, info));
  }

  authenticate(conn: Conn, userId: number, credential: Credential): void {
    conn.userId = userId;
    conn.credential = credential;
    let set = this.byUser.get(userId);
    const firstConnection = !set;
    if (!set) this.byUser.set(userId, (set = new Set()));
    set.add(conn);
    const coworkers = coworkerIds(this.db, userId);
    this.send(conn, {
      type: 'ready',
      workspaceId: null,
      // The feed cursor this socket's live events start after, so a client can resume from it.
      data: { userId, cursor: encodeCursor(this.log.highWater()), online: coworkers.filter((id) => this.byUser.has(id) && this.seesPresenceOf(credential, id)) },
    });
    if (firstConnection) this.publishPresence(userId, true, coworkers);
  }

  // Presence carries no workspace, so a scoped credential sees it only for members of its bound
  // workspace, and a channel-limited one not at all. The ready list and live events use this alike.
  seesPresenceOf(credential: Credential, userId: number): boolean {
    if (!isScoped(credential)) return true;
    if (!hasScope(credential, 'events:read') || !hasScope(credential, 'users:read') || channelFenced(credential)) return false;
    return credential.workspaceId == null || workspaceRole(this.db, credential.workspaceId, userId) !== null;
  }

  drop(conn: Conn): void {
    this.conns.delete(conn);
    conn.feed?.end();
    if (conn.userId === null) return;
    const set = this.byUser.get(conn.userId);
    if (!set) return;
    set.delete(conn);
    if (set.size === 0) {
      this.byUser.delete(conn.userId);
      if (!this.closing) this.publishPresence(conn.userId, false, coworkerIds(this.db, conn.userId));
    }
  }

  publishPresence(userId: number, online: boolean, coworkers: number[]): void {
    this.publish(coworkers.filter((id) => id !== userId), { type: 'presence', workspaceId: null, data: { userId, online } });
  }

  send(conn: Conn, event: RealtimeEvent): void {
    if (conn.ws.readyState === conn.ws.OPEN) conn.ws.send(JSON.stringify(event));
  }

  // Committed log rows, in seq order: the WebSocket copy goes to the users the emitter chose,
  // each event stream decides for itself.
  onRows(rows: readonly EventRow[], live: ReadonlyMap<string, LiveCopy>): void {
    for (const stream of this.streams) stream.beginBatch();
    for (const row of rows) {
      if (row.type.endsWith('.renumbered')) {
        // Every app reloads what it shows when it reconnects; none has to know this event.
        for (const stream of this.streams) stream.reload(row);
        for (const id of live.get(row.id)?.userIds ?? []) {
          for (const conn of this.byUser.get(id) ?? []) if (!conn.feed) conn.ws.close(4008, 'reload');
        }
        continue;
      }
      const copy = live.get(row.id);
      if (copy) {
        this.publish(copy.userIds, tag(copy.event, { type: row.type, workspaceId: row.workspace_id, channelId: row.channel_id, conversationId: row.conversation_id }), true);
      }
      for (const stream of this.streams) stream.offer(row);
    }
  }

  // Sessions and legacy tokens get what their user can see, as before; a scoped credential also
  // has to be still valid and allow the event by scope, workspace and channel list.
  // A subscribed socket gets logged events from its feed, so their live copies (fromLog) skip it.
  publish(userIds: Iterable<number>, event: RealtimeEvent, fromLog = false): void {
    const payload = JSON.stringify(event);
    let info: EventInfo | null = null;
    for (const id of new Set(userIds)) {
      const seen = blockView(this.db, id, event.type, event.data);
      if (seen === DROP) continue;
      const mine = seen === event.data ? event : { ...event, data: seen };
      const text = mine === event ? payload : JSON.stringify(mine);
      for (const conn of this.byUser.get(id) ?? []) {
        if (conn.ws.readyState !== conn.ws.OPEN) continue;
        if (fromLog && conn.feed) continue;
        if (conn.credential && isScoped(conn.credential)) {
          if (!this.log.stillValid(conn.credential)) {
            conn.ws.close(4001, 'session ended');
            continue;
          }
          info ??= infoOf(event as Tagged);
          const allowed = info.type === 'presence'
            ? this.seesPresenceOf(conn.credential, Number((event.data as { userId?: unknown })?.userId))
            : credentialAllows(conn.credential, info);
          if (!allowed) continue;
          const narrowed = this.redact(id, conn.credential, mine);
          conn.ws.send(narrowed === mine ? text : JSON.stringify(narrowed));
        } else {
          conn.ws.send(text);
        }
        if (conn.ws.bufferedAmount > MAX_BUFFERED_BYTES) this.tooSlow(conn);
      }
    }
  }

  tooSlow(conn: Conn): void {
    this.send(conn, { type: 'resync', workspaceId: null, data: { cursor: encodeCursor(this.log.highWater()) } });
    conn.ws.close(4008, 'too slow');
  }

  isOnline(userId: number): boolean {
    return this.byUser.has(userId);
  }

  close(): void {
    this.closing = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const conn of this.conns) conn.ws.terminate();
    for (const stream of this.streams) stream.close();
    this.wss.close();
  }
}
