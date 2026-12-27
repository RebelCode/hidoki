import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { Context, MiddlewareHandler } from 'hono';
import { getSetting, now, one, run, setSetting, tx, type DB } from '../db/db.ts';
import { clientIp, type Deps, type Env } from '../http.ts';
import { AUDIT_KEY_AAD, AUDIT_KEY_SETTING, openStored, sealStored, secretKeysFor } from '../services/stored-secrets.ts';
import { syntheticOperation, type MutationContext, type Target } from './boundary.ts';

// The audit log (API-SPEC 3.12): one row per mutation, written by a commit hook inside the
// boundary's mutate transaction, so a write and its row commit or vanish together.

export const AUDIT_RETENTION_SETTING = 'audit_retention_days';
export const DEFAULT_RETENTION_DAYS = 365;

export type ActorKind = 'human' | 'agent' | 'integration' | 'system';

// What a handler can add to its row from inside mutate: field changes (hashed, never stored as
// values), the approval it executes, a status other than ok, or a target the boundary didn't get.
export type AuditNote = {
  changes?: Record<string, readonly [before: unknown, after: unknown]>;
  approvalId?: number;
  status?: string;
  targetType?: string;
  targetId?: number;
  // null: a personal change that belongs to no workspace's audit log (blocking someone).
  workspaceId?: number | null;
  // One row per workspace, for a change that shows in each of them (your own away status).
  workspaceIds?: readonly number[];
  detail?: Record<string, unknown>;
  // Leaves out who did it, and everything that would tell: credential, app, run, address, client.
  anonymous?: boolean;
};

type RequestMeta = { ip: string | null; userAgent: string | null; idempotencyKey: string | null; notes: Map<string, AuditNote>; planId?: string };

const scope = new AsyncLocalStorage<RequestMeta>();
// Notes from mutations outside a request (workers, approval execution), keyed by request id.
const loose = new Map<string, AuditNote>();

const clip = (v: string | undefined | null, max: number) => (v ? v.slice(0, max) : null);

// Mounted on the outer app and on /api/v1. The outer one sees the real connection; a compat
// re-dispatch through api.request runs inside it and keeps its ip and user agent.
export function auditScope(deps: Pick<Deps, 'config'>): MiddlewareHandler<Env> {
  return async (c, next) => {
    if (scope.getStore()) return next();
    const ip = clientIp(c, deps.config);
    const meta: RequestMeta = {
      ip: ip === 'unknown' ? null : ip,
      userAgent: clip(c.req.header('user-agent'), 512),
      idempotencyKey: clip(c.req.header('idempotency-key'), 255),
      notes: new Map(),
    };
    return scope.run(meta, () => next());
  };
}

// Mutations that aren't the current request's own (an approved command run on a decision) get a
// scope of their own, so their rows carry none of the request's connection details.
export const freshAuditScope = <T>(fn: () => T): T => scope.run({ ip: null, userAgent: null, idempotencyKey: null, notes: new Map() }, fn);

// A write on a route outside the registry, run through the boundary in one transaction so it gets
// its audit row like any operation.
export function auditedWrite<T>(deps: Pick<Deps, 'boundary'>, c: Context<Env>, operationId: string, target: Target, fn: () => T): T {
  const auth = c.get('auth');
  return deps.boundary.mutate({
    operation: syntheticOperation(operationId), credential: auth?.credential ?? null, user: auth?.user ?? null, target, delegation: null,
    requestId: c.get('requestId'),
  }, fn);
}

// Every row written for the rest of this request names the plan its changes came from (the butler
// runs a confirmed plan's steps as in-process requests inside this one).
export function tagAuditPlan(planId: string | null): void {
  const meta = scope.getStore();
  if (meta) meta.planId = planId ?? undefined;
}

export function noteAudit(requestId: string, note: AuditNote): void {
  const notes = scope.getStore()?.notes ?? loose;
  const prev = notes.get(requestId);
  notes.set(requestId, prev ? { ...prev, ...note, changes: { ...prev.changes, ...note.changes } } : note);
}

const keys = new WeakMap<DB, Buffer>();

// The HMAC key lives in settings, sealed with HIDOKI_SECRET_KEY like the other stored secrets.
export function ensureAuditKey(db: DB): Buffer {
  const cached = keys.get(db);
  if (cached) return cached;
  const config = secretKeysFor(db);
  let plain = openStored(config, AUDIT_KEY_AAD, getSetting(db, AUDIT_KEY_SETTING));
  if (plain === null) {
    if (getSetting(db, AUDIT_KEY_SETTING) !== null) throw new Error("The audit key can't be decrypted with HIDOKI_SECRET_KEY");
    plain = randomBytes(32).toString('base64');
    setSetting(db, AUDIT_KEY_SETTING, sealStored(config, AUDIT_KEY_AAD, plain));
  }
  const key = Buffer.from(plain, 'base64');
  keys.set(db, key);
  return key;
}

// Stable JSON: key order doesn't change the hash.
const canonical = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map((x) => canonical(x ?? null)).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
};

// Keyed, so a short value such as an email or a one-word edit can't be recovered by guessing.
export function auditHash(db: DB, value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return 'hmac-sha256:' + createHmac('sha256', ensureAuditKey(db)).update(canonical(value)).digest('base64url');
}

