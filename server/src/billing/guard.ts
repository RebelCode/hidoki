import type { MiddlewareHandler } from 'hono';
import { hashToken } from '../auth/crypto.ts';
import { one, type DB } from '../db/db.ts';
import { HttpError } from '../errors.ts';
import type { Deps, Env } from '../http.ts';
import { workspaceRole } from '../permissions.ts';
import { trimTrailing } from '../services/content.ts';
import type { Billing } from './service.ts';

const REST = '@@rest@@';

const compile = (template: string) => {
  const source = template
    .replace(/\/\*$/, `/${REST}`)
    .split('/')
    .map((seg) => (seg.startsWith(':') ? '([^/]+)' : seg))
    .join('/')
    .replace(`/${REST}`, '(?:/.*)?');
  return new RegExp(`^${source}$`);
};

const PERSONAL_STATE = /^\/(?:threads\/[^/]+\/(?:read|unread|mute|star|unstar|done|undone)|conversations\/[^/]+\/(?:read|unread|mute|archive|unarchive)|channels\/[^/]+\/(?:mute|favorite|unfavorite|mark-all-read)|workspaces\/[^/]+\/(?:conversations\/mark-all-read|notification-settings))$/;

const EXEMPT = ['/billing/*', '/workspaces/:ws/billing/*', '/workspaces/:ws/inbox/*', '/workspaces', '/setup', '/auth/*', '/signup', '/signup/*',
  '/me', '/me/*', '/saved-items/:type/:id', '/reports', '/push/*', '/sync/twist/hook/:secret', '/oauth/authorization', '/inbound/email', '/hooks/github/:token'].map(compile);

const isExempt = (apiPath: string) => PERSONAL_STATE.test(apiPath) || EXEMPT.some((re) => re.test(apiPath));

// byToken: the token in the path, not membership, gets the caller in; raw: the token is stored as it is, not hashed.
type Scope = { template: string; sql: string | null; byToken?: boolean; raw?: boolean };

const SCOPES = ([
  { template: '/workspaces/:ws/*', sql: null },
  { template: '/channels/:id/*', sql: 'SELECT workspace_id AS ws FROM channels WHERE id = ?' },
  { template: '/threads/:id/*', sql: 'SELECT workspace_id AS ws FROM threads WHERE id = ?' },
  { template: '/comments/:id/*', sql: 'SELECT workspace_id AS ws FROM comments WHERE id = ?' },
  { template: '/conversations/:id/*', sql: 'SELECT workspace_id AS ws FROM conversations WHERE id = ?' },
  { template: '/messages/:id/*', sql: 'SELECT workspace_id AS ws FROM conversation_messages WHERE id = ?' },
  { template: '/groups/:id/*', sql: 'SELECT workspace_id AS ws FROM groups WHERE id = ?' },
  { template: '/invites/:token/accept', sql: 'SELECT workspace_id AS ws FROM invites WHERE token_hash = ?', byToken: true },
  { template: '/invites/:id', sql: 'SELECT workspace_id AS ws FROM invites WHERE id = ?' },
  { template: '/invites/:id/resend', sql: 'SELECT workspace_id AS ws FROM invites WHERE id = ?' },
  { template: '/hooks/:token', sql: 'SELECT workspace_id AS ws FROM incoming_webhooks WHERE token_hash = ?', byToken: true },
  { template: '/join/:token/*', sql: 'SELECT id AS ws FROM workspaces WHERE invite_link_token = ?', byToken: true, raw: true },
  { template: '/webhook-endpoints/:id/*', sql: 'SELECT workspace_id AS ws FROM webhook_endpoints WHERE id = ?' },
  { template: '/admin/webhook-endpoints/:id/*', sql: 'SELECT workspace_id AS ws FROM webhook_endpoints WHERE id = ?' },
  { template: '/deliveries/:id/*', sql: 'SELECT e.workspace_id AS ws FROM webhook_deliveries d JOIN webhook_endpoints e ON e.id = d.endpoint_id WHERE d.id = ?' },
  { template: '/agents/:id/*', sql: 'SELECT workspace_id AS ws FROM agents WHERE user_id = ?' },
  { template: '/runs/:id/*', sql: 'SELECT workspace_id AS ws FROM runs WHERE id = ?' },
  { template: '/approvals/:id/*', sql: 'SELECT workspace_id AS ws FROM approvals WHERE id = ?' },
  { template: '/approval-policies/:id', sql: 'SELECT workspace_id AS ws FROM approval_policies WHERE id = ?' },
  { template: '/interactions/:id/*', sql: 'SELECT workspace_id AS ws FROM interactions WHERE id = ?' },
  { template: '/jobs/:id/*', sql: 'SELECT workspace_id AS ws FROM jobs WHERE id = ?' },
  { template: '/shortcuts/:id/*', sql: 'SELECT workspace_id AS ws FROM shortcuts WHERE id = ?' },
  { template: '/scheduled-posts/:id/*', sql: 'SELECT workspace_id AS ws FROM scheduled_posts WHERE id = ?' },
  { template: '/polls/:id/*', sql: 'SELECT workspace_id AS ws FROM polls WHERE id = ?' },
  { template: '/templates/:id/*', sql: 'SELECT workspace_id AS ws FROM thread_templates WHERE id = ?' },
  { template: '/recurring-threads/:id/*', sql: 'SELECT workspace_id AS ws FROM recurring_threads WHERE id = ?' },
  { template: '/follow-ups/:id/*', sql: 'SELECT workspace_id AS ws FROM follow_ups WHERE id = ?' },
] as Scope[]).map((s) => ({ ...s, re: compile(s.template) }));

