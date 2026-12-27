import { all, jsonParse, now, one, run, tx, type DB } from '../../db/db.ts';
import type { FetchFn } from '../../importers/twist/client.ts';
import type { Deps } from '../../http.ts';
import { advanceRead, publishThreadStates, publishUnread, setThreadState } from '../../services/notify.ts';
import { twistClientSecretAad, twistTokenAad, twistUserTokenAad } from '../../services/stored-secrets.ts';
import { VISIBLE_CHANNELS_SQL } from '../../services/search-index.ts';
import { TWIST_API, TwistApi, TwistFencedError, TwistRevokedError, type Cooldown, type TwistApiOptions, type WriteGuard } from './api.ts';
import { applyTx, noteIncomplete, pagedNewer, pullConversations, pullThreadBacklog, pullThreads, refreshMembers, type ConnectedUser, type Dirty, type Stats, type SyncCtx } from './pull.ts';
import { readHistory, type HistoryBudget } from './history.ts';
import { importConnectedDms } from './import-dms.ts';
import { twistFiles } from './files.ts';
import { drainOutbox, markReauth } from './push.ts';
import { recheckRotating } from './recheck.ts';
import { needsReseal, open, seal } from './secrets.ts';
import { enabledWorkspaces, inScope, localIdOf, mapByLocal, mergeBaseline, syncLog, syncRow, updateSync, userBaseline, WHOLE_THREAD_UNREAD } from './store.ts';

type Any = Record<string, any>;

export type EngineOptions = {
  intervalMs: number;
  sweepEvery: number;
  sweepWindow: number;
  reconcileBatch: number;
  recheckThreads: number;
  recheckMessagePages: number;
  history: HistoryBudget;
  fetch?: FetchFn;
  guard?: WriteGuard;
};

export type CycleResult = {
  ok: boolean;
  error?: string;
  calls: number;
  writes: number;
  durationMs: number;
  sweep: boolean;
  stats: Stats;
};

const HOOK_EVENTS = ['thread_added', 'thread_updated', 'thread_deleted', 'comment_added', 'comment_updated', 'comment_deleted',
  'message_added', 'message_updated', 'message_deleted'];

export class TwistSyncEngine {
  readonly deps: Deps;
  options: EngineOptions;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = new Map<number, Promise<CycleResult>>();
  private queued = new Map<number, Promise<CycleResult>>();
  private closed = false;
  private nudges = new Map<number, ReturnType<typeof setTimeout>>();
  private dirty = new Map<number, Dirty>();
  private reconcileAt = new Map<string, number>();

  constructor(deps: Deps, options: Partial<EngineOptions> = {}) {
    this.deps = deps;
    this.options = { intervalMs: 60_000, sweepEvery: 10, sweepWindow: 3 * 86400, reconcileBatch: 50, recheckThreads: 50, recheckMessagePages: 20, history: { pages: 20, ms: 20_000 }, ...options };
  }

  start() {
    this.closed = false;
    if (this.timer) return;
    this.timer = setInterval(() => {
      for (const ws of enabledWorkspaces(this.deps.db)) void this.runCycle(ws).catch(() => {});
    }, this.options.intervalMs);
    this.timer.unref?.();
  }

