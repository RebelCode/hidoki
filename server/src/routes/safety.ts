import { z } from 'zod';
import { noteAudit } from '../api/audit.ts';
import { defineRoute, type RouteEntry } from '../api/registry.ts';
import { all, now, one, run, tx, type DB } from '../db/db.ts';
import { badRequest, HttpError, notFound } from '../errors.ts';
import { requireRole } from '../permissions.ts';
import { composeMail } from '../i18n/mail.ts';
import { notifyUsers } from '../services/notify.ts';
import { snippet } from '../services/content.ts';
import { channelFenced } from '../auth/credentials.ts';
import { reactionTarget } from './reactions.ts';
import { requireScope } from './threads.ts';

const REASONS = ['spam', 'harassment', 'inappropriate', 'other'] as const;
const TARGETS = ['thread', 'comment', 'message', 'user'] as const;
const id = z.coerce.number().int().positive();

const blockRow = z.object({ userId: z.number().int(), name: z.string(), blockedAt: z.number().int() });
const reportOut = z.object({
  id: z.number().int(),
  targetType: z.enum(TARGETS),
  targetId: z.number().int(),
  reason: z.enum(REASONS),
  note: z.string(),
  excerpt: z.string(),
  reporter: z.object({ id: z.number().int(), name: z.string() }),
  author: z.object({ id: z.number().int(), name: z.string() }).nullable(),
  threadId: z.number().int().nullable(),
  channelId: z.number().int().nullable(),
  conversationId: z.number().int().nullable(),
  createdAt: z.number().int(),
  resolvedAt: z.number().int().nullable(),
  resolvedBy: z.number().int().nullable(),
});

const listBlocks = defineRoute({
  operationId: 'listBlockedUsers',
  method: 'GET',
  path: '/me/blocks',
  summary: 'List the people you have blocked',
  tags: ['me'],
  peopleOnly: true,
  scopes: ['inbox:read'],
  responses: { 200: z.object({ data: z.array(blockRow) }) },
  handler: (ctx) => {
    const rows = all<{ blocked_id: number; name: string; created_at: number }>(ctx.deps.db,
      `SELECT b.blocked_id, u.name, b.created_at FROM user_blocks b JOIN users u ON u.id = b.blocked_id
       WHERE b.blocker_id = ? ORDER BY b.created_at DESC, b.blocked_id DESC`, ctx.user!.id);
    return { body: { data: rows.map((r) => ({ userId: r.blocked_id, name: r.name, blockedAt: r.created_at })) } };
  },
});

const blockParams = z.object({ userId: id });

const blockUser = defineRoute({
  operationId: 'blockUser',
  method: 'PUT',
  path: '/me/blocks/:userId',
  summary: "Block someone: their posts are hidden from you, and they can't message you directly",
  tags: ['me'],
  peopleOnly: true,
  scopes: ['inbox:write'],
  params: blockParams,
  idempotent: true,
  responses: { 204: z.null() },
  problems: ['validation', 'not-found'],
  handler: (ctx) => {
    const { db } = ctx.deps;
    const me = ctx.user!;
    const target = ctx.input.params.userId;
    if (target === me.id) throw badRequest("You can't block yourself", 'validation_error');
    if (!sharesWorkspace(db, me.id, target)) throw notFound('User not found');
    ctx.mutate({ type: 'user', id: me.id }, () => {
      run(db, 'INSERT OR IGNORE INTO user_blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)', me.id, target, now());
      noteAudit(ctx.requestId, { targetType: 'user', targetId: target, workspaceId: null });
    });
    return ctx.c.body(null, 204);
  },
});