export const BODY_SCOPED = ['/reactions', '/files', '/me/import/twist-conversations', '/interactions', '/follow-ups', '/follow-up-suggestions'];

const ALLOWED_WHILE_READ_ONLY = ([
  ['DELETE', '/workspaces/:ws/users/:uid'],
  ['PATCH', '/workspaces/:ws/users/:uid'],
  ['POST', '/workspaces/:ws/sync/twist/disable'],
  ['DELETE', '/workspaces/:ws/sync/twist/me'],
  ['DELETE', '/workspaces/:ws/webhooks/incoming/:id'],
  ['DELETE', '/workspaces/:ws/webhooks/outgoing/:id'],
  ['DELETE', '/workspaces/:ws/integrations/wordpress-org/plugins/:id'],
  ['DELETE', '/workspaces/:ws/integrations/private-sites/:id'],
  ['DELETE', '/workspaces/:ws/integrations/github-events/repos/:id'],
  ['POST', '/channels/:id/join'],
  ['POST', '/channels/:id/leave'],
  ['DELETE', '/conversations/:id/users/:uid'],
  ['DELETE', '/workspaces/:ws/users/:uid/channels'],
  ['POST', '/workspaces/:ws/delete'],
  ['POST', '/workspaces/:ws/exports'],
  ['DELETE', '/webhook-endpoints/:id'],
  ['DELETE', '/admin/webhook-endpoints/:id'],
  ['DELETE', '/agents/:id/credentials/:credentialId'],
  ['POST', '/runs/:id/cancel'],
  ['POST', '/runs/:id/cancelled'],
  ['POST', '/approvals/:id/cancel'],
  ['DELETE', '/approval-policies/:id'],
  ['POST', '/jobs/:id/cancel'],
  ['DELETE', '/shortcuts/:id'],
  ['DELETE', '/scheduled-posts/:id'],
  ['DELETE', '/templates/:id'],
  ['DELETE', '/recurring-threads/:id'],
  ['POST', '/workspaces/:ws/reports/:rid/resolve'],
] as const).map(([method, template]) => ({ method: method as string, re: compile(template) }));

const allowedWhileReadOnly = (method: string, apiPath: string) =>
  ALLOWED_WHILE_READ_ONLY.some((a) => (a.method === method || method === 'ALL') && a.re.test(apiPath));

