import { createHash } from 'node:crypto';
import type { Handler } from 'hono';
import { z } from 'zod';
import type { AuditRow } from '../api/audit.ts';
import { problem } from '../api/problems.ts';
import { defineRoute, type HandlerContext, type RouteEntry } from '../api/registry.ts';
import { all, one, type DB, type Param } from '../db/db.ts';
import type { Env } from '../http.ts';
import { workspaceRole } from '../permissions.ts';

const filters = {
  cursor: z.string().max(200).optional(),
  actorId: z.coerce.number().int().positive().optional(),
  actorKind: z.enum(['human', 'agent', 'integration', 'system']).optional(),
  operationId: z.string().min(1).max(100).optional(),
  targetType: z.string().min(1).max(50).optional(),
  targetId: z.coerce.number().int().positive().optional(),
  createdAfter: z.coerce.number().int().nonnegative().optional(),
  createdBefore: z.coerce.number().int().nonnegative().optional(),
};
const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), ...filters });
const exportQuery = z.object({ limit: z.coerce.number().int().min(1).max(5000).default(1000), ...filters });
type Query = z.output<typeof exportQuery>;
const params = z.object({ ws: z.coerce.number().int().positive() });

const auditEntry = z.object({
  object: z.literal('audit_entry'),
  id: z.number(),
  workspaceId: z.number().nullable(),
  createdAt: z.number(),
  operationId: z.string(),
  status: z.string(),
  requestId: z.string(),
  idempotencyKey: z.string().nullable(),
  ip: z.string().nullable(),
  userAgent: z.string().nullable(),
  // The surface the change came through when it wasn't plain REST: 'butler' or 'mcp'.
  via: z.string().nullable(),
  // The butler plan a change ran from, and an ask's metadata.
  planId: z.string().nullable(),
  detail: z.record(z.string(), z.unknown()).nullable(),
  actor: z.object({
    userId: z.number().nullable(), kind: z.string(), credentialId: z.number().nullable(), appId: z.number().nullable(),
    grantId: z.number().nullable(), runId: z.number().nullable(),
  }),
  approvalId: z.number().nullable(),
  target: z.object({ type: z.string(), id: z.number().nullable() }).nullable(),
  changedFields: z.array(z.object({ field: z.string(), old: z.string().nullable(), new: z.string().nullable() })),
}).meta({ id: 'AuditEntry' });
type AuditEntry = z.output<typeof auditEntry>;

const toEntry = (r: AuditRow): AuditEntry => ({
  object: 'audit_entry',
  id: r.id,
  workspaceId: r.workspace_id,
  createdAt: r.at,
  operationId: r.operation_id,
  status: r.status,
  requestId: r.request_id,
  idempotencyKey: r.idempotency_key,
  ip: r.ip,
  userAgent: r.user_agent,
  via: r.via,
  planId: r.plan_id,
  detail: r.detail ? JSON.parse(r.detail) : null,
  actor: { userId: r.actor_user_id, kind: r.actor_kind, credentialId: r.credential_id, appId: r.app_id, grantId: r.grant_id, runId: r.run_id },
  approvalId: r.approval_id,
  target: r.target_type ? { type: r.target_type, id: r.target_id } : null,
  changedFields: r.changed_fields ? JSON.parse(r.changed_fields) : [],
});

// Cursors carry the last id and a hash of the filters, so one can't be replayed under others.
const filterHash = (ws: number, q: Query) => createHash('sha256')
  .update(JSON.stringify([ws, q.actorId, q.actorKind, q.operationId, q.targetType, q.targetId, q.createdAfter, q.createdBefore]))
  .digest('base64url').slice(0, 16);

const badCursor = () => problem('validation', {
  detail: '1 field failed validation',
  errors: [{ pointer: '/cursor', detail: "This cursor doesn't belong to these filters", code: 'invalid_cursor', location: 'query' }],
});

function decodeCursor(cursor: string, hash: string): number {
  try {
    const c = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { id?: unknown; f?: unknown };
    if (c.f === hash && Number.isSafeInteger(c.id)) return c.id as number;
  } catch {}
  throw badCursor();
}

const encodeCursor = (id: number, hash: string) => Buffer.from(JSON.stringify({ id, f: hash })).toString('base64url');