  async stop() {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const t of this.nudges.values()) clearTimeout(t);
    this.nudges.clear();
    while (this.running.size || this.queued.size) await Promise.allSettled([...this.running.values(), ...this.queued.values()]);
  }

  dirtySet(ws: number): Dirty {
    let d = this.dirty.get(ws);
    if (!d) this.dirty.set(ws, (d = { threads: new Set(), conversations: new Set(), comments: new Set(), messages: new Set() }));
    return d;
  }

  nudge(ws: number, hint: { threadId?: number; conversationId?: number; commentId?: number; messageId?: number } = {}) {
    const d = this.dirtySet(ws);
    if (hint.threadId) d.threads.add(hint.threadId);
    if (hint.conversationId) d.conversations.add(hint.conversationId);
    if (hint.commentId) d.comments.add(hint.commentId);
    if (hint.messageId) d.messages.add(hint.messageId);
    if (this.nudges.has(ws)) return;
    this.nudges.set(ws, setTimeout(() => {
      this.nudges.delete(ws);
      void this.runCycle(ws).catch(() => {});
    }, 2000));
  }

  keys() {
    return { secretKey: this.deps.config.secretKey, secretKeyPrevious: this.deps.config.secretKeyPrevious };
  }

  api(token: string, baseUrl: string | null, extra: Pick<TwistApiOptions, 'fence' | 'cooldown'> = {}) {
    return new TwistApi({ token, baseUrl, fetch: this.options.fetch, guard: this.options.guard, ...extra });
  }

  private cooldown(ws: number, userId: number | null, twistUserId: number | null = null): Cooldown {
    const row = syncRow(this.deps.db, ws);
    return accountCooldown(this.deps.db, row?.api_base ?? null, userId === null ? row?.sync_twist_user_id ?? null : twistUserId, ws);
  }

  connectedUsers(ws: number, baseUrl: string | null, fence?: () => void): { connected: ConnectedUser[]; reauth: Set<number> } {
    const rows = all<{ user_id: number; twist_user_id: number; access_token_enc: string; status: string; expires_at: number | null }>(this.deps.db,
      `SELECT t.user_id, t.twist_user_id, t.access_token_enc, t.status, t.expires_at FROM twist_user_tokens t
       JOIN workspace_users wu ON wu.workspace_id = t.workspace_id AND wu.user_id = t.user_id AND wu.removed = 0
       JOIN users u ON u.id = t.user_id AND u.removed = 0
       WHERE t.workspace_id = ?`, ws);
    const reauth = new Set<number>();
    const connected: ConnectedUser[] = [];
    for (const r of rows) {
      if (r.status === 'ok' && r.expires_at !== null && r.expires_at <= now()) {
        tx(this.deps.db, () => {
          run(this.deps.db, "UPDATE twist_user_tokens SET status = 'needs_reauth', last_error = 'the Twist connection expired' WHERE workspace_id = ? AND user_id = ?", ws, r.user_id);
          syncLog(this.deps.db, ws, 'error', 'A Twist connection expired; that person needs to connect again', { kind: 'user', localId: r.user_id });
        });
        r.status = 'needs_reauth';
      }
      const token = r.status === 'ok' ? open(this.keys(), r.access_token_enc, twistUserTokenAad('access', ws, r.user_id)) : null;
      if (!token) {
        reauth.add(r.user_id);
        continue;
      }
      const still = () => {
        fence?.();
        const live = one(this.deps.db,
          `SELECT 1 FROM twist_user_tokens t
           JOIN workspace_users wu ON wu.workspace_id = t.workspace_id AND wu.user_id = t.user_id AND wu.removed = 0
           JOIN users u ON u.id = t.user_id AND u.removed = 0
           WHERE t.workspace_id = ? AND t.user_id = ? AND t.access_token_enc = ? AND t.status = 'ok'`, ws, r.user_id, r.access_token_enc);
        if (!live) throw new TwistRevokedError(r.user_id);
      };
      connected.push({ userId: r.user_id, twistUserId: r.twist_user_id, api: this.api(token, baseUrl, { fence: still, cooldown: this.cooldown(ws, r.user_id, r.twist_user_id) }) });
    }
    return { connected, reauth };
  }

  private reseal(ws: number) {
    const { db } = this.deps;
    const keys = this.keys();
    tx(db, () => {
      const row = syncRow(db, ws)!;
      for (const col of ['sync_token_enc', 'client_secret_enc'] as const) {
        const aad = col === 'sync_token_enc' ? twistTokenAad(ws) : twistClientSecretAad(ws);
        if (needsReseal(keys, row[col], aad)) updateSync(db, ws, { [col]: seal(keys, open(keys, row[col], aad)!, aad) });
      }
      for (const t of all<{ user_id: number; access_token_enc: string; refresh_token_enc: string | null }>(db,
        'SELECT user_id, access_token_enc, refresh_token_enc FROM twist_user_tokens WHERE workspace_id = ?', ws)) {
        for (const kind of ['access', 'refresh'] as const) {
          const value = t[`${kind}_token_enc`];
          const aad = twistUserTokenAad(kind, ws, t.user_id);
          if (needsReseal(keys, value, aad)) {
            run(db, `UPDATE twist_user_tokens SET ${kind}_token_enc = ? WHERE workspace_id = ? AND user_id = ?`, seal(keys, open(keys, value, aad)!, aad), ws, t.user_id);
          }
        }
      }
    });
  }

  runCycle(ws: number): Promise<CycleResult> {
    const stopped = (): CycleResult => ({ ok: false, error: 'Twist sync is stopping', calls: 0, writes: 0, durationMs: 0, sweep: false,
      stats: { created: 0, updated: 0, deleted: 0, conflicts: 0, pushed: 0, failed: 0, lag: [] } });
    if (this.closed) return Promise.resolve(stopped());
    const queued = this.queued.get(ws);
    if (queued) return queued;
    const current = this.running.get(ws);
    if (current) {
      const next = current.catch(() => undefined).then(() => {
        this.queued.delete(ws);
        return this.closed ? stopped() : this.begin(ws);
      });
      this.queued.set(ws, next);
      return next;
    }
    return this.begin(ws);
  }

  private begin(ws: number): Promise<CycleResult> {
    const p = this.cycle(ws).finally(() => this.running.delete(ws));
    this.running.set(ws, p);
    return p;
  }

  async retryHookCleanup(ws: number) {
    const { db } = this.deps;
    const row = syncRow(db, ws);
    const list = cleanupList(row?.hooks_cleanup ?? null);
    if (!row || !list.length) return;
    const done = new Set<string>();
    for (const e of list) {
      const token = open(this.keys(), e.token ?? row.sync_token_enc, twistTokenAad(ws));
      if (token && await this.api(token, row.api_base).post('hooks/unsubscribe', { target_url: e.url }).then(() => true, () => false)) done.add(e.url);
    }
    if (done.size) tx(db, () => dropCleanup(db, ws, done));
  }

  private async cycle(ws: number): Promise<CycleResult> {
    const { db } = this.deps;
    const started = Date.now();
    const stats: Stats = { created: 0, updated: 0, deleted: 0, conflicts: 0, pushed: 0, failed: 0, lag: [] };
    const row = syncRow(db, ws);
    const empty = (error: string): CycleResult => ({ ok: false, error, calls: 0, writes: 0, durationMs: 0, sweep: false, stats });
    if (!row?.enabled) return empty('Twist sync is off');
    if (!row.twist_workspace_id || !row.sync_token_enc) return empty('Twist sync is not configured');
    const token = open(this.keys(), row.sync_token_enc, twistTokenAad(ws));
    if (token) this.reseal(ws);
    if (!token) {
      const error = "Can't decrypt the saved Twist token; HIDOKI_SECRET_KEY may have changed (set HIDOKI_SECRET_KEY_PREVIOUS to the old key)";
      tx(db, () => updateSync(db, ws, { last_error: error, last_run_at: now() }));
      return empty(error);
    }
    const generation = row.generation;
    const current = () => {
      const cur = one<{ enabled: number; generation: number }>(db, 'SELECT enabled, generation FROM twist_sync WHERE workspace_id = ?', ws);
      return !!cur?.enabled && cur.generation === generation;
    };
    let ctx: SyncCtx | undefined;
    const fence = () => {
      if (!current()) throw new TwistFencedError('Twist sync was turned off or restarted');
      ctx?.itemCheck?.();
    };
    const api = this.api(token, row.api_base, { fence, cooldown: this.cooldown(ws, null) });
    const { connected, reauth } = this.connectedUsers(ws, row.api_base, fence);
    const allApis = [api, ...connected.map((u) => u.api)];
    const sweep = row.cycles % this.options.sweepEvery === 0;
    ctx = {
      deps: this.deps, db, wsId: ws, twistWs: row.twist_workspace_id, row, api,
      link: { db, workspaceId: ws, twistWorkspaceId: row.twist_workspace_id, publicUrl: this.deps.config.publicUrl },
      connected, stats, sweep, sweepWindow: this.options.sweepWindow, dirty: this.dirtySet(ws), reauth, fence,
    };
    let error: string | undefined;
    let threadsCursor = row.threads_cursor;
    let conversationsCursor = row.conversations_cursor;
    try {
      await this.retryHookCleanup(ws);
      try {
        threadsCursor = await pullThreads(ctx);
        conversationsCursor = await pullConversations(ctx);
      } catch (err) {
        if (err instanceof TwistFencedError) throw err;
        ctx.pullFailed = true;
        error = 'Reading from Twist failed: ' + (err as Error).message;
        syncLog(db, ws, 'error', error + '; sending new posts anyway, edits wait');
      }
      if (sweep && !ctx.pullFailed) {
        try {
          await refreshMembers(ctx);
        } catch (err) {
          if (err instanceof TwistFencedError) throw err;
          error = "Reading Twist's member list failed: " + (err as Error).message;
          syncLog(db, ws, 'error', error + '; asking again later');
        }
        try {
          await recheckRotating(ctx, { threads: this.options.recheckThreads, messagePages: this.options.recheckMessagePages });
        } catch (err) {
          if (err instanceof TwistFencedError) throw err;
          const msg = 'Rechecking synced history in Twist failed: ' + (err as Error).message;
          error = (error ? error + '; ' : '') + msg;
          syncLog(db, ws, 'error', msg + '; carrying on from the same place next time');
        }
      }
      for (const u of [...ctx.connected]) {
        try {
          await importConnectedDms(ctx, u);
          const seen = await pullUserState(ctx, u);
          await reconcileUserState(ctx, u, seen, this.reconcileAt, this.options.reconcileBatch);
        } catch (err: any) {
          if (err instanceof TwistFencedError) throw err;
          if (err?.status === 401 || err?.status === 403) markReauth(ctx, u.userId, err.message);
          else syncLog(db, ws, 'error', 'Could not read inbox state for one connected account: ' + (err as Error).message, { kind: 'user', localId: u.userId });
        }
      }
      await drainOutbox(ctx);
      // Last, so older history never holds up what's new in either direction.
      if (!ctx.pullFailed) {
        try {
          await pullThreadBacklog(ctx);
          await readHistory(ctx, this.options.history);
        } catch (err) {
          if (err instanceof TwistFencedError) throw err;
          syncLog(db, ws, 'error', 'Reading older Twist history failed: ' + (err as Error).message + '; carrying on from the same place next time');
        }
      }
    } catch (err) {
      if (!(err instanceof TwistFencedError)) {
        error = (error ? error + '; ' : '') + (err as Error).message;
        syncLog(db, ws, 'error', 'Sync cycle failed: ' + error);
      }
    }
    if (ctx.incomplete?.length) {
      const units = [...new Set(ctx.incomplete)];
      const msg = 'Reading from Twist was incomplete for ' + units.slice(0, 5).join(', ') + (units.length > 5 ? ` and ${units.length - 5} more` : '') + '; reading again next time';
      error = (error ? error + '; ' : '') + msg;
    }
    const calls = allApis.reduce((n, a) => n + a.calls, 0);
    const writes = allApis.reduce((n, a) => n + a.writes, 0);
    const durationMs = Date.now() - started;
    tx(db, () => updateSync(db, ws, {
      ...(current() ? { threads_cursor: threadsCursor, conversations_cursor: conversationsCursor } : {}), cycles: row.cycles + 1,
      last_run_at: now(), last_duration_ms: durationMs, last_calls: calls, last_error: error ?? null,
      last_lag_seconds: stats.lag.length ? Math.max(...stats.lag) : row.last_lag_seconds,
      ...(sweep && !error ? { last_sweep_at: now() } : {}),
    }));
    twistFiles(this.deps).kick();
    return { ok: !error, error, calls, writes, durationMs, sweep, stats };
  }

  async subscribeHooks(ws: number, subscribe: boolean): Promise<string | null> {
    const { db, config } = this.deps;
    const row = syncRow(db, ws);
    const token = row && open({ secretKey: config.secretKey, secretKeyPrevious: config.secretKeyPrevious }, row.sync_token_enc, twistTokenAad(ws));
    if (!row || !token || !row.hook_secret) return 'not configured';
    const url = new URL(config.publicUrl);
    if (url.protocol !== 'https:' || ['localhost', '127.0.0.1', '::1'].includes(url.hostname)) return 'needs a public https URL';
    const api = this.api(token, row.api_base);
    const target = config.publicUrl + '/api/v1/sync/twist/hook/' + row.hook_secret;
    const owns = () => {
      const cur = syncRow(db, ws);
      return !!cur?.enabled && cur.generation === row.generation && cur.hooks_url === target;
    };
    try {
      if (subscribe) {
        const claimed = tx(db, () => {
          const cur = syncRow(db, ws);
          if (!cur?.enabled || cur.generation !== row.generation) return false;
          if (cur.hooks_url && cur.hooks_url !== target) addCleanup(db, ws, { url: cur.hooks_url, token: cur.hooks_token_enc });
          updateSync(db, ws, { hooks_url: target, hooks_token_enc: row.sync_token_enc, hooks_subscribed: 0 });
          return true;
        });
        if (!claimed) return 'Twist sync changed before the webhooks were subscribed';
        try {
          for (const event of HOOK_EVENTS) {
            if (!owns()) throw new Error('Twist sync changed while the webhooks were being subscribed');
            await api.post('hooks/subscribe', { target_url: target, event, workspace_id: row.twist_workspace_id });
          }
        } catch (err) {
          const cleaned = await api.post('hooks/unsubscribe', { target_url: target }).then(() => true, () => false);
          tx(db, () => {
            if (!cleaned) addCleanup(db, ws, { url: target, token: row.sync_token_enc });
            if (syncRow(db, ws)?.hooks_url === target) updateSync(db, ws, { hooks_url: null, hooks_token_enc: null, hooks_subscribed: 0 });
          });
          throw err;
        }
        const settled = tx(db, () => {
          if (owns()) {
            updateSync(db, ws, { hooks_subscribed: 1 });
            return true;
          }
          addCleanup(db, ws, { url: target, token: row.sync_token_enc });
          return false;
        });
        if (!settled) {
          await this.retryHookCleanup(ws);
          throw new Error('Twist sync changed while the webhooks were being subscribed; they are being removed');
        }
      } else {
        const fresh = syncRow(db, ws)!;
        const url = fresh.hooks_url ?? target;
        const owner = fresh.hooks_token_enc ?? row.sync_token_enc;
        const ownerToken = open(this.keys(), owner, twistTokenAad(ws));
        tx(db, () => updateSync(db, ws, { hooks_subscribed: 0, hooks_token_enc: null, hooks_url: null }));
        try {
          if (!ownerToken) throw new Error("the token that subscribed can't be decrypted");
          await this.api(ownerToken, row.api_base).post('hooks/unsubscribe', { target_url: url });
        } catch (err) {
          tx(db, () => addCleanup(db, ws, { url, token: owner }));
          throw err;
        }
      }
      return null;
    } catch (err) {
      return (err as Error).message;
    }
  }
}

