import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { noteAudit } from '../api/audit.ts';
import { legacyForPlainSessions } from '../api/lists.ts';
import { defineRoute, type HandlerContext, type RouteEntry } from '../api/registry.ts';
import { isScoped } from '../auth/credentials.ts';
import { hashPassword, hashToken, newToken, verifyPassword } from '../auth/crypto.ts';
import { requireFresh, requireSession } from '../auth/fresh.ts';
import { forgetDevices, forgetSessionDevices, legacyRetired, markReauthenticated, SESSION_TTL } from '../auth/sessions.ts';
import { all, now, one, run, tx } from '../db/db.ts';
import { badRequest, conflict, HttpError, notFound } from '../errors.ts';
import { ok, requireAuth, requireUser, type Deps } from '../http.ts';
import { AVATAR_MAX, cleanAvatar } from '../services/avatar-clean.ts';
import { dropAvatarVariant } from '../services/avatar-variant.ts';
import { storeFile } from '../services/files.ts';
import { imageInfo } from '../services/images.ts';
import { dndSchema } from '../services/dnd.ts';
import { meJson } from '../services/serialize.ts';
import { extraEmailOwner, findUserByEmail, getUser } from '../services/users.ts';
import { readUpload } from '../upload.ts';
import { PASSWORD_INPUT_MAX, passwordSchema } from './auth.ts';
import { auditInYourWorkspaces, publishUser as publishProfile } from './people.ts';
import { revokeUserGrants } from '../auth/oauth.ts';
import { revokeCredentialIds, revokeMintedAgentKeys, revokePersonalCredentials } from './credentials.ts';
import { exchangeLegacyTokenOperation } from './legacy-exchange.ts';
import { composeMail } from '../i18n/mail.ts';
import { LOCALES } from '../i18n/locales.ts';

const EMAIL_CHANGE_TTL = 24 * 3600;

const sessionId = (tokenHash: string) => createHash('sha256').update(`session:${tokenHash}`).digest('base64url').slice(0, 22);
type SessionRow = { token_hash: string; created_at: number; last_seen_at: number; expires_at: number; user_agent: string | null };

type TokenRow = { id: number; name: string; created_at: number; last_used_at: number | null };
const tokenJson = (t: TokenRow) => ({ id: t.id, name: t.name, createdAt: t.created_at, lastUsedAt: t.last_used_at });

const publishUser = (deps: Deps, userId: number) => publishProfile(deps, userId);

let operations: RouteEntry[] | undefined;

export function meOperations(): RouteEntry[] {
  return (operations ??= legacyForPlainSessions([...buildOperations(), ...accountOperations()]));
}