const hasAgents = (db: DB) => !!one(db, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agents'");

// Admins see their workspace; an agent's owner sees that agent's rows; everyone else gets 404.
// Only a session or a personal access token reads the log, never an agent key or app token.
function readableActors(ctx: HandlerContext<any, any, any>, ws: number): number[] | null {
  const { credential, user, deps } = ctx;
  if (!credential || !user) throw problem('unauthorized', { headers: { 'www-authenticate': 'Bearer' } });
  if (credential.kind !== 'session' && credential.kind !== 'pat') {
    throw problem('forbidden', { code: 'credential_not_allowed', detail: 'The audit log is read with a session or a personal access token' });
  }
  ctx.authorize({ workspaceId: ws });
  const role = workspaceRole(deps.db, ws, user.id);
  if (!role) throw problem('not-found');
  if (role === 'ADMIN') return null;
  const owned = hasAgents(deps.db)
    ? all<{ user_id: number }>(deps.db, 'SELECT user_id FROM agents WHERE workspace_id = ? AND owner_id = ?', ws, user.id).map((r) => r.user_id)
    : [];
  if (!owned.length) throw problem('not-found');
  return owned;
}

function page(ctx: HandlerContext<typeof params, typeof exportQuery, undefined>) {
  const ws = ctx.input.params.ws;
  const q = ctx.input.query;
  const actors = readableActors(ctx, ws);
  const hash = filterHash(ws, q);
  const where = ['workspace_id = ?'];
  const args: Param[] = [ws];
  const add = (sql: string, v: Param | undefined) => {
    if (v === undefined) return;
    where.push(sql);
    args.push(v);
  };
  if (actors) {
    where.push(`actor_user_id IN (${actors.map(() => '?').join(', ')})`);
    args.push(...actors);
  }
  add('actor_user_id = ?', q.actorId);
  add('actor_kind = ?', q.actorKind);
  add('operation_id = ?', q.operationId);
  add('target_type = ?', q.targetType);
  add('target_id = ?', q.targetId);
  add('at >= ?', q.createdAfter);
  add('at < ?', q.createdBefore);
  add('id < ?', q.cursor === undefined ? undefined : decodeCursor(q.cursor, hash));
  const rows = all<AuditRow>(ctx.deps.db, `SELECT * FROM audit_log WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`, ...args, q.limit + 1);
  const more = rows.length > q.limit;
  const data = rows.slice(0, q.limit).map(toEntry);
  return { data, nextCursor: more ? encodeCursor(data[data.length - 1]!.id, hash) : null };
}

const list = defineRoute({
  operationId: 'listAuditEntries',
  method: 'GET',
  path: '/workspaces/:ws/audit',
  summary: "List the workspace's audit log, newest first",
  tags: ['audit'],
  scopes: ['audit:read'],
  params,
  query: listQuery,
  responses: { 200: z.object({ object: z.literal('list'), data: z.array(auditEntry), nextCursor: z.string().nullable() }) },
  problems: ['forbidden', 'not-found', 'validation'],
  stability: 'beta',
  handler: (ctx) => ({ body: { object: 'list', ...page(ctx) } }),
});

const exportJsonl = defineRoute({
  operationId: 'exportAuditEntries',
  method: 'GET',
  path: '/workspaces/:ws/audit/export',
  summary: 'Export the audit log as JSON Lines, newest first',
  tags: ['audit'],
  scopes: ['audit:read'],
  params,
  query: exportQuery,
  problems: ['forbidden', 'not-found', 'validation'],
  stability: 'beta',
  handler: (ctx) => ({ body: page(ctx) }),
});

// The registry answers in JSON; this turns the export's page into JSON Lines, with the next page in
// a Link header. Errors are thrown before the response exists, so they keep the problem+json path.
const asJsonl = (entry: RouteEntry): RouteEntry => ({
  ...entry,
  handler: (deps) => {
    const inner = entry.handler(deps);
    const wrapped: Handler<Env> = async (c, next) => {
      const res = (await inner(c, next)) as Response;
      if (!res.ok) return res;
      const { data, nextCursor } = (await res.json()) as { data: unknown[]; nextCursor: string | null };
      const headers = new Headers(res.headers);
      headers.set('content-type', 'application/x-ndjson; charset=utf-8');
      headers.delete('content-length');
      if (nextCursor) {
        const url = new URL(c.req.url);
        url.searchParams.set('cursor', nextCursor);
        headers.set('link', `<${url.pathname}${url.search}>; rel="next"`);
      }
      return new Response(data.map((e) => JSON.stringify(e) + '\n').join(''), { status: 200, headers });
    };
    return wrapped;
  },
});

export default [list, asJsonl(exportJsonl)];
