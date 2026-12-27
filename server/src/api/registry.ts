import type { Context, Handler } from 'hono';
import { z } from 'zod';
import type { Credential } from '../auth/credentials.ts';
import { one } from '../db/db.ts';
import type { UserRow } from '../db/rows.ts';
import type { Api, Auth, Deps, Env } from '../http.ts';
import type { Boundary, Delegation, Operation, Target } from './boundary.ts';
import { problem, type FieldError, type ProblemSlug } from './problems.ts';
import { applyDeprecation, LEGACY_VERSION, rewriteRequest, rewriteResponse } from './versions.ts';

// One definition per endpoint (API-SPEC 3.13). Validation, scopes, credential-kind rules and
// version rewriting happen here; rate limits (P3), idempotency (P3), audit (P4) and events (P5)
// attach through the boundary's checks and commit hooks.

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type Schema = z.ZodType | undefined;
type Infer<S extends Schema> = S extends z.ZodType ? z.output<S> : undefined;

export type Result = { status?: number; body: unknown; headers?: Record<string, string> };

export type HandlerContext<P extends Schema, Q extends Schema, B extends Schema> = {
  c: Context<Env>;
  deps: Deps;
  input: { params: Infer<P>; query: Infer<Q>; body: Infer<B> };
  auth: Auth | null;
  credential: Credential | null;
  user: UserRow | null;
  version: string;
  requestId: string;
  operation: Operation;
  delegation: Delegation;
  // Throws the boundary's problem unless the caller may act on target.
  authorize(target: Target): void;
  // authorize(target), then fn and the commit hooks in one transaction.
  mutate<T>(target: Target, fn: () => T): T;
  // The decision mutate would make, taken before a call to an outside service: throws the
  // boundary's problem, or holds the request for approval, so neither reaches the outside call.
  checkWrite(target: Target): void;
};

export type RouteSpec<P extends Schema, Q extends Schema, B extends Schema> = {
  operationId: string;
  method: Method;
  path: string;
  summary: string;
  tags?: string[];
  auth?: 'required' | 'none';
  scopes?: readonly string[];
  sessionOnly?: boolean;
  // For people only: an agent's credential gets 403, and MCP leaves the tool out of an agent's list.
  peopleOnly?: boolean;
  cost?: number;
  // A batch costs one unit per `items` entries of the body array `field` (at least one, counting
  // no more than `max`, the schema's limit), so it spends about what its single calls would.
  costPer?: { field: string; items: number; max: number };
  // Posts this call is charged, from its validated body; by default the post operations' one.
  postsFor?: (body: any) => number;
  idempotent?: boolean;
  params?: P;
  query?: Q;
  body?: B;
  responses?: Record<number, z.ZodType>;
  problems?: ProblemSlug[];
  mcp?: boolean;
  stability?: 'stable' | 'beta' | 'internal';
  // The table whose version column covers the object named by params.id (API-SPEC 3.6).
  versioned?: VersionedTable;
  // False for a POST that writes nothing itself, only through operations it re-dispatches in
  // process (the butler), each of which is audited and rate-limited as its own request.
  mutating?: false;
  // A Response (an event stream) goes out as it is, without version rewriting.
  handler: (ctx: HandlerContext<P, Q, B>) => Result | Response | Promise<Result | Response>;
};

// Tables with a version column that rises on every change to the stored object (migration 53).
export type VersionedTable = 'threads' | 'comments' | 'conversation_messages' | 'channels' | 'conversations' | 'groups' | 'agents';

const storedVersion = (db: Deps['db'], table: VersionedTable, id: number) =>
  one<{ version: number }>(db, `SELECT version FROM ${table} WHERE ${table === 'agents' ? 'user_id' : 'id'} = ?`, id)?.version;

export const etagFor = (version: number) => `"v${version}"`;