const UNREAD_CAP = 200;

function pendingStateFields(ctx: SyncCtx, localThreadId: number, userId: number): Set<string> {
  return new Set(all<{ payload: string }>(ctx.db,
    "SELECT payload FROM twist_outbox WHERE workspace_id = ? AND kind = 'thread_state' AND local_id = ? AND user_id = ? AND status IN ('pending', 'sending', 'paused')",
    ctx.wsId, localThreadId, userId).flatMap((r) => Object.keys(jsonParse<Any>(r.payload, {})).map((k) => (k === 'objIndex' ? 'read' : k))));
}

function applyStarMute(ctx: SyncCtx, u: ConnectedUser, local: number, t: Any, pending: Set<string>, base: Any, patch: Any): boolean {
  let changed = false;
  const here = one<{ starred: number; muted_until: number | null }>(ctx.db, 'SELECT starred, muted_until FROM thread_user_state WHERE thread_id = ? AND user_id = ?', local, u.userId);
  if (!pending.has('starred') && typeof t.starred === 'boolean' && base.starred !== t.starred) {
    if ((here?.starred ?? 0) !== (t.starred ? 1 : 0)) {
      setThreadState(ctx.db, local, u.userId, { starred: t.starred ? 1 : 0 });
      changed = true;
    }
    patch.starred = t.starred;
  }
  const remoteMute = typeof t.muted_until_ts === 'number' ? t.muted_until_ts : null;
  if (!pending.has('mutedUntil') && 'muted_until_ts' in t && base.muted !== remoteMute) {
    if ((here?.muted_until ?? null) !== remoteMute) {
      setThreadState(ctx.db, local, u.userId, { muted_until: remoteMute });
      changed = true;
    }
    patch.muted = remoteMute;
  }
  return changed;
}