const workspaceOf = (db: DB, ctx: MutationContext, note: AuditNote | undefined): number | null => {
  if (note?.workspaceId === null) return null;
  const t = ctx.target;
  const id = note?.workspaceId ?? t.workspaceId;
  if (id != null) return id;
  if (t.channelId != null) return one<{ w: number }>(db, 'SELECT workspace_id AS w FROM channels WHERE id = ?', t.channelId)?.w ?? null;
  if (t.conversationId != null) return one<{ w: number }>(db, 'SELECT workspace_id AS w FROM conversations WHERE id = ?', t.conversationId)?.w ?? null;
  return ctx.credential?.workspaceId ?? null;
};

function actorKind(ctx: MutationContext): ActorKind {
  const user = ctx.user as (MutationContext['user'] & { kind?: string }) | null;
  if (!user) return 'system';
  if (user.kind === 'agent' || user.kind === 'integration' || user.kind === 'human') return user.kind;
  return user.bot ? 'integration' : 'human';
}

export function writeAuditRow(db: DB, ctx: MutationContext): void {
  const meta = scope.getStore();
  const notes = meta?.notes ?? loose;
  const note = notes.get(ctx.requestId);
  notes.delete(ctx.requestId);
  if (!meta) loose.clear();
  const t = ctx.target;
  const targetType = note?.targetType ?? t.type ?? (t.channelId != null ? 'channel' : t.conversationId != null ? 'conversation' : null);
  const targetId = note?.targetId ?? t.id ?? (t.channelId ?? t.conversationId ?? null);
  const changed = note?.changes
    ? JSON.stringify(Object.entries(note.changes).map(([field, [before, after]]) => ({ field, old: auditHash(db, before), new: auditHash(db, after) })))
    : null;
  const who = !note?.anonymous;
  const workspaces = note?.workspaceIds?.length ? note.workspaceIds : [workspaceOf(db, ctx, note)];
  for (const workspaceId of workspaces) run(db,
    `INSERT INTO audit_log (workspace_id, at, actor_user_id, actor_kind, credential_id, app_id, grant_id, run_id, approval_id, request_id,
       idempotency_key, ip, user_agent, operation_id, target_type, target_id, status, changed_fields, via, plan_id, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    workspaceId, now(), ...(who ? [ctx.user?.id ?? ctx.credential?.userId ?? null, actorKind(ctx), ctx.credential?.id ?? null,
      ctx.credential?.clientId ?? ctx.delegation?.clientId ?? null, ctx.credential?.grantId ?? ctx.delegation?.grantId ?? null,
      ctx.delegation?.runId ?? null] : [null, actorKind(ctx), null, null, null, null]),
    note?.approvalId ?? null, ctx.requestId, ...(who ? [meta?.idempotencyKey ?? null, meta?.ip ?? null, meta?.userAgent ?? null] : [null, null, null]),
    ctx.operation.operationId, targetType, targetId, note?.status ?? 'ok', changed, who ? ctx.credential?.surface ?? null : null,
    who ? meta?.planId ?? null : null, note?.detail ? JSON.stringify(note.detail) : null);
}

// A row for what the server did on its own inside a larger change, such as an import, a sync or
// someone's removal. It belongs to no request, and commits with the transaction around it.
export function auditSystem(db: DB, operationId: string, target: Target, detail: Record<string, unknown>): void {
  const requestId = randomUUID();
  freshAuditScope(() => {
    noteAudit(requestId, { detail });
    writeAuditRow(db, { operation: syntheticOperation(operationId), credential: null, user: null, target, delegation: null, requestId });
  });
}

export function installAudit(deps: Pick<Deps, 'db' | 'boundary'>): void {
  ensureAuditKey(deps.db);
  deps.boundary.addCommitHook((ctx) => writeAuditRow(deps.db, ctx));
}

export function retentionDays(db: DB): number {
  const days = Number(getSetting(db, AUDIT_RETENTION_SETTING));
  return Number.isFinite(days) && days > 0 ? days : DEFAULT_RETENTION_DAYS;
}

// The one delete path. Each batch is its own short transaction, so a large backlog never holds
// the serving thread for long; whatever is left goes in the next run.
export function pruneAudit(db: DB, opts: { batchSize?: number; maxBatches?: number } = {}): number {
  const batchSize = opts.batchSize ?? 1000;
  const maxBatches = opts.maxBatches ?? 10;
  const cutoff = now() - retentionDays(db) * 86400;
  let removed = 0;
  for (let i = 0; i < maxBatches; i++) {
    const n = tx(db, () => Number(run(db,
      'DELETE FROM audit_log WHERE id IN (SELECT id FROM audit_log WHERE at < ? ORDER BY id LIMIT ?)', cutoff, batchSize).changes));
    removed += n;
    if (n < batchSize) break;
  }
  return removed;
}

export function startAuditPrune(db: DB, everyMs = 60 * 60 * 1000): { stop(): void } {
  const tick = () => {
    try {
      pruneAudit(db);
    } catch (err) {
      console.error('Audit prune failed', err);
    }
  };
  const timer = setInterval(tick, everyMs);
  timer.unref();
  setTimeout(tick, 0).unref();
  return { stop: () => clearInterval(timer) };
}

export type AuditRow = {
  id: number; workspace_id: number | null; at: number; actor_user_id: number | null; actor_kind: string; credential_id: number | null;
  app_id: number | null; grant_id: number | null; run_id: number | null; approval_id: number | null; request_id: string;
  idempotency_key: string | null; ip: string | null; user_agent: string | null; operation_id: string; target_type: string | null;
  target_id: number | null; status: string; changed_fields: string | null; via: string | null;
  plan_id: string | null; detail: string | null;
};
