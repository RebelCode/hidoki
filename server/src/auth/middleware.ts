import { randomBytes } from 'node:crypto';
import type { Context, MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie } from 'hono/cookie';
import { problem } from '../api/problems.ts';
import { CURRENT_VERSION, effectiveVersion, requestedVersion } from '../api/versions.ts';
import { BRAND } from '../brand.ts';
import { HttpError } from '../errors.ts';
import { clientIp, setSessionCookie, type Api, type Auth, type Deps, type Env } from '../http.ts';
import { isScoped, resolveCredential, type CredentialKind, type Resolution } from './credentials.ts';
import { LEGACY_CSRF_VALUE } from '../legacy.ts';
import { legacyCutoff, LEGACY_SESSION_COOKIE, renewSession, SESSION_COOKIE, sessionStillValid } from './sessions.ts';
import { now } from '../db/db.ts';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
export const CSRF_HEADER = 'x-requested-with';
// Compat: the Mac and iPhone apps send the pre-rename value until they're updated.
const CSRF_VALUES = new Set<string | undefined>([BRAND.slug, LEGACY_CSRF_VALUE]);
export const hasCsrfHeader = (c: { req: { header(name: string): string | undefined } }) => CSRF_VALUES.has(c.req.header(CSRF_HEADER));
// Apple posts its sign-in answer from its own site, so that one callback can't carry the CSRF header.
const PUBLIC_HOOKS = ['/api/v1/hooks/', '/api/v1/sync/twist/hook/'];
// Apple posts its answer cross-site and the mail provider posts deliveries; only these exact paths.
const PUBLIC_PATHS = new Set(['/api/v1/auth/oauth/apple/callback', '/api/v1/inbound/email']);
// Stripe posts its events here, only when hosted billing is on.
const STRIPE_WEBHOOK = '/api/v1/billing/stripe-webhook';

export const newRequestId = () => `req_${randomBytes(12).toString('base64url')}`;

// Mounted on the outer app and on /api/v1, so a compat re-dispatch through api.request gets an id too.
export function requestIds(): MiddlewareHandler<Env> {
  return async (c, next) => {
    let id = c.get('requestId');
    if (!id) c.set('requestId', (id = newRequestId()));
    await next();
    if (c.res.headers.has('x-request-id')) return;
    try {
      c.res.headers.set('x-request-id', id);
    } catch {
      c.res = new Response(c.res.body, c.res);
      c.res.headers.set('x-request-id', id);
    }
  };
}

const INVALID: Record<Exclude<Resolution, { status: 'ok' }>['reason'], string> = {
  expired: 'This credential has expired',
  revoked: 'This credential has been revoked',
  audience: "This credential isn't valid for this API",
};

// An in-process re-dispatch from another surface (the /mcp server) hands over the credential it
// already resolved. The key is a symbol on the Hono env, which no HTTP request can set.
export const INTERNAL_AUTH = Symbol('internal-auth');