// Twist has no alerts channels, so it puts every automated post in the Inbox. In an alerts channel
// Twist may keep a thread in the Inbox only where Hidoki already has it there, or the person was
// mentioned in it; it never raises one otherwise.
function alertStaysOut(db: DB, threadId: number, channelId: number, userId: number): boolean {
  if (one<{ alerts: number }>(db, 'SELECT alerts FROM channels WHERE id = ?', channelId)?.alerts !== 1) return false;
  if (one(db, 'SELECT 1 FROM thread_user_state WHERE thread_id = ? AND user_id = ? AND in_inbox = 1', threadId, userId)) return false;
  return !one(db,
    `SELECT 1 FROM mentions WHERE user_id = ? AND ((target_type = 'thread' AND target_id = ?)
       OR (target_type = 'comment' AND target_id IN (SELECT id FROM comments WHERE thread_id = ?)))`, userId, threadId, threadId);
}

async function pullUserState(ctx: SyncCtx, u: ConnectedUser): Promise<Set<number>> {
  const { db } = ctx;
  const cursor = one<{ c: number | null }>(db, 'SELECT state_cursor AS c FROM twist_user_tokens WHERE workspace_id = ? AND user_id = ?', ctx.wsId, u.userId)?.c ?? 0;
  const since = ctx.sweep ? Math.min(cursor, now() - ctx.sweepWindow) : cursor - 2;
  const paged = await pagedNewer((older, limit) => u.api.get<Any[]>('inbox/get', { workspace_id: ctx.twistWs, newer_than_ts: since, older_than_ts: older, limit, archive_filter: 'all' }),
    'last_updated_ts', since);
  const list = paged.rows;
  if (!paged.complete) noteIncomplete(ctx, 'inbox state of one connected account');
  const unreadList = await u.api.get<Any[]>('threads/get_unread', { workspace_id: ctx.twistWs });
  const unreadComplete = unreadList.length < UNREAD_CAP;
  const unread = new Map(unreadList.map((x) => [Number(x.thread_id), x]));
  const changed: number[] = [];
  applyTx(ctx, () => {
    let held = Infinity;
    for (const t of list) {
      const local = localIdOf(db, ctx.wsId, 'thread', Number(t.id));
      const row = local === undefined ? undefined : one<{ channel_id: number }>(db, 'SELECT channel_id FROM threads WHERE id = ?', local);
      if (local === undefined || !row || !inScope(db, ctx.wsId, { channelId: row.channel_id })) continue;
      const pending = pendingStateFields(ctx, local, u.userId);
      const base = userBaseline(db, ctx.wsId, u.userId, 'thread', local);
      const patch: Any = {};
      if (pending.size) held = Math.min(held, t.last_updated_ts ?? 0);
      if (applyStarMute(ctx, u, local, t, pending, base, patch)) changed.push(local);
      if (!pending.has('done') && base.done !== !!t.is_archived) {
        const inInbox = t.in_inbox || t.is_archived ? 1 : 0;
        setThreadState(db, local, u.userId, { in_inbox: inInbox && alertStaysOut(db, local, row.channel_id, u.userId) ? 0 : inInbox, done: t.is_archived ? 1 : 0 });
        changed.push(local);
        patch.done = !!t.is_archived;
      }
      const entry = unread.get(Number(t.id));
      const remoteRead = entry ? (typeof entry.obj_index === 'number' ? (entry.obj_index < 0 ? WHOLE_THREAD_UNREAD : entry.obj_index - 1) : null)
        : unreadComplete && !t.is_archived && typeof t.last_obj_index === 'number' ? t.last_obj_index : null;
      if (!pending.has('read') && remoteRead !== null && remoteRead !== base.read) {
        const before = one<{ r: number }>(db, 'SELECT last_read_obj_index AS r FROM thread_user_state WHERE thread_id = ? AND user_id = ?', local, u.userId)?.r ?? -1;
        const upTo = remoteRead === WHOLE_THREAD_UNREAD ? -1 : localReadBoundary(ctx, local, remoteRead);
        const unread = typeof base.read !== 'number' || remoteRead < base.read;
        if (upTo !== null && (before < upTo || (unread && before > upTo))) {
          if (before < upTo) advanceRead(db, local, u.userId, upTo);
          else setThreadState(db, local, u.userId, { last_read_obj_index: upTo });
          changed.push(local);
        }
        if (upTo !== null) patch.read = remoteRead;
      }
      if (Object.keys(patch).length) mergeBaseline(db, ctx.wsId, u.userId, 'thread', local, patch);
    }
    let max = Math.max(cursor, ...list.map((t) => t.last_updated_ts ?? 0));
    if (!paged.complete && paged.stuckAt !== null) max = Math.min(max, paged.stuckAt - 1);
    if (held !== Infinity) max = Math.min(max, held - 1);
    run(db, 'UPDATE twist_user_tokens SET state_cursor = ? WHERE workspace_id = ? AND user_id = ?', max, ctx.wsId, u.userId);
  });
  publishThreadStates(ctx.deps, ctx.wsId, [...new Set(changed)], u.userId);
  if (changed.length) publishUnread(ctx.deps, ctx.wsId, [u.userId]);
  return new Set(list.map((t) => Number(t.id)));
}