function buildOperations(): RouteEntry[] {
  // Profile and session details belong to the apps: sessions, and the legacy tokens older apps use.
  const appOnly = (ctx: HandlerContext<any, any, any>) => {
    if (ctx.credential && isScoped(ctx.credential)) throw new HttpError(403, 'session_required', 'This needs a signed-in session, not an API credential');
  };

  const updateMe = defineRoute({
    operationId: 'updateMe',
    method: 'PATCH',
    path: '/me',
    summary: 'Change your name, timezone and profile',
    tags: ['me'],
    body: z.object({
      name: z.string().trim().min(1).max(100).optional(),
      shortName: z.string().trim().max(50).optional(),
      email: z.email().optional(),
      timezone: z.string().trim().min(1).max(64).optional(),
      profession: z.string().trim().max(100).optional(),
      about: z.string().trim().max(1000).optional(),
      contact: z.string().trim().max(1000).optional(),
      displayEmail: z.boolean().optional(),
      lang: z.enum(LOCALES).optional(),
      // The first-run tour was finished or skipped. Only true is accepted; it's kept once and never cleared.
      tourCompleted: z.literal(true).optional(),
    }),
    handler: async (ctx) => {
      const { c, deps } = ctx;
      const { db, config, events } = deps;
      appOnly(ctx);
      const user = requireUser(c);
      const body = ctx.input.body;
      if (body.email && body.email.toLowerCase() !== user.email.toLowerCase()) {
        throw badRequest('Change your email with POST /me/email so the new address can be confirmed', 'email_change_requires_confirmation');
      }
      ctx.mutate({ type: 'user', id: user.id }, () => run(db,
        `UPDATE users SET name = coalesce(?, name), short_name = coalesce(?, short_name), email = coalesce(?, email),
         timezone = coalesce(?, timezone), profession = coalesce(?, profession), lang = coalesce(?, lang),
         lang_set = CASE WHEN ? IS NULL THEN lang_set ELSE 1 END,
         about = coalesce(?, about), contact = coalesce(?, contact), display_email = coalesce(?, display_email) WHERE id = ?`,
        body.name ?? null, body.shortName ?? null, body.email ?? null, body.timezone ?? null, body.profession ?? null,
        body.lang ?? null, body.lang ?? null, body.about ?? null, body.contact ?? null, body.displayEmail === undefined ? null : body.displayEmail ? 1 : 0, user.id));
      if (body.tourCompleted) {
        // Private to the person: their other open apps hear it so they stop showing the tour.
        ctx.mutate({ type: 'user', id: user.id }, () => run(db, 'UPDATE users SET tour_completed_at = ? WHERE id = ? AND tour_completed_at IS NULL', now(), user.id));
        events.toUsers([user.id], 'user.updated', null, meJson(getUser(db, user.id)!));
      }
      return { body: { user: publishUser(deps, user.id) } };
    },
  });

  const setDoNotDisturb = defineRoute({
    operationId: 'setDoNotDisturb',
    peopleOnly: true,
    method: 'PUT',
    path: '/me/dnd',
    summary: 'Set your Do Not Disturb schedule',
    tags: ['me'],
    scopes: ['inbox:write'],
    body: dndSchema,
    handler: async (ctx) => {
      const { c, deps } = ctx;
      const { db, config, events } = deps;
      const user = requireUser(c);
      const body = ctx.input.body;
      auditInYourWorkspaces(db, ctx.requestId, user.id, ctx.credential);
      ctx.mutate({ type: 'user', id: user.id }, () => {
        run(db, 'UPDATE users SET dnd = ? WHERE id = ?', JSON.stringify(body), user.id);
      });
      return { body: { user: meJson(getUser(db, user.id)!) } };
    },
  });

  const clearDoNotDisturb = defineRoute({
    operationId: 'clearDoNotDisturb',
    peopleOnly: true,
    method: 'DELETE',
    path: '/me/dnd',
    summary: 'Clear your Do Not Disturb schedule',
    tags: ['me'],
    scopes: ['inbox:write'],
    handler: (ctx) => {
      const { c, deps } = ctx;
      const { db, config, events } = deps;
      const user = requireUser(c);
      auditInYourWorkspaces(db, ctx.requestId, user.id, ctx.credential);
      ctx.mutate({ type: 'user', id: user.id }, () => {
        run(db, 'UPDATE users SET dnd = NULL WHERE id = ?', user.id);
      });
      return { body: { user: meJson(getUser(db, user.id)!) } };
    },
  });

  // Session-only (API-SPEC 3.2). The current password in the body re-authenticates the session, so
  // it doesn't also need to be fresh.
  const changePassword = defineRoute({
    operationId: 'changePassword',
    method: 'POST',
    path: '/me/password',
    summary: 'Change your password and sign out everywhere else',
    tags: ['me'],
    sessionOnly: true,
    body: z.object({ currentPassword: z.string().max(PASSWORD_INPUT_MAX), newPassword: passwordSchema }),
    handler: async (ctx) => {
      const { c, deps } = ctx;
      const { db, config, events } = deps;
      const auth = requireAuth(c);
      requireSession(auth);
      const body = ctx.input.body;
      // One attempt budget with /me/reauth, which guards the same password.
      if (!deps.limiter.hit('reauth', String(auth.user.id))) throw new HttpError(429, 'rate_limited', 'Too many attempts, try again later');
      if (!(await verifyPassword(body.currentPassword, auth.user.password_hash))) {
        throw new HttpError(401, 'invalid_credentials', 'Current password is wrong');
      }
      const hash = await hashPassword(body.newPassword);
      const ended = ctx.mutate({ type: 'user', id: auth.user.id }, () => {
        run(db, 'UPDATE users SET password_hash = ?, pending = 0 WHERE id = ?', hash, auth.user.id);
        const rows = all<{ token_hash: string }>(db, 'SELECT token_hash FROM sessions WHERE user_id = ? AND token_hash != ?', auth.user.id, auth.tokenHash);
        run(db, 'DELETE FROM sessions WHERE user_id = ? AND token_hash != ?', auth.user.id, auth.tokenHash);
        const tokens = revokePersonalCredentials(db, auth.user.id);
        tokens.push(...revokeUserGrants(db, auth.user.id));
        const minted = revokeMintedAgentKeys(db, auth.user.id);
        tokens.push(...minted.hashes);
        run(db, 'DELETE FROM email_changes WHERE user_id = ?', auth.user.id);
        run(db, 'DELETE FROM push_subscriptions WHERE user_id = ? AND session_token_hash IS NOT ?', auth.user.id, auth.tokenHash);
        forgetDevices(db, auth.user.id, auth.tokenHash);
        markReauthenticated(db, auth.tokenHash);
        return { hashes: [...rows.map((r) => r.token_hash), ...tokens], minted };
      });
      for (const hash of ended.hashes) deps.hub.revoke(hash);
      return { body: { ...ok, agentKeysRevoked: ended.minted.agentKeys, webhookEndpointsDisabled: ended.minted.webhookEndpoints } };
    },
  });

  const confirmEmailChange = defineRoute({
    operationId: 'confirmEmailChange',
    method: 'POST',
    path: '/me/email/confirm',
    summary: 'Confirm a new email from its link',
    tags: ['me'],
    auth: 'none',
    body: z.object({ token: z.string().min(1).max(200) }),
    handler: async (ctx) => {
      const { c, deps } = ctx;
      const { db, config, events } = deps;
      const body = ctx.input.body;
      const tokenHash = hashToken(body.token);
      const auth = c.get('auth');
      const { userId, ended } = ctx.mutate({ type: 'user' }, () => {
        const row = one<{ user_id: number; email: string; created_at: number }>(db,
          'SELECT user_id, email, created_at FROM email_changes WHERE token_hash = ?', tokenHash);
        if (!row || row.created_at < now() - EMAIL_CHANGE_TTL) throw badRequest('This link is invalid or has expired', 'invalid_token');
        noteAudit(c.get('requestId'), { targetId: row.user_id, changes: { email: [getUser(db, row.user_id)?.email, row.email] } });
        run(db, 'DELETE FROM email_changes WHERE user_id = ?', row.user_id);
        if (findUserByEmail(db, row.email) || extraEmailOwner(db, row.email) !== undefined) throw conflict('That email is already in use', 'email_taken');
        run(db, 'UPDATE users SET email = ? WHERE id = ?', row.email, row.user_id);
        run(db, 'UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL', now(), row.user_id);
        // Logins connected under the old address go with it, as the other sessions do.
        run(db, 'DELETE FROM user_logins WHERE user_id = ?', row.user_id);
        run(db, 'DELETE FROM sign_in_attempts WHERE user_id = ?', row.user_id);
        const keep = auth?.via === 'session' && auth.user.id === row.user_id ? auth.tokenHash : '';
        const ended = all<{ token_hash: string }>(db, 'SELECT token_hash FROM sessions WHERE user_id = ? AND token_hash != ?', row.user_id, keep);
        run(db, 'DELETE FROM sessions WHERE user_id = ? AND token_hash != ?', row.user_id, keep);
        forgetDevices(db, row.user_id, keep || null);
        return { userId: row.user_id, ended };
      });
      for (const r of ended) deps.hub.revoke(r.token_hash);
      return { body: { user: publishUser(deps, userId) } };
    },
  });

  const cancelEmailChange = defineRoute({
    operationId: 'cancelEmailChange',
    method: 'POST',
    path: '/me/email/cancel',
    summary: 'Cancel an email change from its link',
    tags: ['me'],
    auth: 'none',
    body: z.object({ token: z.string().min(1).max(200) }),
    handler: async (ctx) => {
      const { c, deps } = ctx;
      const { db, config, events } = deps;
      const body = ctx.input.body;
      ctx.mutate({ type: 'user' }, () => {
        const res = run(db, 'DELETE FROM email_changes WHERE cancel_token_hash = ?', hashToken(body.token));
        if (!res.changes) throw badRequest('This link is invalid, or the change was already confirmed or cancelled', 'invalid_token');
      });
      return { body: ok };
    },
  });

  const signOutOtherSessions = defineRoute({
    operationId: 'signOutOtherSessions',
    method: 'POST',
    path: '/me/sessions/sign-out-others',
    summary: 'Sign out every other session',
    tags: ['me'],
    sessionOnly: true,
    handler: (ctx) => {
      const { c, deps } = ctx;
      const { db, config, events } = deps;
      const auth = requireAuth(c);
      requireSession(auth);
      const keep = auth.tokenHash;
      const ended = ctx.mutate({ type: 'user', id: auth.user.id }, () => {
        const rows = all<{ token_hash: string }>(db, 'SELECT token_hash FROM sessions WHERE user_id = ? AND token_hash != ?', auth.user.id, keep);
        run(db, 'DELETE FROM sessions WHERE user_id = ? AND token_hash != ?', auth.user.id, keep);
        forgetDevices(db, auth.user.id, keep);
        return rows;
      });
      for (const r of ended) deps.hub.revoke(r.token_hash);
      return { body: { ended: ended.length } };
    },
  });

  const listSessions = defineRoute({
    operationId: 'listSessions',
    method: 'GET',
    path: '/me/sessions',
    summary: 'List your signed-in sessions',
    tags: ['me'],
    handler: (ctx) => {
      const { c, deps } = ctx;
      const { db, config, events } = deps;
      appOnly(ctx);
      const auth = requireAuth(c);
      const t = now();
      const rows = all<SessionRow>(db,
        'SELECT token_hash, created_at, last_seen_at, expires_at, user_agent FROM sessions WHERE user_id = ? AND expires_at > ? AND last_seen_at >= ? ORDER BY last_seen_at DESC',
        auth.user.id, t, t - SESSION_TTL);
      return { body: {
        sessions: rows.map((r) => ({
          id: sessionId(r.token_hash),
          createdAt: r.created_at,
          lastSeenAt: r.last_seen_at,
          expiresAt: r.expires_at,
          userAgent: r.user_agent || null,
          current: auth.via === 'session' && auth.tokenHash === r.token_hash,
        })),
      } };
    },
  });

  const revokeSession = defineRoute({
    operationId: 'revokeSession',
    method: 'DELETE',
    path: '/me/sessions/:id',
    summary: 'Sign out one session',
    tags: ['me'],
    sessionOnly: true,
    params: z.object({ id: z.string().min(1).max(64) }),
    handler: (ctx) => {
      const { c, deps } = ctx;
      const { db, config, events } = deps;
      const auth = requireAuth(c);
      requireSession(auth);
      const id = c.req.param('id');
      const row = all<{ token_hash: string }>(db, 'SELECT token_hash FROM sessions WHERE user_id = ?', auth.user.id).find((r) => sessionId(r.token_hash) === id);
      if (!row) throw notFound('Session not found');
      ctx.mutate({ type: 'user', id: auth.user.id }, () => {
        run(db, 'DELETE FROM sessions WHERE token_hash = ?', row.token_hash);
        forgetSessionDevices(db, row.token_hash);
      });
      deps.hub.revoke(row.token_hash);
      return { body: ok };
    },
  });

  // The legacy token endpoints, kept for scripts written against them. They mint unprefixed full-access
  // tokens until the cut-off; /me/credentials (routes/credentials.ts) is the scoped replacement.
  const LEGACY = "FROM credentials WHERE user_id = ? AND kind = 'pat' AND legacy = 1 AND revoked_at IS NULL";

  const listLegacyTokens = defineRoute({
    operationId: 'listLegacyTokens',
    method: 'GET',
    path: '/me/tokens',
    summary: 'List your legacy API tokens',
    tags: ['me'],
    sessionOnly: true,
    handler: (ctx) => {
      const { c, deps } = ctx;
      const { db, config, events } = deps;
      const auth = requireAuth(c);
      requireSession(auth);
      const rows = all<TokenRow>(db, `SELECT id, name, created_at, last_used_at ${LEGACY} ORDER BY id`, auth.user.id);
      return { body: { tokens: rows.map(tokenJson) } };
    },
  });

  const createLegacyToken = defineRoute({
    operationId: 'createLegacyToken',
    method: 'POST',
    path: '/me/tokens',
    summary: 'Create a legacy full-access API token',
    tags: ['me'],
    sessionOnly: true,
    body: z.object({ name: z.string().trim().min(1).max(100) }),
    handler: async (ctx) => {
      const { c, deps } = ctx;
      const { db, config, events } = deps;
      const auth = requireAuth(c);
      requireFresh(db, auth);
      const body = ctx.input.body;
      if (legacyRetired(db)) throw new HttpError(410, 'legacy_tokens_retired', 'Legacy tokens are retired; create a scoped token instead');
      const token = newToken();
      const t = now();
      const res = ctx.mutate({ type: 'credential' }, () => {
        const res = run(db,
          `INSERT INTO credentials (kind, user_id, name, token_hash, scopes, resource, legacy, api_version, created_by, created_at)
           VALUES ('pat', ?, ?, ?, '*', 'api', 1, 'legacy', ?, ?)`, auth.user.id, body.name, hashToken(token), auth.user.id, t);
        noteAudit(c.get('requestId'), { targetId: Number(res.lastInsertRowid) });
        return res;
      });
      return { status: 201, body: { token, apiToken: tokenJson({ id: Number(res.lastInsertRowid), name: body.name, created_at: t, last_used_at: null }) } };
    },
  });

  // Revoking needs a session, except that a legacy token may revoke itself.
  const revokeLegacyToken = defineRoute({
    operationId: 'revokeLegacyToken',
    method: 'DELETE',
    path: '/me/tokens/:id',
    summary: 'Revoke a legacy API token',
    tags: ['me'],
    params: z.object({ id: z.coerce.number().int().positive() }),
    handler: (ctx) => {
      const { c, deps } = ctx;
      const { db, config, events } = deps;
      const auth = requireAuth(c);
      // An id from before credentials existed (0033 kept them for new upgrades, but not every database
      // got that) still names its token: translate it through api_tokens when no credential has it.
      const row = one<{ id: number; token_hash: string }>(db, `SELECT id, token_hash ${LEGACY} AND id = ?`, auth.user.id, ctx.input.params.id)
        ?? one<{ id: number; token_hash: string }>(db,
          `SELECT c.id, c.token_hash FROM api_tokens a JOIN credentials c ON c.token_hash = a.token_hash AND c.user_id = a.user_id
           WHERE a.id = ? AND a.user_id = ? AND c.kind = 'pat' AND c.legacy = 1 AND c.revoked_at IS NULL`, ctx.input.params.id, auth.user.id);
      if (!row) throw notFound('Token not found');
      const id = row.id;
      if (row.token_hash !== auth.tokenHash) requireSession(auth);
      const ended = ctx.mutate({ type: 'credential', id }, () => revokeCredentialIds(db, [id]));
      for (const hash of ended) deps.hub.revoke(hash);
      return { body: ok };
    },
  });

  return [updateMe, setDoNotDisturb, clearDoNotDisturb, changePassword, confirmEmailChange, cancelEmailChange, signOutOtherSessions, listSessions, revokeSession, listLegacyTokens, createLegacyToken, revokeLegacyToken, exchangeLegacyTokenOperation];
}


