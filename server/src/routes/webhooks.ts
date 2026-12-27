import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { hashToken, newToken } from '../auth/crypto.ts';
import { all, jsonParse, nextId, now, one, run, tx } from '../db/db.ts';
import type { ChannelRow } from '../db/rows.ts';
import { badRequest, conflict, forbidden, HttpError, notFound } from '../errors.ts';
import { idParam, ok, readJson, requireUser, type Env, type RouteModule } from '../http.ts';
import { RateLimiter } from '../ratelimit.ts';
import { canSeeChannel, canSeeConversation, mayInstall, requireChannel, requireRole, workspaceRole } from '../permissions.ts';
import { postMessage, requireConversation, MAX_CONTENT } from '../services/conversations.ts';
import { announceIntegrationUser, createIntegrationUser, removeIntegrationUser } from '../services/integration-users.ts';
import { WEBHOOK_EVENTS } from '../services/outgoing-webhooks.ts';
import { checkOutboundUrl, SsrfError } from '../services/ssrf.ts';
import { adoptLegacyWebhooks, deleteEndpoint } from '../services/webhook-delivery.ts';
import { slackMessage, slackPost } from '../services/slack-format.ts';
import { sealStored, webhookSecretAad } from '../services/stored-secrets.ts';
import { createCommentRecord } from './comments.ts';
import { createThreadRecord, getThread } from './threads.ts';

type IncomingRow = {
  id: number;
  workspace_id: number;
  channel_id: number | null;
  conversation_id: number | null;
  name: string;
  avatar_url: string | null;
  created_by: number | null;
  created_at: number;
  disabled: number;
  // The integration user the hook posts as (API-SPEC 3.2); its creator only vouches for it.
  user_id: number | null;
};

type OutgoingRow = {
  id: number; workspace_id: number; target_url: string; events: string; created_by: number | null; created_at: number; active: number;
  migrated_to: number | null;
};

const HOOK_LIMIT_PER_MINUTE = 60;
const MAX_OUTGOING_PER_WORKSPACE = 20;
const HOOK_BODY_LIMIT = 256 * 1024;

const incomingJson = (h: IncomingRow) => ({
  id: h.id,
  workspaceId: h.workspace_id,
  channelId: h.channel_id,
  conversationId: h.conversation_id,
  name: h.name,
  avatarUrl: h.avatar_url,
  createdBy: h.created_by,
  userId: h.user_id,
  createdAt: h.created_at,
  disabled: !!h.disabled,
});

const outgoingJson = (h: OutgoingRow) => ({
  id: h.id,
  workspaceId: h.workspace_id,
  targetUrl: h.target_url,
  events: jsonParse<string[]>(h.events, []),
  createdBy: h.created_by,
  createdAt: h.created_at,
  active: !!h.active,
});

// An outgoing webhook is delivered as a legacy webhook endpoint (durable, retried, with a delivery
// log) and keeps its id and shape here. Whether it's active is the endpoint's state.
const OUTGOING = `SELECT o.id, o.workspace_id, o.target_url, o.events, o.created_by, o.created_at, o.migrated_to,
  CASE WHEN e.id IS NULL THEN o.active ELSE e.status = 'enabled' END AS active
  FROM outgoing_webhooks o LEFT JOIN webhook_endpoints e ON e.id = o.migrated_to`;

const webUrl = z.string().max(2000).refine((v) => {
  try {
    return ['http:', 'https:'].includes(new URL(v).protocol);
  } catch {
    return false;
  }
}, 'Expected an http(s) URL');

