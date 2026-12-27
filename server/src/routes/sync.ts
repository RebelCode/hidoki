import { randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { noteAudit } from '../api/audit.ts';
import { legacyForPlainSessions } from '../api/lists.ts';
import { defineRoute, type HandlerContext, type Method, type Result, type RouteEntry, type RouteSpec } from '../api/registry.ts';
import { channelFenced } from '../auth/credentials.ts';
import { hashToken } from '../auth/crypto.ts';
import { all, jsonParse, now, one, run, tx } from '../db/db.ts';
import { badRequest, conflict, forbidden, HttpError, notFound } from '../errors.ts';
import { ok, requireAuth, type Deps, type RouteModule } from '../http.ts';
import { canSeeChannel, canSeeConversation, canSeeThread, requireRole, workspaceRole } from '../permissions.ts';
import { TwistApi } from '../sync/twist/api.ts';
import { hashParts, remoteHash } from '../sync/twist/content.ts';
import { accountCooldown, initialCursors, twistSync } from '../sync/twist/engine.ts';
import { historyStatus } from '../sync/twist/history-store.ts';
import { authorizeUrl, exchangeCode, revokeToken, TWIST_WEB } from '../sync/twist/oauth.ts';
import { asSync } from '../sync/twist/outbox.ts';
import { audienceDiff, deleteLocalThread, MISSING_THREAD, pagedNewer } from '../sync/twist/pull.ts';
import { describeRemote, LEASE_SECONDS, sentBy } from '../sync/twist/push.ts';
import { twistClientSecretAad, twistTokenAad, twistUserTokenAad } from '../services/stored-secrets.ts';
import { open, seal } from '../sync/twist/secrets.ts';
import { ensureSyncRow, isLocalOrigin, LOCAL_ORIGIN, LOCAL_ORIGIN_SQL, mapByLocal, mapBySource, MappingCollision, putMap, resumePaused, scopeChannelIds, setMap, syncLog, syncRow, twistIdOf, updateSync, type MapKind } from '../sync/twist/store.ts';

const STATE_TTL = 15 * 60;
const REVIEW_SECONDS = 120;
const OPEN_REVIEW = "(status = 'quarantined' OR (status = 'reviewing' AND coalesce(review_until, 0) < ?))";
const GETONE: Record<string, string> = { thread: 'threads/getone', comment: 'comments/getone', message: 'conversation_messages/getone' };
const LIST: Record<string, [string, string, string]> = {
  thread: ['threads/get', 'channel_id', 'last_updated_ts'], comment: ['comments/get', 'thread_id', 'posted_ts'], message: ['conversation_messages/get', 'conversation_id', 'posted_ts'],
};
const HOOK_BODY_LIMIT = 1_000_000;
const TABLE: Record<string, string> = { thread: 'threads', comment: 'comments', message: 'conversation_messages' };

const settingsBody = z.object({
  twistWorkspaceId: z.number().int().positive().nullable().optional(),
  clientId: z.string().trim().max(200).nullable().optional(),
  clientSecret: z.string().trim().max(500).nullable().optional(),
  syncToken: z.string().trim().max(500).nullable().optional(),
  fallbackPrefix: z.string().trim().min(1).max(100).optional(),
});
const scopeBody = z.object({ channelIds: z.array(z.number().int().positive()).max(5000), dms: z.boolean() });
const resumeBody = z.object({ kind: z.enum(['channel', 'thread', 'conversation', 'comment', 'message']), localId: z.number().int().positive() });
const localIdBody = z.object({ localId: z.number().int().positive() });
const holdBody = z.object({ kind: z.literal('conversation'), localId: z.number().int().positive(), action: z.enum(['local_only', 'retry']) });
const quarantineBody = z.object({
  action: z.enum(['bind', 'resend', 'drop']), twistId: z.number().int().positive().optional(),
  confirmNone: z.boolean().optional(), ruledOut: z.array(z.number().int().positive()).max(500).optional(),
});

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

type Ctx = HandlerContext<any, any, any>;
const target = (ws: number) => ({ type: 'twist_sync', id: ws, workspaceId: ws });

// The handlers share these helpers over one server's deps, built once per deps like the engine.
function handlers(deps: Deps) {
  const { db, config } = deps;
  const engine = () => twistSync(deps);
  const keys = () => engine().keys();
  const redirectUri = () => config.publicUrl + '/api/v1/sync/twist/oauth/callback';
  const doFetch = (...args: Parameters<typeof fetch>) => (engine().options.fetch ?? fetch)(...args);
  const needKey = () => {
    if (!config.secretKey) throw badRequest('Set HIDOKI_SECRET_KEY on the server before setting up Twist sync', 'secret_key_required');
  };
  const needHttps = () => {
    const u = new URL(config.publicUrl);
    if (u.protocol !== 'https:' && !LOOPBACK.has(u.hostname)) throw badRequest('HIDOKI_PUBLIC_URL must be https for Twist sign-in', 'https_required');
  };

  const reader = (ws: number) => {
    const row = syncRow(db, ws);
    const token = row && open(keys(), row.sync_token_enc, twistTokenAad(ws));
    if (!row || !token) throw badRequest('Twist sync is not configured', 'not_configured');
    return engine().api(token, row.api_base);
  };

  const threadIsWhereItShouldBe = async (ws: number, localThreadId: number, twistThreadId: number) => {
    const thread = one<{ channel_id: number }>(db, 'SELECT channel_id FROM threads WHERE id = ?', localThreadId);
    const expected = thread && mapByLocal(db, ws, 'channel', thread.channel_id)?.source_id;
    if (expected === undefined || expected === null) return false;
    try {
      const remote = await reader(ws).get<any>('threads/getone', { id: twistThreadId });
      return remote?.channel_id === expected;
    } catch {
      return false;
    }
  };

  // Sync settings reach every channel, so a credential fenced into some of them can't manage it.
  const admin = (ctx: Ctx) => {
    const user = ctx.user!;
    const ws: number = ctx.input.params.ws;
    requireRole(db, ws, user.id, 'ADMIN');
    ctx.authorize(target(ws));
    if (channelFenced(ctx.auth!.credential)) throw forbidden('A channel-limited credential cannot manage Twist sync');
    return { user, ws };
  };

  const view = (ws: number, userId: number) => {
    const row = syncRow(db, ws);
    const linked = all<{ id: number; name: string; source_id: number }>(db,
      "SELECT c.id, c.name, m.source_id FROM import_id_map m JOIN channels c ON c.id = m.local_id WHERE m.source = 'twist' AND m.workspace_id = ? AND m.kind = 'channel' AND c.workspace_id = ? ORDER BY c.name, c.id",
      ws, ws);
    const count = (where: string, ...p: (string | number)[]) => one<{ n: number }>(db, `SELECT count(*) AS n FROM twist_outbox WHERE workspace_id = ? AND ${where}`, ws, ...p)!.n;
    const paused = all<{ kind: string; local_id: number; source_id: number; suspended: string; suspended_at: number }>(db,
      "SELECT kind, local_id, source_id, suspended, suspended_at FROM import_id_map WHERE source = 'twist' AND workspace_id = ? AND suspended IS NOT NULL ORDER BY suspended_at DESC", ws);
    return {
      settings: {
        enabled: !!row?.enabled,
        twistWorkspaceId: row?.twist_workspace_id ?? null,
        clientId: row?.client_id ?? null,
        hasClientSecret: !!row?.client_secret_enc,
        hasSyncToken: !!row?.sync_token_enc,
        syncTwistUserId: row?.sync_twist_user_id ?? null,
        fallbackPrefix: row?.fallback_prefix ?? '{name} via {app}:',
        redirectUri: redirectUri(),
        hookUrl: row?.hook_secret && row.enabled ? config.publicUrl + '/api/v1/sync/twist/hook/' + row.hook_secret : null,
        hooksSubscribed: !!row?.hooks_subscribed,
        secretKeySet: !!config.secretKey,
        scope: {
          channelIds: scopeChannelIds(db, ws),
          dms: !!row?.sync_dms,
          channels: linked.map((ch) => ({ id: ch.id, name: canSeeChannel(db, userId, ch.id) ? ch.name : null, twistId: ch.source_id })),
        },
      },
      status: {
        lastRunAt: row?.last_run_at ?? null,
        lastError: row?.last_error ?? null,
        lastDurationMs: row?.last_duration_ms ?? null,
        lastCalls: row?.last_calls ?? null,
        lagSeconds: row?.last_lag_seconds ?? null,
        cycles: row?.cycles ?? 0,
        history: historyStatus(db, ws),
        pendingOutbox: count("status = 'pending'"),
        pausedOutbox: count("status = 'paused'"),
        failedOutbox: count("status = 'failed'"),
        stuckOutbox: count("status = 'sending' AND coalesce(lease_until, sent_at + ?) < ?", LEASE_SECONDS, now()),
        quarantined: count("status = 'quarantined'"),
        holds: all<{ kind: string; local_id: number; reason: string; at: number }>(db,
          'SELECT kind, local_id, reason, at FROM twist_holds WHERE workspace_id = ? AND decision IS NULL ORDER BY at', ws)
          .map((h) => ({ kind: h.kind, localId: h.local_id, reason: h.reason, at: h.at })),
        cooldownUntil: (() => {
          const until = row ? accountCooldown(db, row.api_base, row.sync_twist_user_id, ws).get() : null;
          return until && until > now() ? until : null;
        })(),
        connectedUsers: one<{ n: number }>(db, "SELECT count(*) AS n FROM twist_user_tokens WHERE workspace_id = ? AND status = 'ok'", ws)!.n,
        reauthUsers: one<{ n: number }>(db, "SELECT count(*) AS n FROM twist_user_tokens WHERE workspace_id = ? AND status != 'ok'", ws)!.n,
        pausedMappings: paused.map((m) => ({ kind: m.kind, localId: m.local_id, twistId: m.source_id, reason: m.suspended, at: m.suspended_at, missing: m.suspended === MISSING_THREAD })),
      },
    };
  };

  const getSettings = (ctx: Ctx): Result => {
    const { user, ws } = admin(ctx);
    return { body: view(ws, user.id) };
  };

  const updateSettings = async (ctx: Ctx): Promise<Result> => {
    const body: z.output<typeof settingsBody> = ctx.input.body;
    const { user, ws } = admin(ctx);
    if (body.syncToken || body.clientSecret) needKey();
    if (body.clientId) needHttps();
    const row = tx(db, () => ensureSyncRow(db, ws));
    const patch: Record<string, unknown> = {};
    if (body.syncToken) {
      const twist = new TwistApi({ token: body.syncToken, baseUrl: row.api_base, fetch: engine().options.fetch });
      let me: any;
      let workspaces: any[];
      try {
        me = await twist.get('users/get_session_user');
        workspaces = await twist.get('workspaces/get');
      } catch {
        throw badRequest('Twist did not accept that token', 'twist_token');
      }
      const wanted = body.twistWorkspaceId ?? row.twist_workspace_id ?? (workspaces.length === 1 ? workspaces[0].id : null);
      if (!wanted || !workspaces.some((w) => w.id === wanted)) throw badRequest('The token cannot see that Twist workspace', 'twist_workspace');
      patch.sync_token_enc = seal(keys(), body.syncToken, twistTokenAad(ws));
      patch.sync_twist_user_id = me.id;
      patch.twist_workspace_id = wanted;
    } else if (body.syncToken === null) {
      patch.sync_token_enc = null;
      patch.sync_twist_user_id = null;
    }
    if (body.twistWorkspaceId !== undefined && !body.syncToken) patch.twist_workspace_id = body.twistWorkspaceId;
    if (body.clientId !== undefined) patch.client_id = body.clientId || null;
    if (body.clientSecret !== undefined) patch.client_secret_enc = body.clientSecret ? seal(keys(), body.clientSecret, twistClientSecretAad(ws)) : null;
    if (body.fallbackPrefix !== undefined) patch.fallback_prefix = body.fallbackPrefix;
    ctx.mutate(target(ws), () => {
      const fresh = syncRow(db, ws)!;
      if (fresh.generation !== row.generation) throw conflict('Twist sync changed while these settings were being checked; try again', 'settings_changed');
      const relink = patch.twist_workspace_id !== undefined && patch.twist_workspace_id !== fresh.twist_workspace_id && fresh.twist_workspace_id !== null;
      if (relink && fresh.enabled) throw conflict('Turn Twist sync off before linking a different Twist workspace', 'disable_first');
      if (relink && (fresh.last_run_at !== null || one(db, 'SELECT 1 FROM twist_outbox WHERE workspace_id = ?', ws)
        || one(db, `SELECT 1 FROM import_id_map WHERE source = 'twist' AND workspace_id = ? AND origin IN ${LOCAL_ORIGIN_SQL}`, ws))) {
        throw conflict('This workspace has already synced with its Twist workspace; link a different Twist workspace from a new workspace', 'relink_after_sync');
      }
      const credentials = patch.sync_token_enc !== undefined || patch.client_secret_enc !== undefined
        || (patch.client_id !== undefined && patch.client_id !== fresh.client_id);
      if (relink) {
        Object.assign(patch, {
          generation: fresh.generation + 1, threads_cursor: null, conversations_cursor: null, cycles: 1, hook_secret: null, hooks_subscribed: 0,
          reconcile_cursor: '{}', last_error: null, sync_dms: 0,
        });
      } else if (credentials) {
        patch.generation = fresh.generation + 1;
      }
      updateSync(db, ws, patch);
      if (relink) {
        run(db, 'DELETE FROM twist_user_tokens WHERE workspace_id = ?', ws);
        run(db, 'DELETE FROM twist_user_state WHERE workspace_id = ?', ws);
        run(db, 'DELETE FROM twist_oauth_states WHERE workspace_id = ?', ws);
        run(db, 'DELETE FROM twist_sync_channels WHERE workspace_id = ?', ws);
        syncLog(db, ws, 'info', 'Linked a different Twist workspace; connections and the channel list from the old link were cleared');
      }
    });
    return { body: view(ws, user.id) };
  };

  const setScope = (ctx: Ctx): Result => {
    const body: z.output<typeof scopeBody> = ctx.input.body;
    const { user, ws } = admin(ctx);
    const ids = [...new Set(body.channelIds)];
    ctx.mutate(target(ws), () => {
      ensureSyncRow(db, ws);
      for (const id of ids) {
        const ch = one<{ workspace_id: number }>(db, 'SELECT workspace_id FROM channels WHERE id = ?', id);
        if (ch?.workspace_id !== ws || !mapByLocal(db, ws, 'channel', id)) throw badRequest('Only channels linked to Twist can sync', 'not_linked');
      }
      run(db, 'DELETE FROM twist_sync_channels WHERE workspace_id = ?', ws);
      for (const id of ids) run(db, 'INSERT INTO twist_sync_channels (workspace_id, channel_id, added_at) VALUES (?, ?, ?)', ws, id, now());
      updateSync(db, ws, { sync_dms: body.dms ? 1 : 0 });
      syncLog(db, ws, 'info', `What syncs with Twist changed: ${ids.length} channel${ids.length === 1 ? '' : 's'}, direct messages ${body.dms ? 'on' : 'off'}`);
    });
    return { body: view(ws, user.id) };
  };

  const enable = async (ctx: Ctx): Promise<Result> => {
    const { user, ws } = admin(ctx);
    needKey();
    const row = tx(db, () => ensureSyncRow(db, ws));
    if (!row.sync_token_enc || !row.twist_workspace_id) throw badRequest('Add a Twist token and workspace first', 'not_configured');
    if (!open(keys(), row.sync_token_enc, twistTokenAad(ws))) throw badRequest("The saved Twist token can't be decrypted with HIDOKI_SECRET_KEY; save it again", 'secret_key_mismatch');
    if (mapBySource(db, ws, 'workspace', row.twist_workspace_id)?.local_id !== ws) {
      throw badRequest('Import this Twist workspace here first; sync only carries changes made after the import', 'import_first');
    }
    ctx.mutate(target(ws), () => {
      const cursors = initialCursors(deps, ws);
      updateSync(db, ws, {
        enabled: 1,
        generation: row.generation + 1,
        hook_secret: randomBytes(24).toString('base64url'),
        hooks_subscribed: 0,
        threads_cursor: row.threads_cursor ?? cursors.threads,
        conversations_cursor: row.conversations_cursor ?? cursors.conversations,
      });
      const paused = one<{ n: number }>(db, "SELECT count(*) AS n FROM twist_outbox WHERE workspace_id = ? AND status = 'paused'", ws)!.n;
      resumePaused(db, ws);
      syncLog(db, ws, 'info', 'Twist sync turned on' + (paused ? `; ${paused} changes made while it was off will be sent` : ''));
    });
    await engine().retryHookCleanup(ws);
    const hooks = await engine().subscribeHooks(ws, true);
    if (hooks) tx(db, () => syncLog(db, ws, 'info', 'Twist webhooks not subscribed (' + hooks + '); polling every minute'));
    return { body: view(ws, user.id) };
  };

  const disable = async (ctx: Ctx): Promise<Result> => {
    const { user, ws } = admin(ctx);
    const row = syncRow(db, ws);
    if (!row) return { body: view(ws, user.id) };
    ctx.mutate(target(ws), () => {
      updateSync(db, ws, { enabled: 0, generation: row.generation + 1 });
      run(db, "UPDATE twist_outbox SET status = 'paused' WHERE workspace_id = ? AND status = 'pending'", ws);
      syncLog(db, ws, 'info', 'Twist sync turned off; changes made here are kept and sent when it is turned back on');
    });
    if (row.hooks_subscribed || row.hooks_url) await engine().subscribeHooks(ws, false);
    return { body: view(ws, user.id) };
  };

  const runNow = async (ctx: Ctx): Promise<Result> => {
    const { user, ws } = admin(ctx);
    if (!syncRow(db, ws)?.enabled) throw badRequest('Twist sync is off', 'sync_off');
    // The cycle's writes are the engine's own; the audit row records who asked for it.
    ctx.mutate(target(ws), () => undefined);
    const cycle = await engine().runCycle(ws);
    return { body: { ...view(ws, user.id), cycle: { ok: cycle.ok, error: cycle.error ?? null, calls: cycle.calls, durationMs: cycle.durationMs, ...cycle.stats, lag: undefined } } };
  };

  const resumeMapping = async (ctx: Ctx): Promise<Result> => {
    const body: z.output<typeof resumeBody> = ctx.input.body;
    const { user, ws } = admin(ctx);
    const m = one<{ source_id: number }>(db, "SELECT source_id FROM import_id_map WHERE source = 'twist' AND workspace_id = ? AND kind = ? AND local_id = ? AND suspended IS NOT NULL",
      ws, body.kind, body.localId);
    if (!m) throw notFound('No paused mapping');
    if (body.kind === 'thread' && !(await threadIsWhereItShouldBe(ws, body.localId, m.source_id))) {
      throw conflict('The Twist thread is in a different channel than here; move it back in Twist or here first', 'location_mismatch');
    }
    if (body.kind === 'channel') {
      const remote = await reader(ws).get<any>('channels/getone', { id: m.source_id }).catch(() => null);
      const reason = remote ? audienceDiff({ db, wsId: ws }, body.localId, remote) : "the Twist channel can't be read";
      if (reason) throw conflict('Still different: ' + reason + '. Make the people match on both sides first', 'audience_mismatch');
    }
    ctx.mutate(target(ws), () => {
      setMap(db, ws, body.kind as MapKind, m.source_id, { suspended: null, suspended_at: null });
      resumePaused(db, ws);
      syncLog(db, ws, 'info', 'An admin resumed syncing this ' + body.kind + '; it is checked again before anything is sent', { kind: body.kind, localId: body.localId, twistId: m.source_id });
    });
    return { body: view(ws, user.id) };
  };

  const removeHere = (ctx: Ctx): Result => {
    const body: z.output<typeof localIdBody> = ctx.input.body;
    const { user, ws } = admin(ctx);
    const m = mapByLocal(db, ws, 'thread', body.localId);
    if (!m || m.suspended !== MISSING_THREAD) throw notFound('No missing thread to remove');
    ctx.mutate(target(ws), () => asSync(() => {
      deleteLocalThread({ db, wsId: ws, deps, stats: { created: 0, updated: 0, deleted: 0, conflicts: 0, pushed: 0, failed: 0, lag: [] } }, body.localId);
      setMap(db, ws, 'thread', m.source_id, { suspended: null, suspended_at: null });
      syncLog(db, ws, 'info', 'An admin removed a thread Twist could not find', { kind: 'thread', localId: body.localId, twistId: m.source_id });
    }));
    return { body: view(ws, user.id) };
  };

  const resolveHold = (ctx: Ctx): Result => {
    const body: z.output<typeof holdBody> = ctx.input.body;
    const { user, ws } = admin(ctx);
    ctx.mutate(target(ws), () => {
      const hold = one(db, 'SELECT 1 FROM twist_holds WHERE workspace_id = ? AND kind = ? AND local_id = ? AND decision IS NULL', ws, body.kind, body.localId);
      if (!hold) throw notFound('Nothing held');
      if (body.action === 'retry') {
        run(db, 'DELETE FROM twist_holds WHERE workspace_id = ? AND kind = ? AND local_id = ?', ws, body.kind, body.localId);
        resumePaused(db, ws);
      } else {
        run(db, "UPDATE twist_holds SET decision = 'local_only', at = ? WHERE workspace_id = ? AND kind = ? AND local_id = ?", now(), ws, body.kind, body.localId);
        run(db, `UPDATE twist_outbox SET status = 'skipped', error = 'kept here only by an admin' WHERE workspace_id = ? AND status IN ('pending', 'paused') AND (
          (kind = 'conversation_state' AND local_id = ?)
          OR (kind = 'message' AND local_id IN (SELECT id FROM conversation_messages WHERE conversation_id = ?))
          OR (kind = 'reaction' AND json_extract(payload, '$.targetType') = 'message' AND local_id IN (SELECT id FROM conversation_messages WHERE conversation_id = ?)))`,
          ws, body.localId, body.localId, body.localId);
      }
      syncLog(db, ws, 'info', body.action === 'retry' ? 'An admin asked to try this conversation again' : 'An admin chose to keep this conversation here only', { kind: body.kind, localId: body.localId });
    });
    return { body: view(ws, user.id) };
  };

  const canSeeSend = (userId: number, kind: string, localId: number) => {
    if (kind === 'thread') {
      const t = one<{ channel_id: number }>(db, 'SELECT channel_id FROM threads WHERE id = ?', localId);
      return !!t && canSeeChannel(db, userId, t.channel_id);
    }
    if (kind === 'comment') {
      const cm = one<{ thread_id: number }>(db, 'SELECT thread_id FROM comments WHERE id = ?', localId);
      return !!cm && canSeeThread(db, userId, cm.thread_id);
    }
    const m = one<{ conversation_id: number }>(db, 'SELECT conversation_id FROM conversation_messages WHERE id = ?', localId);
    return !!m && canSeeConversation(db, userId, m.conversation_id);
  };

  const listQuarantine = (ctx: Ctx): Result => {
    const { user, ws } = admin(ctx);
    const rows = all<any>(db, `SELECT * FROM twist_sends WHERE workspace_id = ? AND ${OPEN_REVIEW} ORDER BY id`, ws, now());
    return { body: {
      items: rows.map((s) => {
        const visible = canSeeSend(user.id, s.kind, s.local_id);
        return {
          id: s.id, outboxId: s.outbox_id, kind: s.kind, localId: s.local_id, createdAt: s.created_at, confirmedId: s.twist_id ?? null,
          title: visible ? s.title : null, content: visible ? s.content : null, hidden: !visible,
          candidates: jsonParse<number[]>(s.candidates, []).filter((id) => !mapBySource(db, ws, s.kind, id)).map((id) => {
            const info = jsonParse<Record<string, any>>(s.candidate_info, {})[id] ?? { id };
            const creatorId = typeof info.creator === 'number' ? mapBySource(db, ws, 'user', info.creator)?.local_id : undefined;
            return {
              id, creator: info.creator ?? null, postedAt: info.postedAt ?? null, title: visible ? info.title ?? null : null, content: visible ? info.content ?? null : null,
              creatorName: creatorId === undefined ? null : one<{ name: string }>(db, 'SELECT name FROM users WHERE id = ?', creatorId)?.name ?? null,
              exact: 'content' in info ? exact(s, info) : null, url: twistLink(ws, s.kind, s.container_id, id),
            };
          }),
        };
      }),
    } };
  };

  const decideQuarantine = async (ctx: Ctx): Promise<Result> => {
    const body: z.output<typeof quarantineBody> = ctx.input.body;
    const { user, ws } = admin(ctx);
    const sendId: number = ctx.input.params.id;
    const claimed = tx(db, () => run(db, `UPDATE twist_sends SET status = 'reviewing', review_until = ? WHERE id = ? AND workspace_id = ? AND ${OPEN_REVIEW}`,
      now() + REVIEW_SECONDS, sendId, ws, now()).changes === 1);
    if (!claimed) {
      if (one(db, "SELECT 1 FROM twist_sends WHERE id = ? AND workspace_id = ? AND status = 'reviewing'", sendId, ws)) throw conflict('Another admin is reviewing this right now', 'review_in_progress');
      throw notFound('Nothing to review');
    }
    try {
      return await decide(ctx, user.id, ws, one<any>(db, 'SELECT * FROM twist_sends WHERE id = ?', sendId), body);
    } catch (err) {
      tx(db, () => run(db, "UPDATE twist_sends SET status = 'quarantined' WHERE id = ? AND status = 'reviewing'", sendId));
      throw err;
    }
  };

  const isCandidate = (s: any, o: any) => {
    const container = s.kind === 'thread' ? o?.channel_id : s.kind === 'comment' ? o?.thread_id : o?.conversation_id;
    return !!o && !o.deleted && sentBy(s, o) && container === s.container_id;
  };

  const exact = (s: any, o: any) => {
    const same = (a: unknown, b: unknown) => String(a ?? '').trim() === String(b ?? '').trim();
    return same(o?.content, s.content) && (s.kind !== 'thread' || same(o?.title, s.title));
  };

  const twistLink = (ws: number, kind: string, container: number, id: number) => {
    const row = syncRow(db, ws);
    if (!row?.twist_workspace_id) return null;
    const base = (row.oauth_base ?? TWIST_WEB) + '/a/' + row.twist_workspace_id;
    if (kind === 'message') return base + '/msg/' + container + '/m/' + id;
    if (kind === 'thread') return base + '/ch/' + container + '/t/' + id;
    const thread = mapBySource(db, ws, 'thread', container);
    const channel = thread && one<{ channel_id: number }>(db, 'SELECT channel_id FROM threads WHERE id = ?', thread.local_id)?.channel_id;
    const twistChannel = channel === undefined ? undefined : mapByLocal(db, ws, 'channel', channel)?.source_id;
    return twistChannel === undefined ? null : base + '/ch/' + twistChannel + '/t/' + container + '/c/' + id;
  };

  const matching = async (ws: number, s: any, twistId: number) => {
    const raw = await reader(ws).get<any>(GETONE[s.kind]!, { id: twistId }).catch(() => null);
    const o = raw?.comment ?? raw?.message ?? raw;
    return isCandidate(s, o) ? o : null;
  };

  const rereadContainer = (ws: number, s: any) => {
    const dirty = engine().dirtySet(ws);
    if (s.kind === 'comment') dirty.threads.add(s.container_id);
    else if (s.kind === 'message') dirty.conversations.add(s.container_id);
    else for (const id of jsonParse<number[]>(s.candidates, [])) dirty.threads.add(id);
  };

  const unresolved = () => conflict("Twist couldn't be read in full, so whether the first send arrived is still unknown; it stays held", 'unresolved');

  const reconcile = async (ws: number, s: any): Promise<{ live: any[]; taken: any[] }> => {
    const closes = s.created_at + LEASE_SECONDS;
    if (now() <= closes) throw conflict('Twist may still be taking the first send; check again after ' + new Date(closes * 1000).toISOString(), 'send_in_window');
    const api = reader(ws);
    const [path, key, ts] = LIST[s.kind]!;
    const since = s.created_at - 6;
    const paged = await pagedNewer((older, limit) => api.get<any[]>(path, { [key]: s.container_id, newer_than_ts: since, older_than_ts: older, limit }), ts, since)
      .catch(() => null);
    if (!paged?.complete) throw unresolved();
    const found = new Map<number, any>(paged.rows.map((o) => [o.id, o]));
    for (const id of jsonParse<number[]>(s.candidates, [])) {
      if (found.has(id)) continue;
      try {
        const raw = await api.get<any>(GETONE[s.kind]!, { id });
        found.set(id, raw?.comment ?? raw?.message ?? raw);
      } catch (err: any) {
        if (err?.status !== 404) throw unresolved();
      }
    }
    const live = [...found.values()].filter((o) => isCandidate(s, o) && !mapBySource(db, ws, s.kind, o.id));
    const taken = [...found.values()].filter((o) => {
      const m = isCandidate(s, o) ? mapBySource(db, ws, s.kind, o.id) : undefined;
      return !!m && (m.local_id === s.local_id || !isLocalOrigin(m.origin));
    });
    if (live.length) {
      tx(db, () => {
        const cur = one<any>(db, 'SELECT candidates, candidate_info FROM twist_sends WHERE id = ?', s.id);
        const list = new Set(jsonParse<number[]>(cur?.candidates, []));
        const info = jsonParse<Record<string, any>>(cur?.candidate_info, {});
        for (const o of live) {
          list.add(o.id);
          info[o.id] = describeRemote(s.kind, o, s.container_id);
        }
        run(db, 'UPDATE twist_sends SET candidates = ?, candidate_info = ? WHERE id = ?', JSON.stringify([...list]), JSON.stringify(info), s.id);
      });
    }
    return { live, taken };
  };

  const revalidate = async (ws: number, s: any, twistId: number) => {
    const o = await matching(ws, s, twistId);
    if (!o) throw conflict('That Twist post is gone, moved or not from this send; it was not linked', 'candidate_changed');
    if (s.kind !== 'message') return o;
    const conv = one<{ conversation_id: number }>(db, 'SELECT conversation_id FROM conversation_messages WHERE id = ?', s.local_id)?.conversation_id;
    const remote = conv === undefined || mapByLocal(db, ws, 'conversation', conv)?.source_id !== o.conversation_id ? null
      : await reader(ws).get<any>('conversations/getone', { id: o.conversation_id }).catch(() => null);
    const want = new Set(all<{ user_id: number }>(db, 'SELECT user_id FROM conversation_users WHERE conversation_id = ?', conv ?? 0).map((r) => twistIdOf(db, ws, 'user', r.user_id)));
    const got = new Set<number>(Array.isArray(remote?.user_ids) ? remote.user_ids : []);
    if (!remote || want.size !== got.size || [...got].some((u) => !want.has(u))) throw conflict('The Twist conversation is not the one this message belongs to, or its people differ', 'audience_mismatch');
    return o;
  };

  const decide = async (ctx: Ctx, userId: number, ws: number, s: any, body: z.output<typeof quarantineBody>): Promise<Result> => {
    let suspendAfterBind: string | null = null;
    if (body.action === 'resend' && s.twist_id) throw conflict('Twist confirmed this post (id ' + s.twist_id + '); link it instead of sending it again', 'confirmed_by_twist');
    if (body.action === 'resend') {
      if (body.confirmNone !== true) throw badRequest('Confirm that none of the Twist posts is this one before sending it again', 'confirm_none');
      const { live, taken } = await reconcile(ws, s);
      if (taken.length) throw conflict('A Twist post from this send window was already brought in here as a separate post, so sending again could post it twice; check that post, or drop this one', 'mapping_collision');
      if (live.some((o) => exact(s, o))) throw conflict('A Twist post with the same text is listed; link it, or remove it in Twist before sending again', 'candidate_exists');
      const ruledOut = new Set(body.ruledOut ?? []);
      if (live.some((o) => !ruledOut.has(o.id))) throw conflict('Twist has a post from the same account in the send window that you have not ruled out; check the list again', 'unreviewed_candidates');
    }
    if (body.action === 'bind' && s.twist_id && body.twistId !== s.twist_id) {
      throw conflict('Twist confirmed post ' + s.twist_id + ' for this send; only that post can be linked', 'not_confirmed_post');
    }
    if (body.action === 'bind' && !s.twist_id && body.twistId) {
      if (!(await reconcile(ws, s)).live.some((o) => o.id === body.twistId)) throw conflict('That Twist post is gone, moved or not from this send; it was not linked', 'candidate_changed');
      s = one<any>(db, 'SELECT * FROM twist_sends WHERE id = ?', s.id);
    }
    const remote = body.action === 'bind' && body.twistId ? await revalidate(ws, s, body.twistId) : null;
    if (body.action === 'bind' && body.twistId && (s.kind === 'thread' || s.kind === 'comment')) {
      const localThread = s.kind === 'thread' ? s.local_id : one<{ thread_id: number }>(db, 'SELECT thread_id FROM comments WHERE id = ?', s.local_id)?.thread_id;
      let twistThread: number | undefined = s.kind === 'thread' ? body.twistId : mapByLocal(db, ws, 'thread', localThread ?? 0)?.source_id;
      if (s.kind === 'comment') {
        const remote = await reader(ws).get<any>('comments/getone', { id: body.twistId }).catch(() => null);
        const remoteThread = (remote?.comment ?? remote)?.thread_id;
        if (remoteThread !== twistThread) twistThread = undefined;
      }
      const placed = localThread !== undefined && twistThread !== undefined && await threadIsWhereItShouldBe(ws, localThread, twistThread);
      if (!placed) {
        const moveRecorded = s.kind === 'thread' && !!one(db,
          "SELECT 1 FROM twist_outbox WHERE workspace_id = ? AND kind = 'thread' AND local_id = ? AND op = 'move' AND status IN ('pending', 'paused')", ws, s.local_id);
        if (!moveRecorded) throw conflict('That Twist post is not where this one lives here; it was not linked', 'location_mismatch');
        suspendAfterBind = 'moved here; waiting to move it in Twist';
      }
    }
    ctx.mutate(target(ws), () => {
      if (body.action === 'bind') {
        if (!body.twistId) throw badRequest('twistId is required');
        if (mapBySource(db, ws, s.kind, body.twistId)) throw conflict('That Twist post is already linked to something else', 'mapping_collision');
        if (!jsonParse<number[]>(s.candidates, []).includes(body.twistId)) throw badRequest('Only a post seen as a possible match can be linked', 'not_a_candidate');
        const row = one<any>(db, `SELECT * FROM ${TABLE[s.kind]} WHERE id = ?`, s.local_id);
        if (!row) throw notFound('The local post is gone');
        try {
          putMap(db, ws, s.kind, body.twistId, s.local_id, {
            origin: LOCAL_ORIGIN, remote_reactions: '{}', local_hash: s.local_hash ?? null,
            remote_hash: hashParts(remoteHash({ title: s.title, content: s.content })).text + ':' + hashParts(remoteHash({ attachments: remote?.attachments })).files,
          });
        } catch (err) {
          if (err instanceof MappingCollision) throw conflict(err.message, 'mapping_collision');
          throw err;
        }
        run(db, "UPDATE twist_outbox SET status = 'done', twist_id = ?, error = NULL WHERE id = ?", body.twistId, s.outbox_id);
        if (suspendAfterBind) setMap(db, ws, s.kind as MapKind, body.twistId, { suspended: suspendAfterBind, suspended_at: now() });
        resumePaused(db, ws);
      } else if (body.action === 'resend') {
        const current = jsonParse<number[]>(one<any>(db, 'SELECT candidates FROM twist_sends WHERE id = ?', s.id)?.candidates, []).filter((id) => !mapBySource(db, ws, s.kind, id));
        const ruledOut = new Set(body.ruledOut ?? []);
        if (current.length !== ruledOut.size || current.some((id) => !ruledOut.has(id))) {
          throw conflict('The list of Twist posts changed since you checked it; review it again', 'candidates_changed');
        }
        run(db, "UPDATE twist_outbox SET status = 'pending', next_at = 0, error = NULL WHERE id = ?", s.outbox_id);
        resumePaused(db, ws);
      } else {
        run(db, "UPDATE twist_outbox SET status = 'failed', error = 'dropped by an admin' WHERE id = ?", s.outbox_id);
        resumePaused(db, ws);
      }
      run(db, 'UPDATE twist_sends SET status = ?, twist_id = ?, resolved_at = ?, resolved_by = ? WHERE id = ?',
        body.action === 'bind' ? 'bound' : body.action === 'resend' ? 'resent' : 'dropped', body.twistId ?? null, now(), userId, s.id);
      syncLog(db, ws, 'info', `An admin reviewed a held ${s.kind} and chose to ${body.action} it`, { kind: s.kind, localId: s.local_id, twistId: body.twistId ?? null });
    });
    rereadContainer(ws, one<any>(db, 'SELECT * FROM twist_sends WHERE id = ?', s.id));
    return { body: ok };
  };

  const readLog = (ctx: Ctx): Result => {
    const { ws } = admin(ctx);
    const limit = Math.min(Math.max(Number(ctx.c.req.query('limit') ?? 50) || 50, 1), 200);
    const before = Number(ctx.c.req.query('before') ?? 0) || Number.MAX_SAFE_INTEGER;
    const rows = all<{ id: number; at: number; level: string; kind: string | null; local_id: number | null; twist_id: number | null; message: string }>(db,
      'SELECT id, at, level, kind, local_id, twist_id, message FROM twist_sync_log WHERE workspace_id = ? AND id < ? ORDER BY id DESC LIMIT ?', ws, before, limit);
    return { body: { entries: rows.map((r) => ({ id: r.id, at: r.at, level: r.level, kind: r.kind, localId: r.local_id, twistId: r.twist_id, message: r.message })) } };
  };

  const member = (ctx: Ctx) => {
    const user = ctx.user!;
    const ws: number = ctx.input.params.ws;
    requireRole(db, ws, user.id);
    ctx.authorize(target(ws));
    return { user, ws };
  };

  const connection = (ctx: Ctx): Result => {
    const { user, ws } = member(ctx);
    const row = syncRow(db, ws);
    const t = one<{ twist_user_id: number; created_at: number; status: string; dms_imported_at: number | null }>(db,
      'SELECT twist_user_id, created_at, status, dms_imported_at FROM twist_user_tokens WHERE workspace_id = ? AND user_id = ?', ws, user.id);
    return { body: {
      available: !!(row?.enabled && row.client_id && row.client_secret_enc), connected: !!t && t.status === 'ok', needsReconnect: !!t && t.status !== 'ok',
      twistUserId: t?.twist_user_id ?? null, connectedAt: t?.created_at ?? null,
      dmsSync: !!row?.sync_dms, dmsImportedAt: t?.dms_imported_at ?? null, history: historyStatus(db, ws, user.id),
    } };
  };

  const connect = (ctx: Ctx): Result => {
    const { user, ws } = member(ctx);
    const auth = ctx.auth!;
    needHttps();
    const row = syncRow(db, ws);
    if (!row?.enabled || !row.client_id || !row.client_secret_enc) throw badRequest('Twist sync is not set up for this workspace', 'not_configured');
    const state = randomBytes(24).toString('base64url');
    ctx.mutate(target(ws), () => {
      run(db, 'DELETE FROM twist_oauth_states WHERE created_at < ?', now() - STATE_TTL);
      run(db, 'INSERT INTO twist_oauth_states (state_hash, workspace_id, user_id, session_hash, generation, client_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        hashToken(state), ws, user.id, auth.tokenHash, row.generation, row.client_id, now());
    });
    return { body: { url: authorizeUrl(row.oauth_base ?? TWIST_WEB, row.client_id, state, redirectUri()) } };
  };

  // No sign-in at the registry: the browser comes back from Twist, and the session that started
  // the connection is checked against the stored state here.
  const callback = async (ctx: Ctx): Promise<Result | Response> => {
    const c = ctx.c;
    const auth = requireAuth(c);
    const user = auth.user;
    const stateHash = hashToken(c.req.query('state') ?? '');
    const pending = one<{ workspace_id: number; user_id: number; session_hash: string | null; generation: number | null; client_id: string | null; created_at: number }>(db,
      'SELECT workspace_id, user_id, session_hash, generation, client_id, created_at FROM twist_oauth_states WHERE state_hash = ?', stateHash);
    if (!pending || pending.created_at < now() - STATE_TTL) throw badRequest('This Twist sign-in link has expired; start again', 'oauth_state');
    if (pending.user_id !== user.id || pending.session_hash !== auth.tokenHash) throw forbidden('This Twist sign-in was started in another session');
    run(db, 'DELETE FROM twist_oauth_states WHERE state_hash = ?', stateHash);
    const ws = pending.workspace_id;
    const back = (q: string) => c.redirect('/settings/import?ws=' + ws + '&' + q);
    if (c.req.query('error')) return back('error=denied');
    const usable = () => {
      const r = syncRow(db, ws);
      return r?.enabled && r.client_id && r.client_secret_enc && workspaceRole(db, ws, user.id) && r.generation === pending.generation && r.client_id === pending.client_id ? r : null;
    };
    const row = usable();
    const secret = row && open(keys(), row.client_secret_enc, twistClientSecretAad(ws));
    if (!row?.client_id || !secret) return back('error=not_configured');
    let token: { accessToken: string; refreshToken: string | null; expiresIn: number | null; scope: string | null };
    try {
      token = await exchangeCode(doFetch, row.oauth_base ?? TWIST_WEB, { clientId: row.client_id, clientSecret: secret, code: c.req.query('code') ?? '', redirectUri: redirectUri() });
    } catch {
      return back('error=exchange');
    }
    const revoke = () => revokeToken(doFetch, row.oauth_base ?? TWIST_WEB, { clientId: row.client_id!, clientSecret: secret, accessToken: token.accessToken });
    let twistUser: any;
    try {
      twistUser = await new TwistApi({ token: token.accessToken, baseUrl: row.api_base, fetch: engine().options.fetch }).get('users/get_session_user');
    } catch {
      await revoke();
      return back('error=exchange');
    }
    if (mapBySource(db, ws, 'user', twistUser.id)?.local_id !== user.id) {
      await revoke();
      return back('error=account_mismatch');
    }
    const stored = ctx.mutate(target(ws), () => {
      if (!usable()) {
        noteAudit(ctx.requestId, { status: 'not_configured' });
        return false;
      }
      run(db,
        'INSERT INTO twist_user_tokens (workspace_id, user_id, twist_user_id, access_token_enc, refresh_token_enc, expires_at, scope, status, last_error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, \'ok\', NULL, ?) ' +
          'ON CONFLICT(workspace_id, user_id) DO UPDATE SET twist_user_id = excluded.twist_user_id, access_token_enc = excluded.access_token_enc, refresh_token_enc = excluded.refresh_token_enc, ' +
          "expires_at = excluded.expires_at, scope = excluded.scope, status = 'ok', last_error = NULL, created_at = excluded.created_at, dms_imported_at = NULL",
        ws, user.id, twistUser.id, seal(keys(), token.accessToken, twistUserTokenAad('access', ws, user.id)),
        token.refreshToken ? seal(keys(), token.refreshToken, twistUserTokenAad('refresh', ws, user.id)) : null,
        token.expiresIn ? now() + token.expiresIn : null, token.scope, now());
      run(db, "UPDATE twist_outbox SET next_at = 0 WHERE workspace_id = ? AND user_id = ? AND status = 'pending'", ws, user.id);
      syncLog(db, ws, 'info', 'Connected a Twist account', { kind: 'user', localId: user.id, twistId: twistUser.id });
      return true;
    });
    if (!stored) {
      await revoke();
      return back('error=not_configured');
    }
    return back('connected=1');
  };

  const disconnect = async (ctx: Ctx): Promise<Result> => {
    const { user, ws } = member(ctx);
    const t = one<{ access_token_enc: string }>(db, 'SELECT access_token_enc FROM twist_user_tokens WHERE workspace_id = ? AND user_id = ?', ws, user.id);
    if (!t) return { body: ok };
    const row = syncRow(db, ws);
    const secret = row && open(keys(), row.client_secret_enc, twistClientSecretAad(ws));
    const token = open(keys(), t.access_token_enc, twistUserTokenAad('access', ws, user.id));
    ctx.mutate(target(ws), () => run(db, 'DELETE FROM twist_user_tokens WHERE workspace_id = ? AND user_id = ?', ws, user.id));
    if (row?.client_id && secret && token) await revokeToken(doFetch, row.oauth_base ?? TWIST_WEB, { clientId: row.client_id, clientSecret: secret, accessToken: token });
    return { body: ok };
  };

  return {
    getSettings, updateSettings, setScope, enable, disable, runNow, resumeMapping, removeHere, resolveHold, listQuarantine, decideQuarantine, readLog,
    connection, connect, callback, disconnect,
  };
}

// Twist's webhook has no caller an audit row could name, so it stays outside the registry with
// the incoming webhooks.
const register: RouteModule = (api, deps) => {
  const { db } = deps;
  api.post('/sync/twist/hook/:secret', async (c) => {
    const secret = c.req.param('secret');
    const given = Buffer.from(secret);
    const row = secret.length >= 16
      ? all<{ workspace_id: number }>(db, 'SELECT workspace_id FROM twist_sync WHERE hook_secret IS NOT NULL')
        .map((r) => syncRow(db, r.workspace_id)!)
        .find((r) => r.hook_secret !== null && Buffer.byteLength(r.hook_secret) === given.length && timingSafeEqual(Buffer.from(r.hook_secret), given))
      : undefined;
    if (!row?.enabled) throw notFound();
    if (Number(c.req.header('content-length') ?? 0) > HOOK_BODY_LIMIT) throw new HttpError(413, 'too_large', 'Body too large');
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = c.req.raw.body?.getReader();
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > HOOK_BODY_LIMIT) {
        await reader.cancel().catch(() => {});
        throw new HttpError(413, 'too_large', 'Body too large');
      }
      chunks.push(value);
    }
    let body: any = null;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      body = null;
    }
    const num = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) ? v : undefined);
    const hint: { threadId?: number; conversationId?: number; commentId?: number; messageId?: number } = {};
    if (body && typeof body === 'object') {
      if (num(body.conversation_id)) {
        hint.conversationId = num(body.conversation_id);
        hint.messageId = num(body.id);
      } else if (num(body.thread_id)) {
        hint.threadId = num(body.thread_id);
        hint.commentId = num(body.id);
      } else if (num(body.channel_id) && 'title' in body) {
        hint.threadId = num(body.id);
      }
    }
    twistSync(deps).nudge(row.workspace_id, hint);
    return c.json(ok);
  });
};

