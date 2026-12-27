import { z } from 'zod';
import { legacyForPlainSessions } from '../api/lists.ts';
import { defineRoute, type HandlerContext, type RouteEntry } from '../api/registry.ts';
import { isScoped } from '../auth/credentials.ts';
import { all, nextId, now, one, run } from '../db/db.ts';
import { badRequest, HttpError, notFound, unauthorized } from '../errors.ts';
import { ok, type Auth } from '../http.ts';
import { isPushServiceEndpoint, vapidKeys } from '../services/push.ts';
const base64url = z.string().min(8).max(512).regex(/^[A-Za-z0-9_-]+=*$/);
const MAX_SUBSCRIPTIONS = 20;

const DEVICE_TOKEN: Record<'ios' | 'android' | 'macos' | 'windows', (token: string) => boolean> = {
  ios: (t) => /^[0-9a-f]{64,200}$/i.test(t),
  macos: (t) => /^[0-9a-f]{64,200}$/i.test(t),
  android: (t) => /^[A-Za-z0-9_:-]{100,4096}$/.test(t),
  windows: (t) => isPushServiceEndpoint(t),
};

type Ctx = HandlerContext<any, any, any>;

// Push carries previews of everything its person can see, past any scope or channel limit, so only
// the apps register devices: sessions, and the legacy tokens older apps signed in with.
function appAuth(ctx: Ctx): Auth {
  const auth = ctx.auth!;
  if (isScoped(auth.credential)) throw new HttpError(403, 'session_required', 'Push devices are registered by the apps, not by API credentials');
  return auth;
}

function save(ctx: Ctx, kind: 'webpush' | 'relay', endpoint: string, keys: object, platform: string | null) {
  const { db } = ctx.deps;
  const auth = appAuth(ctx);
  return ctx.mutate({ type: 'push_subscription' }, () => {
    const session = auth.via === 'session' ? auth.tokenHash : null;
    // A device registered through a legacy token ends with that credential (revokeCredentialIds).
    const credentialId = auth.via === 'api_token' && auth.credential.id !== null
      ? one<{ id: number }>(db, 'SELECT id FROM credentials WHERE id = ? AND revoked_at IS NULL', auth.credential.id)?.id ?? null
      : null;
    if (session ? !one(db, 'SELECT 1 FROM sessions WHERE token_hash = ?', session) : credentialId === null) throw unauthorized();
    const existing = one<{ id: number }>(db, 'SELECT id FROM push_subscriptions WHERE endpoint = ? AND user_id = ?', endpoint, auth.user.id);
    if (existing) {
      run(db, 'UPDATE push_subscriptions SET session_token_hash = ?, api_token_id = NULL, credential_id = ?, kind = ?, keys = ?, platform = ? WHERE id = ?',
        session, credentialId, kind, JSON.stringify(keys), platform, existing.id);
      return existing.id;
    }
    const old = all<{ id: number }>(db, 'SELECT id FROM push_subscriptions WHERE user_id = ? ORDER BY created_at DESC, id DESC', auth.user.id);
    for (const r of old.slice(MAX_SUBSCRIPTIONS - 1)) run(db, 'DELETE FROM push_subscriptions WHERE id = ?', r.id);
    const id = nextId(db, 'push_subscriptions');
    run(db,
      `INSERT INTO push_subscriptions (id, user_id, session_token_hash, credential_id, kind, endpoint, keys, platform, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, auth.user.id, session, credentialId, kind, endpoint, JSON.stringify(keys), platform, now());
    return id;
  });
}

const subscriptionSchema = z.object({ subscription: z.object({ id: z.number(), kind: z.enum(['webpush', 'relay']), platform: z.string().optional() }) });

let operations: RouteEntry[] | undefined;

export function pushOperations(): RouteEntry[] {
  return (operations ??= legacyForPlainSessions(buildOperations()));
}

function buildOperations(): RouteEntry[] {
  const vapid = defineRoute({
    operationId: 'getVapidPublicKey',
    method: 'GET',
    path: '/push/vapid-public-key',
    summary: "The server's public key for Web Push subscriptions",
    tags: ['push'],
    responses: { 200: z.object({ publicKey: z.string() }) },
    handler: (ctx) => ({ body: { publicKey: vapidKeys(ctx.deps.db, ctx.deps.config).publicKey } }),
  });

  const webpush = defineRoute({
    operationId: 'createPushSubscription',
    method: 'POST',
    path: '/push/subscriptions',
    summary: 'Register a browser for Web Push',
    tags: ['push'],
    body: z.object({
      endpoint: z.string().max(2048),
      keys: z.object({ p256dh: base64url, auth: base64url }),
    }),
    responses: { 201: subscriptionSchema },
    handler: (ctx) => {
      const body = ctx.input.body;
      if (!isPushServiceEndpoint(body.endpoint)) throw badRequest('endpoint must be an https URL of a known push service');
      const id = save(ctx, 'webpush', new URL(body.endpoint).href, { p256dh: body.keys.p256dh, auth: body.keys.auth }, null);
      return { status: 201, body: { subscription: { id, kind: 'webpush' as const } } };
    },
  });

  const device = defineRoute({
    operationId: 'registerPushDevice',
    method: 'POST',
    path: '/push/devices',
    summary: 'Register a phone or desktop app for push through the relay',
    tags: ['push'],
    body: z.object({
      platform: z.enum(['ios', 'android', 'macos', 'windows']),
      token: z.string().trim().min(8).max(4096),
      // The APNs host the token belongs to: Xcode builds get sandbox tokens, TestFlight and App Store builds
      // production ones. Apps older than this field leave it out, and the relay falls back to its default.
      environment: z.enum(['sandbox', 'production']).optional(),
    }),
    responses: { 201: subscriptionSchema },
    handler: (ctx) => {
      const body = ctx.input.body;
      if (!DEVICE_TOKEN[body.platform](body.token)) throw badRequest('token is not a valid device token for this platform', 'invalid_device_token');
      const apns = body.platform === 'ios' || body.platform === 'macos';
      const id = save(ctx, 'relay', body.token, apns && body.environment ? { environment: body.environment } : {}, body.platform);
      return { status: 201, body: { subscription: { id, kind: 'relay' as const, platform: body.platform } } };
    },
  });

  const remove = defineRoute({
    operationId: 'deletePushSubscription',
    method: 'DELETE',
    path: '/push/subscriptions/:id',
    summary: 'Stop push to a device',
    tags: ['push'],
    params: z.object({ id: z.coerce.number().int().positive() }),
    responses: { 200: z.object({ ok: z.literal(true) }) },
    handler: (ctx) => {
      const userId = appAuth(ctx).user.id;
      ctx.mutate({ type: 'push_subscription', id: ctx.input.params.id }, () => {
        const res = run(ctx.deps.db, 'DELETE FROM push_subscriptions WHERE id = ? AND user_id = ?', ctx.input.params.id, userId);
        if (!res.changes) throw notFound('Subscription not found');
      });
      return { body: ok };
    },
  });

  return [vapid, webpush, device, remove];
}
