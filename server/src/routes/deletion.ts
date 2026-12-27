import { rm } from 'node:fs/promises';
import path from 'node:path';
import { deleteCookie } from 'hono/cookie';
import { z } from 'zod';
import { noteAudit } from '../api/audit.ts';
import { problem } from '../api/problems.ts';
import { defineRoute, type HandlerContext, type RouteEntry } from '../api/registry.ts';
import { verifyPassword } from '../auth/crypto.ts';
import { requireFresh, requireSession } from '../auth/fresh.ts';
import { DEVICE_COOKIE } from '../auth/sessions.ts';
import { LEGACY_DEVICE_COOKIE } from '../legacy.ts';
import { HttpError } from '../errors.ts';
import { clearSessionCookie, ok, requireAuth, type Deps } from '../http.ts';
import { PASSWORD_INPUT_MAX } from './auth.ts';
import { requireRole } from '../permissions.ts';
import { agentJson, getAgent } from '../services/agents.ts';
import { dropAvatarVariant } from '../services/avatar-variant.ts';
import { accountDeletionImpact, DELETED_USER_NAME, deleteAccountRows, deleteWorkspaceRows, type Aftermath } from '../services/deletion.ts';
import { postConversationSystemMessage } from '../services/system-messages.ts';

const DEVICE_PATH = '/api/v1/auth';

type Ctx = HandlerContext<any, any, any>;

// The same attempt budget as /me/reauth and /me/password, which guard the same password. An account
// made with Google or Apple has none, so signing in again in the last 10 minutes stands in for it.
async function confirmPassword(deps: Deps, ctx: Ctx, password: string | undefined): Promise<void> {
  const auth = requireAuth(ctx.c);
  requireSession(auth);
  if (!auth.user.password_hash) return requireFresh(deps.db, auth);
  if (!password) throw problem('validation', { detail: '1 field failed validation', errors: [{ pointer: '/password', detail: 'Enter your password', code: 'invalid_type' }] });
  if (!deps.limiter.hit('reauth', String(auth.user.id))) throw new HttpError(429, 'rate_limited', 'Too many attempts, try again later');
  if (!(await verifyPassword(password, auth.user.password_hash))) throw new HttpError(401, 'invalid_credentials', 'Current password is wrong');
}

const confirmation = z.object({ password: z.string().min(1).max(PASSWORD_INPUT_MAX).optional().describe('Required when the account has a password; without one, the session must have signed in within 10 minutes') });

// The unlinks and socket closes that wait for the commit.
async function finish(deps: Deps, aftermath: Aftermath, actorId: number): Promise<void> {
  for (const hash of aftermath.hashes) deps.hub.revoke(hash);
  for (const p of aftermath.paths) {
    await rm(path.join(deps.config.dataDir, p), { force: true }).catch(() => {});
    await dropAvatarVariant(deps.config, path.basename(p)).catch(() => {});
  }
  for (const w of aftermath.deleted) deps.events.toUsers(w.members.filter((id) => id !== actorId), 'workspace.deleted', null, { id: w.id });
  for (const d of aftermath.departed) deps.events.toUsers(d.remaining, 'workspace.users_updated', d.workspaceId, { userId: actorId, removed: true });
  for (const p of aftermath.paused) {
    const agent = getAgent(deps.db, p.agentId);
    if (agent) deps.events.toWorkspace(p.workspaceId, 'agent.updated', { agent: agentJson(agent) });
  }
  // Twist tells the other side of a one-to-one conversation that this person has gone.
  for (const dm of aftermath.directMessages) {
    postConversationSystemMessage(deps, dm.conversationId, 'USER_NOT_FOUND', { id: dm.other, name: '' }, { userId: actorId, userName: DELETED_USER_NAME });
  }
}

let operations: RouteEntry[] | undefined;

export function deletionOperations(): RouteEntry[] {
  return (operations ??= build());
}

const namedList = z.array(z.object({ id: z.number(), name: z.string() }));

function build(): RouteEntry[] {
  const preview = defineRoute({
    operationId: 'previewAccountDeletion',
    method: 'GET',
    path: '/me/deletion',
    summary: 'See what deleting your account would do to your teams',
    tags: ['me'],
    sessionOnly: true,
    responses: { 200: z.object({ blockedBy: namedList, willDelete: namedList }) },
    handler: (ctx) => {
      const auth = requireAuth(ctx.c);
      requireSession(auth);
      return { body: accountDeletionImpact(ctx.deps.db, auth.user.id) };
    },
  });

  const deleteAccount = defineRoute({
    operationId: 'deleteAccount',
    method: 'POST',
    path: '/me/delete',
    summary: 'Delete your account',
    tags: ['me'],
    sessionOnly: true,
    body: confirmation,
    responses: { 200: z.object({ ok: z.literal(true), deletedWorkspaces: namedList }) },
    handler: async (ctx) => {
      const { c, deps } = ctx;
      const auth = requireAuth(c);
      await confirmPassword(deps, ctx, ctx.input.body.password);
      const userId = auth.user.id;
      const aftermath = ctx.mutate({ type: 'user', id: userId }, () => {
        const result = deleteAccountRows(deps.db, userId);
        if (result.departed.length) noteAudit(ctx.requestId, { workspaceIds: result.departed.map((d) => d.workspaceId) });
        return result;
      });
      deps.hub.revokeUser(userId);
      await finish(deps, aftermath, userId);
      clearSessionCookie(c);
      deleteCookie(c, DEVICE_COOKIE, { path: DEVICE_PATH });
      deleteCookie(c, LEGACY_DEVICE_COOKIE, { path: DEVICE_PATH });
      return { body: { ...ok, deletedWorkspaces: aftermath.deleted.map((w) => ({ id: w.id, name: w.name })) } };
    },
  });

  const deleteWorkspace = defineRoute({
    operationId: 'deleteWorkspace',
    method: 'POST',
    path: '/workspaces/:ws/delete',
    summary: 'Delete a team and everything in it',
    tags: ['workspaces'],
    sessionOnly: true,
    params: z.object({ ws: z.coerce.number().int().positive() }),
    body: confirmation,
    handler: async (ctx) => {
      const { c, deps } = ctx;
      const auth = requireAuth(c);
      const { ws } = ctx.input.params;
      requireRole(deps.db, ws, auth.user.id, 'ADMIN');
      await confirmPassword(deps, ctx, ctx.input.body.password);
      // The audit row has no team on it: the team's own rows go with it, and its id can be given out again.
      const aftermath = ctx.mutate({ type: 'workspace', id: ws }, () => {
        requireRole(deps.db, ws, auth.user.id, 'ADMIN');
        return deleteWorkspaceRows(deps.db, ws);
      });
      await finish(deps, aftermath, auth.user.id);
      return { body: ok };
    },
  });

  return [preview, deleteAccount, deleteWorkspace];
}
