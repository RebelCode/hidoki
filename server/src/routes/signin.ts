import { timingSafeEqual } from 'node:crypto';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import { noteAudit } from '../api/audit.ts';
import { syntheticOperation } from '../api/boundary.ts';
import { defineRoute, type RouteEntry } from '../api/registry.ts';
import { hashToken } from '../auth/crypto.ts';
import { requireFresh } from '../auth/fresh.ts';
import { createSession, resolveToken, SESSION_COOKIE } from '../auth/sessions.ts';
import {
  authorizeUrl, enabledProviders, exchangeCode, isProvider, PROVIDER_NAMES, PROVIDERS, randomValue, SignInError, verifyIdToken,
  type Identity, type ProviderId,
} from '../auth/signin.ts';
import { BRAND } from '../brand.ts';
import { composeMail } from '../i18n/mail.ts';
import { all, now, one, run, tx, type DB } from '../db/db.ts';
import type { UserRow } from '../db/rows.ts';
import { conflict, HttpError, notFound } from '../errors.ts';
import { clientKey, readJson, setSessionCookie, type Deps, type RouteModule } from '../http.ts';
import { RateLimiter } from '../ratelimit.ts';
import { needsSetup } from '../services/setup.ts';
import { findUserByAnyEmail, getUser, insertUser, isOwnEmail } from '../services/users.ts';
import { invitePlaceholder, usableInvite } from './invites.ts';

export const SIGN_IN_COOKIE = `${BRAND.slug}_signin`;
// The invite a sign-in started from stays in the browser; the attempt row keeps only its hash.
const INVITE_COOKIE = `${BRAND.slug}_signin_invite`;
const COOKIE_PATH = '/api/v1/auth/oauth';
const ATTEMPT_TTL = 600;

// invite_token holds the invite's hash; the token itself is in the browser's INVITE_COOKIE.
type Attempt = {
  state_hash: string; provider: string; browser_hash: string; nonce: string; code_verifier: string;
  user_id: number | null; invite_token: string | null; next_path: string | null; from_path: string; created_at: number;
};

// Only a path on this site: never another origin, so a sign-in link can't bounce someone away. It's
// kept normalised, since "/..//evil.example" only turns into "//evil.example" once resolved.
export function sitePath(value: string | null | undefined): string | null {
  if (!value || value.length > 500 || !value.startsWith('/') || value.startsWith('//')) return null;
  if (/[\\\x00-\x1f\x7f]/.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value, 'http://x');
  } catch {
    return null;
  }
  if (url.origin !== 'http://x' || url.pathname.startsWith('//')) return null;
  return url.pathname + url.search;
}

// Added as text, not re-resolved through URL, so the path stays the one sitePath checked.
const withError = (path: string, provider: ProviderId, code: string) => {
  const safe = sitePath(path) ?? '/login';
  return `${safe}${safe.includes('?') ? '&' : '?'}signin_error=${encodeURIComponent(code)}&provider=${provider}`;
};

const sameHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

// Apple sends the person's name only the first time, as JSON in a form field; it names the new account.
function appleName(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const name = (JSON.parse(raw) as { name?: { firstName?: unknown; lastName?: unknown } }).name;
    const full = [name?.firstName, name?.lastName].filter((p): p is string => typeof p === 'string').join(' ').trim();
    return full || null;
  } catch {
    return null;
  }
}

const usable = (user: UserRow | undefined): user is UserRow => !!user && !user.removed && !user.bot;

