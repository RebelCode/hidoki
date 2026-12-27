import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { MiddlewareHandler } from 'hono';
import type { Api, Env } from '../http.ts';
import { registryEntry } from './idempotency.ts';
import type { HandlerContext, RouteEntry } from './registry.ts';
import { problem, type FieldError } from './problems.ts';
import { LEGACY_VERSION, VERSION_HEADER } from './versions.ts';
import { badRequest } from '../errors.ts';

// Cursor lists for the new version (API-SPEC 3.4): ?limit=&cursor=, answered as
// { object: "list", data, nextCursor }. A cursor is opaque base64url over the sort key and a hash
// of the filters, so reusing one with other filters is a validation error.

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;

export type ListBody<T> = { object: 'list'; data: T[]; nextCursor: string | null };

export const listSchema = <S extends z.ZodType>(item: S) =>
  z.object({ object: z.literal('list'), data: z.array(item), nextCursor: z.string().nullable() });

export const limitParam = z.coerce.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT);
export const cursorParam = z.string().max(1000).optional();

// A point in time as unix seconds, or an ISO 8601 date or date-time (a bare date is midnight UTC).
export function parseTime(v: number | string): number | null {
  const s = typeof v === 'string' ? v.trim() : v;
  const n = typeof s === 'number' ? s : /^\d{1,12}(\.\d+)?$/.test(s) ? Number(s) : Date.parse(s) / 1000;
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

export const timeParam = z.union([z.number(), z.string().max(64)])
  .describe('Unix seconds, or an ISO 8601 date or date-time')
  .transform((v, ctx) => {
    const t = parseTime(v);
    if (t === null) {
      ctx.addIssue({ code: 'custom', message: 'Use unix seconds or an ISO 8601 date' });
      return z.NEVER;
    }
    return t;
  });

// The same for a legacy caller's query, which gets a plain 400.
export function legacyTime(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const t = parseTime(raw);
  if (t === null) throw badRequest(`${name} must be unix seconds or an ISO 8601 date`);
  return t;
}

type Ctx = Pick<HandlerContext<any, any, any>, 'version'>;

// Legacy tokens, and sessions that send no version header, get today's shapes on routes that
// predate the registry.
export const isLegacy = (ctx: Ctx) => ctx.version === LEGACY_VERSION;

function queryProblem(errors: FieldError[]) {
  const first = errors[0];
  const message = `${first?.pointer.slice(1).replaceAll('/', '.') || 'query'}: ${first?.detail ?? 'Invalid request'}`;
  return problem('validation', {
    detail: errors.length === 1 ? '1 field failed validation' : `${errors.length} fields failed validation`,
    errors,
    legacy: { status: 400, code: 'validation_error', message },
  });
}

// Strict query parsing for the new version; the route's own query schema stays permissive so
// legacy callers keep today's parameters and silent clamping.
export function parseQuery<S extends z.ZodType>(schema: S, raw: Record<string, string>): z.output<S> {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  throw queryProblem(parsed.error.issues.map((issue) => ({
    pointer: issue.path.length ? '/' + issue.path.map(String).join('/') : '',
    detail: issue.message,
    code: issue.code,
    location: 'query' as const,
  })));
}

const canonical = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined && o[k] !== null).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
};

const filterHash = (filters: unknown) => createHash('sha256').update(canonical(filters)).digest('base64url').slice(0, 12);

export type Key = (number | string)[];

export const encodeCursor = (key: Key, filters: unknown) =>
  Buffer.from(JSON.stringify({ k: key, f: filterHash(filters) })).toString('base64url');

// One invalid query field, in the same shape parseQuery reports.
export const queryError = (field: string, detail: string, code: string) => queryProblem([{ pointer: `/${field}`, detail, code, location: 'query' }]);

export const badCursor = (detail: string) => queryError('cursor', detail, 'invalid_cursor');

// The sort key a cursor carries, checked against the filters it was issued for.
export function decodeCursor(raw: string | undefined, filters: unknown, shape: readonly ('number' | 'string')[]): Key | null {
  if (raw === undefined || raw === '') return null;
  let parsed: { k?: unknown; f?: unknown };
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw badCursor("This cursor isn't valid");
  }
  const key = parsed?.k;
  if (!Array.isArray(key) || key.length !== shape.length || key.some((v, i) => typeof v !== shape[i] || (typeof v === 'number' && !Number.isSafeInteger(v)))) {
    throw badCursor("This cursor isn't valid");
  }
  if (parsed.f !== filterHash(filters)) throw badCursor('This cursor was issued for other filters');
  return key as Key;
}

// rows holds up to limit + 1 items; the extra one only says there's another page.
export function page<R, T>(rows: R[], limit: number, keyOf: (row: R) => Key, filters: unknown, toJson: (row: R) => T): ListBody<T> {
  const more = rows.length > limit;
  const shown = more ? rows.slice(0, limit) : rows;
  return { object: 'list', data: shown.map(toJson), nextCursor: more ? encodeCursor(keyOf(shown[shown.length - 1]!), filters) : null };
}

// Routes that predate the registry: a session that sends no version header (the shipped web,
// Mac and iOS apps) and an anonymous call keep today's shapes and error bodies. Credentials
// carry their own pinned version, and a session that sends the header gets what it asks for.
// legacyForPlainSessions marks the operations; plainSessionsStayLegacy, mounted right after auth,
// picks the version before rate limits and validation run, so their errors take the legacy shape too.
const predatesRegistry = new Set<string>();

export function legacyForPlainSessions(entries: RouteEntry[]): RouteEntry[] {
  for (const e of entries) predatesRegistry.add(e.spec.operationId);
  return entries;
}

export function plainSessionsStayLegacy(api: Api): MiddlewareHandler<Env> {
  return async (c, next) => {
    const auth = c.get('auth');
    if (!c.req.header(VERSION_HEADER) && (!auth || auth.credential.apiVersion == null)) {
      const entry = registryEntry(c, api);
      if (entry && predatesRegistry.has(entry.spec.operationId)) c.set('apiVersion', LEGACY_VERSION);
    }
    await next();
  };
}