export const normalizePath = (path: string) => {
  const p = path.replace(/^\/api\/v\d+/, '');
  return p.length > 1 ? trimTrailing(p, '/') : p;
};

export type RouteClass = 'exempt' | 'allowed' | 'scoped' | 'body';

export function classifyRoute(method: string, apiPath: string): RouteClass | null {
  if (BODY_SCOPED.includes(apiPath)) return 'body';
  if (isExempt(apiPath)) return 'exempt';
  if (!SCOPES.some((s) => s.re.test(apiPath))) return null;
  return allowedWhileReadOnly(method, apiPath) ? 'allowed' : 'scoped';
}

const positive = (v: unknown): number | null => {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};

function scopeOf(db: DB, apiPath: string): { workspaceId: number; byToken: boolean } | null {
  if (BODY_SCOPED.includes(apiPath) || isExempt(apiPath)) return null;
  for (const s of SCOPES) {
    const m = s.re.exec(apiPath);
    if (!m) continue;
    let raw: string;
    try {
      raw = decodeURIComponent(m[1]!);
    } catch {
      return null;
    }
    if (!s.sql) {
      const id = positive(raw);
      return id ? { workspaceId: id, byToken: false } : null;
    }
    const key = s.byToken ? (s.raw ? raw : hashToken(raw)) : positive(raw);
    if (key === null) return null;
    const row = one<{ ws: number }>(db, s.sql, key);
    return row ? { workspaceId: row.ws, byToken: !!s.byToken } : null;
  }
  return null;
}

const REACTION_TABLES: Record<string, string> = {
  thread: 'threads',
  comment: 'comments',
  message: 'conversation_messages',
};

async function bodyScope(db: DB, apiPath: string, text: () => Promise<string>): Promise<number | null> {
  // A reaction, an interaction (a button on an agent's post) and a new follow-up name their target in the body.
  // Suggested follow-ups name their thread or conversation: like a summary or a polish, they spend AI
  // requests, which a read-only workspace doesn't get.
  if (apiPath !== '/reactions' && apiPath !== '/interactions' && apiPath !== '/follow-ups' && apiPath !== '/follow-up-suggestions') return null;
  let body: any;
  try {
    body = JSON.parse(await text());
  } catch {
    return null;
  }
  if (apiPath === '/follow-up-suggestions') {
    const threadId = positive(body?.threadId);
    const conversationId = positive(body?.conversationId);
    const row = threadId ? one<{ ws: number }>(db, 'SELECT workspace_id AS ws FROM threads WHERE id = ?', threadId)
      : conversationId ? one<{ ws: number }>(db, 'SELECT workspace_id AS ws FROM conversations WHERE id = ?', conversationId) : undefined;
    return row?.ws ?? null;
  }
  const table = REACTION_TABLES[String(body?.targetType)];
  const id = positive(body?.targetId);
  return table && id ? (one<{ ws: number }>(db, `SELECT workspace_id AS ws FROM ${table} WHERE id = ?`, id)?.ws ?? null) : null;
}

export function billingGuard(deps: Deps, billing: Billing): MiddlewareHandler<Env> {
  const { db } = deps;
  return async (c, next) => {
    if (c.req.method === 'GET' || c.req.method === 'HEAD' || c.req.method === 'OPTIONS') return next();
    const apiPath = normalizePath(c.req.path);
    const kind = classifyRoute(c.req.method, apiPath);
    if (kind === null) throw new HttpError(404, 'not_found', 'Not found');
    if (kind === 'exempt') return next();
    let workspaceId: number | null = null;
    let byToken = false;
    const scope = scopeOf(db, apiPath);
    if (scope) ({ workspaceId, byToken } = scope);
    else workspaceId = await bodyScope(db, apiPath, () => c.req.text());
    if (workspaceId === null) return next();
    const auth = c.get('auth');
    if (!byToken && (!auth || !workspaceRole(db, workspaceId, auth.user.id))) return next();
    if (kind !== 'allowed') billing.assertWritable(workspaceId);
    await next();
    if (c.res.status < 400) billing.scheduleSeatSync(workspaceId);
  };
}