export function authMiddleware(deps: Deps): MiddlewareHandler<Env> {
  return async (c, next) => {
    c.set('apiVersion', CURRENT_VERSION);
    const header = requestedVersion(c);
    const internal = (c.env as { [INTERNAL_AUTH]?: Auth } | undefined)?.[INTERNAL_AUTH];
    if (internal) {
      c.set('apiVersion', effectiveVersion(header, internal.credential.apiVersion));
      c.set('auth', internal);
      return next();
    }
    const bearer = c.req.header('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
    if (bearer) {
      const r = resolveCredential(deps.db, bearer, 'api', { ip: clientIp(c, deps.config) });
      c.set('apiVersion', effectiveVersion(header, r?.credential.apiVersion));
      if (r?.status === 'invalid') {
        throw problem('unauthorized', {
          detail: INVALID[r.reason],
          headers: { 'www-authenticate': `Bearer error="invalid_token", error_description="${INVALID[r.reason]}"` },
        });
      }
      if (r?.status === 'ok' && r.credential.kind === 'session') renewSession(deps.db, r.credential.tokenHash, deps.config);
      c.set('auth', r ? { user: r.user, via: r.credential.kind === 'session' ? 'session' : 'api_token', tokenHash: r.credential.tokenHash, cookie: false, credential: r.credential } : null);
      await next();
      if (r?.credential.legacy) announceSunset(c, legacyCutoff(deps.db));
      return;
    }
    c.set('apiVersion', effectiveVersion(header, null));
    const pathname = new URL(c.req.url).pathname;
    if (PUBLIC_PATHS.has(pathname) || PUBLIC_HOOKS.some((p) => pathname.startsWith(p)) || (deps.billing && pathname === STRIPE_WEBHOOK)) {
      c.set('auth', null);
      return next();
    }
    if (!SAFE_METHODS.has(c.req.method) && !hasCsrfHeader(c)) {
      throw new HttpError(403, 'csrf', 'Missing X-Requested-With header');
    }
    const current = getCookie(c, SESSION_COOKIE);
    // Compat: a browser signed in before the rename holds the old cookie name.
    const legacy = current ? undefined : getCookie(c, LEGACY_SESSION_COOKIE);
    const cookie = current ?? legacy;
    const r = cookie ? resolveCredential(deps.db, cookie, 'api') : null;
    const session = r?.status === 'ok' && r.credential.kind === 'session';
    const renewed = session ? renewSession(deps.db, r.credential.tokenHash, deps.config) : null;
    c.set('auth', session
      ? { user: r.user, via: 'session', tokenHash: r.credential.tokenHash, cookie: true, credential: r.credential }
      : null);
    await next();
    // Re-issue the cookie for a renamed or extended session, unless the request set or cleared it
    // itself or ended the session (sign-out, sign out everywhere).
    if (!session || (!legacy && renewed === null)) return;
    if (c.res.headers.getSetCookie().some((h) => h.startsWith(SESSION_COOKIE + '='))) return;
    if (!sessionStillValid(deps.db, r.credential.tokenHash)) return;
    setSessionCookie(c, deps.config, cookie!, renewed === null ? undefined : renewed - now());
    if (legacy) deleteCookie(c, LEGACY_SESSION_COOKIE, { path: '/' });
  };
}

// RFC 8594: a legacy token's every answer names the day it stops working, so a client can swap it
// (POST /me/tokens/exchange) or warn its owner before then.
function announceSunset(c: Context, cutoff: number | null): void {
  if (cutoff === null) return;
  const value = new Date(cutoff * 1000).toUTCString();
  try {
    c.res.headers.set('sunset', value);
  } catch {
    c.res = new Response(c.res.body, c.res);
    c.res.headers.set('sunset', value);
  }
}

const scopedRefusal = () => problem('insufficient-scope', {
  detail: "This route doesn't accept scoped credentials yet; use a session or a legacy token",
  headers: { 'www-authenticate': 'Bearer error="insufficient_scope"' },
});

// Routes outside the registry deny by default: only sessions and legacy * tokens get through.
export const refuseScoped: MiddlewareHandler<Env> = async (c, next) => {
  const auth = c.get('auth');
  if (auth && isScoped(auth.credential)) throw scopedRefusal();
  await next();
};

// The Twist-compatible routes (/api/v3, /api/v4) take what a person's script holds: a session, a
// legacy token, or a personal access token. Agent keys and app tokens use /api/v1. The adapter
// forwards each call to /api/v1 with the same credential, so a PAT's scopes and channel list apply
// there unchanged. A token that doesn't resolve falls through, and /api/v1 answers it with 401.
const COMPAT_KINDS = new Set<CredentialKind>(['session', 'pat']);

const compatRefusal = () => problem('insufficient-scope', {
  detail: "The Twist-compatible routes take a session or a personal access token; agents and apps use /api/v1",
  headers: { 'www-authenticate': 'Bearer error="insufficient_scope"' },
});

// Mounted ahead of the compat routes, which resolve no credential themselves.
export function compatCredentials(deps: Deps): MiddlewareHandler {
  return async (c, next) => {
    const bearer = c.req.header('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
    const r = bearer ? resolveCredential(deps.db, bearer, 'api') : null;
    if (r && !COMPAT_KINDS.has(r.credential.kind)) throw compatRefusal();
    await next();
    if (r?.status === 'ok' && r.credential.legacy) announceSunset(c, legacyCutoff(deps.db));
  };
}

const VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'all', 'options']);

// Hands a legacy RouteModule an API whose every route starts with refuseScoped. A route that
// moves into the registry stops registering here, and scoped credentials gain it then.
export function outsideRegistry(api: Api): Api {
  return new Proxy(api, {
    get(target, prop, receiver) {
      if (prop === 'on') {
        return (method: string | string[], path: string | string[], ...handlers: MiddlewareHandler<Env>[]) =>
          (target as any).on(method, path, refuseScoped, ...handlers);
      }
      if (typeof prop === 'string' && VERBS.has(prop)) {
        return (path: unknown, ...handlers: MiddlewareHandler<Env>[]) => {
          if (typeof path !== 'string') throw new Error(`outsideRegistry: api.${prop} needs a path`);
          return (target as any)[prop](path, refuseScoped, ...handlers);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
