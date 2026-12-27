import { z } from 'zod';
import { composeMail } from '../i18n/mail.ts';
import { hashPassword, hashToken, newToken } from '../auth/crypto.ts';
import { createSession } from '../auth/sessions.ts';
import { now, one, run, tx } from '../db/db.ts';
import { badRequest, conflict, HttpError, notFound } from '../errors.ts';
import { clientKey, readJson, setSessionCookie, type RouteModule } from '../http.ts';
import type { Mail } from '../mailer.ts';
import { userJson, workspaceJson } from '../services/serialize.ts';
import { needsSetup } from '../services/setup.ts';
import { extraEmailOwner, findUserByEmail, getUser, insertUser } from '../services/users.ts';
import { createWorkspace, getWorkspace } from '../services/workspaces.ts';
import { passwordSchema } from './auth.ts';

const SIGNUP_TTL = 24 * 3600;

const register: RouteModule = (api, deps) => {
  const { db, config, mailer, billing } = deps;
  const host = new URL(config.publicUrl).host;

  const limit = (namespace: string, key: string) => {
    if (!deps.limiter.hit(namespace, key)) throw new HttpError(429, 'rate_limited', 'Too many attempts, try again later');
  };

  const open = () => {
    if (!config.allowSignup) throw new HttpError(403, 'signup_disabled', 'Sign-up is turned off on this server');
    if (needsSetup(db)) throw new HttpError(403, 'setup_required', 'Finish setup before anyone signs up');
  };

  // The mail is put together and sent after the answer, so a failure in either never changes it.
  const sendLater = (mail: () => Mail) => {
    void Promise.resolve().then(() => mailer.send(mail())).catch((err: unknown) => console.error('sign-up mail failed', err));
  };

  const pending = (token: string) => {
    const row = one<{ email: string; created_at: number }>(db,
      'SELECT email, created_at FROM signups WHERE token_hash = ?', hashToken(token));
    if (!row || row.created_at < now() - SIGNUP_TTL) return null;
    return row;
  };

  api.post('/signup', async (c) => {
    open();
    const body = await readJson(c, z.object({ email: z.email() }));
    limit('signup:ip', clientKey(c, config));
    limit('signup:email', body.email.toLowerCase());
    if (findUserByEmail(db, body.email)) {
      sendLater(() => composeMail(db, body.email, 'signupExists', { host, loginUrl: `${config.publicUrl}/login` }));
      return c.json({ ok: true }, 202);
    }
    const token = newToken();
    tx(db, () => {
      run(db, 'DELETE FROM signups WHERE email = ? OR created_at < ?', body.email, now() - SIGNUP_TTL);
      run(db, 'INSERT INTO signups (token_hash, email, created_at) VALUES (?, ?, ?)', hashToken(token), body.email, now());
    });
    sendLater(() => composeMail(db, body.email, 'signupConfirm', { host, link: `${config.publicUrl}/verify/${token}` }));
    return c.json({ ok: true }, 202);
  });

  api.get('/signup/:token', (c) => {
    open();
    const row = pending(c.req.param('token'));
    if (!row) throw notFound('This link is invalid or has expired');
    return c.json({ email: row.email, expiresAt: row.created_at + SIGNUP_TTL });
  });

  api.post('/signup/complete', async (c) => {
    open();
    const body = await readJson(c, z.object({
      token: z.string().min(1).max(200),
      name: z.string().trim().min(1).max(100),
      password: passwordSchema,
      workspaceName: z.string().trim().min(1).max(100),
    }));
    if (!pending(body.token)) throw badRequest('This link is invalid or has expired', 'invalid_token');
    const hash = await hashPassword(body.password);
    const tokenHash = hashToken(body.token);
    const { userId, workspaceId, session } = tx(db, () => {
      const row = pending(body.token);
      if (!row) throw badRequest('This link is invalid or has expired', 'invalid_token');
      run(db, 'DELETE FROM signups WHERE token_hash = ?', tokenHash);
      if (findUserByEmail(db, row.email) || extraEmailOwner(db, row.email) !== undefined) throw conflict('An account with this email already exists', 'email_taken');
      const userId = insertUser(db, { email: row.email, name: body.name, passwordHash: hash });
      const workspaceId = createWorkspace(db, body.workspaceName, userId, billing?.trialEndsAtFor(userId), config.defaultAccent);
      return { userId, workspaceId, session: createSession(db, userId, c.req.header('user-agent'), config.sessionLifetime) };
    });
    setSessionCookie(c, config, session);
    return c.json({
      user: userJson(getUser(db, userId)!, true),
      token: session,
      workspace: workspaceJson(getWorkspace(db, workspaceId)!, 'ADMIN', billing),
    }, 201);
  });
};

export default register;
