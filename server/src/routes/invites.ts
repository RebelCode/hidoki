import { z } from 'zod';
import { noteAudit } from '../api/audit.ts';
import { refuseTokenGrantingAdmin } from '../auth/credentials.ts';
import { isLegacy, legacyForPlainSessions } from '../api/lists.ts';
import { defineRoute, type HandlerContext, type RouteEntry } from '../api/registry.ts';
import { composeMail } from '../i18n/mail.ts';
import { hashPassword, hashToken, newToken } from '../auth/crypto.ts';
import { createSession } from '../auth/sessions.ts';
import { all, jsonParse, nextId, now, one, run, type DB } from '../db/db.ts';
import type { InviteRow, WorkspaceRow } from '../db/rows.ts';
import { badRequest, conflict, HttpError, notFound } from '../errors.ts';
import { clientKey, ok, readJson, setSessionCookie } from '../http.ts';
import { canSeeChannel, requireRole, workspaceRole } from '../permissions.ts';
import { markChannelThreadsRead } from '../services/notify.ts';
import { inviteJson, workspaceJson } from '../services/serialize.ts';
import { claimNote, claimPlaceholder, findUserByAnyEmail, getUser, importedAccount, insertUser, isOwnEmail, leftTeam } from '../services/users.ts';
import { addWorkspaceMember, decidedSince, getWorkspace, inviteBeaten, isLastAdmin, nextMemberSeq } from '../services/workspaces.ts';
import { passwordSchema } from './auth.ts';
import { publishChannel } from './channels.ts';
import { publishNewMember } from './people.ts';
import { roleSchema } from './workspaces.ts';

const INVITE_TTL = 7 * 24 * 3600;

type Ctx = HandlerContext<any, any, any>;

const inviteSchema = z.object({
  object: z.literal('invite').optional(), id: z.number(), workspaceId: z.number(), email: z.string(), role: roleSchema, invitedBy: z.number().nullable(),
  createdAt: z.number(), acceptedAt: z.number().nullable(), expiresAt: z.number(), channelIds: z.array(z.number()),
});
const wsParams = z.object({ ws: z.coerce.number().int().positive() });
const tokenParams = z.object({ token: z.string().min(1).max(200) });
const inviteOut = (ctx: Ctx, i: InviteRow) => (isLegacy(ctx) ? inviteJson(i) : { object: 'invite' as const, ...inviteJson(i) });

// Mails the invite link, or, on a server that can't send mail, hands it back to show the inviter.
async function mailInvite(ctx: Ctx, invite: InviteRow, token: string, inviterName: string): Promise<string | undefined> {
  const { config, mailer, db } = ctx.deps;
  const ws = getWorkspace(db, invite.workspace_id)!;
  const link = `${config.publicUrl}/invite/${token}`;
  await mailer.send(composeMail(db, invite.email, 'invite', { inviter: inviterName, workspace: ws.name, link }));
  return mailer.enabled ? undefined : link;
}

// Admins invite anyone. A member invites as a member or guest unless the team turned that off, and a
// guest or an agent never invites.
function mayInvite(db: DB, wsId: number, user: { id: number; kind?: string | null }, role: 'ADMIN' | 'USER' | 'GUEST'): void {
  const mine = requireRole(db, wsId, user.id);
  if (mine === 'ADMIN') return;
  const ws = getWorkspace(db, wsId)!;
  if (mine !== 'USER' || (user.kind ?? 'human') !== 'human' || ws.prevent_invites) throw new HttpError(403, 'forbidden', 'Admins only');
  if (role === 'ADMIN') throw new HttpError(403, 'forbidden', 'Only an admin can make someone an admin');
  if (role === 'GUEST' && ws.prevent_guests) throw new HttpError(403, 'forbidden', 'Members can’t invite guests in this team');
}

