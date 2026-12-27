import type { MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { noteAudit } from '../api/audit.ts';
import { problem } from '../api/problems.ts';
import { defineRoute, type HandlerContext, type RouteEntry } from '../api/registry.ts';
import { HttpError } from '../errors.ts';
import { clientKey, type RouteModule } from '../http.ts';
import { isAdmin, requireChannel } from '../permissions.ts';
import { RateLimiter } from '../ratelimit.ts';
import { requireConversation } from '../services/conversations.ts';
import { MailParseError } from '../services/mime.ts';
import { addressRow, emailInAddress, emailInEnabled, emailInLimits, getOrCreateAddress, receiveMail, resetAddress, secretMatches, type EmailInKind } from '../services/email-in.ts';
import { channelTarget, idParams, requireThread, threadTarget } from './threads.ts';

type Ctx = HandlerContext<any, any, any>;

const addressSchema = z.object({
  object: z.literal('email_address'),
  kind: z.enum(['thread', 'channel', 'conversation']),
  targetId: z.number().int(),
  address: z.string(),
});

function load(ctx: Ctx, kind: EmailInKind, id: number): { workspaceId: number; canReset: boolean } {
  const { db } = ctx.deps;
  const user = ctx.user!;
  if (!emailInEnabled(ctx.deps.config)) throw problem('not-found', { detail: 'Email-in is turned off on this server' });
  if (kind === 'thread') {
    const t = requireThread(db, user.id, id);
    ctx.authorize(threadTarget(t));
    return { workspaceId: t.workspace_id, canReset: t.creator === user.id || isAdmin(db, t.workspace_id, user.id) };
  }
  if (kind === 'channel') {
    const ch = requireChannel(db, user.id, id);
    ctx.authorize(channelTarget(ch));
    return { workspaceId: ch.workspace_id, canReset: ch.creator === user.id || isAdmin(db, ch.workspace_id, user.id) };
  }
  const conv = requireConversation(db, user.id, id);
  ctx.authorize({ type: 'conversation', id: conv.id, workspaceId: conv.workspace_id, conversationId: conv.id });
  return { workspaceId: conv.workspace_id, canReset: true };
}

const place = { thread: 'threads', channel: 'channels', conversation: 'conversations' } as const;
const scope = { thread: 'threads:write', channel: 'threads:write', conversation: 'messages:write' } as const;

const body = (ctx: Ctx, kind: EmailInKind, id: number, token: string) => ({
  object: 'email_address' as const,
  kind,
  targetId: id,
  address: emailInAddress(ctx.deps.config, token),
});

export const emailInOperations = (): RouteEntry[] => (['thread', 'channel', 'conversation'] as const).flatMap((kind) => {
  const noun = kind === 'conversation' ? 'conversation' : kind;
  const get = defineRoute({
    operationId: `get${kind[0]!.toUpperCase()}${kind.slice(1)}EmailAddress`,
    method: 'POST',
    path: `/${place[kind]}/:id/email-address`,
    summary: `Get the private email address that posts into this ${noun}, making one the first time`,
    tags: [place[kind]],
    scopes: [scope[kind]],
    peopleOnly: true,
    params: idParams(),
    responses: { 200: addressSchema },
    handler: (ctx) => {
      const { id } = ctx.input.params;
      const { workspaceId } = load(ctx, kind, id);
      const row = ctx.mutate({ type: kind, id, workspaceId }, () => {
        const made = !addressRow(ctx.deps.db, kind, id);
        const r = getOrCreateAddress(ctx.deps.db, kind, id, workspaceId, ctx.user!.id);
        if (made) noteAudit(ctx.requestId, { targetType: kind, targetId: id });
        return r;
      });
      return { body: body(ctx, kind, id, row.token) };
    },
  });
  const reset = defineRoute({
    operationId: `reset${kind[0]!.toUpperCase()}${kind.slice(1)}EmailAddress`,
    method: 'POST',
    path: `/${place[kind]}/:id/email-address/reset`,
    summary: `Disable this ${noun}'s email address and get a new one`,
    tags: [place[kind]],
    scopes: [scope[kind]],
    peopleOnly: true,
    params: idParams(),
    responses: { 200: addressSchema },
    handler: (ctx) => {
      const { id } = ctx.input.params;
      const { workspaceId, canReset } = load(ctx, kind, id);
      if (!canReset) throw problem('forbidden', { detail: `Only an admin or whoever started this ${noun} can disable its email address` });
      const row = ctx.mutate({ type: kind, id, workspaceId }, () => {
        const r = resetAddress(ctx.deps.db, kind, id, workspaceId, ctx.user!.id);
        noteAudit(ctx.requestId, { targetType: kind, targetId: id });
        return r;
      });
      return { body: body(ctx, kind, id, row.token) };
    },
  });
  return [get, reset];
});

const bearerToken = (header: string | undefined) => /^Bearer\s+(\S+)$/i.exec(header ?? '')?.[1] ?? null;

const basicPassword = (header: string | undefined) => {
  const m = /^Basic\s+(\S+)$/i.exec(header ?? '');
  if (!m) return null;
  const decoded = Buffer.from(m[1]!, 'base64').toString();
  return decoded.slice(decoded.indexOf(':') + 1);
};

// The mail provider's webhook: the raw message in the body and the shared secret as a Bearer
// token, an X-Inbound-Secret header, or the password of Basic auth (what Postmark and Mailgun can send).
const inbound: RouteModule = (api, deps) => {
  const { config } = deps;
  const limits = emailInLimits();
  // Per address, before the secret is even compared, so guessing it online isn't practical.
  const perIp = new RateLimiter(120, 60_000);
  const overall = new RateLimiter(600, 60_000);
  if (!emailInEnabled(config)) return;
  const refuse = () => {
    throw new HttpError(413, 'too_large', 'Message is too large');
  };
  // In front of the body limit too, so a flood of oversized posts spends the limits as well.
  const metered: MiddlewareHandler = async (c, next) => {
    if (!perIp.hit('email-in-ip', clientKey(c, config)) || !overall.hit('email-in', 'all')) throw new HttpError(429, 'rate_limited', 'Too many requests');
    await next();
  };
  api.post('/inbound/email', metered, bodyLimit({ maxSize: config.inboundEmailMaxBytes, onError: refuse }), async (c) => {
    const given = c.req.header('x-inbound-secret') ?? bearerToken(c.req.header('authorization')) ?? basicPassword(c.req.header('authorization'));
    if (!secretMatches(given, config.inboundEmailSecret!)) throw new HttpError(401, 'unauthorized', 'Bad inbound email secret');
    const raw = Buffer.from(await c.req.arrayBuffer());
    if (raw.length === 0) throw new HttpError(400, 'validation_error', 'Empty message');
    const hints = [c.req.query('to'), c.req.header('x-envelope-to')].flatMap((v) => (v ? v.split(',') : [])).map((v) => v.replace(/^.*</, '').replace(/>.*$/, '').trim());
    let results;
    try {
      results = await receiveMail(deps, limits, raw, hints);
    } catch (err) {
      if (!(err instanceof MailParseError)) throw err;
      if (err.message === 'busy') throw new HttpError(429, 'rate_limited', 'Too many messages at once, try again later');
      throw new HttpError(422, 'unparseable', 'This message could not be read');
    }
    if (!results) throw new HttpError(404, 'not_found', 'No such address');
    // A rate-limited or read-only delivery is retried by the provider; the targets it already reached skip it as a duplicate.
    return c.json({ results }, results.some((r) => r.reason === 'rate_limited' || r.reason === 'read_only') ? 429 : 200);
  });
};

export default inbound;
