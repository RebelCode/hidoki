import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { emailInEnabled } from '../services/email-in.ts';
import type { Context } from 'hono';
import { z } from 'zod';
import { auditedWrite, noteAudit } from '../api/audit.ts';
import { syntheticOperation } from '../api/boundary.ts';
import { composeMail, mailText } from '../i18n/mail.ts';
import { currentHashPrefix, hashParams, hashPassword, hashToken, needsRehash, verifyPassword } from '../auth/crypto.ts';
import { createSession, DEVICE_COOKIE, DEVICE_TTL, LEGACY_DEVICE_COOKIE, forgetDevices, forgetSessionDevices, knownDevice, rememberDevice } from '../auth/sessions.ts';
import { all, now, one, run, tx, type DB } from '../db/db.ts';
import type { Role, WorkspaceRow } from '../db/rows.ts';
import { badRequest, conflict, HttpError } from '../errors.ts';
import { clearSessionCookie, clientKey, ok, readJson, setSessionCookie, type RouteModule } from '../http.ts';
import { userJson, workspaceJson } from '../services/serialize.ts';
import { claimablePlaceholders, claimNote, claimPlaceholder, createPasswordReset, findUserByEmail, getUser, insertUser, isClaimable, memberWorkspaces } from '../services/users.ts';
import { revokeUserGrants } from '../auth/oauth.ts';
import { enabledProviders } from '../auth/signin.ts';
import { revokeMintedAgentKeys, revokePersonalCredentials } from './credentials.ts';
import { clearSetupCode, needsSetup, setupCodeMatches } from '../services/setup.ts';
import { createWorkspace } from '../services/workspaces.ts';

export const passwordSchema = z.string().min(8, 'Password must be at least 8 characters').max(200);
// For checking a password someone already has; set ones are 200 at most, this only stops padding.
export const PASSWORD_INPUT_MAX = 1024;
const RESET_TTL = 3600;
const emailSchema = z.string().trim().min(1).max(254);
const DEVICE_PATH = '/api/v1/auth';
// Compat: a device remembered before the rename sent its cookie under the old name.
const deviceCookie = (c: Context) => getCookie(c, DEVICE_COOKIE) ?? getCookie(c, LEGACY_DEVICE_COOKIE);

const legacyHashParams = (db: DB) =>
  all<{ h: string }>(db, 'SELECT DISTINCT password_hash AS h FROM users WHERE password_hash IS NOT NULL AND password_hash NOT LIKE ?', `${currentHashPrefix()}%`)
    .map((r) => hashParams(r.h))
    .filter((p) => p !== null);

