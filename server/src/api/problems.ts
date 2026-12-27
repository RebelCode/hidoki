import { HttpError } from '../errors.ts';

// The docs host isn't chosen yet (API-SPEC 3.3). A relative reference resolves against the
// serving origin until it is; clients should switch on `code`, which never changes.
export const PROBLEM_TYPE_BASE = '/problems/';

type ProblemSpec = { status: number; title: string; code: string; retryable: boolean };

export const PROBLEMS = {
  'invalid-json': { status: 400, title: "The request body isn't valid JSON", code: 'invalid_json', retryable: false },
  'bad-request': { status: 400, title: 'The request is invalid', code: 'bad_request', retryable: false },
  validation: { status: 422, title: 'The request is invalid', code: 'validation_error', retryable: false },
  unauthorized: { status: 401, title: 'Authentication required', code: 'unauthorized', retryable: false },
  'insufficient-scope': { status: 403, title: "The credential doesn't hold the scope this needs", code: 'insufficient_scope', retryable: false },
  forbidden: { status: 403, title: 'Not allowed', code: 'forbidden', retryable: false },
  'not-found': { status: 404, title: 'Not found', code: 'not_found', retryable: false },
  conflict: { status: 409, title: 'The request conflicts with the current state', code: 'conflict', retryable: false },
  archived: { status: 409, title: 'The target is archived', code: 'archived', retryable: false },
  'idempotency-in-progress': { status: 409, title: 'A request with this idempotency key is still running', code: 'idempotency_in_progress', retryable: true },
  'version-mismatch': { status: 412, title: 'The object changed since that version', code: 'version_mismatch', retryable: false },
  'idempotency-key-reused': { status: 422, title: 'This idempotency key was used with a different request', code: 'idempotency_key_reused', retryable: false },
  'reauth-required': { status: 403, title: 'Sign in again to do this', code: 'reauth_required', retryable: false },
  'stale-run': { status: 409, title: 'This run has moved to a newer generation', code: 'stale_run', retryable: false },
  'too-large': { status: 413, title: 'The payload is too large', code: 'too_large', retryable: false },
  'quota-exceeded': { status: 413, title: 'The storage quota is used up', code: 'quota_exceeded', retryable: false },
  'unsupported-media-type': { status: 415, title: "The content isn't a type this accepts", code: 'unsupported_media_type', retryable: false },
  'rate-limited': { status: 429, title: 'Too many requests', code: 'rate_limited', retryable: true },
  'budget-exhausted': { status: 429, title: "The agent's budget is spent", code: 'budget_exhausted', retryable: true },
  'unsupported-version': { status: 400, title: 'Unknown API version', code: 'unsupported_version', retryable: false },
  'bad-gateway': { status: 502, title: "The upstream host didn't give a usable answer", code: 'bad_gateway', retryable: true },
  busy: { status: 503, title: 'The server is busy', code: 'busy', retryable: true },
  internal: { status: 500, title: 'Internal server error', code: 'internal', retryable: true },
} as const satisfies Record<string, ProblemSpec>;

export type ProblemSlug = keyof typeof PROBLEMS;
export type FieldError = { pointer: string; detail: string; code: string; location?: 'query' | 'path' };
export type LegacyError = { status: number; code: string; message: string };

export class ProblemError extends HttpError {
  slug: ProblemSlug;
  title: string;
  retryable: boolean;
  errors?: FieldError[];
  headers: Record<string, string>;
  extra: Record<string, unknown>;
  legacy?: LegacyError;

  constructor(slug: ProblemSlug, opts: {
    detail?: string; code?: string; status?: number; errors?: FieldError[]; headers?: Record<string, string>;
    extra?: Record<string, unknown>; legacy?: LegacyError;
  } = {}) {
    const spec: ProblemSpec = PROBLEMS[slug];
    super(opts.status ?? spec.status, opts.code ?? spec.code, opts.detail ?? spec.title);
    this.slug = slug;
    this.title = spec.title;
    this.retryable = spec.retryable;
    this.errors = opts.errors;
    this.headers = opts.headers ?? {};
    this.extra = opts.extra ?? {};
    this.legacy = opts.legacy;
  }
}

export const problem = (slug: ProblemSlug, opts?: ConstructorParameters<typeof ProblemError>[1]) => new ProblemError(slug, opts);

function slugFor(err: HttpError): ProblemSlug {
  switch (err.status) {
    case 400: return err.code === 'invalid_json' ? 'invalid-json' : 'bad-request';
    case 401: return 'unauthorized';
    case 403: return 'forbidden';
    case 404: return 'not-found';
    case 409: return err.code === 'archived' ? 'archived' : 'conflict';
    case 412: return 'version-mismatch';
    case 413: return err.code === 'quota_exceeded' ? 'quota-exceeded' : 'too-large';
    case 415: return 'unsupported-media-type';
    case 429: return 'rate-limited';
    case 502: return 'bad-gateway';
    case 503: return 'busy';
    default: return err.status >= 500 ? 'internal' : 'bad-request';
  }
}

// A plain HttpError from service code keeps its status, code and message; only the envelope changes.
export function toProblem(err: HttpError): ProblemError {
  if (err instanceof ProblemError) return err;
  return new ProblemError(slugFor(err), { status: err.status, code: err.code, detail: err.message });
}

export function problemBody(p: ProblemError, requestId: string) {
  return {
    type: PROBLEM_TYPE_BASE + p.slug,
    title: p.title,
    status: p.status,
    detail: p.message,
    instance: `/api/v1/requests/${requestId}`,
    code: p.code,
    requestId,
    retryable: p.retryable,
    ...(p.errors ? { errors: p.errors } : {}),
    ...p.extra,
  };
}