async function reconcileUserState(ctx: SyncCtx, u: ConnectedUser, seen: Set<number>, rotation: Map<string, number>, batch: number) {
  const { db } = ctx;
  const key = ctx.wsId + ':' + u.userId;
  const after = rotation.get(key) ?? 0;
  const rows = all<{ id: number; remote: number }>(db,
    `SELECT t.id, m.source_id AS remote FROM threads t
     JOIN import_id_map m ON m.source = 'twist' AND m.workspace_id = ? AND m.kind = 'thread' AND m.local_id = t.id AND m.suspended IS NULL
     JOIN twist_sync_channels s ON s.workspace_id = ? AND s.channel_id = t.channel_id
     WHERE t.workspace_id = ? AND t.deleted = 0 AND t.id > ? AND t.channel_id IN (${VISIBLE_CHANNELS_SQL})
     ORDER BY t.id LIMIT ?`,
    ctx.wsId, ctx.wsId, ctx.wsId, after, u.userId, ctx.wsId, batch);
  rotation.set(key, rows.length < batch ? 0 : rows[rows.length - 1].id);
  const changed: number[] = [];
  for (const r of rows) {
    if (seen.has(r.remote)) continue;
    let t: Any;
    try {
      t = await u.api.get<Any>('threads/getone', { id: r.remote });
    } catch (err: any) {
      if (err?.status === 404 || err?.status === 403) continue;
      rotation.set(key, r.id - 1);
      throw err;
    }
    applyTx(ctx, () => {
      const patch: Any = {};
      if (applyStarMute(ctx, u, r.id, t, pendingStateFields(ctx, r.id, u.userId), userBaseline(db, ctx.wsId, u.userId, 'thread', r.id), patch)) changed.push(r.id);
      if (Object.keys(patch).length) mergeBaseline(db, ctx.wsId, u.userId, 'thread', r.id, patch);
    });
  }
  publishThreadStates(ctx.deps, ctx.wsId, changed, u.userId);
  if (changed.length) publishUnread(ctx.deps, ctx.wsId, [u.userId]);
}