function openInvite(db: DB, token: string) {
  const invite = one<InviteRow>(db, 'SELECT * FROM invites WHERE token_hash = ?', hashToken(token));
  if (!invite) throw notFound('Invite not found');
  if (invite.accepted_at) throw new HttpError(410, 'invite_used', 'This invite has already been used');
  if (invite.expires_at < now()) throw new HttpError(410, 'invite_expired', 'This invite has expired');
  // An admin invite is only as good as its inviter's own admin role, held without a break since they sent it.
  if (invite.role === 'ADMIN' && (invite.invited_by == null || workspaceRole(db, invite.workspace_id, invite.invited_by) !== 'ADMIN'
    || decidedSince(db, invite, invite.invited_by))) {
    throw revoked();
  }
  return invite;
}

const revoked = () => new HttpError(410, 'invite_revoked', 'This invite is no longer valid');

// An invite asked for through the team link lasts as long as that link: changing it, as
// removing someone does (changeTeamLink), or switching it off ends the requests made with it.
function refuseOldLink(db: DB, invite: InviteRow): void {
  if (invite.invited_by != null) return;
  const link = getWorkspace(db, invite.workspace_id)!.invite_link_token;
  if (link === null || invite.link_hash !== hashToken(link)) throw revoked();
}

export function usableInvite(db: DB, token: string) {
  const invite = openInvite(db, token);
  refuseOldLink(db, invite);
  return invite;
}

// The placeholder this workspace's import made for the invited email, which accepting the invite
// claims. The invite was mailed to that address, which proves it only for a current member: anyone
// else gets a new account (see importedAccount). No other workspace's is touched.
export function invitePlaceholder(db: DB, invite: InviteRow): number | undefined {
  const imported = importedAccount(db, invite.workspace_id, invite.email);
  return imported?.claimable ? imported.id : undefined;
}

// The team link and a member's invite are no way back for someone who left or was removed: only an
// admin's email invite is.
function refuseFormerMember(db: DB, workspaceId: number, userId: number): void {
  if (!leftTeam(db, workspaceId, userId)) return;
  throw new HttpError(403, 'rejoin_needs_invite', 'You left this team or were removed from it. Ask an admin for an email invite to come back.');
}

// Who answers for the workspace: its creator if they're an active admin, else its oldest active
// admin. Only accounts that have signed in with a proven email qualify, never a placeholder.
function workspaceOwner(db: DB, workspaceId: number, creator: number | null): { name: string; email: string } | null {
  return one<{ name: string; email: string }>(db,
    `SELECT u.name, u.email FROM workspace_users wu JOIN users u ON u.id = wu.user_id
     WHERE wu.workspace_id = ? AND wu.role = 'ADMIN' AND wu.removed = 0 AND u.pending = 0 AND u.removed = 0 AND u.bot = 0 AND u.password_hash IS NOT NULL
     ORDER BY u.id = ? DESC, wu.joined_at, u.id LIMIT 1`, workspaceId, creator ?? 0) ?? null;
}

let operations: RouteEntry[] | undefined;

export function inviteOperations(): RouteEntry[] {
  return (operations ??= legacyForPlainSessions(buildOperations()));
}