export default register;

const built = new WeakMap<Deps, ReturnType<typeof handlers>>();
const handlersFor = (deps: Deps) => {
  let h = built.get(deps);
  if (!h) built.set(deps, (h = handlers(deps)));
  return h;
};

const BASE = '/workspaces/:ws/sync/twist';
const wsParams = z.object({ ws: z.coerce.number().int().positive() });
// Twist sync is a connected app on the workspace, so its settings, log and review queue need apps:admin.
const ADMIN_SCOPES = ['apps:admin'];

let operations: RouteEntry[] | undefined;

export function syncOperations(): RouteEntry[] {
  return (operations ??= legacyForPlainSessions(buildOperations()));
}

function buildOperations(): RouteEntry[] {
  type Name = keyof ReturnType<typeof handlers>;
  const route = (spec: Omit<RouteSpec<any, any, any>, 'handler' | 'tags'>, name: Name) =>
    defineRoute({ tags: ['sync'], ...spec, handler: (ctx) => handlersFor(ctx.deps)[name](ctx) });
  const adminRoute = (operationId: string, method: Method, path: string, summary: string, name: Name, body?: z.ZodType) =>
    route({ operationId, method, path: BASE + path, summary, scopes: ADMIN_SCOPES, params: wsParams, body }, name);
  return [
    adminRoute('getTwistSync', 'GET', '', 'Read the Twist sync settings and status', 'getSettings'),
    adminRoute('updateTwistSync', 'PUT', '', 'Change the Twist sync settings', 'updateSettings', settingsBody),
    adminRoute('setTwistSyncScope', 'PUT', '/scope', 'Choose the channels, and whether direct messages, sync with Twist', 'setScope', scopeBody),
    adminRoute('enableTwistSync', 'POST', '/enable', 'Turn Twist sync on', 'enable'),
    adminRoute('disableTwistSync', 'POST', '/disable', 'Turn Twist sync off; changes made meanwhile wait', 'disable'),
    adminRoute('runTwistSync', 'POST', '/run', 'Run a Twist sync cycle now', 'runNow'),
    adminRoute('resumeTwistMapping', 'POST', '/mappings/resume', 'Resume syncing a paused channel, thread or post', 'resumeMapping', resumeBody),
    adminRoute('removeMissingTwistThread', 'POST', '/mappings/remove-here', 'Remove a thread here that Twist no longer has', 'removeHere', localIdBody),
    adminRoute('resolveTwistHold', 'POST', '/holds/resolve', 'Keep a held conversation here only, or try it again', 'resolveHold', holdBody),
    adminRoute('listTwistQuarantine', 'GET', '/quarantine', 'List sends held for review', 'listQuarantine'),
    route({
      operationId: 'decideTwistQuarantine', method: 'POST', path: BASE + '/quarantine/:id', summary: 'Link, resend or drop a send held for review',
      scopes: ADMIN_SCOPES, params: wsParams.extend({ id: z.coerce.number().int().positive() }), body: quarantineBody,
    }, 'decideQuarantine'),
    adminRoute('listTwistSyncLog', 'GET', '/log', 'Read the Twist sync log, newest first', 'readLog'),
    route({ operationId: 'getTwistConnection', method: 'GET', path: BASE + '/me', summary: 'Whether your Twist account is connected', scopes: ['workspace:read'], params: wsParams }, 'connection'),
    // Connecting an account is consent, so it takes a signed-in session, like the OAuth screens.
    route({ operationId: 'connectTwist', method: 'POST', path: BASE + '/connect', summary: 'Start connecting your Twist account', sessionOnly: true, params: wsParams }, 'connect'),
    route({ operationId: 'disconnectTwist', method: 'DELETE', path: BASE + '/me', summary: 'Disconnect your Twist account', sessionOnly: true, params: wsParams }, 'disconnect'),
    route({ operationId: 'completeTwistConnection', method: 'GET', path: '/sync/twist/oauth/callback', summary: 'Where Twist sends you back after connecting', auth: 'none' }, 'callback'),
  ];
}