function localReadBoundary(ctx: SyncCtx, localThreadId: number, twistLastIndex: unknown): number | null {
  if (typeof twistLastIndex !== 'number' || twistLastIndex < -1) return null;
  const mapped = one<{ i: number | null }>(ctx.db,
    "SELECT max(x.obj_index) AS i FROM comments x JOIN import_id_map m ON m.source = 'twist' AND m.workspace_id = ? AND m.kind = 'comment' AND m.local_id = x.id WHERE x.thread_id = ? AND coalesce(m.remote_index, x.obj_index - 1) <= ?",
    ctx.wsId, localThreadId, twistLastIndex)?.i;
  const base = mapped !== null && mapped !== undefined ? mapped : mapByLocal(ctx.db, ctx.wsId, 'thread', localThreadId) ? 0 : null;
  return base === null ? null : overTrailingNative(ctx, localThreadId, base);
}

function overTrailingNative(ctx: SyncCtx, localThreadId: number, from: number): number {
  const next = one<{ i: number | null }>(ctx.db,
    `SELECT min(obj_index) AS i FROM comments WHERE thread_id = ? AND obj_index > ? AND deleted = 0
     AND (system_message IS NULL OR json_extract(system_message, '$.native') IS NOT 1)`, localThreadId, from)?.i;
  const last = one<{ i: number | null }>(ctx.db,
    `SELECT max(obj_index) AS i FROM comments WHERE thread_id = ? AND obj_index > ? AND obj_index < ? AND deleted = 0
     AND json_extract(system_message, '$.native') = 1`, localThreadId, from, next ?? Number.MAX_SAFE_INTEGER)?.i;
  return last ?? from;
}