const unblockUser = defineRoute({
  operationId: 'unblockUser',
  method: 'DELETE',
  path: '/me/blocks/:userId',
  summary: 'Unblock someone',
  tags: ['me'],
  peopleOnly: true,
  scopes: ['inbox:write'],
  params: blockParams,
  idempotent: true,
  responses: { 204: z.null() },
  handler: (ctx) => {
    const { db } = ctx.deps;
    const me = ctx.user!;
    const target = ctx.input.params.userId;
    ctx.authorize({ type: 'user', id: me.id });
    if (!one(db, 'SELECT 1 FROM user_blocks WHERE blocker_id = ? AND blocked_id = ?', me.id, target)) return ctx.c.body(null, 204);
    ctx.mutate({ type: 'user', id: me.id }, () => {
      run(db, 'DELETE FROM user_blocks WHERE blocker_id = ? AND blocked_id = ?', me.id, target);
      noteAudit(ctx.requestId, { targetType: 'user', targetId: target, workspaceId: null });
    });
    return ctx.c.body(null, 204);
  },
});

function sharedWorkspaceIds(db: DB, a: number, b: number): number[] {
  return all<{ workspace_id: number }>(db,
    `SELECT x.workspace_id FROM workspace_users x JOIN workspace_users y ON y.workspace_id = x.workspace_id AND y.user_id = ? AND y.removed = 0
     JOIN users u ON u.id = y.user_id AND u.removed = 0
     WHERE x.user_id = ? AND x.removed = 0 ORDER BY x.workspace_id`, b, a).map((r) => r.workspace_id);
}
const sharesWorkspace = (db: DB, a: number, b: number) => sharedWorkspaceIds(db, a, b).length > 0;

type Subject = { workspaceId: number; authorId: number | null; excerpt: string; channelId: number | null; conversationId: number | null };

function subjectOf(db: DB, reporterId: number, type: (typeof TARGETS)[number], targetId: number, workspaceId?: number): Subject {
  if (type === 'user') {
    if (targetId === reporterId) throw badRequest("You can't report yourself", 'validation_error');
    const shared = sharedWorkspaceIds(db, reporterId, targetId);
    if (shared.length === 0) throw notFound('Not found');
    if (workspaceId != null && !shared.includes(workspaceId)) throw notFound('Not found');
    return { workspaceId: workspaceId ?? shared[0]!, authorId: targetId, excerpt: '', channelId: null, conversationId: null };
  }
  const t = reactionTarget(db, reporterId, type, targetId);
  const row = type === 'thread'
    ? one<{ creator: number | null; title: string; content: string }>(db, 'SELECT creator, title, content FROM threads WHERE id = ?', targetId)
    : type === 'comment'
      ? one<{ creator: number | null; title: string; content: string }>(db, "SELECT creator, '' AS title, content FROM comments WHERE id = ?", targetId)
      : one<{ creator: number | null; title: string; content: string }>(db, "SELECT creator, '' AS title, content FROM conversation_messages WHERE id = ?", targetId);
  if (row?.creator === reporterId) throw badRequest("You can't report your own post", 'validation_error');
  if (row && row.creator == null) throw badRequest("This post can't be reported", 'validation_error');
  const text = [row?.title, row?.content].filter(Boolean).join('\n');
  const channelId = t.threadId ? one<{ c: number }>(db, 'SELECT channel_id AS c FROM threads WHERE id = ?', t.threadId)?.c ?? null : null;
  return { workspaceId: t.workspaceId, authorId: row?.creator ?? null, excerpt: snippet(text, 500), channelId, conversationId: t.conversationId };
}