function buildOperations(): RouteEntry[] {
  const create = defineRoute({
    operationId: 'createInvite',
    method: 'POST',
    path: '/workspaces/:ws/invites',
    summary: 'Invite someone to a workspace by email',
    tags: ['invites'],
    scopes: ['members:admin'],
    params: wsParams,
    body: z.object({ email: z.email(), role: roleSchema.default('USER'), channelIds: z.array(z.number().int().positive()).max(50).default([]) }),
    responses: { 201: z.object({ invite: inviteSchema, link: z.string().optional() }) },
    handler: async (ctx) => {
      const { db, config, mailer } = ctx.deps;
      const user = ctx.user!;
      const wsId = ctx.input.params.ws;
      const body = ctx.input.body;
      mayInvite(db, wsId, user, body.role);
      refuseTokenGrantingAdmin(ctx.credential, body.role);
      const existing = findUserByAnyEmail(db, body.email);
      if (existing && !existing.pending && one(db, 'SELECT 1 FROM workspace_users WHERE workspace_id = ? AND user_id = ? AND removed = 0', wsId, existing.id)) {
        throw conflict('That person is already in this workspace', 'already_member');
      }
      const channelIds = [...new Set(body.channelIds)];      for (const id of channelIds) {
        const ch = one<{ workspace_id: number; archived: number }>(db, 'SELECT workspace_id, archived FROM channels WHERE id = ?', id);
        if (!ch || ch.workspace_id !== wsId || ch.archived || !canSeeChannel(db, user.id, id)) throw badRequest(`Unknown channel ${id}`, 'invalid_channel');
      }
      const token = newToken();
      const invite = ctx.mutate({ type: 'invite', workspaceId: wsId }, () => {
        const id = nextId(db, 'invites');
        noteAudit(ctx.requestId, { targetId: id });
        const t = now();
        run(db,
          'INSERT INTO invites (id, workspace_id, email, role, token_hash, invited_by, created_at, expires_at, channel_ids, sent_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          id, wsId, body.email, body.role, hashToken(token), user.id, t, t + INVITE_TTL, JSON.stringify(channelIds), nextMemberSeq(db, wsId));
        return one<InviteRow>(db, 'SELECT * FROM invites WHERE id = ?', id)!;
      });
      const link = await mailInvite(ctx, invite, token, user.name);
      return { status: 201, body: { invite: inviteOut(ctx, invite), ...(link ? { link } : {}) } };
    },
  });

  // A pending invite gets a new link and a new week, and the person gets the mail again. The old link stops
  // working. It counts as sent now by the admin who resends it, so it carries their rights from here on.
  const resend = defineRoute({
    operationId: 'resendInvite',
    method: 'POST',
    path: '/invites/:id/resend',
    summary: 'Send an invite again with a fresh link',
    tags: ['invites'],
    scopes: ['members:admin'],
    params: z.object({ id: z.coerce.number().int().positive() }),
    responses: { 200: z.object({ invite: inviteSchema, link: z.string().optional() }) },
    handler: async (ctx) => {
      const { db } = ctx.deps;
      const found = one<InviteRow>(db, 'SELECT * FROM invites WHERE id = ?', ctx.input.params.id);
      if (!found) throw notFound('Invite not found');
      requireRole(db, found.workspace_id, ctx.user!.id, 'ADMIN');
      refuseTokenGrantingAdmin(ctx.credential, found.role);
      if (found.accepted_at) throw new HttpError(410, 'invite_used', 'This invite has already been used');
      const token = newToken();
      const invite = ctx.mutate({ type: 'invite', id: found.id, workspaceId: found.workspace_id }, () => {
        noteAudit(ctx.requestId, { targetId: found.id });
        run(db, 'UPDATE invites SET token_hash = ?, expires_at = ?, invited_by = ?, sent_seq = ?, link_hash = NULL WHERE id = ?',
          hashToken(token), now() + INVITE_TTL, ctx.user!.id, nextMemberSeq(db, found.workspace_id), found.id);
        return one<InviteRow>(db, 'SELECT * FROM invites WHERE id = ?', found.id)!;
      });
      const link = await mailInvite(ctx, invite, token, ctx.user!.name);
      return { body: { invite: inviteOut(ctx, invite), ...(link ? { link } : {}) } };
    },
  });

  const list = defineRoute({
    operationId: 'listInvites',
    method: 'GET',
    path: '/workspaces/:ws/invites',
    summary: "List a workspace's open invites",
    tags: ['invites'],
    scopes: ['members:admin'],
    params: wsParams,
    responses: { 200: z.object({ object: z.literal('list'), data: z.array(inviteSchema), nextCursor: z.null() }) },
    handler: (ctx) => {
      const { db } = ctx.deps;
      const wsId = ctx.input.params.ws;
      requireRole(db, wsId, ctx.user!.id, 'ADMIN');
      ctx.authorize({ type: 'workspace', id: wsId, workspaceId: wsId });
      const rows = all<InviteRow>(db, 'SELECT * FROM invites WHERE workspace_id = ? AND accepted_at IS NULL ORDER BY id DESC', wsId);
      if (isLegacy(ctx)) return { body: { invites: rows.map(inviteJson) } };
      return { body: { object: 'list' as const, data: rows.map((i) => inviteOut(ctx, i)), nextCursor: null } };
    },
  });

  const remove = defineRoute({
    operationId: 'deleteInvite',
    method: 'DELETE',
    path: '/invites/:id',
    summary: 'Withdraw an invite',
    tags: ['invites'],
    scopes: ['members:admin'],
    params: z.object({ id: z.coerce.number().int().positive() }),
    responses: { 200: z.object({ object: z.literal('invite'), id: z.number(), deleted: z.literal(true) }) },
    handler: (ctx) => {
      const { db } = ctx.deps;
      const invite = one<InviteRow>(db, 'SELECT * FROM invites WHERE id = ?', ctx.input.params.id);
      if (!invite) throw notFound('Invite not found');
      requireRole(db, invite.workspace_id, ctx.user!.id, 'ADMIN');
      ctx.mutate({ type: 'invite', id: invite.id, workspaceId: invite.workspace_id }, () => run(db, 'DELETE FROM invites WHERE id = ?', invite.id));
      return { body: isLegacy(ctx) ? ok : { object: 'invite' as const, id: invite.id, deleted: true as const } };
    },
  });

  // The invite link's own page, before anyone signs in.
  const preview = defineRoute({
    operationId: 'getInviteByToken',
    method: 'GET',
    path: '/invites/:token',
    summary: 'Read what an invite link offers',
    tags: ['invites'],
    auth: 'none',
    params: tokenParams,
    handler: (ctx) => {
      const { db } = ctx.deps;
      const invite = usableInvite(db, ctx.input.params.token);
      const ws = getWorkspace(db, invite.workspace_id)!;
      const inviter = invite.invited_by ? getUser(db, invite.invited_by) : undefined;
      const existing = findUserByAnyEmail(db, invite.email);
      const imported = importedAccount(db, ws.id, invite.email);
      return {
        body: {
          workspace: { id: ws.id, name: ws.name },
          email: invite.email,
          role: invite.role,
          invitedBy: inviter ? { id: inviter.id, name: inviter.name } : null,
          owner: workspaceOwner(db, ws.id, ws.creator),
          expiresAt: invite.expires_at,
          accountExists: !!existing?.password_hash,
          claimsImportedAccount: !existing && !!imported?.claimable,
          // Accepting now makes a new account; the imported one waits for an import to confirm the person.
          importUnconfirmed: !existing && !!imported?.unconfirmed,
        },
      };
    },
  });

  // Signed in, it adds you; signed out, the body names a new account, which gets a session.
  const accept = defineRoute({
    operationId: 'acceptInvite',
    method: 'POST',
    path: '/invites/:token/accept',
    summary: 'Accept an invite, creating an account if you have none',
    tags: ['invites'],
    auth: 'none',
    params: tokenParams,
    handler: async (ctx) => {
      const { c, deps } = ctx;
      const { db, config } = deps;
      const tokenParam = ctx.input.params.token;
      const auth = ctx.auth;
      // Signed in, the invite joins the account itself, so only a person's own session may take it:
      // never a PAT, an app's token or an agent key.
      if (auth && auth.credential.kind !== 'session') {
        throw new HttpError(403, 'session_required', 'Accept the invite from a signed-in session, not an API credential');
      }
      // The invite's address must be yours: your primary email or one you confirmed as an extra.
      const checkEmail = (invite: InviteRow) => {
        if (auth && !isOwnEmail(db, auth.user, invite.email)) {
          throw new HttpError(403, 'invite_email_mismatch', 'This invite was sent to a different email address');
        }
      };
      checkEmail(openInvite(db, tokenParam));
      let account: { name: string; hash: string } | null = null;
      if (!auth) {
        const body = await readJson(c, z.object({ name: z.string().trim().min(1).max(100), password: passwordSchema }));
        account = { name: body.name, hash: await hashPassword(body.password) };
      }
      const { invite, userId, role, channels, token } = ctx.mutate({ type: 'invite' }, () => {
        const invite = openInvite(db, tokenParam);
        checkEmail(invite);
        noteAudit(ctx.requestId, { targetId: invite.id, workspaceId: invite.workspace_id });
        const imported = importedAccount(db, invite.workspace_id, invite.email);
        if (imported) noteAudit(ctx.requestId, claimNote(imported.id, !auth && imported.claimable));
        let userId: number;
        if (auth) {
          userId = auth.user.id;
        } else {
          const existing = findUserByAnyEmail(db, invite.email);
          if (existing) {
            throw conflict(existing.pending
              ? 'This email already has an imported account. Use "Forgot password" to claim it by email, then open the invite again while logged in.'
              : 'An account with this email exists; log in first, then open the invite again', 'login_required');
          }
          if (imported?.claimable) {
            claimPlaceholder(db, imported.id, { name: account!.name });
            run(db, 'UPDATE users SET password_hash = ?, pending = 0 WHERE id = ?', account!.hash, imported.id);
            userId = imported.id;
          } else {
            userId = insertUser(db, { email: invite.email, name: account!.name, passwordHash: account!.hash });
          }
        }
        // Bringing someone back or changing a role takes an inviter who is an admin now, and an invite
        // sent after the person's last removal or role change. One with no inviter was asked for
        // through the team link.
        const inviterRole = invite.invited_by == null ? null : workspaceRole(db, invite.workspace_id, invite.invited_by);
        const byAdmin = inviterRole === 'ADMIN';
        const beaten = inviteBeaten(db, invite, userId);
        if ((beaten || !byAdmin) && userId !== imported?.id) refuseFormerMember(db, invite.workspace_id, userId);
        if (beaten) throw revoked();
        // Here and not first, so someone who left is told to ask an admin.
        refuseOldLink(db, invite);
        // Without one, whoever is already here keeps their role, and an imported account joins with the
        // role it was imported with, except that only an admin makes someone an admin. The team's only
        // admin stays one.
        const current = byAdmin ? null : workspaceRole(db, invite.workspace_id, userId);
        const role = isLastAdmin(db, invite.workspace_id, userId) ? 'ADMIN' : current === 'ADMIN' && !auth ? 'USER' : current ?? invite.role;
        // First, so a role this invite changes cancels only the others.
        run(db, 'UPDATE invites SET accepted_at = ? WHERE id = ?', now(), invite.id);
        addWorkspaceMember(db, invite.workspace_id, userId, role, userId === imported?.id);
        // The channels the inviter picked, so a new guest has somewhere to be: only while the inviter is
        // still in the team and can still see each one, since they vouch for the access.
        const channels: number[] = [];
        for (const cid of inviterRole ? jsonParse<number[]>(invite.channel_ids, []) : []) {
          if (!one(db, 'SELECT 1 FROM channels WHERE id = ? AND workspace_id = ? AND archived = 0', cid, invite.workspace_id)) continue;
          if (!canSeeChannel(db, invite.invited_by!, cid)) continue;
          run(db, 'INSERT OR IGNORE INTO channel_members (channel_id, user_id, joined_at) VALUES (?, ?, ?)', cid, userId, now());
          markChannelThreadsRead(db, cid, [userId]);
          channels.push(cid);
        }
        return { invite, userId, role, channels, token: auth ? null : createSession(db, userId, c.req.header('user-agent'), config.sessionLifetime) };
      });
      if (token) setSessionCookie(c, config, token);
      const user = publishNewMember(deps, invite.workspace_id, userId, role);
      for (const cid of channels) publishChannel(deps, cid);
      return {
        body: {
          user,
          workspace: workspaceJson(getWorkspace(db, invite.workspace_id)!, role, deps.billing),
          ...(token ? { token } : {}),
        },
      };
    },
  });

  const inviteLink = (config: { publicUrl: string }, ws: { invite_link_token: string | null }) =>
    ws.invite_link_token ? `${config.publicUrl}/join/${ws.invite_link_token}` : null;
  const byLink = (db: DB, token: string) => {
    const ws = one<WorkspaceRow>(db, 'SELECT * FROM workspaces WHERE invite_link_token = ?', token);
    if (!ws) throw notFound('This invite link is not valid');
    return ws;
  };
  const linkParams = z.object({ token: z.string().min(1).max(200) });

  // The team's reusable link. It goes to whoever may invite: admins, and members while the team allows it.
  const getLink = defineRoute({
    operationId: 'getInviteLink',
    method: 'GET',
    path: '/workspaces/:ws/invite-link',
    summary: "Read the team's shareable invite link",
    tags: ['invites'],
    scopes: ['members:admin'],
    params: wsParams,
    responses: { 200: z.object({ link: z.string().nullable() }) },
    handler: (ctx) => {
      const { db, config } = ctx.deps;
      const wsId = ctx.input.params.ws;
      mayInvite(db, wsId, ctx.user!, 'USER');
      ctx.authorize({ type: 'workspace', id: wsId, workspaceId: wsId });
      return { body: { link: inviteLink(config, getWorkspace(db, wsId)!) } };
    },
  });

  const resetLink = defineRoute({
    operationId: 'resetInviteLink',
    method: 'POST',
    path: '/workspaces/:ws/invite-link/reset',
    summary: "Replace the team's shareable invite link, so the old one stops working",
    tags: ['invites'],
    scopes: ['members:admin'],
    params: wsParams,
    responses: { 200: z.object({ link: z.string() }) },
    handler: (ctx) => {
      const { db, config } = ctx.deps;
      const wsId = ctx.input.params.ws;
      requireRole(db, wsId, ctx.user!.id, 'ADMIN');
      const token = newToken();
      ctx.mutate({ type: 'workspace', id: wsId, workspaceId: wsId }, () => {
        run(db, 'UPDATE workspaces SET invite_link_token = ? WHERE id = ?', token, wsId);
        noteAudit(ctx.requestId, { targetId: wsId, workspaceId: wsId });
      });
      return { body: { link: inviteLink(config, { invite_link_token: token })! } };
    },
  });

  const joinPreview = defineRoute({
    operationId: 'getJoinLink',
    method: 'GET',
    path: '/join/:token',
    summary: 'Read which team a shareable invite link opens',
    tags: ['invites'],
    auth: 'none',
    params: linkParams,
    handler: (ctx) => {
      const ws = byLink(ctx.deps.db, ctx.input.params.token);
      return { body: { workspace: { id: ws.id, name: ws.name, avatarUrl: workspaceJson(ws).avatarUrl } } };
    },
  });

  // Signed in, the link adds you as a member. Someone with no account asks for an email invite
  // instead, so the address is proven before an account exists.
  const joinAccept = defineRoute({
    operationId: 'joinByLink',
    method: 'POST',
    path: '/join/:token/accept',
    summary: 'Join a team from its shareable invite link',
    tags: ['invites'],
    sessionOnly: true,
    params: linkParams,
    handler: (ctx) => {
      const { deps } = ctx;
      const { db } = deps;
      const user = ctx.user!;
      if (!deps.limiter.hit('join-link', String(user.id))) throw new HttpError(429, 'rate_limited', 'Too many attempts, try again later');
      const ws = byLink(db, ctx.input.params.token);
      const joined = ctx.mutate({ type: 'workspace', id: ws.id, workspaceId: ws.id }, () => {
        noteAudit(ctx.requestId, { targetId: ws.id, workspaceId: ws.id });
        if (workspaceRole(db, ws.id, user.id)) return false;
        // The link would otherwise turn a departed guest into a member.
        refuseFormerMember(db, ws.id, user.id);
        addWorkspaceMember(db, ws.id, user.id, 'USER');
        return true;
      });
      if (joined) publishNewMember(deps, ws.id, user.id, 'USER');
      return { body: { workspace: workspaceJson(getWorkspace(db, ws.id)!, workspaceRole(db, ws.id, user.id)!, deps.billing), joined } };
    },
  });

  const joinRequest = defineRoute({
    operationId: 'requestJoinByLink',
    method: 'POST',
    path: '/join/:token/request',
    summary: 'Ask for an email invite from a shareable invite link',
    tags: ['invites'],
    auth: 'none',
    params: linkParams,
    body: z.object({ email: z.email() }),
    handler: async (ctx) => {
      const { c, deps } = ctx;
      const { db, config, mailer } = deps;
      const body = ctx.input.body;
      if (!deps.limiter.hit('join-link:ip', clientKey(c, config)) || !deps.limiter.hit('join-link:email', body.email.toLowerCase())) {
        throw new HttpError(429, 'rate_limited', 'Too many attempts, try again later');
      }
      const ws = byLink(db, ctx.input.params.token);
      if (!mailer.enabled) throw conflict('This server can’t send email, so it can’t send you an invite', 'invite_unavailable');
      const email = body.email.trim();
      const existing = findUserByAnyEmail(db, email);
      // Someone who left or was removed gets the member's answer: only an admin's invite brings them back.
      const member = existing && !existing.pending && one(db, 'SELECT 1 FROM workspace_users WHERE workspace_id = ? AND user_id = ?', ws.id, existing.id);
      // The answer is the same whether or not the address belongs to someone, so the link can't be used
      // to find out: a member gets no mail, and anyone else's goes out after the answer, not before it.
      if (member) return { status: 202, body: ok };
      const token = newToken();
      ctx.mutate({ type: 'invite', workspaceId: ws.id }, () => {
        const t = now();
        // One open invite per address from the link: asking again gives it a fresh link and week.
        const open = one<{ id: number }>(db,
          'SELECT id FROM invites WHERE workspace_id = ? AND email = ? AND invited_by IS NULL AND accepted_at IS NULL ORDER BY id DESC LIMIT 1', ws.id, email);
        const id = open?.id ?? nextId(db, 'invites');
        noteAudit(ctx.requestId, { targetId: id, workspaceId: ws.id });
        const seq = nextMemberSeq(db, ws.id);
        const linkHash = hashToken(ctx.input.params.token);
        if (open) run(db, 'UPDATE invites SET token_hash = ?, expires_at = ?, sent_seq = ?, link_hash = ? WHERE id = ?', hashToken(token), t + INVITE_TTL, seq, linkHash, id);
        else {
          run(db, 'INSERT INTO invites (id, workspace_id, email, role, token_hash, invited_by, created_at, expires_at, sent_seq, link_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            id, ws.id, email, 'USER', hashToken(token), null, t, t + INVITE_TTL, seq, linkHash);
        }
      });
      void Promise.resolve()
        .then(() => mailer.send(composeMail(db, email, 'joinLink', { workspace: ws.name, link: `${config.publicUrl}/invite/${token}` })))
        .catch((err) => console.error('join link invite email failed', err));
      return { status: 202, body: ok };
    },
  });

  return [create, resend, list, remove, preview, accept, getLink, resetLink, joinPreview, joinAccept, joinRequest];
}