const register: RouteModule = (api, deps) => {
  const { db, config } = deps;
  const hookLimiter = new RateLimiter(HOOK_LIMIT_PER_MINUTE, 60_000);

  function postToChannel(
    hook: IncomingRow,
    creator: number,
    body: { content: string; title?: string; threadId?: number },
    mask: { name: string; avatarUrl: string | null },
  ) {
    const channel = one<ChannelRow>(db, 'SELECT * FROM channels WHERE id = ?', hook.channel_id!);
    if (!channel) throw notFound('Channel not found');
    if (channel.archived) throw conflict('This channel is archived', 'archived');
    const common = { content: body.content, creatorId: creator, creatorName: mask.name, mask, actorId: null };
    if (body.threadId !== undefined) {
      const thread = getThread(db, body.threadId);
      if (!thread || thread.deleted || thread.channel_id !== channel.id) throw notFound('Thread not found');
      const comment = createCommentRecord(deps, { ...common, thread });
      return { id: comment.id, threadId: thread.id };
    }
    if (!body.title) throw badRequest('title is required when threadId is not given', 'validation_error');
    const thread = createThreadRecord(deps, { ...common, channel, title: body.title });
    return { id: thread.id, threadId: thread.id };
  }

  function postFromHook(hook: IncomingRow, body: { content: string; title?: string; threadId?: number }) {
    const mask = { name: hook.name, avatarUrl: hook.avatar_url };
    // Whoever made the hook still vouches for it: it stops when they could no longer install it (an
    // admin loses admin, or a member's team turns Prevent members from installing integrations back
    // on) or lose sight of its channel or conversation. Its posts are its integration user's.
    const creator = hook.created_by;
    if (creator == null || hook.user_id == null) throw notFound('Webhook not found');
    if (hook.disabled) throw forbidden('This webhook is disabled');
    const sees = hook.conversation_id !== null ? canSeeConversation(db, creator, hook.conversation_id) : canSeeChannel(db, creator, hook.channel_id!);
    // While the team stops members installing integrations, a member's hook is refused but kept, so
    // it works again once an admin lifts that.
    if (sees && workspaceRole(db, hook.workspace_id, creator) === 'USER' && !mayInstall(db, hook.workspace_id, creator)) {
      throw new HttpError(403, 'integrations_prevented', 'Members can’t use integrations in this team right now');
    }
    if (!sees || !mayInstall(db, hook.workspace_id, creator)) {
      run(db, 'UPDATE incoming_webhooks SET disabled = 1 WHERE id = ?', hook.id);
      throw forbidden('This webhook is disabled');
    }
    if (hook.conversation_id !== null) {
      const row = postMessage(deps, { conversationId: hook.conversation_id, creator: hook.user_id, content: body.content, mask, markReadFor: null });
      return { id: row.id, conversationId: row.conversation_id };
    }
    return postToChannel(hook, hook.user_id, body, mask);
  }

  // Senders written for Slack look for its answers: "ok", or an error's name, as plain text.
  function postFromSlack(c: Context<Env>, hook: IncomingRow, message: Record<string, unknown> | null) {
    const post = message && slackPost(message);
    if (!post) return c.text(message ? 'no_text' : 'invalid_payload', 400);
    if (post.content.length > MAX_CONTENT) return c.text('msg_too_long', 400);
    try {
      postFromHook(hook, hook.conversation_id !== null ? { content: post.content } : { content: post.body, title: post.title || hook.name });
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      if (err.status === 403) return c.text('action_prohibited', 403);
      if (err.status === 404) return c.text('channel_not_found', 404);
      if (err.code === 'archived') return c.text('channel_is_archived', 410);
      throw err;
    }
    return c.text('ok');
  }

  // Admins see every incoming hook; anyone else sees the ones they made.
  api.get('/workspaces/:ws/webhooks/incoming', (c) => {
    const user = requireUser(c);
    const wsId = idParam(c, 'ws');
    const admin = requireRole(db, wsId, user.id) === 'ADMIN';
    const rows = all<IncomingRow>(db,
      `SELECT * FROM incoming_webhooks WHERE workspace_id = ? ${admin ? '' : 'AND created_by = ?'} ORDER BY id`, wsId, ...(admin ? [] : [user.id]));
    return c.json({ webhooks: rows.map(incomingJson) });
  });

  api.post('/workspaces/:ws/webhooks/incoming', async (c) => {
    const user = requireUser(c);
    const wsId = idParam(c, 'ws');
    requireRole(db, wsId, user.id);
    if (!mayInstall(db, wsId, user.id)) throw forbidden('Admins only');
    const body = await readJson(c, z.object({
      name: z.string().trim().min(1).max(80),
      channelId: z.number().int().positive().optional(),
      conversationId: z.number().int().positive().optional(),
      avatarUrl: webUrl.nullish(),
    }));
    if ((body.channelId === undefined) === (body.conversationId === undefined)) {
      throw badRequest('Provide exactly one of channelId or conversationId', 'validation_error');
    }
    if (body.channelId !== undefined) {
      const channel = requireChannel(db, user.id, body.channelId);
      if (channel.workspace_id !== wsId) throw notFound('Channel not found');
    } else {
      const conv = requireConversation(db, user.id, body.conversationId!);
      if (conv.workspace_id !== wsId) throw notFound('Conversation not found');
    }
    const token = newToken();
    const id = tx(db, () => {
      const id = nextId(db, 'incoming_webhooks');
      const author = createIntegrationUser(db, wsId, body.name);
      run(db,
        `INSERT INTO incoming_webhooks (id, workspace_id, channel_id, conversation_id, name, avatar_url, token_hash, created_by, created_at, user_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, wsId, body.channelId ?? null, body.conversationId ?? null, body.name, body.avatarUrl ?? null, hashToken(token), user.id, now(), author);
      return id;
    });
    const row = one<IncomingRow>(db, 'SELECT * FROM incoming_webhooks WHERE id = ?', id)!;
    announceIntegrationUser(deps, wsId, row.user_id!);
    return c.json({ webhook: incomingJson(row), url: `${config.publicUrl}/api/v1/hooks/${token}`, token }, 201);
  });

  api.delete('/workspaces/:ws/webhooks/incoming/:id', (c) => {
    const user = requireUser(c);
    const wsId = idParam(c, 'ws');
    const admin = requireRole(db, wsId, user.id) === 'ADMIN';
    const hook = one<IncomingRow>(db, 'SELECT * FROM incoming_webhooks WHERE id = ? AND workspace_id = ?', idParam(c), wsId);
    // Someone else's hook looks the same as a missing one to a member.
    if (!hook || (!admin && hook.created_by !== user.id)) throw notFound('Webhook not found');
    tx(db, () => {
      run(db, 'DELETE FROM incoming_webhooks WHERE id = ?', hook.id);
      if (hook.user_id !== null) removeIntegrationUser(db, wsId, hook.user_id);
    });
    return c.json(ok);
  });

  api.get('/workspaces/:ws/webhooks/outgoing', (c) => {
    const user = requireUser(c);
    const wsId = idParam(c, 'ws');
    requireRole(db, wsId, user.id, 'ADMIN');
    const rows = all<OutgoingRow>(db, `${OUTGOING} WHERE o.workspace_id = ? ORDER BY o.id`, wsId);
    return c.json({ webhooks: rows.map(outgoingJson) });
  });

  api.post('/workspaces/:ws/webhooks/outgoing', async (c) => {
    const user = requireUser(c);
    const wsId = idParam(c, 'ws');
    requireRole(db, wsId, user.id, 'ADMIN');
    const body = await readJson(c, z.object({
      targetUrl: z.string().trim().max(2000),
      events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).max(WEBHOOK_EVENTS.length),
    }));
    try {
      checkOutboundUrl(body.targetUrl, { allowHttp: config.allowHttpWebhooks });
    } catch (err) {
      if (err instanceof SsrfError) throw badRequest(err.message, 'invalid_url');
      throw err;
    }
    const secret = newToken();
    const id = tx(db, () => {
      const count = one<{ n: number }>(db, 'SELECT count(*) AS n FROM outgoing_webhooks WHERE workspace_id = ?', wsId)!.n;
      if (count >= MAX_OUTGOING_PER_WORKSPACE) throw badRequest('Too many outgoing webhooks', 'limit_reached');
      const id = nextId(db, 'outgoing_webhooks');
      run(db,
        'INSERT INTO outgoing_webhooks (id, workspace_id, target_url, events, secret, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        id, wsId, body.targetUrl, JSON.stringify([...new Set(body.events)]), sealStored(config, webhookSecretAad(id), secret), user.id, now());
      adoptLegacyWebhooks(db, config, id);
      return id;
    });
    const row = one<OutgoingRow>(db, `${OUTGOING} WHERE o.id = ?`, id)!;
    return c.json({ webhook: outgoingJson(row), secret }, 201);
  });

  api.delete('/workspaces/:ws/webhooks/outgoing/:id', (c) => {
    const user = requireUser(c);
    const wsId = idParam(c, 'ws');
    requireRole(db, wsId, user.id, 'ADMIN');
    const hook = one<OutgoingRow>(db, 'SELECT * FROM outgoing_webhooks WHERE id = ? AND workspace_id = ?', idParam(c), wsId);
    if (!hook) throw notFound('Webhook not found');
    tx(db, () => {
      if (hook.migrated_to !== null) deleteEndpoint(db, hook.migrated_to);
      run(db, 'DELETE FROM outgoing_webhooks WHERE id = ?', hook.id);
    });
    return c.json(ok);
  });

  api.post('/hooks/:token',
    bodyLimit({ maxSize: HOOK_BODY_LIMIT, onError: () => { throw new HttpError(413, 'too_large', 'Payload is too large'); } }),
    async (c) => {
      const tokenHash = hashToken(c.req.param('token'));
      const hook = one<IncomingRow>(db, 'SELECT * FROM incoming_webhooks WHERE token_hash = ?', tokenHash);
      if (!hook) throw notFound('Webhook not found');
      if (!hookLimiter.hit('incoming-hook', tokenHash)) throw new HttpError(429, 'rate_limited', 'Too many requests');
      const message = await c.req.text().then((raw) => slackMessage(raw, c.req.header('content-type')), () => undefined);
      if (message !== undefined) return postFromSlack(c, hook, message);
      const body = await readJson(c, z.object({
        content: z.string().min(1).max(MAX_CONTENT),
        title: z.string().trim().min(1).max(300).optional(),
        threadId: z.number().int().positive().optional(),
      }));
      return c.json(postFromHook(hook, body), 201);
    });
};

export default register;