// If-Match, or expectedVersion in the body for clients that can't set headers. A tag that isn't
// one of ours can never match, so it reads as version 0.
function expectedVersion(c: Context, body: unknown): number | undefined {
  const header = c.req.header('if-match')?.trim();
  if (header && header !== '*') return Number(/^"v(\d+)"$/.exec(header)?.[1] ?? 0);
  if (!body || typeof body !== 'object' || Array.isArray(body) || !('expectedVersion' in body)) return undefined;
  const { expectedVersion: v } = body as { expectedVersion: unknown };
  delete (body as { expectedVersion?: unknown }).expectedVersion;
  return parse(z.object({ expectedVersion: z.number().int().nonnegative() }), { expectedVersion: v }).expectedVersion;
}

export const noneMatch = (c: Context, etag: string) =>
  (c.req.header('if-none-match') ?? '').split(',').map((t) => t.trim().replace(/^W\//, '')).some((t) => t === etag || t === '*');

// The new version's objects carry their version; a body that is the object, or wraps it under one key, gets it.
function withVersion(body: unknown, id: number, version: number): unknown {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const o = body as Record<string, unknown>;
  if (typeof o.object === 'string' && o.id === id) return { ...o, version };
  const keys = Object.keys(o);
  const inner = keys.length === 1 ? o[keys[0]!] : undefined;
  if (inner && typeof inner === 'object' && (inner as Record<string, unknown>).id === id) return { [keys[0]!]: { ...(inner as object), version } };
  return body;
}

export type RouteEntry = {
  spec: RouteSpec<any, any, any>;
  operation: Operation;
  handler: (deps: Deps) => Handler<Env>;
};

const escapePointer = (seg: PropertyKey) => String(seg).replace(/~/g, '~0').replace(/\//g, '~1');

function fieldErrors(issues: z.core.$ZodIssue[], location?: FieldError['location']): FieldError[] {
  return issues.map((issue) => {
    const missing = issue.code === 'invalid_type' && (issue as { input?: unknown }).input === undefined;
    return {
      pointer: issue.path.length ? '/' + issue.path.map(escapePointer).join('/') : '',
      detail: missing ? 'Required' : issue.message,
      code: missing ? 'required' : issue.code,
      ...(location ? { location } : {}),
    };
  });
}

// The legacy message is exactly what readJson in http.ts has always produced.
function legacyMessage(issues: z.core.$ZodIssue[]): string {
  const issue = issues[0];
  const where = issue?.path.length ? `${issue.path.join('.')}: ` : '';
  return `${where}${issue?.message ?? 'Invalid request'}`;
}

function validationProblem(issues: z.core.$ZodIssue[], location?: FieldError['location']) {
  const errors = fieldErrors(issues, location);
  return problem('validation', {
    detail: errors.length === 1 ? '1 field failed validation' : `${errors.length} fields failed validation`,
    errors,
    legacy: { status: 400, code: 'validation_error', message: legacyMessage(issues) },
  });
}

function parse<S extends z.ZodType>(schema: S, value: unknown, location?: FieldError['location']): z.output<S> {
  const parsed = schema.safeParse(value, { reportInput: true });
  if (!parsed.success) throw validationProblem(parsed.error.issues, location);
  return parsed.data;
}

async function readBody(c: Context): Promise<unknown> {
  try {
    const text = await c.req.text();
    return text ? JSON.parse(text) : {};
  } catch {
    const message = 'Request body must be valid JSON';
    throw problem('invalid-json', { detail: message, legacy: { status: 400, code: 'invalid_json', message } });
  }
}

const throwIfDenied = (d: ReturnType<Deps['boundary']['authorize']>) => {
  if (d.outcome === 'deny') throw d.problem;
  if (d.outcome === 'needs-approval') throw new Error(`Approval policy ${d.policy} matched but no approval handler is installed`);
};

// A call an approval policy gates becomes a stored approval instead of a write (P12 installs the
// handler). The handler gets the validated input and the target, and answers with the 202.
export type ApprovalRequest = {
  deps: Deps; operation: Operation; target: Target; credential: Credential; user: UserRow; delegation: Delegation;
  requestId: string; version: string; policy: string; input: { params: unknown; query: unknown; body: unknown };
};
export type ApprovalHandler = (req: ApprovalRequest) => Result;
const approvalHandlers = new WeakMap<Boundary, ApprovalHandler>();
export function onNeedsApproval(boundary: Boundary, handler: ApprovalHandler): void {
  approvalHandlers.set(boundary, handler);
}
class ApprovalRequired extends Error {
  result: Result;
  constructor(result: Result) {
    super('approval required');
    this.result = result;
  }
}

// A batch's cost units: one per costPer.items entries, at least one, counting no more than max.
export const batchCost = (per: { items: number; max: number }, count: number) => Math.max(1, Math.ceil(Math.min(count, per.max) / per.items));

// Budgets charge a batch by its validated list (deduplicated, within the schema's limit), the one
// the handler acts on, rather than the raw body the rate limiter has to go by.
export function callOperation(spec: Pick<RouteSpec<any, any, any>, 'costPer' | 'postsFor'>, operation: Operation, body: unknown): Operation {
  const list = spec.costPer ? (body as Record<string, unknown> | null | undefined)?.[spec.costPer.field] : undefined;
  const call = Array.isArray(list) ? { ...operation, cost: batchCost(spec.costPer!, list.length) } : operation;
  return spec.postsFor ? { ...call, posts: spec.postsFor(body) } : call;
}

export function defineRoute<P extends Schema = undefined, Q extends Schema = undefined, B extends Schema = undefined>(
  spec: RouteSpec<P, Q, B>,
): RouteEntry {
  const operation: Operation = {
    operationId: spec.operationId,
    method: spec.method,
    scopes: spec.scopes ?? [],
    sessionOnly: spec.sessionOnly ?? false,
    mutating: spec.mutating ?? spec.method !== 'GET',
    cost: spec.cost ?? 1,
  };
  const handler = (deps: Deps): Handler<Env> => async (c) => {
    c.set('operation', operation);
    const version = c.get('apiVersion');
    const requestId = c.get('requestId');
    const auth = c.get('auth');
    const credential = auth?.credential ?? null;
    if (spec.auth !== 'none') {
      if (!auth || !credential) throw problem('unauthorized', { headers: { 'www-authenticate': 'Bearer' } });
      throwIfDenied(deps.boundary.authorize(operation, null, credential));
      if (spec.peopleOnly && auth.user.kind === 'agent') throw problem('forbidden', { code: 'people_only', detail: 'This is for people, not agents' });
    }
    const delegation: Delegation = c.get('delegation') ?? null;
    let params: unknown;
    if (spec.params) {
      const parsed = spec.params.safeParse(c.req.param());
      if (!parsed.success) throw problem('not-found');
      params = parsed.data;
    }
    const query = spec.query ? parse(spec.query, c.req.query(), 'query') : undefined;
    const raw = spec.body ? await readBody(c) : undefined;
    const expected = spec.versioned ? expectedVersion(c, raw) : undefined;
    const body = spec.body ? parse(spec.body, rewriteRequest(version, spec.operationId, raw)) : undefined;
    const call = callOperation(spec, operation, body);
    const objectId = spec.versioned ? Number((params as { id?: unknown } | undefined)?.id) : NaN;
    // Inside the write's transaction, after the handler has loaded and authorized the object, so a
    // caller who can't see it still gets its 404 rather than learning its version.
    const checkVersion = () => {
      if (expected === undefined || !spec.versioned) return;
      const current = storedVersion(deps.db, spec.versioned, objectId);
      if (current === undefined || current === expected) return;
      const detail = `This object is at version ${current}, not ${expected}`;
      throw problem('version-mismatch', {
        detail, headers: { etag: etagFor(current) }, extra: { currentVersion: current }, legacy: { status: 412, code: 'version_mismatch', message: detail },
      });
    };
    // A gated call is held, not refused: the handler goes on with its own checks (creator or admin,
    // author or moderator, and so on) and the request is stored only when it reaches its write, so
    // nobody is asked to approve something the caller could never do. requestGated asks the
    // boundary again with the gate lifted, so a denial from any check still wins.
    let held: { target: Target; policy: string } | undefined;
    const authorize = (target: Target) => {
      if (!credential) return;
      const decision = deps.boundary.authorize(call, target, credential, delegation);
      if (decision.outcome === 'needs-approval' && auth && approvalHandlers.has(deps.boundary)) {
        held ??= { target, policy: decision.policy };
        return;
      }
      throwIfDenied(decision);
    };
    const requestApproval = (h: { target: Target; policy: string }) => new ApprovalRequired(approvalHandlers.get(deps.boundary)!({
      deps, operation, target: h.target, credential: credential!, user: auth!.user, delegation, requestId, version, policy: h.policy, input: { params, query, body },
    }));
    // After checkWrite the outside call has gone out, so the write that records it may only be
    // allowed or refused: a policy added meanwhile can't hold it, since approving would call out again.
    let checked = false;
    const authorizeCommit = (target: Target) => {
      if (!credential) return;
      const decision = deps.boundary.authorize(call, target, credential, delegation);
      if (decision.outcome === 'needs-approval') {
        throw problem('forbidden', { code: 'approval_required', detail: 'An approval policy now covers this call, so its result was not recorded' });
      }
      throwIfDenied(decision);
    };
    const ctx: HandlerContext<P, Q, B> = {
      c, deps, auth, credential, user: auth?.user ?? null, version, requestId, operation, delegation,
      input: { params, query, body } as HandlerContext<P, Q, B>['input'],
      authorize,
      checkWrite: (target) => {
        authorize(target);
        if (held) throw requestApproval(held);
        checked = true;
      },
      mutate: (target, fn) => {
        if (checked) authorizeCommit(target);
        else {
          authorize(target);
          if (held) throw requestApproval(held);
        }
        return deps.boundary.mutate({ operation: call, credential, user: auth?.user ?? null, target, delegation, requestId }, () => {
          checkVersion();
          return fn();
        });
      },
    };
    applyDeprecation(c, version);
    let result: Result | Response;
    try {
      result = await spec.handler(ctx);
    } catch (err) {
      if (!(err instanceof ApprovalRequired)) throw err;
      result = err.result;
    }
    if (result instanceof Response) return result;
    for (const [k, v] of Object.entries(result.headers ?? {})) c.header(k, v);
    let out = result.body;
    const current = spec.versioned && (result.status ?? 200) < 300 ? storedVersion(deps.db, spec.versioned, objectId) : undefined;
    if (current !== undefined) {
      const etag = etagFor(current);
      c.header('etag', etag);
      // The body also carries per-viewer state the tag doesn't cover, so no cache may store it.
      c.header('cache-control', 'private, no-store');
      if (spec.method === 'GET' && noneMatch(c, etag)) return c.body(null, 304);
      if (version !== LEGACY_VERSION) out = withVersion(out, objectId, current);
    }
    return c.json(rewriteResponse(version, spec.operationId, out) as object, (result.status ?? 200) as 200);
  };
  return { spec, operation, handler };
}

const mounted = new WeakMap<Api, RouteEntry[]>();

export function mountRoutes(api: Api, deps: Deps, entries: RouteEntry[]): void {
  const list = mounted.get(api) ?? [];
  for (const entry of entries) {
    if (list.some((e) => e.spec.operationId === entry.spec.operationId)) throw new Error(`Duplicate operationId ${entry.spec.operationId}`);
    api.on(entry.spec.method, entry.spec.path, entry.handler(deps));
    list.push(entry);
  }
  mounted.set(api, list);
}

// Every operation mounted on an API, for OpenAPI and MCP generation later.
export const registeredRoutes = (api: Api): readonly RouteEntry[] => mounted.get(api) ?? [];