const register: RouteModule = (api, deps) => {
  const { db, config } = deps;
  // Per client address: starting writes a row, and finishing calls the provider.
  const limiter = new RateLimiter(30, 15 * 60 * 1000);
  const limit = (c: Context, kind: string) => {
    if (!limiter.hit(kind, clientKey(c, config))) throw new HttpError(429, 'rate_limited', 'Too many attempts, try again later');
  };

  const enabled = (raw: string): ProviderId => {
    if (!isProvider(raw) || !config.signIn[raw]) throw notFound('This sign-in method is not turned on');
    return raw;
  };

  api.post('/auth/oauth/:provider/start', async (c) => {
    const provider = enabled(c.req.param('provider'));
    if (needsSetup(db)) throw new HttpError(403, 'setup_required', 'Finish setup before anyone signs in');
    const body = await readJson(c, z.object({
      intent: z.enum(['signin', 'connect']).default('signin'),
      next: z.string().max(500).optional(),
      from: z.string().max(500).optional(),
      invite: z.string().min(1).max(200).optional(),
    }));
    limit(c, 'start');
    let userId: number | null = null;
    if (body.intent === 'connect') {
      // Connecting adds a way into the account, so only the person's own signed-in session may ask.
      const auth = c.get('auth');
      if (!auth || auth.credential.kind !== 'session') throw new HttpError(403, 'session_required', 'Connect a login from a signed-in session');
      // A stolen session alone mustn't be able to add a way back in that outlives a password reset.
      if (auth.user.password_hash) requireFresh(db, auth);
      userId = auth.user.id;
    }
    const state = randomValue();
    const nonce = randomValue();
    const verifier = randomValue();
    const browser = randomValue();
    tx(db, () => {
      run(db, 'DELETE FROM sign_in_attempts WHERE created_at < ?', now() - ATTEMPT_TTL);
      run(db, `INSERT INTO sign_in_attempts (state_hash, provider, browser_hash, nonce, code_verifier, user_id, invite_token, next_path, from_path, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        hashToken(state), provider, hashToken(browser), nonce, verifier, userId, body.invite ? hashToken(body.invite) : null, sitePath(body.next),
        sitePath(body.from) ?? (body.intent === 'connect' ? '/settings/password' : '/login'), now());
    });
    const cookie = { httpOnly: true, sameSite: 'Lax', secure: config.publicUrl.startsWith('https:'), path: COOKIE_PATH, maxAge: ATTEMPT_TTL } as const;
    setCookie(c, SIGN_IN_COOKIE, browser, cookie);
    if (body.invite) setCookie(c, INVITE_COOKIE, body.invite, cookie);
    else deleteCookie(c, INVITE_COOKIE, { path: COOKIE_PATH });
    return c.json({ url: authorizeUrl(config, provider, { state, nonce, verifier }) });
  });

  // Apple posts its answer as a form, from its own site, so the browser sends no Lax cookie with it.
  // Turning it into a GET on the same address is a top-level navigation, which does carry the cookie.
  api.post('/auth/oauth/:provider/callback', async (c) => {
    const provider = enabled(c.req.param('provider'));
    const form = await c.req.parseBody().catch(() => ({} as Record<string, unknown>));
    const q = new URLSearchParams();
    for (const key of ['code', 'state', 'error', 'user']) {
      const v = form[key];
      if (typeof v === 'string' && v.length <= 4000) q.set(key, v);
    }
    return c.redirect(`/api/v1/auth/oauth/${provider}/callback?${q}`, 303);
  });

  api.get('/auth/oauth/:provider/callback', async (c) => {
    const raw = c.req.param('provider');
    const q = c.req.query();
    const attempt = q.state ? tx(db, () => {
      const row = one<Attempt>(db, 'SELECT * FROM sign_in_attempts WHERE state_hash = ?', hashToken(q.state!));
      run(db, 'DELETE FROM sign_in_attempts WHERE state_hash = ? OR created_at < ?', hashToken(q.state!), now() - ATTEMPT_TTL);
      return row;
    }) : undefined;
    const browser = getCookie(c, SIGN_IN_COOKIE);
    const invite = getCookie(c, INVITE_COOKIE);
    deleteCookie(c, SIGN_IN_COOKIE, { path: COOKIE_PATH });
    if (invite) deleteCookie(c, INVITE_COOKIE, { path: COOKIE_PATH });
    if (!isProvider(raw) || !config.signIn[raw]) return c.redirect('/login', 303);
    const provider = raw;
    const fail = (code: string) => c.redirect(withError(attempt?.from_path ?? '/login', provider, code), 303);
    if (!attempt || attempt.provider !== provider || attempt.created_at < now() - ATTEMPT_TTL) return fail('failed');
    if (!browser || !sameHash(hashToken(browser), attempt.browser_hash)) return fail('failed');
    if (attempt.invite_token && (!invite || !sameHash(hashToken(invite), attempt.invite_token))) return fail('invite_invalid');
    if (q.error || !q.code) return fail(q.error === 'access_denied' || q.error === 'user_cancelled_authorize' ? 'cancelled' : 'failed');
    if (attempt.user_id !== null) {
      // A connect finishes only in a live session of the account that started it, so a password
      // reset or sign-out in between ends it. Read here: Apple's callback path resolves no session.
      const session = resolveToken(db, getCookie(c, SESSION_COOKIE));
      if (session?.via !== 'session' || session.user.id !== attempt.user_id) return fail('failed');
    }
    limit(c, 'finish');
    let identity: Identity;
    try {
      const idToken = await exchangeCode(config, provider, q.code, attempt.code_verifier);
      identity = await verifyIdToken(config, provider, idToken, attempt.nonce);
    } catch (err) {
      console.error(`Sign in with ${PROVIDER_NAMES[provider]} failed:`, err instanceof SignInError ? err.reason : err instanceof Error ? err.message : err);
      return fail('failed');
    }
    const outcome = resolve(deps, c.get('requestId'), provider, { ...attempt, invite_token: attempt.invite_token ? invite! : null }, identity, provider === 'apple' ? appleName(q.user) : identity.name);
    if ('error' in outcome) return fail(outcome.error);
    if (outcome.connected) return c.redirect(attempt.next_path ?? '/settings/password', 303);
    const user = getUser(db, outcome.userId)!;
    const token = deps.boundary.mutate({
      operation: syntheticOperation('signIn'), credential: null, user, target: { type: 'user', id: user.id }, delegation: null, requestId: c.get('requestId'),
    }, () => {
      run(db, 'UPDATE user_logins SET last_used_at = ? WHERE provider = ? AND subject = ?', now(), provider, identity.subject);
      return createSession(db, user.id, c.req.header('user-agent'), config.sessionLifetime);
    });
    setSessionCookie(c, config, token);
    return c.redirect(outcome.to ?? attempt.next_path ?? '/', 303);
  });
};

type Outcome = { error: string } | { connected: true } | { connected?: false; userId: number; to?: string };

// Who the verified identity is here. An existing account is reached by its saved login, or else by
// a verified email that is its primary or a confirmed extra. A new account needs a verified email
// and either an invite to that email or open sign-up.
function resolve(deps: Deps, requestId: string, provider: ProviderId, attempt: Attempt, identity: Identity, name: string | null): Outcome {
  const { db, config } = deps;
  const link = (userId: number) => run(db,
    'INSERT INTO user_logins (user_id, provider, subject, email, created_at) VALUES (?, ?, ?, ?, ?)', userId, provider, identity.subject, identity.email, now());
  const linked = () => one<{ user_id: number }>(db, 'SELECT user_id FROM user_logins WHERE provider = ? AND subject = ?', provider, identity.subject);
  const loginFor = (userId: number) => one<{ subject: string }>(db, 'SELECT subject FROM user_logins WHERE user_id = ? AND provider = ?', userId, provider);

  if (attempt.user_id !== null) {
    const user = getUser(db, attempt.user_id);
    if (!usable(user)) return { error: 'failed' };
    if (!identity.emailVerified) return { error: 'email_unverified' };
    if (!isOwnEmail(db, user, identity.email)) return { error: 'email_mismatch' };
    const owner = linked();
    if (owner && owner.user_id !== user.id) return { error: 'already_linked' };
    if (!owner) {
      deps.boundary.mutate({
        operation: syntheticOperation('connectLogin'), credential: null, user, target: { type: 'user', id: user.id }, delegation: null, requestId,
      }, () => {
        run(db, 'DELETE FROM user_logins WHERE user_id = ? AND provider = ?', user.id, provider);
        link(user.id);
      });
      tellConnected(deps, user.email, provider, identity.email);
    }
    return { connected: true };
  }

  return tx(db, (): Outcome => {
    const owner = linked();
    if (owner) {
      const user = getUser(db, owner.user_id);
      if (!usable(user) || user.pending) return { error: 'failed' };
      run(db, 'UPDATE user_logins SET email = ? WHERE provider = ? AND subject = ?', identity.email, provider, identity.subject);
      return { userId: user.id };
    }
    if (!identity.emailVerified) return { error: 'email_unverified' };
    const existing = findUserByAnyEmail(db, identity.email);
    if (existing) {
      if (!usable(existing)) return { error: 'failed' };
      // An imported account is claimed by email first, as a password reset does.
      if (existing.pending) return { error: 'claim_required' };
      if (loginFor(existing.id)) return { error: 'other_login' };
      if (!mayLinkByEmail(provider, identity, !!existing.password_hash)) return { error: 'connect_required' };
      link(existing.id);
      tellConnected(deps, existing.email, provider, identity.email);
      return { userId: existing.id };
    }
    let to: string;
    if (attempt.invite_token) {
      let invite;
      try {
        invite = usableInvite(db, attempt.invite_token);
      } catch {
        return { error: 'invite_invalid' };
      }
      if (invite.email.trim().toLowerCase() !== identity.email.toLowerCase()) return { error: 'invite_email_mismatch' };
      if (invitePlaceholder(db, invite) !== undefined) return { error: 'invite_form_required' };
      to = '/invite/' + encodeURIComponent(attempt.invite_token);
    } else {
      if (!config.allowSignup) return { error: 'signup_disabled' };
      to = '/new-workspace';
    }
    const userId = insertUser(db, { email: identity.email, name: (name ?? identity.email.split('@')[0]!).slice(0, 100), passwordHash: null });
    link(userId);
    return { userId, to };
  });
}

const GMAIL = new Set(['gmail.com', 'googlemail.com']);

// Signing in links an existing account by email only where the provider's word on who owns the
// address is good enough: an account with no password to take over, a Gmail address, or a Google
// Workspace account on its own domain. A work address can outlive the person it was given to, and a
// consumer Google account can be made on it, so anything else connects from Settings. An Apple
// private relay address is never anyone's account email to begin with.
export function mayLinkByEmail(provider: ProviderId, identity: Pick<Identity, 'email' | 'hd'>, hasPassword: boolean): boolean {
  const email = identity.email.toLowerCase();
  const domain = email.slice(email.lastIndexOf('@') + 1);
  if (provider === 'apple' && domain === 'privaterelay.appleid.com') return false;
  if (!hasPassword) return true;
  return provider === 'google' && (GMAIL.has(domain) || identity.hd === domain);
}

// Anyone who connected a login without the owner knowing is named in the owner's inbox.
function tellConnected(deps: Deps, to: string, provider: ProviderId, providerEmail: string): void {
  const name = PROVIDER_NAMES[provider];
  // Put together after the link is made, so a failure here only loses the mail.
  void Promise.resolve()
    .then(() => deps.mailer.send(composeMail(deps.db, to, 'loginConnected', { provider: name, url: deps.config.publicUrl, providerEmail })))
    .catch((err) => console.error('Login connected email failed:', err instanceof Error ? err.message : err));
}

const loginRows = (db: DB, userId: number) =>
  all<{ provider: string; email: string; created_at: number; last_used_at: number | null }>(db,
    'SELECT provider, email, created_at, last_used_at FROM user_logins WHERE user_id = ? ORDER BY id', userId)
    .map((r) => ({ provider: r.provider, email: r.email, connectedAt: r.created_at, lastUsedAt: r.last_used_at }));

const loginsBody = (deps: Deps, user: UserRow) => ({
  available: enabledProviders(deps.config),
  hasPassword: !!getUser(deps.db, user.id)?.password_hash,
  logins: loginRows(deps.db, user.id),
});

export function signInOperations(): RouteEntry[] {
  const listLogins = defineRoute({
    operationId: 'listLogins',
    method: 'GET',
    path: '/me/logins',
    summary: 'List the Google and Apple logins on your account',
    tags: ['me'],
    sessionOnly: true,
    handler: (ctx) => ({ body: loginsBody(ctx.deps, ctx.user!) }),
  });

  const deleteLogin = defineRoute({
    operationId: 'deleteLogin',
    method: 'DELETE',
    path: '/me/logins/:provider',
    summary: 'Disconnect a Google or Apple login from your account',
    tags: ['me'],
    sessionOnly: true,
    params: z.object({ provider: z.enum(PROVIDERS as [ProviderId, ...ProviderId[]]) }),
    handler: (ctx) => {
      const { deps } = ctx;
      const user = ctx.user!;
      const provider = ctx.input.params.provider;
      ctx.mutate({ type: 'user', id: user.id }, () => {
        noteAudit(ctx.requestId, { targetId: user.id });
        const others = one<{ n: number }>(deps.db, 'SELECT count(*) AS n FROM user_logins WHERE user_id = ? AND provider <> ?', user.id, provider)!.n;
        if (!getUser(deps.db, user.id)?.password_hash && !others) {
          throw conflict(`Set a password before you disconnect ${PROVIDER_NAMES[provider]}, so you can still log in: sign out, then use "Forgot password?" on the sign-in page.`, 'password_required');
        }
        const res = run(deps.db, 'DELETE FROM user_logins WHERE user_id = ? AND provider = ?', user.id, provider);
        if (!res.changes) throw notFound('That login is not connected');
      });
      return { body: loginsBody(deps, user) };
    },
  });

  return [listLogins, deleteLogin];
}

export default register;