const register: RouteModule = (api, deps) => {
  const { db, config, billing } = deps;

  const limit = (namespace: string, key: string) => {
    if (!deps.limiter.hit(namespace, key)) throw new HttpError(429, 'rate_limited', 'Too many attempts, try again later');
  };

  api.get('/setup-status', (c) => {
    const pending = needsSetup(db);
    // Listed only when one is on, so a server without them answers as it always has.
    const signInProviders = pending ? [] : enabledProviders(config);
    return c.json({ needsSetup: pending, setupCodeRequired: pending, signupAllowed: config.allowSignup && !pending, supportEmail: config.supportEmail, ...(signInProviders.length ? { signInProviders } : {}), ...(emailInEnabled(config) ? { emailInEnabled: true } : {}) });
  });

  api.post('/setup', async (c) => {
    const body = await readJson(c, z.object({
      name: z.string().trim().min(1).max(100),
      email: z.email(),
      password: passwordSchema,
      workspaceName: z.string().trim().min(1).max(100),
      setupCode: z.string().trim().min(1).max(100),
    }));
    limit('setup:ip', clientKey(c, config));
    const check = () => {
      if (!needsSetup(db)) throw conflict('Setup has already been completed', 'already_setup');
      if (!setupCodeMatches(db, body.setupCode)) {
        throw new HttpError(403, 'invalid_setup_code', 'That setup code is wrong. The current code is printed in the server log.');
      }
    };
    check();
    const hash = await hashPassword(body.password, c.req.raw.signal);
    const { userId, workspaceId, token } = tx(db, () => {
      check();
      clearSetupCode(db);
      const userId = insertUser(db, { email: body.email, name: body.name, passwordHash: hash });
      const workspaceId = createWorkspace(db, body.workspaceName, userId, billing?.trialEndsAtFor(userId), config.defaultAccent);
      return { userId, workspaceId, token: createSession(db, userId, c.req.header('user-agent'), config.sessionLifetime) };
    });
    setSessionCookie(c, config, token);
    const ws = one<WorkspaceRow>(db, 'SELECT * FROM workspaces WHERE id = ?', workspaceId)!;
    return c.json({ user: userJson(getUser(db, userId)!, true), token, workspace: workspaceJson(ws, 'ADMIN', billing) }, 201);
  });

  api.post('/auth/login', async (c) => {
    const body = await readJson(c, z.object({ email: emailSchema, password: z.string().min(1).max(PASSWORD_INPUT_MAX) }));
    const ip = clientKey(c, config);
    const email = body.email.toLowerCase();
    const { login } = deps;
    const ipHold = login.ip.begin(ip);
    const pairHold = ipHold && login.pair.begin(`${email}|${ip}`, ip);
    if (!ipHold || !pairHold) {
      ipHold?.release();
      throw new HttpError(429, 'rate_limited', 'Too many attempts, try again later');
    }
    const found = findUserByEmail(db, body.email);
    const user = found && !found.removed ? found : null;
    const device = user ? knownDevice(db, deviceCookie(c), user.id) : null;
    const attempt = device ? null : login.backoff.begin(email);
    let outcome: 'ok' | 'fail' | null = null;
    try {
      if (attempt && !attempt.fail) {
        c.header('Retry-After', String(attempt.waitSec));
        throw new HttpError(429, 'rate_limited', 'Too many failed sign-ins for this account. Try again later, or reset your password to sign in now.');
      }
      const ok = await verifyPassword(body.password, user?.password_hash ?? null, { signal: c.req.raw.signal, pad: () => legacyHashParams(db) });
      outcome = ok && user ? 'ok' : 'fail';
    } finally {
      if (outcome === 'fail') {
        pairHold.fail();
        ipHold.fail();
        attempt?.fail?.();
      } else if (outcome === 'ok') {
        pairHold.clear();
        ipHold.release();
        if (attempt?.fail) attempt.succeed();
      } else {
        pairHold.release();
        ipHold.release();
        if (attempt?.fail) attempt.release();
      }
    }
    if (outcome !== 'ok' || !user) throw new HttpError(401, 'invalid_credentials', 'Wrong email or password');
    const upgraded = needsRehash(user.password_hash!) ? await hashPassword(body.password, c.req.raw.signal) : null;
    // A sign-in is audited under the person who signed in; nobody is authenticated yet.
    const signIn = { operation: syntheticOperation('signIn'), credential: null, user, target: { type: 'user', id: user.id }, delegation: null, requestId: c.get('requestId') };
    const { token, deviceToken } = deps.boundary.mutate(signIn, () => {
      const current = one<{ password_hash: string | null; removed: number }>(db, 'SELECT password_hash, removed FROM users WHERE id = ?', user.id);
      if (!current || current.removed || current.password_hash !== user.password_hash) {
        throw new HttpError(401, 'invalid_credentials', 'Wrong email or password');
      }
      if (upgraded) run(db, 'UPDATE users SET password_hash = ? WHERE id = ?', upgraded, user.id);
      const token = createSession(db, user.id, c.req.header('user-agent'), config.sessionLifetime);
      if (device) run(db, 'DELETE FROM known_devices WHERE token_hash = ?', device);
      return { token, deviceToken: rememberDevice(db, user.id, hashToken(token)) };
    });
    setSessionCookie(c, config, token);
    setCookie(c, DEVICE_COOKIE, deviceToken, {
      httpOnly: true,
      sameSite: 'Strict',
      secure: config.publicUrl.startsWith('https:'),
      path: DEVICE_PATH,
      maxAge: DEVICE_TTL,
    });
    deleteCookie(c, LEGACY_DEVICE_COOKIE, { path: DEVICE_PATH }); // compat: replaced by the device cookie just set
    return c.json({ user: userJson(user, true), token });
  });

  api.post('/auth/logout', (c) => {
    const auth = c.get('auth');
    if (auth?.via === 'session') {
      auditedWrite(deps, c, 'signOut', { type: 'user', id: auth.user.id }, () => {
        run(db, 'DELETE FROM sessions WHERE token_hash = ?', auth.tokenHash);
        forgetSessionDevices(db, auth.tokenHash);
      });
      deps.hub.revoke(auth.tokenHash);
    }
    for (const device of [getCookie(c, DEVICE_COOKIE), getCookie(c, LEGACY_DEVICE_COOKIE)]) {
      if (device) run(db, 'DELETE FROM known_devices WHERE token_hash = ?', hashToken(device));
    }
    clearSessionCookie(c);
    deleteCookie(c, DEVICE_COOKIE, { path: DEVICE_PATH });
    deleteCookie(c, LEGACY_DEVICE_COOKIE, { path: DEVICE_PATH }); // compat: pre-rename device cookie
    return c.json(ok);
  });

  api.post('/auth/password-reset', async (c) => {
    const body = await readJson(c, z.object({ email: emailSchema }));
    limit('reset:ip', clientKey(c, config));
    limit('reset:email', body.email.toLowerCase());
    const user = findUserByEmail(db, body.email);
    if (user && !user.removed && !user.bot && (!user.pending || isClaimable(db, user.id))) {
      const link = createPasswordReset(db, config.publicUrl, user.id);
      void Promise.resolve().then(() => deps.mailer.send(composeMail(db, user.email, 'passwordReset', { link }, user.lang))).catch((err) => console.error('Password reset email failed:', err instanceof Error ? err.message : err));
    } else if (!user) {
      // No account holds this email. Only placeholders migration 60 moved off the single-tenant
      // instance are claimed this way; for anything else nothing is sent, so nothing is revealed.
      const claims = claimablePlaceholders(db, body.email);
      if (claims.length) {
        const lines = claims.map((p) => `${(p.workspaces ?? mailText('en', 'noWorkspace')).replace(/\s+/g, ' ')}: ${createPasswordReset(db, config.publicUrl, p.id)}`);
        void Promise.resolve().then(() => deps.mailer.send(composeMail(db, body.email.trim(), 'claimAccount', { url: config.publicUrl, links: lines.join('\n') }))).catch((err) => console.error('Claim email failed:', err instanceof Error ? err.message : err));
      }
    }
    return c.json(ok);
  });

  api.post('/auth/password-reset/confirm', async (c) => {
    const body = await readJson(c, z.object({ token: z.string().min(1), password: passwordSchema }));
    const tokenHash = hashToken(body.token);
    const usable = () => {
      const row = one<{ user_id: number; created_at: number; used_at: number | null }>(db,
        'SELECT user_id, created_at, used_at FROM password_resets WHERE token_hash = ?', tokenHash);
      if (!row || row.used_at || row.created_at < now() - RESET_TTL) throw badRequest('This reset link is invalid or has expired', 'invalid_token');
      return row;
    };
    usable();
    const hash = await hashPassword(body.password, c.req.raw.signal);
    const { userId, minted, logins } = auditedWrite(deps, c, 'confirmPasswordReset', { type: 'user' }, () => {
      const row = usable();
      noteAudit(c.get('requestId'), { targetId: row.user_id });
      // Claiming an imported account shows in the audit log of the team it was imported into.
      if (getUser(db, row.user_id)?.pending) noteAudit(c.get('requestId'), { ...claimNote(row.user_id, true), workspaceIds: memberWorkspaces(db, row.user_id) });
      claimPlaceholder(db, row.user_id, null);
      run(db, 'UPDATE users SET password_hash = ?, pending = 0 WHERE id = ?', hash, row.user_id);
      run(db, 'UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL', now(), row.user_id);
      run(db, 'DELETE FROM sessions WHERE user_id = ?', row.user_id);
      revokePersonalCredentials(db, row.user_id);
      revokeUserGrants(db, row.user_id);
      const minted = revokeMintedAgentKeys(db, row.user_id);
      run(db, 'DELETE FROM email_changes WHERE user_id = ?', row.user_id);
      run(db, 'DELETE FROM push_subscriptions WHERE user_id = ?', row.user_id);
      // A Google or Apple login someone else connected would otherwise outlive the reset.
      const logins = run(db, 'DELETE FROM user_logins WHERE user_id = ?', row.user_id).changes;
      run(db, 'DELETE FROM sign_in_attempts WHERE user_id = ?', row.user_id);
      deps.login.backoff.clear(one<{ email: string }>(db, 'SELECT email FROM users WHERE id = ?', row.user_id)!.email);
      forgetDevices(db, row.user_id);
      return { userId: row.user_id, minted, logins };
    });
    deps.hub.revokeUser(userId);
    for (const hash of minted.hashes) deps.hub.revoke(hash);
    // The confirmation says what else the reset ended, so the person knows to mint new agent keys.
    return c.json({ ...ok, agentKeysRevoked: minted.agentKeys, webhookEndpointsDisabled: minted.webhookEndpoints, loginsDisconnected: logins });
  });
};


export default register;