const engines = new WeakMap<Deps, TwistSyncEngine>();

export function twistSync(deps: Deps): TwistSyncEngine {
  let e = engines.get(deps);
  if (!e) engines.set(deps, (e = new TwistSyncEngine(deps)));
  return e;
}

export function initialCursors(deps: Deps, ws: number) {
  const { db } = deps;
  const threads = one<{ t: number | null }>(db,
    "SELECT max(x.last_updated_at) AS t FROM threads x JOIN import_id_map m ON m.local_id = x.id AND m.source = 'twist' AND m.kind = 'thread' AND m.workspace_id = ? WHERE x.workspace_id = ?",
    ws, ws)?.t;
  const conversations = one<{ t: number | null }>(db,
    "SELECT max(x.last_active_at) AS t FROM conversations x JOIN import_id_map m ON m.local_id = x.id AND m.source = 'twist' AND m.kind = 'conversation' AND m.workspace_id = ? WHERE x.workspace_id = ?",
    ws, ws)?.t;
  return { threads: threads ?? 0, conversations: conversations ?? 0 };
}


type CleanupEntry = { url: string; token: string | null };

const cleanupList = (raw: string | null): CleanupEntry[] => (!raw ? [] : raw.startsWith('[') ? jsonParse<CleanupEntry[]>(raw, []) : [{ url: raw, token: null }]);

function addCleanup(db: DB, ws: number, entry: CleanupEntry) {
  const list = cleanupList(syncRow(db, ws)?.hooks_cleanup ?? null).filter((e) => e.url !== entry.url || e.token !== entry.token);
  updateSync(db, ws, { hooks_cleanup: JSON.stringify([...list, entry]) });
}

function dropCleanup(db: DB, ws: number, urls: Set<string>) {
  const left = cleanupList(syncRow(db, ws)?.hooks_cleanup ?? null).filter((e) => !urls.has(e.url));
  updateSync(db, ws, { hooks_cleanup: left.length ? JSON.stringify(left) : null });
}

export function accountCooldown(db: DB, apiBase: string | null, twistUserId: number | null, ws: number): Cooldown {
  const account = new URL(apiBase || TWIST_API).origin + '|' + (twistUserId ?? 'workspace-' + ws);
  return {
    get: () => one<{ u: number }>(db, 'SELECT until AS u FROM twist_cooldowns WHERE account = ?', account)?.u ?? null,
    set: (until) => void run(db, 'INSERT INTO twist_cooldowns (account, until) VALUES (?, ?) ON CONFLICT(account) DO UPDATE SET until = max(until, excluded.until)', account, until),
  };
}