// The avatar is multipart and an email change sends mail; the audit walk drives both with a
// file and a stub mailer.
function accountOperations(): RouteEntry[] {
  const appOnly = (ctx: HandlerContext<any, any, any>) => {
    if (ctx.credential && isScoped(ctx.credential)) throw new HttpError(403, 'session_required', 'This needs a signed-in session, not an API credential');
  };

  const requestEmailChange = defineRoute({
    operationId: 'requestEmailChange',
    method: 'POST',
    path: '/me/email',
    summary: 'Ask to move your account to another email',
    tags: ['me'],
    sessionOnly: true,
    body: z.object({ email: z.email(), password: z.string().min(1).max(PASSWORD_INPUT_MAX) }),
    handler: async (ctx) => {
      const { c, deps } = ctx;
      const { db, config } = deps;
      const auth = requireAuth(c);
      requireSession(auth);
      const { user } = auth;
      const body = ctx.input.body;
      if (!deps.limiter.hit('email-change', String(user.id))) throw new HttpError(429, 'rate_limited', 'Too many attempts, try again later');
      if (!(await verifyPassword(body.password, user.password_hash))) {
        throw new HttpError(401, 'invalid_credentials', 'Password is wrong');
      }
      if (!deps.mailer.enabled) {
        throw conflict('Email changes need outgoing email; ask the server admin to configure SMTP', 'email_change_unavailable');
      }
      if (findUserByEmail(db, body.email) || extraEmailOwner(db, body.email) !== undefined) return { status: 202, body: ok };
      const token = newToken();
      const cancelToken = newToken();
      ctx.mutate({ type: 'user', id: user.id }, () => {
        run(db, 'DELETE FROM email_changes WHERE user_id = ?', user.id);
        run(db, 'INSERT INTO email_changes (token_hash, user_id, email, created_at, cancel_token_hash) VALUES (?, ?, ?, ?, ?)',
          hashToken(token), user.id, body.email, now(), hashToken(cancelToken));
      });
      await deps.mailer.send(composeMail(db, body.email, 'confirmNewEmail', { link: `${config.publicUrl}/confirm-email/${token}` }, user.lang));
      await deps.mailer.send(composeMail(db, user.email, 'emailChangeRequested', { newEmail: body.email, link: `${config.publicUrl}/cancel-email/${cancelToken}` }, user.lang));
      return { status: 202, body: ok };
    },
  });

  const updateAvatar = defineRoute({
    operationId: 'updateAvatar',
    method: 'PUT',
    path: '/me/avatar',
    summary: 'Upload your avatar',
    tags: ['me'],
    handler: async (ctx) => {
      const { c, deps } = ctx;
      const { db, config } = deps;
      appOnly(ctx);
      const user = requireUser(c);
      const release = await deps.uploadSlots.acquire();
      if (!release) throw new HttpError(429, 'rate_limited', 'Too many uploads in progress, try again shortly');
      try {
        const form = await readUpload(c, { maxBytes: AVATAR_MAX + 64 * 1024, dataDir: config.dataDir });
        try {
          const upload = form.file;
          if (!upload) throw badRequest('Missing file');
          if (upload.size > AVATAR_MAX) throw new HttpError(413, 'too_large', 'Avatar must be under 5 MB');
          if (!imageInfo(upload.head)) throw badRequest('Avatar must be a PNG, JPEG, GIF or WebP image', 'not_an_image');
          const row = await storeFile(db, config, { workspaceId: null, uploader: user.id, fileName: upload.name || 'avatar', mime: upload.type, data: await cleanAvatar(upload.tempPath) });
          const replaced = ctx.mutate({ type: 'user', id: user.id }, () => {
            const old = one<{ id: string; path: string }>(db,
              `SELECT f.id, f.path FROM users u JOIN files f ON f.id = u.avatar_file_id AND f.workspace_id IS NULL
               WHERE u.id = ? AND f.id != ? AND NOT EXISTS (SELECT 1 FROM users o WHERE o.avatar_file_id = f.id AND o.id != u.id)`, user.id, row.id);
            run(db, 'UPDATE users SET avatar_file_id = ? WHERE id = ?', row.id, user.id);
            if (old) run(db, 'DELETE FROM files WHERE id = ?', old.id);
            return old;
          });
          if (replaced) {
            await rm(path.join(config.dataDir, replaced.path), { force: true });
            await dropAvatarVariant(config, replaced.id);
          }
        } finally {
          await form.discard();
        }
      } finally {
        release();
      }
      return { body: { user: publishUser(deps, user.id) } };
    },
  });

  const removeAvatar = defineRoute({
    operationId: 'removeAvatar',
    method: 'DELETE',
    path: '/me/avatar',
    summary: 'Remove your avatar',
    tags: ['me'],
    handler: async (ctx) => {
      const { c, deps } = ctx;
      const { db, config } = deps;
      appOnly(ctx);
      const user = requireUser(c);
      const old = ctx.mutate({ type: 'user', id: user.id }, () => {
        const file = one<{ id: string; path: string }>(db,
          `SELECT f.id, f.path FROM users u JOIN files f ON f.id = u.avatar_file_id AND f.workspace_id IS NULL
           WHERE u.id = ? AND NOT EXISTS (SELECT 1 FROM users o WHERE o.avatar_file_id = f.id AND o.id != u.id)`, user.id);
        run(db, 'UPDATE users SET avatar_file_id = NULL WHERE id = ?', user.id);
        if (file) run(db, 'DELETE FROM files WHERE id = ?', file.id);
        return file;
      });
      if (old) {
        await rm(path.join(config.dataDir, old.path), { force: true });
        await dropAvatarVariant(config, old.id);
      }
      return { body: { user: publishUser(deps, user.id) } };
    },
  });

  const emailRows = (db: Deps['db'], userId: number) =>
    all<{ id: number; email: string; added_at: number }>(db, 'SELECT id, email, added_at FROM user_emails WHERE user_id = ? ORDER BY id', userId)
      .map((r) => ({ id: r.id, email: r.email, addedAt: r.added_at }));

  const listEmails = defineRoute({
    operationId: 'listEmails',
    method: 'GET',
    path: '/me/emails',
    summary: 'List the extra email addresses on your account',
    tags: ['me'],
    handler: (ctx) => {
      const { c, deps } = ctx;
      appOnly(ctx);
      const user = requireUser(c);
      return { body: { primary: user.email, emails: emailRows(deps.db, user.id) } };
    },
  });

  // An address only joins the account once its owner opens the link, so nobody can attach someone else's.
  const addEmail = defineRoute({
    operationId: 'addEmail',
    method: 'POST',
    path: '/me/emails',
    summary: 'Ask to add an extra email address to your account',
    tags: ['me'],
    sessionOnly: true,
    body: z.object({ email: z.email(), password: z.string().min(1).max(PASSWORD_INPUT_MAX) }),
    handler: async (ctx) => {
      const { c, deps } = ctx;
      const { db, config } = deps;
      const auth = requireAuth(c);
      requireSession(auth);
      const { user } = auth;
      const body = ctx.input.body;
      if (!deps.limiter.hit('email-change', String(user.id))) throw new HttpError(429, 'rate_limited', 'Too many attempts, try again later');
      if (!(await verifyPassword(body.password, user.password_hash))) throw new HttpError(401, 'invalid_credentials', 'Password is wrong');
      if (!deps.mailer.enabled) throw conflict('Adding an email needs outgoing email; ask the server admin to configure SMTP', 'email_change_unavailable');
      const email = body.email.trim();
      if (email.toLowerCase() === user.email.toLowerCase() || extraEmailOwner(db, email) === user.id) {
        throw conflict('That email is already linked to your account', 'email_already_linked');
      }
      // Someone else's address looks the same as a sent link, so this can't be used to find who has an account.
      if (findUserByEmail(db, email) || extraEmailOwner(db, email) !== undefined) return { status: 202, body: ok };
      const token = newToken();
      ctx.mutate({ type: 'user', id: user.id }, () => {
        run(db, 'DELETE FROM email_additions WHERE user_id = ? AND email = ?', user.id, email);
        run(db, 'INSERT INTO email_additions (token_hash, user_id, email, created_at) VALUES (?, ?, ?, ?)', hashToken(token), user.id, email, now());
      });
      await deps.mailer.send(composeMail(db, email, 'confirmAddedEmail', { link: `${config.publicUrl}/confirm-added-email/${token}` }, user.lang));
      return { status: 202, body: ok };
    },
  });

  const confirmAddedEmail = defineRoute({
    operationId: 'confirmAddedEmail',
    method: 'POST',
    path: '/me/emails/confirm',
    summary: 'Confirm an added email from its link',
    tags: ['me'],
    auth: 'none',
    body: z.object({ token: z.string().min(1).max(200) }),
    handler: (ctx) => {
      const { db } = ctx.deps;
      const tokenHash = hashToken(ctx.input.body.token);
      const row = ctx.mutate({ type: 'user' }, () => {
        const found = one<{ user_id: number; email: string; created_at: number }>(db,
          'SELECT user_id, email, created_at FROM email_additions WHERE token_hash = ?', tokenHash);
        if (!found || found.created_at < now() - EMAIL_CHANGE_TTL) throw badRequest('This link is invalid or has expired', 'invalid_token');
        run(db, 'DELETE FROM email_additions WHERE token_hash = ?', tokenHash);
        if (findUserByEmail(db, found.email) || extraEmailOwner(db, found.email) !== undefined) throw conflict('That email is already in use', 'email_taken');
        run(db, 'INSERT INTO user_emails (user_id, email, added_at) VALUES (?, ?, ?)', found.user_id, found.email, now());
        noteAudit(ctx.requestId, { targetId: found.user_id });
        return found;
      });
      return { body: { email: row.email } };
    },
  });

  const deleteEmail = defineRoute({
    operationId: 'deleteEmail',
    method: 'DELETE',
    path: '/me/emails/:id',
    summary: 'Remove an extra email address from your account',
    tags: ['me'],
    params: z.object({ id: z.coerce.number().int().positive() }),
    handler: (ctx) => {
      const { c, deps } = ctx;
      appOnly(ctx);
      const user = requireUser(c);
      ctx.mutate({ type: 'user', id: user.id }, () => {
        const res = run(deps.db, 'DELETE FROM user_emails WHERE id = ? AND user_id = ?', ctx.input.params.id, user.id);
        if (!res.changes) throw notFound('Email not found');
        noteAudit(ctx.requestId, { targetId: user.id });
      });
      return { body: { primary: user.email, emails: emailRows(deps.db, user.id) } };
    },
  });

  return [requestEmailChange, updateAvatar, removeAvatar, listEmails, addEmail, confirmAddedEmail, deleteEmail];
}