const createReport = defineRoute({
  operationId: 'createReport',
  method: 'POST',
  idempotent: false,
  path: '/reports',
  summary: 'Report a thread, comment, message or person to the workspace admins',
  tags: ['reports'],
  peopleOnly: true,
  scopes: ['inbox:write'],
  body: z.object({
    targetType: z.enum(TARGETS),
    targetId: z.number().int().positive(),
    reason: z.enum(REASONS),
    note: z.string().trim().max(1000).optional(),
    workspaceId: z.number().int().positive().optional(),
  }),
  responses: { 201: z.object({ id: z.number().int() }) },
  problems: ['validation', 'not-found'],
  handler: (ctx) => {
    const { deps, input } = ctx;
    const { db } = deps;
    const me = ctx.user!;
    const body = input.body;
    if (!deps.limiter.hit('report', String(me.id))) throw new HttpError(429, 'rate_limited', 'Too many reports, try again later');
    if (body.targetType !== 'user') requireScope(ctx.credential, body.targetType === 'message' ? 'messages:read' : 'threads:read');
    const subject = subjectOf(db, me.id, body.targetType, body.targetId, body.workspaceId);
    // A channel list names channels only, so a channel-limited credential has no conversations.
    if (subject.conversationId != null && ctx.credential && channelFenced(ctx.credential)) throw notFound('Not found');
    const boundary = { type: 'report', workspaceId: subject.workspaceId, ...(subject.channelId != null ? { channelId: subject.channelId } : {}), ...(subject.conversationId != null ? { conversationId: subject.conversationId } : {}) };
    ctx.authorize(boundary);
    const reportId = ctx.mutate(boundary, () => {
      const res = run(db,
        `INSERT INTO content_reports (workspace_id, reporter_id, target_type, target_id, reason, note, snapshot, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        subject.workspaceId, me.id, body.targetType, body.targetId, body.reason, body.note ?? '', subject.excerpt, now());
      const reportId = Number(res.lastInsertRowid);
      noteAudit(ctx.requestId, { targetType: 'report', targetId: reportId });
      return reportId;
    });
    alertAdmins(ctx.deps, me, subject, body, reportId);
    return { status: 201, body: { id: reportId } };
  },
});

function alertAdmins(deps: Parameters<typeof notifyUsers>[0] & { mailer: { enabled: boolean; send(m: { to: string; subject: string; text: string }): Promise<void> } },
  reporter: { id: number; name: string }, subject: Subject, body: { targetType: string; targetId: number; reason: string; note?: string }, reportId: number) {
  const { db } = deps;
  const admins = all<{ user_id: number }>(db,
    `SELECT wu.user_id FROM workspace_users wu JOIN users u ON u.id = wu.user_id AND u.removed = 0
     WHERE wu.workspace_id = ? AND wu.role = 'ADMIN' AND wu.removed = 0`, subject.workspaceId).map((r) => r.user_id).filter((uid) => uid !== reporter.id);
  const what = `${body.targetType} ${body.targetId}`;
  const title = 'New report';
  const text = `${reporter.name} reported a ${what} (${body.reason})`;
  void notifyUsers(deps, {
    workspaceId: subject.workspaceId, userIds: admins, kind: 'mention', title, body: text,
    url: `${deps.config.publicUrl}/w/${subject.workspaceId}/settings/reports`,
  }).catch(() => {});
  const to = deps.config.reportsEmail;
  if (!to || !deps.mailer.enabled) return;
  const ws = one<{ name: string }>(db, 'SELECT name FROM workspaces WHERE id = ?', subject.workspaceId)?.name ?? '';
  const mail = composeMail(db, to, 'report', {
    id: reportId, workspaceId: subject.workspaceId, workspace: ws, target: body.targetType, reason: body.reason,
    link: `${deps.config.publicUrl}/w/${subject.workspaceId}/settings/reports`,
  });
  void deps.mailer.send(mail).catch((err) => console.error('report mail failed', err));
}

type ReportRow = {
  id: number; target_type: (typeof TARGETS)[number]; target_id: number; reason: (typeof REASONS)[number]; note: string; snapshot: string;
  created_at: number; resolved_at: number | null; resolved_by: number | null; reporter_id: number; reporter_name: string;
};

function reportJson(db: DB, r: ReportRow): z.output<typeof reportOut> {
  let authorId: number | null = null;
  let threadId: number | null = null;
  let channelId: number | null = null;
  let conversationId: number | null = null;
  if (r.target_type === 'user') authorId = r.target_id;
  else if (r.target_type === 'thread') {
    const t = one<{ creator: number | null; channel_id: number }>(db, 'SELECT creator, channel_id FROM threads WHERE id = ?', r.target_id);
    authorId = t?.creator ?? null; threadId = t ? r.target_id : null; channelId = t?.channel_id ?? null;
  } else if (r.target_type === 'comment') {
    const c = one<{ creator: number | null; thread_id: number; channel_id: number }>(db, 'SELECT creator, thread_id, channel_id FROM comments WHERE id = ?', r.target_id);
    authorId = c?.creator ?? null; threadId = c?.thread_id ?? null; channelId = c?.channel_id ?? null;
  } else {
    const m = one<{ creator: number | null; conversation_id: number }>(db, 'SELECT creator, conversation_id FROM conversation_messages WHERE id = ?', r.target_id);
    authorId = m?.creator ?? null; conversationId = m?.conversation_id ?? null;
  }
  const author = authorId == null ? null : one<{ id: number; name: string }>(db, 'SELECT id, name FROM users WHERE id = ?', authorId) ?? null;
  return {
    id: r.id, targetType: r.target_type, targetId: r.target_id, reason: r.reason, note: r.note, excerpt: r.snapshot,
    reporter: { id: r.reporter_id, name: r.reporter_name }, author, threadId, channelId, conversationId,
    createdAt: r.created_at, resolvedAt: r.resolved_at, resolvedBy: r.resolved_by,
  };
}

const REPORT_SELECT = `SELECT r.*, u.name AS reporter_name FROM content_reports r JOIN users u ON u.id = r.reporter_id`;
const wsParams = z.object({ ws: id });

const listReports = defineRoute({
  operationId: 'listReports',
  method: 'GET',
  path: '/workspaces/:ws/reports',
  summary: 'List the reports made in a workspace (admins only), open ones by default',
  tags: ['reports'],
  peopleOnly: true,
  scopes: ['members:admin'],
  params: wsParams,
  query: z.object({ status: z.enum(['open', 'resolved', 'all']).default('open'), limit: z.coerce.number().int().min(1).max(200).default(100) }),
  responses: { 200: z.object({ data: z.array(reportOut), nextCursor: z.null() }) },
  problems: ['not-found'],
  handler: (ctx) => {
    const { db } = ctx.deps;
    const ws = ctx.input.params.ws;
    ctx.authorize({ workspaceId: ws });
    requireRole(db, ws, ctx.user!.id, 'ADMIN');
    const { status, limit } = ctx.input.query;
    const where = status === 'open' ? 'AND r.resolved_at IS NULL' : status === 'resolved' ? 'AND r.resolved_at IS NOT NULL' : '';
    const rows = all<ReportRow>(db, `${REPORT_SELECT} WHERE r.workspace_id = ? ${where} ORDER BY r.id DESC LIMIT ?`, ws, limit);
    return { body: { data: rows.map((r) => reportJson(db, r)), nextCursor: null } };
  },
});

const resolveReport = defineRoute({
  operationId: 'resolveReport',
  method: 'POST',
  path: '/workspaces/:ws/reports/:reportId/resolve',
  summary: 'Mark a report as dealt with (admins only)',
  tags: ['reports'],
  peopleOnly: true,
  scopes: ['members:admin'],
  params: z.object({ ws: id, reportId: id }),
  responses: { 200: reportOut },
  problems: ['not-found'],
  handler: (ctx) => {
    const { db } = ctx.deps;
    const { ws, reportId } = ctx.input.params;
    const me = ctx.user!;
    ctx.authorize({ workspaceId: ws });
    requireRole(db, ws, me.id, 'ADMIN');
    if (!one(db, 'SELECT 1 FROM content_reports WHERE id = ? AND workspace_id = ?', reportId, ws)) throw notFound('Report not found');
    ctx.mutate({ type: 'report', id: reportId, workspaceId: ws }, () => {
      tx(db, () => run(db, 'UPDATE content_reports SET resolved_at = ?, resolved_by = ? WHERE id = ? AND resolved_at IS NULL', now(), me.id, reportId));
      noteAudit(ctx.requestId, { targetType: 'report', targetId: reportId });
    });
    return { body: reportJson(db, one<ReportRow>(db, `${REPORT_SELECT} WHERE r.id = ?`, reportId)!) };
  },
});

const operations: RouteEntry[] = [listBlocks, blockUser, unblockUser, createReport, listReports, resolveReport];
export default operations;
